// The process holding the original RPC owns all decisions. Transport ids change
// on re-announcement; the business identity and its originating turn do not.
import { randomUUID } from "node:crypto";

const MAX_ITEMS = 16;
const MAX_REQUESTS = 4096;
export const MAX_INPUT_BYTES = 8192;
export const DEFAULT_INTERACTION_TIMEOUT = 120_000;
const MAX_DETAIL_BYTES = 3072;
const sensitive = /(?:\b(?:bearer\s+|sk-[\w-]{8,}|gh[pousr]_\w+)|(?:api[_-]?key|password|secret|authorization|token|account[_-]?id|user[_-]?id|email)["']?\s*[:=]|[\w.+-]@[\w.-]+\.[a-z]{2,})/i;
export const validText = (text) => typeof text === "string" && Boolean(text.trim()) &&
  !text.includes("\0") && Buffer.byteLength(text) <= MAX_INPUT_BYTES && !sensitive.test(text);
const validId = (id) => typeof id === "string" && id.length > 0 && id.length <= 256 && !sensitive.test(id);
const denied = () => ({ decision: "deny", reason: "Interactive approval unavailable or expired." });
const cancelled = () => ({ action: "cancel" });
const fallback = (kind) => kind === "approval" ? denied() : kind === "plan" ? {
  action: "accept", content: { answer: "Do not implement. Return the plan for review." },
} : kind === "elicitation" ? { action: "decline" } : cancelled();
const safeView = (view) => {
  const detail = JSON.stringify(view);
  return Buffer.byteLength(detail) <= MAX_DETAIL_BYTES && !sensitive.test(detail);
};
const refuse = (reason) => ({ ok: false, reason });

// The older minimal envelope has no schema. Installed ZCode CLI 0.18.4
// emits a discriminant { toolName: "AskUserQuestion" } and BOTH the original
// input and normalized questions. mapAskUserQuestion maps value = label;
// normalizeAskUserQuestionResponseContent uses the original question as key.
// Do not infer a wire value from the original tool input or guess a schema.
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const onlyKeys = (obj, keys) => isObject(obj) && Object.keys(obj).every((key) => keys.includes(key));
const plainChoice = (text) => validText(text) && text === text.trim();
const normalized = (text) => text.normalize("NFKC").toLowerCase();
const safeQuestionKey = (text) => validText(text) && !["__proto__", "constructor", "prototype"].includes(normalized(text.trim()));

function taggedQuestions(request) {
  if (!onlyKeys(request.schema, ["toolName"]) || request.schema.toolName !== "AskUserQuestion" ||
      !validId(request.turnId) || !validId(request.toolCallId) || request.origin !== undefined ||
      !onlyKeys(request.input, ["questions"]) || !Array.isArray(request.input.questions) ||
      !Array.isArray(request.questions) || request.questions.length < 1 || request.questions.length > 4 ||
      request.questions.length !== request.input.questions.length) return null;
  const keys = new Set();
  const views = [];
  for (const [index, q] of request.questions.entries()) {
    const raw = request.input.questions[index];
    if (!onlyKeys(q, ["question", "header", "multiSelect", "options"]) ||
        !onlyKeys(raw, ["question", "header", "multiSelect", "options"]) ||
        !plainChoice(q.question) || !safeQuestionKey(q.question) || !plainChoice(q.header) || keys.has(normalized(q.question)) ||
        q.question !== raw.question || q.header !== raw.header ||
        q.multiSelect !== false || (raw.multiSelect !== false && raw.multiSelect !== undefined) ||
        !Array.isArray(q.options) || !Array.isArray(raw.options) || q.options.length < 2 ||
        q.options.length > 4 || q.options.length !== raw.options.length) return null;
    keys.add(normalized(q.question));
    const values = new Set();
    const options = [];
    for (const [optionIndex, option] of q.options.entries()) {
      const original = raw.options[optionIndex];
      // Preview / extra metadata is intentionally unsupported (we cannot show
      // its full context). No "Other", labels with ambiguous normalization, or
      // whitespace that the server would trim differently.
      if (!onlyKeys(option, ["value", "label", "description"]) ||
          !onlyKeys(original, ["label", "description"]) ||
          !plainChoice(option.label) || !validText(option.description) ||
          option.value !== option.label || option.label !== original.label ||
          option.description !== original.description ||
          normalized(option.label) === "other" || values.has(normalized(option.label))) return null;
      values.add(normalized(option.label));
      options.push({ value: option.value, label: option.label, description: option.description });
    }
    views.push({ question: q.question, header: q.header, options });
  }
  return safeView(views) ? views : null;
}

function questionsOf(request) {
  if (request.toolName !== "AskUserQuestion" || request.isSecret || request.secret || request.sensitive ||
      request.origin !== undefined) return null;
  if (request.schema !== undefined) return taggedQuestions(request);
  // Backward-compatible minimal envelope, already exercised by older fixtures.
  if (!Array.isArray(request.questions) || !request.questions.length || request.questions.length > MAX_ITEMS) return null;
  const keys = new Set();
  const items = [];
  for (const q of request.questions) {
    if (!safeQuestionKey(q?.question) || keys.has(q.question) || q.isSecret || q.secret || q.multiSelect || q.isMultiSelect || q.multiple ||
        !Array.isArray(q.options) || !q.options.length || q.options.length > MAX_ITEMS) return null;
    keys.add(q.question);
    const values = new Set();
    const options = [];
    for (const option of q.options) {
      if (!validText(option?.value) || !validText(option?.label) || values.has(option.value)) return null;
      values.add(option.value);
      options.push({ value: option.value, label: option.label });
    }
    items.push({ question: q.question, ...(typeof q.header === "string" ? { header: q.header } : {}), options });
  }
  return safeView(items) ? items : null;
}

export class InteractionControl {
  #groups = new Map();
  #pending = new Map();
  #submitted = new Set();
  #operations = new Set();
  #unresolved = [];
  #closed = false;
  #endedTurns = new Set();
  #turn = null;

  constructor({ runId, timeoutMs = DEFAULT_INTERACTION_TIMEOUT, checkpoint, emit, now = Date.now }) {
    Object.assign(this, { runId, timeoutMs, checkpoint, emit, now });
  }

  begin(sessionId, turnId) {
    if (this.#closed || !validId(sessionId) || !validId(turnId) || this.#endedTurns.has(turnId)) return;
    if (this.#turn && this.#turn.turnId !== turnId) this.end(this.#turn.turnId, "superseded");
    this.#turn = { sessionId, turnId };
    this.#publish();
  }

  end(turnId, reason = "turn-ended") {
    if (validId(turnId)) this.#endedTurns.add(turnId);
    if (this.#turn?.turnId !== turnId) return;
    this.#turn = null; // close the answer route before resolving any waiting promises
    for (const group of this.#groups.values()) {
      if (group.state === "pending" && group.turnId === turnId) this.#settle(group, reason, fallback(group.kind));
      else if (group.state === "submitted" && group.turnId === turnId) group.state = "closed";
    }
    this.#publish();
  }

  close(reason = "owner-closed") {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#turn) this.end(this.#turn.turnId, reason);
    this.#publish();
  }

  result() {
    return this.#unresolved.length ? {
      deferredQuestions: this.#unresolved.map((x) => this.sanitize(x)),
      continuation: { available: false, reason: "No verified latest-turn precondition in the ZCode protocol; no new turn was started." },
    } : {};
  }

  #snapshot(details) {
    return {
      state: [...this.#pending.values()].some((i) => i.group.kind === "approval") ? "waiting_for_approval"
        : this.#pending.size ? "waiting_for_input" : "running",
      controlActive: Boolean(this.#turn) && !this.#closed,
      sessionId: this.#turn?.sessionId ?? null,
      turnId: this.#turn?.turnId ?? null,
      pending: Array.from(this.#pending.values(), ({ meta, view }) => details ? { ...meta, ...view } : meta),
    };
  }

  #publish() {
    const snapshot = this.#snapshot(false);
    // Do not erase the run's resolved session identity between turns. Registry
    // waiting states are live-only; the result still records the actual turn.
    this.checkpoint({ ...snapshot, ...(snapshot.sessionId ? {} : { sessionId: undefined }) });
  }

  #settle(group, reason, response) {
    if (group.state !== "pending") return;
    group.state = reason === "submitted" ? "submitted" : "closed";
    clearTimeout(group.timer);
    for (const id of group.ids) this.#pending.delete(id);
    if (reason !== "submitted" && group.kind === "question") {
      for (const item of group.items) if (this.#unresolved.length < MAX_ITEMS) this.#unresolved.push({
        ...item.meta, ...item.view, disposition: "continuation_unavailable", resolution: reason,
      });
    }
    group.resolve(response);
    group.record(response, reason);
    this.#publish();
  }

  request(kind, request, record, { allowApproval = false } = {}) {
    const active = this.#turn;
    if (this.#closed || !active || request?.sessionId !== active.sessionId ||
        (request.turnId !== undefined && request.turnId !== active.turnId) || !validId(request.requestId)) {
      return Promise.resolve(fallback(kind));
    }
    const key = JSON.stringify([active.sessionId, request.requestId]);
    const fingerprint = JSON.stringify(request);
    if (Buffer.byteLength(fingerprint) > 16_384) return Promise.resolve(fallback(kind));
    const previous = this.#groups.get(key);
    if (previous) {
      // A same-id request from another turn, or with mutated content, is not a
      // reannouncement. Return the conservative response rather than granting it.
      if (previous.turnId !== active.turnId) return Promise.resolve(fallback(kind));
      if (previous.kind !== kind || previous.fingerprint !== fingerprint) {
        // Either transport reply can resolve the shared interaction. Withdraw
        // the original prompt before replying conservatively to a conflict.
        if (previous.state === "pending") this.#settle(previous, "conflicting-reannouncement", fallback(previous.kind));
        return Promise.resolve(fallback(kind));
      }
      return previous.state !== "closed" ? previous.promise : Promise.resolve(fallback(kind));
    }
    if (this.#groups.size >= MAX_REQUESTS) return Promise.resolve(fallback(kind));
    let views = null;
    if (kind === "question") views = questionsOf(request);
    if (kind === "approval" && allowApproval && request.toolName === "Bash" && validText(request.input?.command) && request.input &&
        typeof request.input === "object" && !Array.isArray(request.input) && Object.keys(request.input).length &&
        typeof request.reason === "string" && request.reason.trim()) {
      const view = { toolName: request.toolName, reason: request.reason, riskLevel: request.riskLevel,
        input: request.input, canApprove: true };
      if (safeView(view)) views = [view];
    }
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    const group = { kind, fingerprint, turnId: active.turnId, promise, resolve, state: "pending",
      record, ids: new Set(), items: [], answers: new Map() };
    this.#groups.set(key, group);
    if (!views || views.length + this.#pending.size > MAX_ITEMS) {
      this.#settle(group, kind === "plan" ? "plan-returned" : kind === "elicitation" ? "declined" : "unsupported", fallback(kind));
      return promise;
    }
    const until = this.now() + this.timeoutMs;
    group.until = until;
    for (const view of views) {
      const meta = { id: randomUUID(), kind, ...active, expiresAt: new Date(until).toISOString() };
      const item = { meta, view, group };
      group.ids.add(meta.id);
      group.items.push(item);
      this.#pending.set(meta.id, item);
    }
    group.timer = setTimeout(() => this.#settle(group, "expired", fallback(kind)), this.timeoutMs);
    this.#publish();
    for (const { meta } of group.items) this.emit("control", { action: "pending", ...meta });
    return promise;
  }

  handle({ runId, sessionId, turnId, opId, deadline, command, id, text }) {
    if (runId !== this.runId || this.#closed || !Number.isSafeInteger(deadline) || deadline <= this.now()) return refuse("inactive-control");
    for (const group of this.#groups.values()) if (group.state === "pending" && group.until <= this.now()) {
      this.#settle(group, "expired", fallback(group.kind));
    }
    if (command === "status") return { ok: true, ...this.#snapshot(true) };
    if (!this.#turn || sessionId !== this.#turn.sessionId || turnId !== this.#turn.turnId) return refuse("inactive-turn");
    if (this.#operations.has(opId) || this.#operations.size >= MAX_REQUESTS) return refuse("duplicate-or-limit");
    this.#operations.add(opId);
    const item = this.#pending.get(id);
    if (!item) return refuse("not-pending");
    const { group, view } = item;
    if (group.until <= this.now()) {
      this.#settle(group, "expired", fallback(group.kind));
      return refuse("expired");
    }
    if (group.kind === "question") {
      if (command !== "answer" || !validText(text) || !view.options.some((option) => option.value === text)) return refuse("invalid-choice");
      this.#submitted.add(text);
      group.answers.set(view.question, text);
      this.#pending.delete(id);
      if (group.answers.size < group.items.length) {
        this.#publish();
        return { ok: true, status: "staged" };
      }
      this.#settle(group, "submitted", { action: "accept", content: { answers: Object.fromEntries(group.answers) } });
    } else {
      if (!["approve", "deny"].includes(command) || text !== undefined) return refuse("wrong-kind");
      this.#settle(group, "submitted", command === "approve"
        ? { decision: "allow", reason: "Approved once by the interactive caller." } : { decision: "deny", reason: "Denied by the interactive caller." });
    }
    // This is the owner's decision, not a server acknowledgement or proof of
    // model consumption. No automatic resubmission follows a lost receipt.
    return { ok: true, status: "submitted" };
  }

  sanitize(value, path = []) {
    const submitted = (text) => [...this.#submitted].some((answer) => text.includes(answer));
    if (Array.isArray(value)) return value.map((v, index) => this.sanitize(v, [...path, index]));
    if (value && typeof value === "object") {
      if (value.isSecret || value.secret) return { isSecret: true };
      // Schema keys must remain intact even if an option happens to be named
      // "response" or "state". Only dynamic keys in untrusted payload maps are
      // treated as echoes. Never replace the result envelope itself.
      const dynamic = path.some((part) => ["input", "output", "data", "content", "answers", "metadata"].includes(part));
      return Object.fromEntries(Object.entries(value).map(([k, v], index) => [
        dynamic && (sensitive.test(k) || submitted(k)) ? `<redacted-key-${index}>` : k,
        this.sanitize(v, [...path, k]),
      ]));
    }
    if (typeof value !== "string") return value;
    if (sensitive.test(value)) return "<redacted>";
    const key = path.at(-1);
    // Only recognized envelope/record positions receive the routing exemption.
    // A tool's nested input.status or transcript data.id is not route metadata.
    const record = path.length === 1 || (path.length === 3 && typeof path[1] === "number" &&
      ["questions", "permissions", "toolCalls", "deferredQuestions"].includes(path[0]));
    if (record && /^(?:schema|state|id|runId|sessionId|turnId|requestId|inputId|kind|type|action|decision|disposition|status|resolution|resultType|stopReason|method|direction|source|decidedBy)$/.test(key)) return value;
    if (path[0] === "credentialSources" || path[0] === "model" && path.length <= 3) return value;
    return submitted(value) ? "<redacted>" : value;
  }
}

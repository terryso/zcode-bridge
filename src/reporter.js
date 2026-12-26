// Turns raw bridge events into (a) curated events.ndjson lines and (b) readable log lines.
// Raw protocol traffic is never mixed in: reverse requests can carry encrypted credential
// blobs and telemetry notifications outnumber useful events 50 to 1.

import { CREDENTIAL_SOURCES, credentialClock, credentialLabel, credentialReason } from "./account.js";

const TEXT_FLUSH_CHARS = 2_000;
const TEXT_FLUSH_MS = 500;

/**
 * The agent sends one of these per streamed chunk, for every session it runs. Measured on ZCode
 * 0.18.4 in a two-hour run with six subagents: 557,195 of the 562,145 telemetry notifications,
 * and 86% of what `--record-wire` wrote. What they say — that a session is streaming, and in
 * which channel — is not needed to read a protocol problem, and the dump is a file people are
 * asked to send. So the dump leaves them out and says so in its first line.
 */
const isStreamChunk = (data) =>
  data.direction === "in" && data.message?.method === "v4/telemetry/event" && data.message?.params?.kind === "stream.chunk";
const WIRE_NOTE =
  "zcode-bridge leaves out the agent's stream.chunk telemetry notifications (method v4/telemetry/event, params.kind stream.chunk): " +
  "one per streamed chunk. In one measured two-hour run they were 99% of the telemetry notifications and 86% of the bytes. " +
  "Every other frame is recorded as it came, with the credential answer redacted.";

// Event types that may be written to events.ndjson. Anything else (raw protocol
// notifications, telemetry, …) is dropped so the file stays a readable progress log.
const PERSISTED_TYPES = new Set([
  "session",
  "turn.started",
  "tool.start",
  "tool.end",
  "permission",
  "question",
  "control",
  "warning",
  "mcp",
  "account",
  "background",
  "background.failed",
  "model.retry",
  "quota",
  "timeout",
  "stop.failed",
  "messages.failed",
  "text",
  "done",
]);

export function formatModel(model) {
  if (!model?.modelId) return "unknown";
  const level = model.options?.reasoningLevel ? `$${model.options.reasoningLevel}` : "";
  return `${model.providerId ?? "?"}/${model.modelId}${level}`;
}

export function formatTokens(count) {
  return typeof count === "number" ? count.toLocaleString("en-US") : "—";
}

/**
 * Why ZCode retried a model request, in a few words. Measured on ZCode 0.18.4: `rate_limited`
 * with HTTP 429 when several agents of one plan asked at once; any other reason is shown as it came.
 */
export function describeRetryCause({ reason, statusCode } = {}) {
  const status = statusCode ? `HTTP ${statusCode}` : null;
  if (reason === "rate_limited") return `rate-limited${status ? ` (${status})` : ""}`;
  return `failed (${[reason ?? "unknown reason", status].filter(Boolean).join(", ")})`;
}

/** Readable one-liners for the event types executeTask emits. */
export function describeEvent(type, data = {}) {
  switch (type) {
    case "session": {
      const mode = data.effectiveMode ?? data.permissionMode ?? "?";
      const detail = data.planMode ? ` (read-only; permission mode ${data.permissionMode ?? "?"})` : "";
      return `session ${data.sessionId} ${data.continued ? "resumed" : "created"} · mode ${mode}${detail} · model ${formatModel(data.model)}`;
    }
    // A subagent's call says which agent made it; the session's own calls come from "the" agent.
    case "tool.start":
      return `▶ ${data.agentType ? `${data.agentType} · ` : ""}${data.tool}`;
    case "tool.end":
      return `${data.success === false ? "✗" : "✓"} ${data.agentType ? `${data.agentType} · ` : ""}${data.tool} · ${data.success === false ? "failed" : "ok"} · ${data.durationMs ?? "?"} ms`;
    case "permission":
      return `permission ${data.decision === "allow" ? "allowed" : "DENIED"}: ${data.toolName}${data.riskLevel ? ` (${data.riskLevel})` : ""} — via ${data.decidedBy}`;
    case "control":
      return `interactive ${data.kind} pending (${data.id})`;
    case "question":
      if (data.interactive) return `interactive question ${data.resolution}`;
      return data.kind === "plan_approval"
        ? "plan review requested → plan returned as the final answer (unattended)"
        : `question auto-resolved (${data.resolution ?? "auto-continued"}): ${String(data.prompt ?? data.questions?.[0]?.question ?? "").slice(0, 100)}`;
    case "warning":
      return `warning: ${data.message}`;
    case "mcp":
      return `MCP: ${data.message}`;
    case "turn.started":
      // The prompt's own turn follows the "session" line; a later one is the agent picking up
      // what its background work reported.
      return data.followUp ? "↻ the agent continues with what its background work reported" : null;
    case "background": {
      if (data.phase === "wait") {
        const jobs = (data.jobs ?? [])
          .map((job) => [job.taskKind, job.description].filter(Boolean).join(": "))
          .join(", ");
        return `waiting for background work to report back: ${jobs || "…"}`;
      }
      const seconds = ((Date.now() - (data.startedAt ?? Date.now())) / 1000).toFixed(1);
      return (
        `background work ${data.stopped ? "left behind by the stop" : "reported back"} after ${seconds} s` +
        ` · ${data.turnCount} follow-up turn${data.turnCount === 1 ? "" : "s"}`
      );
    }
    case "background.failed":
      return `could not read the background job list: ${data.message}`;
    case "model.retry": {
      // Said when ZCode gives up on one attempt and schedules the next; nothing else on the
      // wire shows a subagent that is waiting on a rate limit.
      const who = data.agentType ? ` · ${data.agentType}` : "";
      const attempt = data.attempt !== null && data.attempt !== undefined ? ` · attempt ${data.attempt} of ${data.maxAttempts ?? "?"}` : "";
      const delay = typeof data.delayMs === "number" ? ` · again in ${(data.delayMs / 1000).toFixed(1)} s` : "";
      return `⚠ model request ${describeRetryCause(data)}${who}${attempt}${delay}`;
    }
    case "account":
      // Delivered and answered are in events.ndjson; only a request the bridge cannot answer as
      // it wanted is news.
      if (data.failed) {
        const next = data.next ? ` — going on with ${credentialLabel(data.next)}` : " — no other credential is left";
        return `account models: ${credentialLabel(data.source)} could not be used (${credentialReason(data.reason)})${next}`;
      }
      if (data.answered === false) {
        const why = data.reason ? `: ${credentialReason(data.reason)}` : "";
        return `account models: no credential for ${data.providerId ?? "this provider"}${data.mode ? ` (${data.mode})` : ""}${why}`;
      }
      return null;
    case "quota": {
      // A plan's quota is used up: now (ZCode error 1308), or by an earlier run, which is why this
      // one starts elsewhere. With another credential the run goes on; a turn that failed is sent
      // again (executeTask).
      const quota = CREDENTIAL_SOURCES[data.source]?.quota ?? data.source;
      const who = data.agentType ? `${data.agentType}: ` : "";
      const until = credentialClock(data.until);
      if (data.phase === "skipped") {
        return `⚠ ${who}${quota} was found exhausted until ${until} (by an earlier run) — going on with ${credentialLabel(data.to)}`;
      }
      return data.to
        ? `⚠ ${who}${quota} is exhausted until ${until} (ZCode error ${data.code}) — going on with ${credentialLabel(data.to)}`
        : `⚠ ${who}${quota} is exhausted until ${until} (ZCode error ${data.code}) — no other credential is left`;
    }
    case "timeout":
      return `timeout after ${Math.round((data.timeoutMs ?? 0) / 1000)} s — stopping the task`;
    case "stop.failed":
      return `could not stop cleanly: ${data.message}`;
    case "messages.failed":
      return `could not read the session transcript: ${data.message}`;
    case "done": {
      const seconds = ((data.durationMs ?? 0) / 1000).toFixed(1);
      if (data.state === "completed") {
        const tools = data.toolCallCount ? ` · ${data.toolCallCount} tool call${data.toolCallCount === 1 ? "" : "s"}` : "";
        const changes = data.fileChangeCount ? ` · ${data.fileChangeCount} file${data.fileChangeCount === 1 ? "" : "s"} changed` : "";
        // A subagent's use is not in `usage`; a total without it would read far too low.
        const subagents = data.subagentTokens ? ` (+${formatTokens(data.subagentTokens)} in subagents)` : "";
        return `done in ${seconds} s${tools}${changes} · ${formatTokens(data.totalTokens)} tokens${subagents}`;
      }
      return `finished as ${data.state} after ${seconds} s${data.message ? ` — ${data.message}` : ""}`;
    }
    default:
      return null;
  }
}

/**
 * @param object.appendEvents  (events[]) => void   — persists curated events
 * @param object.log           (line) => void       — human-readable log (always on)
 * @param object.progress      (line) => void       — live stderr progress (optional)
 * @param object.appendWire    (line) => void       — protocol frames for the --record-wire dump;
 *                               the agent's `stream.chunk` telemetry is left out, see WIRE_NOTE)
 */
export function createReporter({ appendEvents = () => {}, log = () => {}, progress, appendWire } = {}) {
  let text = "";
  let textTimer = null;
  let wireStarted = false;

  const stamp = (extra) => ({ t: new Date().toISOString(), ...extra });
  const flushText = () => {
    clearTimeout(textTimer);
    textTimer = null;
    if (!text) return;
    appendEvents([stamp({ type: "text", text })]);
    text = "";
  };
  const say = (line) => {
    log(line);
    progress?.(line);
  };

  return {
    onEvent(type, data = {}) {
      if (type === "text.delta") {
        text += data.delta ?? "";
        if (text.length >= TEXT_FLUSH_CHARS) flushText();
        else if (!textTimer) {
          textTimer = setTimeout(flushText, TEXT_FLUSH_MS);
          textTimer.unref?.();
        }
        return;
      }
      if (type === "wire") {
        if (isStreamChunk(data)) return;
        // The dump is not complete, so it starts by saying what is missing.
        if (!wireStarted) {
          wireStarted = true;
          appendWire?.(`${JSON.stringify({ t: Date.now(), dir: "note", note: data.message?.interactivePayload ? "Interactive wire contains only frame metadata; all payloads omitted." : WIRE_NOTE })}\n`);
        }
        appendWire?.(`${JSON.stringify({ t: Date.now(), dir: data.direction, ...data.message })}\n`);
        return;
      }
      if (type === "agent.stderr") {
        log(`[agent] ${data.line}`);
        return;
      }
      if (!PERSISTED_TYPES.has(type)) return;
      appendEvents([stamp({ type, ...data })]);
      const line = describeEvent(type, data);
      if (line) say(line);
    },
    flush: flushText,
    /** Emits the summary event for a finished run. */
    finish(result) {
      flushText();
      this.onEvent("done", {
        state: result.state,
        durationMs: result.durationMs,
        toolCallCount: result.toolCalls?.length ?? 0,
        fileChangeCount: result.fileChanges?.length ?? 0,
        totalTokens: result.usage?.totalTokens,
        subagentTokens: result.subagentUsage?.totalTokens,
        message: result.error?.message,
      });
    },
  };
}

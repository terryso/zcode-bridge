// Host-side answers to the agent's reverse requests.
//
// The bridge plays the role the desktop window host plays, minus the UI. Where the desktop
// would show a dialog, this module decides on behalf of an absent user:
//
//   interaction/requestPermission   approve once or deny, by policy or via a caller hook
//   interaction/requestUserInput    AskUserQuestion → continue with empty answers (the same
//                                   outcome as the product's own 5-minute auto-continue),
//                                   ExitPlanMode → return the plan as the final answer
//   interaction/requestProviderRuntimeHeaders
//                                   the credential for one request to an account-plan model →
//                                   the coding plan key ZCode stored itself (src/account.js)
//
// While an interaction waits for an answer the agent re-announces the same request every
// second (interaction-broker.ts, INTERACTION_REQUEST_REANNOUNCE_INTERVAL_MS) so that a
// reconnecting host can re-register it. Answers are cached per `requestId`, so re-announcements
// get the same answer instead of asking the policy twice.
//
// A refusal does not change how the turn ends, so every permission decision is also summarized
// for the result's `warnings` (permissionWarnings).

import { HOST_REQUEST } from "./protocol.js";
import { matchingRule, validatePermissionConfig } from "./permission-config.js";

export const PERMISSION_POLICIES = ["allow", "deny"];

export const UNATTENDED_DENY_REASON =
  "Unattended run: nobody is available to approve this action. Choose another approach, or report what you could not do and why.";

export const UNATTENDED_PLAN_FEEDBACK =
  "Unattended run: nobody is available to review this plan. Do not start implementing. Present the plan as your final answer.";

export const PLAN_MCP_DENY_REASON =
  "Plan mode: ZCode runs an MCP tool that is not read-only only after a person approves it, and nobody is here to. Leave it out of the plan and list it as a follow-up step.";

const isMcpTool = (toolName) => typeof toolName === "string" && toolName.startsWith("mcp__");
/** The reason ZCode attaches to a non-read-only MCP prompt that its plan gate let through. */
const PLAN_GATE_REASON = /plan mode/i;

class InteractionCache {
  #cache = new Map();

  /** Runs `fn` once per requestId; later calls (re-announcements) get the same promise. */
  run(requestId, fn) {
    let promise = this.#cache.get(requestId);
    if (!promise) {
      promise = Promise.resolve().then(fn);
      this.#cache.set(requestId, promise);
      setTimeout(() => this.#cache.delete(requestId), 60_000).unref?.();
    }
    return promise;
  }
}

function classifyUserInput(request) {
  const interaction = request.schema?.interaction;
  if (interaction === "plan_approval" || request.toolName === "ExitPlanMode") return "plan_approval";
  if (interaction !== undefined) return "elicitation";
  return "ask";
}

/** Builds the strict `{decision, reason?}` permission response from a policy or hook answer. */
export function permissionResponse(request, answer) {
  if (answer && typeof answer === "object") {
    if (answer.optionId) {
      const option = (request.options ?? []).find((candidate) => candidate.optionId === answer.optionId);
      return option?.response ?? { decision: "deny", reason: UNATTENDED_DENY_REASON };
    }
    return {
      decision: answer.decision === "allow" ? "allow" : "deny",
      ...(answer.reason ? { reason: String(answer.reason) } : {}),
    };
  }
    return answer === "allow"
    ? { decision: "allow", reason: "Approved by zcode-bridge (unattended policy: allow)." }
    : { decision: "deny", reason: UNATTENDED_DENY_REASON };
}

/** How many calls one `warnings` entry names before it only counts the rest. */
const LISTED_CALLS = 8;
/** Longest input repeated in a warning; `permissions[]` has every input whole. */
const PREVIEW_CHARS = 120;

/** `Bash: rm -rf build`, `Write: src/a.js`, or just the tool name. */
function describeCall(entry) {
  const tool = String(entry.toolName ?? "tool");
  const input = entry.input && typeof entry.input === "object" ? entry.input : {};
  const target = [input.command, input.file_path, input.filePath, input.path].find((value) => typeof value === "string" && value.trim());
  if (!target) return tool;
  const flat = target.replace(/\s+/g, " ").trim();
  return `${tool}: ${flat.length > PREVIEW_CHARS ? `${flat.slice(0, PREVIEW_CHARS)}…` : flat}`;
}

const calls = (n) => `${n} tool call${n === 1 ? "" : "s"}`;

function listCalls(entries) {
  const listed = entries.slice(0, LISTED_CALLS).map(describeCall).join("; ");
  const rest = entries.length - LISTED_CALLS;
  return rest > 0 ? `${listed}; and ${rest} more in permissions[]` : listed;
}

/**
 * One `warnings` entry per kind of decision that nobody made, so a caller that reads only the
 * top-level fields of a result still learns that ZCode asked.
 *
 * The list matters as much as the fact. A refused step leaves the turn a success (measured on
 * ZCode 0.18.4: the agent goes on, says what it could not do, and the result is `ok: true` with
 * exit code 0), and an approved one is an action ZCode itself wanted a person for.
 *
 * A decision that came back through `onPermission` was a person's and is not repeated, with one
 * exception: a refusal explains a step that is missing from the result.
 */
export function permissionWarnings(permissions) {
  const warnings = [];
  const refusedHere = permissions.filter((entry) => entry.decision === "deny" && !["hook", "config"].includes(entry.decidedBy) && !entry.decidedBy?.startsWith("interactive:"));
  const interactiveRefusals = permissions.filter((entry) => entry.decision === "deny" && entry.decidedBy?.startsWith("interactive:"));
  const refusedByHook = permissions.filter((entry) => entry.decision === "deny" && entry.decidedBy === "hook");
  const approvedHere = permissions.filter((entry) => entry.decision === "allow" && entry.decidedBy === "policy:allow");

  if (refusedHere.length) {
    const one = refusedHere.length === 1;
    // Only the deny policy's reason tells the agent to try something else; the plan gate tells it
    // to leave the tool out.
    const toldToTryElsewhere = refusedHere.some((entry) => entry.decidedBy === "policy:deny");
    warnings.push(
      `Unattended run: ZCode asked for approval before ${calls(refusedHere.length)} and nobody could give it, so ${one ? "it was" : "they were"} refused. ` +
        (toldToTryElsewhere ? "The agent was told to choose another approach or report what it could not do. " : "") +
        "The task may be incomplete; read the response before treating this run as complete. " +
        `Refused: ${listCalls(refusedHere)}.`,
    );
  }
  if (interactiveRefusals.length) warnings.push(`Interactive run refused ${calls(interactiveRefusals.length)}; see permissions[]. The task may be incomplete.`);
  if (refusedByHook.length) {
    warnings.push(`onPermission refused ${calls(refusedByHook.length)}: ${listCalls(refusedByHook)}.`);
  }
  if (approvedHere.length) {
    const reasons = [...new Set(approvedHere.map((entry) => String(entry.reason ?? "").trim()).filter(Boolean))];
    const quoted = reasons.slice(0, 2).map((reason) => `"${reason}"`);
    const why =
      reasons.length === 0
        ? ""
        : `${reasons.length === 1 ? "ZCode's reason" : "ZCode's reasons"}: ${quoted.join(", ")}${reasons.length > 2 ? ` and ${reasons.length - 2} more` : ""}. `;
    warnings.push(
      `Unattended run: ZCode asked for approval before ${calls(approvedHere.length)} and the policy (allow) approved ${approvedHere.length === 1 ? "it" : "them"} without a person. ` +
        why +
        `Approved: ${listCalls(approvedHere)}.`,
    );
  }
  const configApprovals = permissions.filter((entry) => entry.decidedBy === "config" && entry.decision === "allow");
  const configRefusals = permissions.filter((entry) => entry.decidedBy === "config" && entry.decision === "deny");
  if (configApprovals.length) warnings.push(`Unattended --permission-config approved ${calls(configApprovals.length)} by exact match; see permissions[].`);
  if (configRefusals.length) warnings.push(`Unattended --permission-config refused ${calls(configRefusals.length)} with no matching rule. The task may be incomplete; see permissions[].`);
  return warnings;
}

/**
 * Creates the handler table for ZCodeClient plus the shared record of what was decided.
 * Hooks are optional; without them the policy applies.
 */
export function createHostHandlers(options = {}) {
  const config = options.permissionConfig === undefined ? undefined : validatePermissionConfig(options.permissionConfig);
  const cache = new InteractionCache();
  const record = { permissions: [], questions: [] };

  const decidePermission = async (request) => {
    let answer = options.permissionPolicy ?? "allow";
    let decidedBy = `policy:${answer}`;
    let forcedReason = null;
    // Plan mode: ZCode itself denies every workspace-changing tool outright, so the only prompts
    // that reach a host are MCP tools that are not read-only — and for those it deliberately
    // offers no "always allow" (permission/service.ts, rule mode.plan.mcp): a person has to
    // approve each one. Nobody is here, so the policy (default: allow) must not answer for them.
    // The session was put in plan mode by this run (`planMode`), or the agent switched itself
    // mid-session — ZCode then labels the prompt with its plan-mode reason.
    const planGate = options.planMode?.() || PLAN_GATE_REASON.test(String(request.reason ?? ""));
    if (planGate && !options.onPermission && isMcpTool(request.toolName)) {
      answer = "deny";
      decidedBy = "plan";
      forcedReason = PLAN_MCP_DENY_REASON;
    } else if (config) {
      const index = matchingRule(config, request);
      decidedBy = "config";
      answer = index >= 0 ? "allow" : "deny";
      forcedReason = index >= 0
        ? `Approved once by --permission-config allow[${index}] (exact match).`
        : "No exact --permission-config rule matches this request. Report what could not be done.";
    } else if (options.onPermission) {
      answer = await options.onPermission({
        sessionId: request.sessionId,
        toolName: request.toolName,
        riskLevel: request.riskLevel,
        reason: request.reason,
        input: request.input,
        options: request.options,
      });
      decidedBy = "hook";
    }
    const response = permissionResponse(request, answer);
    if (forcedReason) response.reason = forcedReason;
    const entry = {
      requestId: request.requestId,
      sessionId: request.sessionId,
      toolName: request.toolName,
      riskLevel: request.riskLevel,
      reason: request.reason,
      input: request.input,
      decision: response.decision,
      decisionReason: response.reason,
      decidedBy,
    };
    record.permissions.push(entry);
    options.onEvent?.("permission", entry);
    return response;
  };

  const decideUserInput = async (request) => {
    const kind = classifyUserInput(request);
    let response;
    let resolution;
    if (kind === "plan_approval") {
      response = { action: "accept", content: { answer: UNATTENDED_PLAN_FEEDBACK } };
      resolution = "plan-returned";
    } else if (kind === "elicitation") {
      response = { action: "decline" };
      resolution = "declined";
    } else if (options.onUserInput) {
      response = await options.onUserInput({
        sessionId: request.sessionId,
        prompt: request.prompt,
        questions: request.questions,
        input: request.input,
      });
      response ??= { action: "accept", content: { answers: {} } };
      resolution = response.action === "accept"
        ? (response.content?.answers && Object.keys(response.content.answers).length ? "answered" : "auto-continued")
        : response.action === "cancel" ? "cancelled" : "declined";
    } else {
      response = { action: "accept", content: { answers: {} } };
      resolution = "auto-continued";
    }
    const entry = {
      requestId: request.requestId,
      sessionId: request.sessionId,
      kind,
      toolName: request.toolName,
      prompt: request.prompt,
      questions: request.questions,
      resolution,
    };
    record.questions.push(entry);
    options.onEvent?.("question", entry);
    return response;
  };

  const handlers = {
    [HOST_REQUEST.runtimePreferences]: (params = {}) => {
      const scope = params.scope ?? "runtime-materialization";
      return options.runtimePreferences ? options.runtimePreferences(scope) : {};
    },
    [HOST_REQUEST.replyLanguage]: () => ({ language: options.replyLanguage ?? null }),
    [HOST_REQUEST.permission]: (params) => options.interaction
      ? options.interaction.request("approval", params, (response, resolution) => {
        const entry = {
          requestId: params.requestId, sessionId: params.sessionId, toolName: params.toolName,
          riskLevel: params.riskLevel, decision: response.decision, decidedBy: `interactive:${resolution}`,
        };
        record.permissions.push(entry);
        options.onEvent?.("permission", entry);
      }, { allowApproval: !options.planMode?.() && !PLAN_GATE_REASON.test(String(params.reason ?? "")) })
      : cache.run(params.requestId, () => decidePermission(params)),
    [HOST_REQUEST.userInput]: (params) => options.interaction
      ? options.interaction.request(
        classifyUserInput(params) === "ask" ? "question" : classifyUserInput(params) === "plan_approval" ? "plan" : "elicitation",
        params, (_response, resolution) => {
          const entry = { requestId: params.requestId, sessionId: params.sessionId, kind: classifyUserInput(params),
            toolName: params.toolName, resolution, interactive: true };
          record.questions.push(entry);
          options.onEvent?.("question", entry);
        })
      : cache.run(params.requestId, () => decideUserInput(params)),
    // Only present when the bridge has a credential to give (src/account.js).
    ...(options.runtimeHeaders ? { [HOST_REQUEST.providerRuntimeHeaders]: options.runtimeHeaders } : {}),
  };

  return { handlers, record };
}

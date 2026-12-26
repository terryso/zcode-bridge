#!/usr/bin/env node
// A fake `zcode app-server` for unit tests: speaks the same NDJSON protocol, never calls a model.
//
//   runtime/capabilities                → {}
//   session/echo                        → { echo: params }
//   session/create                      → asks the host for runtime preferences first (reverse
//                                         request), then returns what it was told
//   session/permission                  → sends interaction/requestPermission, returns the answer
//   session/reannounce                  → sends the same reverse request three times (like the
//                                         real agent does every second while it waits)
//   session/userinput                   → sends interaction/requestUserInput, returns the answer
//   session/unhandled                   → sends a reverse request the host does not implement
//   session/split                       → answers with a large result written in tiny chunks
//   session/hang                        → never answers
//   session/crash                       → writes to stderr and exits with code 3
//   session/garbage                     → writes a non-JSON line, then answers
//   session/send                        → one fake turn: turn.started + turn.completed (cancelled
//                                         after session/stop). In a plan session it first asks
//                                         the host for permission to run an MCP tool. In any
//                                         session the prompt "run a dangerous command" asks
//                                         first, like guarded mode does for `rm -rf`.
//                                         "use an account model" asks the host for the
//                                         credential of one account-plan model request, like an
//                                         agent that runs on `account:bigmodel-…` does, after
//                                         the prompt is accepted and its turn announced (the
//                                         order the real agent keeps).
//                                         "a rate-limited turn" has its model request refused
//                                         once (HTTP 429) and reports the retry in telemetry.
//                                         A prompt that begins "[zcode-bridge] The previous
//                                         turn stopped" — what the bridge sends again after a
//                                         quota failure — asks for the credential the same way,
//                                         and is answered like any other turn.
//                                         With FAKE_AGENT_QUOTA_ON=<prefixes> a request made
//                                         with a credential that starts with one of them is
//                                         refused like a used-up plan quota (ZCode error 1308,
//                                         turn.failed); FAKE_AGENT_QUOTA_RESET is the reset time
//                                         in that message, and FAKE_AGENT_TOOL_BEFORE=1 has the
//                                         turn make a tool call before its request is refused.
//                                         "fail a tool call" makes one call that ends with
//                                         tool.updated kind "error", like an Agent call whose
//                                         subagent cannot start; session/messages then holds
//                                         that failed tool part. "print a long tool output"
//                                         makes one call that completes with 6000 characters
//                                         of output, which `run` cuts and `show` must not.
//                                         "skip a project hook" reports hook runs the way the
//                                         real agent does: two project hooks that were not
//                                         run because nobody trusted the declaration, a
//                                         plugin's hook that ran, and a project hook that ran
//                                         and blocked a tool call.
//                                         Three prompts stand in for a slower agent: "hold the
//                                         turn" leaves the turn open until session/stop,
//                                         "crash mid-turn" exits after accepting the prompt,
//                                         "crash on stop" exits when asked to stop. Two stand
//                                         for one that is slow to hand back what it remembers
//                                         once the turn is over: "finish with slow messages"
//                                         and "fail with slow messages" end the turn at once
//                                         and then hold the session/messages answer for 400 ms.
//                                         "launch a background job …" ends the turn at once and
//                                         leaves a job behind that reports back in a turn of
//                                         its own, the way a background subagent does (see
//                                         scheduleBackground for the variants; its model requests
//                                         are reported in telemetry, see subagentTelemetry). In
//                                         the "…that finishes early" variants the job is done
//                                         before the turn ends, so the reporting turn starts
//                                         right after it, the way the real agent's does.
//   session/read                        → the job list (projection.backgroundJobs)
//   session/setModel, session/setThoughtLevel
//                                       → pick a model and a level like the real agent: the level
//                                         must be one the model supports
//   provider/updateAccountConfig        → records the account state; applies it only when it is
//                                         based on the builtin revision the agent really has
//   session/messages, session/last      → what the fake agent remembers (answers, trust calls)
//   mcp/list, workspace/mcp/trust       → workspace trust reviews, like the real agent's
//   notify/...                          → notifications are echoed back as a "echo" notification
//   --version                           → 0.0.0-fake, like the real CLI's answer to `zcode --version`

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";

// What the real CLI answers to `zcode --version`, which `doctor` asks for.
if (process.argv.includes("--version")) {
  process.stdout.write("0.0.0-fake\n");
  process.exit(0);
}

let nextReverseId = 1;
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ id, result });
const fail = (id, code, message, data) => send({ id, error: { code, message, data } });
const sleep = (ms) => new Promise((settle) => setTimeout(settle, ms));

const reverse = (method, params) =>
  new Promise((resolve, reject) => {
    const id = `server-${nextReverseId++}`;
    pendingReverse.set(id, { resolve, reject });
    send({ id, method, params });
  });
const pendingReverse = new Map();

// What the fake agent remembers between requests; tests read it back through `session/last`.
const memory = { modes: new Map(), trusted: new Set(), trustCalls: [], mcpLists: [], creates: [], permissionAnswers: [], order: [], accountConfigs: [], headerAnswers: [], modelCalls: [], prompts: [], runtimePreferences: [] };
/** Tests live in another process: mirror what the agent remembers into FAKE_AGENT_STATE. */
// Every bridge call starts a fresh agent process; real trust outlives a process, so the fake
// agent reloads what the previous one remembered.
if (process.env.FAKE_AGENT_STATE) {
  try {
    const saved = JSON.parse(readFileSync(process.env.FAKE_AGENT_STATE, "utf8"));
    for (const name of saved.trusted ?? []) memory.trusted.add(name);
    for (const key of ["trustCalls", "mcpLists", "creates", "permissionAnswers", "order", "accountConfigs", "headerAnswers", "modelCalls", "prompts", "runtimePreferences"]) memory[key].push(...(saved[key] ?? []));
    for (const [sessionId, mode] of Object.entries(saved.modes ?? {})) memory.modes.set(sessionId, mode);
  } catch {
    // first process: nothing to remember yet
  }
}
const persist = () => {
  if (!process.env.FAKE_AGENT_STATE) return;
  writeFileSync(
    process.env.FAKE_AGENT_STATE,
    JSON.stringify({
      ...memory,
      modes: Object.fromEntries(memory.modes),
      trusted: [...memory.trusted],
      // So that a test can end this process when a run it expected to finish never does.
      pid: process.pid,
    }),
  );
};
const isPlan = (sessionId) => memory.modes.get(sessionId) === "plan";
/** Which slow-agent prompt the open turn was sent with (one turn per process). */
let openTurn = null;
/** The turn is over; hold the session/messages answer so a test can act meanwhile. */
let slowMessages = false;
/**
 * FAKE_AGENT_QUOTA_ON is a comma-separated list of credential prefixes. When the host hands over
 * a credential that starts with one of them, the model request is refused the way the real agent
 * reports a used-up plan quota; FAKE_AGENT_QUOTA_RESET is the reset time in that message.
 */
const quotaPrefixes = (process.env.FAKE_AGENT_QUOTA_ON ?? "").split(",").filter(Boolean);
const QUOTA_RESET = process.env.FAKE_AGENT_QUOTA_RESET ?? "2099-01-01 15:45:00";
const QUOTA_MESSAGE = `[1308][已达到 5 小时的使用上限。您的限额将在 ${QUOTA_RESET} 重置。][202612101520375fdacd98d72945ec]`;
/** The prompts that run on an account-plan model: the test's own, and the bridge's "continue" after a quota failure. */
const asksForCredential = (content) => content === "use an account model" || content.startsWith("[zcode-bridge] The previous turn stopped");
const digestOf = (name) => createHash("sha256").update(name).digest("hex");
// Sends the event and returns nothing: wrapping it in another send() wrote a bare `true` frame.
const event = (sessionId, turnId, type, payload) => {
  send({ method: "session/event", params: { type, seq: 1, sessionId, turnId, payload } });
};
let nextTelemetrySeq = 1;
/**
 * One of the agent's telemetry notifications (measured on ZCode 0.18.4): they go out on the same
 * connection for every session the agent runs, a subagent's included. The real agent sends one
 * per streamed chunk as well; the fake agent sends only what the bridge reads.
 */
const telemetry = (sessionId, kind, fields) =>
  send({ method: "v4/telemetry/event", params: { version: 1, eventId: `tel_${nextTelemetrySeq}`, eventSeq: nextTelemetrySeq++, occurredAt: Date.now(), sessionId, kind, ...fields } });

// ---- credentials of account-plan model requests --------------------------------------------------
/**
 * Asks the host for the credential of one model request, as an agent does before every request
 * it makes on an account-plan model. What the credential was is not remembered, only whether one
 * came. `refused` says it is one FAKE_AGENT_QUOTA_ON names.
 */
async function askCredential(sessionId, requestId) {
  try {
    const answer = await reverse("interaction/requestProviderRuntimeHeaders", {
      requestId,
      sessionId,
      workspace: { workspacePath: process.cwd(), workspaceKey: process.cwd() },
      modelSelection: { providerId: ACCOUNT_PROVIDER, modelId: "GLM-5.3-Flash" },
      providerId: ACCOUNT_PROVIDER,
      accountAccess: { type: "zhipu-account", accountType: "bigmodel", mode: "individual-coding-plan", entitled: true },
      reason: "model-request",
    });
    const key = typeof answer.requestAuth?.apiKey === "string" ? answer.requestAuth.apiKey : "";
    memory.headerAnswers.push({ headersApplied: answer.headersApplied === true, hasKey: key.length > 0 });
    return { refused: quotaPrefixes.some((prefix) => key.startsWith(prefix)) };
  } catch (error) {
    // A host that does not answer at all (-32601): the request fails, as it would in the real agent.
    const notImplemented = /does not implement/.test(error.message);
    memory.headerAnswers.push({ headersApplied: false, hasKey: false, ...(notImplemented ? { notImplemented: true } : {}) });
    return { refused: false };
  }
}

/**
 * A model request the plan refused because its quota is used up, as the real agent reports it
 * (measured on ZCode 0.18.4, 2026-12-10): the request fails with HTTP 429 and is not retried,
 * and the turn ends failed with the provider's code 1308 and the time the quota comes back.
 */
function quotaRefusalInTelemetry(sessionId, requestId) {
  const request = { requestId, providerId: ACCOUNT_PROVIDER, modelId: "GLM-5.4", querySource: sessionId === CHILD_SESSION ? "subagent" : "main_turn" };
  telemetry(sessionId, "model.request.status", { ...request, status: "model_request_started", attempt: 1, maxAttempts: 11 });
  telemetry(sessionId, "model.request.status", { ...request, status: "model_request_failed", attempt: 1, maxAttempts: 11, durationMs: 590, reason: "rate_limited", statusCode: 429, retryable: false });
  telemetry(sessionId, "turn.terminal", { status: "failed", errorCode: "1308", errorMessage: QUOTA_MESSAGE, turnPhase: "processing_input" });
}
const QUOTA_FAILURE = { code: "1308", message: QUOTA_MESSAGE, attribution: { source: "provider", providerErrorCode: "1308", retryable: false } };

// ---- models -------------------------------------------------------------------------------------
// Like the real agent's list (measured on ZCode 0.18.4): three API-key models, each with the
// levels low, high and max and "max" as its default, and the same three as account-plan models
// once the host's account state was applied. A new session opens on the first one, and the
// account family comes first.
const ACCOUNT_PROVIDER = "account:bigmodel-individual-coding-plan";
const MODEL_TABLE = [
  ["bigmodel-api", "GLM-5.4", ["low", "high", "max"], "max"],
  ["bigmodel-api", "GLM-5.3", ["low", "high", "max"], "max"],
  ["bigmodel-api", "GLM-5.3-Flash", ["low", "high", "max"], "max"],
];
const entryOf = ([providerId, modelId, levels, defaultLevel]) => ({
  ref: { providerId, modelId },
  label: modelId,
  reasoning: { levels: levels.map((value) => ({ value, label: value })), defaultLevel },
});
let accountEnabled = false;
const availableModels = () => [
  ...(accountEnabled ? MODEL_TABLE.map(([providerId, ...rest]) => [ACCOUNT_PROVIDER, ...rest]) : []),
  ...MODEL_TABLE,
].map(entryOf);
/** What each session runs on; a session that was never told otherwise runs on ZCode's default. */
const selections = new Map();
const selectionOf = (sessionId) =>
  selections.get(sessionId) ??
  ((firstAvailable) => ({ providerId: firstAvailable.ref.providerId, modelId: firstAvailable.ref.modelId, options: { reasoningLevel: firstAvailable.reasoning.defaultLevel } }))(availableModels()[0]);
// Like the real agent: the whole list in the session/create and session/resume answers, and only
// the current model in every later snapshot (mapSessionSettings, modelAvailability "current").
const modelSettings = (sessionId, modelAvailability = "current") => {
  const current = selectionOf(sessionId);
  const all = availableModels();
  return {
    current,
    lastUsed: current,
    available: modelAvailability === "all" ? all : all.filter((entry) => entry.ref.providerId === current.providerId && entry.ref.modelId === current.modelId),
  };
};
/** What session/read, session/setMode, session/setModel and session/setThoughtLevel return. */
const snapshotOf = (sessionId, options) => ({
  session: { sessionId, mode: "build", title: null },
  // Like every snapshot the real agent sends: a plan session reads "build".
  settings: { permission: { mode: isPlan(sessionId) ? "build" : (memory.modes.get(sessionId) ?? "build") }, mode: { current: "build" }, model: modelSettings(sessionId, options?.modelAvailability) },
  messages: [],
});

/** Like the real agent: `received` only says the state arrived. It is applied when it is based on the built-in revision this agent really has. */
function accountStateApplies(params) {
  const file = resolve(process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE ?? "");
  try {
    const revision = JSON.parse(readFileSync(file, "utf8")).revision;
    return params.basedOnZCodeBuiltinRevision === `zcode-builtin:${revision}:${createHash("sha256").update(file).digest("hex")}`;
  } catch {
    return false;
  }
}

// ---- background work ----------------------------------------------------------------------------
/** The job a "launch a background job …" prompt leaves behind, as `session/read` lists it. */
let job = null;
const FOLLOW_UP = { turnId: "turn_2", inputId: "note-1", messageId: "user_note-1" };
/** The turn `session/read` reports as running, which is what the real agent's snapshot says. */
let activeTurnId = null;
/** How long `session/read` takes to answer (the "with a slow read" variant). */
let readDelayMs = 0;
/** How a held turn ends when asked to stop: "cancel" answers with a cancelled turn, "exit" exits. */
let onStop = "cancel";
/**
 * A background job finishes, and the agent starts a turn of its own to report it. What the real
 * agent does at a smaller scale: the status changes first, the turn follows a moment later.
 * Variants, by what the prompt says: "that stays running" never finishes; "that fails" ends the
 * reporting turn as failed; "that never reports back" finishes without a turn following;
 * "without a timestamp" finishes with no completedAt; "and hold the follow-up" leaves the
 * reporting turn open until session/stop ("and exit on stop" exits then instead);
 * "and crash" exits once the turn has begun; "that finishes early" has the job done
 * before the prompt's turn ends, so the reporting turn starts right after that turn,
 * the moment the real agent's does. In "…with a slow read" session/read takes longer
 * than that, and in "…with a late announcement" the snapshot reports the turn before
 * its turn.started goes out. "…with a slow read, a late report" widens the moment for
 * a test that has to act in it: the read takes 300 ms and the reporting turn starts
 * 120 ms after the prompt's turn ended.
 */
function scheduleBackground(kind, sessionId) {
  job = { taskId: "task_1", toolCallId: "call_job", toolName: "Agent", taskKind: "subagent", description: "read a file", status: "running", startedAt: new Date().toISOString() };
  // Like the real agent when it launches one: a session.updated naming the agent, its type and
  // its session, before the subagent has done anything.
  event(sessionId, "turn_1", "session.updated", { agentId: "agent_1", taskId: "task_1", agentType: "fake-worker", background: true, childSessionId: CHILD_SESSION, parentToolCallId: "call_job", status: "running" });
  if (kind.includes("that stays running")) return;
  if (kind.includes("hold the follow-up") && kind.includes("exit on stop")) onStop = "exit";
  readDelayMs = kind.includes("with a slow read") ? (kind.includes("a late report") ? 300 : 60) : 0;
  setTimeout(async () => {
    // "…that is out of quota": the subagent's own request is refused (FAKE_AGENT_QUOTA_ON) and
    // only its telemetry says so — it is not this session's turn. It was answered, so there is no
    // use to report.
    const refused = kind.includes("out of quota") && (await askCredential(CHILD_SESSION, "hdr_sub")).refused;
    if (refused) quotaRefusalInTelemetry(CHILD_SESSION, "req_sub_0");
    else subagentTelemetry(kind);
    subagentToolCall(sessionId);
    const finished = new Date().toISOString();
    job = { ...job, status: "completed", ...(kind.includes("without a timestamp") ? {} : { completedAt: finished }) };
    if (kind.includes("that never reports back")) return;
    // A job that finishes while the prompt's turn is still running: the report waits for that turn (see session/send).
    if (kind.includes("finishes early")) return;
    setTimeout(() => startFollowUp(kind, sessionId), 60);
  }, kind.includes("finishes early") ? 100 : 150);
}

/** The session of the fake subagent's own, as the real agent's child sessions are named on the wire. */
const CHILD_SESSION = "sess_child";
/**
 * The fake subagent's model requests as telemetry reports them: two that were answered, each
 * with its use and the chunks it streamed, and — when the prompt says "that is rate-limited" —
 * one attempt before them that the plan refused (HTTP 429) and ZCode retried, like real
 * candidates that started at once (measured on ZCode 0.18.4: twelve such retries among three of
 * them, delays of 1.3–30.3 s). For "…that is out of quota" this is not called at all: the
 * subagent's request is refused and only its telemetry says so (see scheduleBackground).
 */
function subagentTelemetry(kind) {
  const request = { providerId: ACCOUNT_PROVIDER, modelId: "GLM-5.3-Flash", querySource: "subagent" };
  if (kind.includes("rate-limited")) {
    telemetry(CHILD_SESSION, "model.request.status", { ...request, requestId: "req_sub_0", status: "model_request_failed", attempt: 1, maxAttempts: 11, durationMs: 795, reason: "rate_limited", statusCode: 429, retryable: true });
    telemetry(CHILD_SESSION, "model.request.status", { ...request, requestId: "req_sub_0", status: "model_retry_scheduled", attempt: 1, maxAttempts: 11, durationMs: 795, reason: "rate_limited", statusCode: 429, delayMs: 6600 });
  }
  // Like the real agent: one notification per streamed chunk (it sends tens of thousands per hour).
  for (const [index, channel] of ["thought", "thought", "text"].entries()) {
    telemetry(CHILD_SESSION, "stream.chunk", { requestId: "req_sub_1", channel, chunkLength: 24, firstChunk: index === 0, assistantMessageId: "msg_sub_1" });
  }
  telemetry(CHILD_SESSION, "usage.delta", { requestId: "req_sub_1", inputTokens: 30, outputTokens: 5, totalTokens: 35, reasoningTokens: 0, cacheReadTokens: 20, cacheWriteTokens: 0 });
  telemetry(CHILD_SESSION, "usage.delta", { requestId: "req_sub_2", inputTokens: 40, outputTokens: 7, totalTokens: 47, reasoningTokens: 0, cacheReadTokens: 30, cacheWriteTokens: 0 });
}

/**
 * The subagent does its work while the job is running, and its tool calls are announced on the
 * session's stream like the real agent does (measured on ZCode 0.18.4): three `tool.updated`
 * events under a `tool_subagent_<agent>_<call>` id, with the input and the agent's type only on
 * the first, and no `model.streaming` event before them. Nothing of it is in `session/messages`.
 */
function subagentToolCall(sessionId) {
  const call = {
    toolCallId: "tool_subagent_agent_1_call_sub",
    toolName: "Read",
    agentId: "agent_1",
    agentType: "fake-worker",
    background: true,
    childSessionId: CHILD_SESSION,
    childToolCallId: "call_sub",
    parentToolCallId: "call_job",
  };
  const startedAt = Date.now() - 2;
  event(sessionId, FOLLOW_UP.turnId, "tool.updated", { ...call, kind: "scheduled", input: { file_path: "/workspace/package.json" } });
  event(sessionId, FOLLOW_UP.turnId, "tool.updated", { ...call, kind: "started", startedAt });
  event(sessionId, FOLLOW_UP.turnId, "tool.updated", {
    ...call,
    kind: "result",
    duration: 2,
    result: { success: true, content: '{"version": "0.1.0"}', perf: { totalMs: 2 } },
  });
}

/**
 * A call that fails before it produces a result, the way the real agent reports one (measured on
 * ZCode 0.18.4: an `Agent` call whose subagent could not start). The call is announced, starts
 * and ends with kind "error", where the error is an object; the turn itself still ends in
 * success. `session/messages` then keeps the message as a string in `state.error`, with no output.
 */
let failedCall = null;
function failingToolCall({ sessionId, envelope, userMessageId }) {
  const callId = "call_fail";
  const startedAt = Date.now() - 3;
  const message = "Cannot start subagent: Account connection unavailable [reason=account-connection-unavailable]";
  const input = { subagent_type: "fake-worker", prompt: "read a file" };
  failedCall = { userMessageId, callId, input, startedAt, message };
  envelope("model.streaming", { kind: "tool_call", toolCallId: callId, toolName: "Agent", input });
  event(sessionId, "turn_1", "tool.updated", { toolCallId: callId, toolName: "Agent", kind: "scheduled", inputOmitted: true, inputRef: "model_stream" });
  event(sessionId, "turn_1", "tool.updated", { toolCallId: callId, toolName: "Agent", kind: "started", startedAt });
  event(sessionId, "turn_1", "tool.updated", {
    toolCallId: callId,
    kind: "error",
    error: { type: "configuration_error", message, code: "CONFIGURATION_ERROR", detail: "reason=account-connection-unavailable", stack: `Error: ${message}` },
  });
  event(sessionId, "turn_1", "tool.updated", { kind: "batch", toolCallIds: [callId], successCount: 0, errorCount: 1 });
}

// Longer than the 4000 characters `run` cuts tool outputs at, so a test can tell `show` apart.
const LONG_OUTPUT_CHARS = 6000;
let longCall = null;
function longOutputToolCall({ sessionId, envelope, userMessageId }) {
  const callId = "call_long";
  const startedAt = Date.now() - 3;
  const input = { command: "cat big.txt" };
  const output = "0123456789".repeat(LONG_OUTPUT_CHARS / 10);
  longCall = { userMessageId, callId, input, startedAt, output };
  envelope("model.streaming", { kind: "tool_call", toolCallId: callId, toolName: "Bash", input });
  event(sessionId, "turn_1", "tool.updated", { toolCallId: callId, toolName: "Bash", kind: "scheduled", inputOmitted: true, inputRef: "model_stream" });
  event(sessionId, "turn_1", "tool.updated", { toolCallId: callId, toolName: "Bash", kind: "started", startedAt });
  event(sessionId, "turn_1", "tool.updated", { toolCallId: callId, kind: "completed", startedAt, completedAt: startedAt + 3 });
  event(sessionId, "turn_1", "tool.updated", { kind: "batch", toolCallIds: [callId], successCount: 1, errorCount: 0 });
}

/**
 * What the real agent reports about hooks of the workspace, once the prompt is accepted
 * (measured on ZCode 4.2.0): one `session/event` of type `session.updated` per hook run. A
 * project hook nobody has trusted is reported as blocked, with the reason code and no running
 * time. "blocked" is also what a hook says that did run and stopped the tool call, and a
 * plugin's hook that ran says "success"; neither is a hook that was left out.
 */
function reportProjectHooks(sessionId) {
  const config = join(process.cwd(), ".zcode", "config.json");
  const descriptor = (sourceKind, sourcePath, commandDisplay) => ({
    clientVisible: true,
    commandDisplay,
    executionMode: "foreground",
    executionType: "command",
    sourceKind,
    sourcePath,
    timeoutMs: 60000,
  });
  const untrusted = (hookEventName, matcher) => ({
    descriptor: descriptor("project", config, "/bin/sh -c 'echo ran'"),
    hookEventName,
    hookIndex: 0,
    hookCount: 1,
    hookInvocationId: "hooks_1",
    hookRunId: `run_${hookEventName}`,
    hookSource: `project.workspace-hook-0-${hookEventName}-0-0`,
    matcher,
    startedAt: Date.now(),
    durationMs: 0,
    errorCode: "workspace_hooks_pending_trust",
    outcome: "blocked",
    blockReason: "workspace_hooks_pending_trust",
  });
  const reported = (payload) => event(sessionId, "turn_1", "session.updated", payload);
  reported(untrusted("SessionStart", "startup"));
  // Reported once per tool call: three calls were about to run.
  for (let call = 1; call <= 3; call += 1) reported(untrusted("PreToolUse", "Bash"));
  reported({
    descriptor: descriptor("plugin", "/plugins/example/hooks/hooks.json", "python3 env_check.py"),
    hookEventName: "SessionStart",
    hookIndex: 1,
    hookCount: 2,
    hookRunId: "run_plugin",
    hookSource: "plugin.example",
    startedAt: Date.now(),
    durationMs: 12,
    outcome: "success",
  });
  reported({
    descriptor: descriptor("project", config, "node guard.mjs"),
    hookEventName: "PreToolUse",
    hookIndex: 1,
    hookCount: 2,
    hookRunId: "run_guard",
    hookSource: "project.workspace-hook-0-PreToolUse-1-0",
    matcher: "Write",
    startedAt: Date.now(),
    durationMs: 3,
    outcome: "blocked",
    blockReason: "No writes in this project.",
  });
}

/** The agent starts a turn of its own to report the job, and ends it unless held. */
async function startFollowUp(kind, sessionId) {
  activeTurnId = FOLLOW_UP.turnId;
  event(sessionId, FOLLOW_UP.turnId, "turn.started", { turnNumber: 1, input: "<task-notification>…", messageId: FOLLOW_UP.messageId, inputId: FOLLOW_UP.inputId });
  if (kind.includes("hold the follow-up")) {
    openTurn = kind;
    return;
  }
  if (kind.includes("and crash")) {
    persist(); // exit() skips the persist() after the handler
    process.exit(3);
  }
  activeTurnId = null;
  // "…that is out of quota": the reporting turn makes a request of its own, on whatever the host
  // hands over by then.
  if (kind.includes("out of quota") && (await askCredential(sessionId, "hdr_follow_up")).refused) {
    event(sessionId, FOLLOW_UP.turnId, "turn.failed", { inputId: FOLLOW_UP.inputId, error: QUOTA_FAILURE });
    return;
  }
  if (kind.includes("that fails")) {
    event(sessionId, FOLLOW_UP.turnId, "turn.failed", { inputId: FOLLOW_UP.inputId, response: "", error: { message: "background failure" } });
    return;
  }
  event(sessionId, FOLLOW_UP.turnId, "turn.completed", {
    inputId: FOLLOW_UP.inputId,
    response: "background answer",
    resultType: "success",
    duration: 11,
    usage: { totalTokens: 7, modelRequestCount: 2 },
  });
}

const methods = {
  "runtime/capabilities": async () => ({}),
  "session/echo": async (params) => ({ echo: params }),
  "session/create": async (params) => {
    const sessionId = params.sessionId ?? "sess_fake";
    const preferences = await reverse("session/requestRuntimePreferences", { sessionId, scope: "runtime-materialization" });
    memory.runtimePreferences.push(preferences);
    memory.modes.set(sessionId, process.env.FAKE_AGENT_PERMISSION_MODE ?? params.mode ?? "build");
    memory.creates.push({ method: "session/create", mode: params.mode, mcpServers: params.mcpServers ?? null, model: params.model ?? null, thoughtLevel: params.thoughtLevel ?? null });
    const plan = isPlan(sessionId);
    return {
      session: { sessionId, mode: "build", title: params.title ?? null },
      // Like the real agent: nothing in the snapshot says "plan"; a plan session reads "build".
      settings: { permission: { mode: process.env.FAKE_AGENT_PERMISSION_MODE ?? (plan ? "build" : (params.mode ?? "build")) }, mode: { current: "build" }, model: modelSettings(sessionId, "all") },
      messages: [],
    };
  },
  "session/resume": async (params) => {
    if (params.sessionId !== "sess_known") throw new Error("unknown session");
    memory.creates.push({ method: "session/resume", mode: params.mode, mcpServers: params.mcpServers ?? null });
    memory.modes.set(params.sessionId, "build"); // like the real agent: plan is not restored
    return {
      session: { sessionId: params.sessionId, mode: "build", title: "resumed" },
      settings: { permission: { mode: "yolo" }, mode: { current: "build" }, model: modelSettings(params.sessionId, "all") },
      messages: [],
    };
  },
  "session/setMode": async (params) => {
    memory.creates.push({ method: "session/setMode", mode: params.mode });
    memory.modes.set(params.sessionId, params.mode ?? "build");
    return {
      session: { sessionId: params.sessionId, mode: "build", title: "resumed" },
      settings: { permission: { mode: params.mode === "plan" ? "build" : (params.mode ?? "build") }, mode: { current: "build" }, model: modelSettings(params.sessionId) },
      messages: [],
    };
  },
  "session/setModel": async (params) => {
    memory.modelCalls.push({ method: "session/setModel", ...params });
    const entry = availableModels().find((candidate) => candidate.ref.providerId === params.model.providerId && candidate.ref.modelId === params.model.modelId);
    // Like the real agent (measured on ZCode 0.18.4): a model it does not list, or a level the
    // model does not have, is refused, each with its own wording.
    if (!entry) throw new Error(`Provider Registry 中不存在 Model: ${params.model.providerId}/${params.model.modelId}`);
    if (!entry.reasoning.levels.some((level) => level.value === params.model.options?.reasoningLevel)) {
      throw new Error(`Reasoning effort "${params.model.options?.reasoningLevel}" is not supported by ${params.model.providerId}/${params.model.modelId}`);
    }
    selections.set(params.sessionId, { ...params.model });
    return snapshotOf(params.sessionId);
  },
  "session/setThoughtLevel": async (params) => {
    memory.modelCalls.push({ method: "session/setThoughtLevel", ...params });
    const current = selectionOf(params.sessionId);
    const entry = availableModels().find((candidate) => candidate.ref.providerId === current.providerId && candidate.ref.modelId === current.modelId);
    if (!entry?.reasoning.levels.some((level) => level.value === params.thoughtLevel)) throw new Error(`Unsupported reasoning effort: ${params.thoughtLevel}`);
    selections.set(params.sessionId, { ...current, options: { reasoningLevel: params.thoughtLevel } });
    return snapshotOf(params.sessionId);
  },
  "session/read": async (params) => {
    if (readDelayMs) {
      persist(); // "session/read" is in memory.order already: a test can act while the answer is held back
      await sleep(readDelayMs);
    }
    return {
      ...snapshotOf(params.sessionId),
      projection: {
        sessionId: params.sessionId,
        status: activeTurnId ? "running" : "idle",
        currentTurnId: activeTurnId ?? undefined,
        turnCount: 1,
        backgroundJobs: job ? [job] : [],
      },
    };
  },
  "provider/updateAccountConfig": async (params) => {
    memory.accountConfigs.push(params);
    const applies = accountStateApplies(params);
    // FAKE_AGENT_IGNORE_ACCOUNT stands in for a ZCode that acknowledges the state and does not apply it.
    if (applies && process.env.FAKE_AGENT_IGNORE_ACCOUNT !== "1") accountEnabled = true;
    return { receivedRevision: params.revision, providerCount: Object.keys(params.providers ?? {}).length, status: "received" };
  },
  "session/subscribe": async (params) => ({ sessionId: params.sessionId, eventSeq: 0, events: [] }),
  "session/send": async (params, id) => {
    const { sessionId, inputId, content } = params;
    memory.prompts.push(content);
    if (content.startsWith("interactive fixture ")) {
      const variant = content.slice("interactive fixture ".length);
      activeTurnId = "turn_1";
      reply(id, { sessionId, accepted: true });
      event(sessionId, "turn_1", "turn.started", { inputId, messageId: `user_${inputId}` });
      const finish = (response) => {
        activeTurnId = null;
        event(sessionId, "turn_1", "turn.completed", { inputId, response, resultType: "success", durationMs: 1, usage: { modelRequestCount: 1 } });
        persist();
      };
      const q = {
        requestId: `ask_${inputId}`, sessionId, toolName: "AskUserQuestion", prompt: "Choose two fictitious options",
        questions: [{ question: "Which color?", header: "Color", options: [{ value: "fake-choice-red-239", label: "Red" }, { value: "blue-choice-450", label: "Blue" }] },
          { question: "Which title?", header: "Title", options: [{ value: "alpha-choice-781", label: "Alpha" }, { value: "beta-choice-992", label: "Beta" }] }],
      };
      if (["approval", "approval-deny", "approval-expire"].includes(variant)) {
        const perm = { requestId: `perm_${inputId}`, sessionId, toolName: "Bash", riskLevel: "high", reason: "Example approval", input: { command: "fake-readonly-check" }, options: [] };
        const responses = await Promise.all([reverse("interaction/requestPermission", perm), reverse("interaction/requestPermission", perm)]);
        const approved = responses.every((answer) => answer.decision === "allow");
        memory.permissionAnswers.push(...responses);
        finish(approved ? "APPROVAL_PROOF_89" : "DENIAL_PROOF_74");
        return;
      }
      if (variant === "plan-mcp") {
        const plan = await reverse("interaction/requestUserInput", { ...q, toolName: "ExitPlanMode", schema: { interaction: "plan_approval" } });
        const mcp = await reverse("interaction/requestUserInput", { ...q, requestId: q.requestId + "_mcp", schema: { interaction: "mcp_elicitation" } });
        const perm = await reverse("interaction/requestPermission", { requestId: "plan_mcp_permission", sessionId, toolName: "mcp__fake__write", reason: "Plan mode requires approval", input: { text: "fictitious" } });
        finish(plan.content?.answer && mcp.action === "decline" && perm.decision === "deny" ? "PLAN_SAFE_PROOF_37" : "WRONG_PLAN");
        return;
      }
      if (variant === "v0184-native") {
        // Installed 0.18.4 broker mapAskUserQuestion adds value: label and
        // includes a toolName discriminant, raw input and exact origin turn.
        const raw = { questions: [{
          question: "Which fictitious title should we choose?", header: "Title", multiSelect: false,
          options: [{ label: "Cedar", description: "Choose Cedar." }, { label: "Birch", description: "Choose Birch." }],
        }] };
        const actual = { requestId: `native_${inputId}`, sessionId, turnId: "turn_1",
          toolCallId: `call_${inputId}`, toolName: "AskUserQuestion", prompt: "Pick a fictitious title",
          schema: { toolName: "AskUserQuestion" }, input: raw,
          questions: raw.questions.map((q) => ({ ...q, options: q.options.map((o) => ({ ...o, value: o.label })) })),
        };
        const replies = await Promise.all([reverse("interaction/requestUserInput", actual), reverse("interaction/requestUserInput", actual)]);
        // The server resolves by original question text, normalizes the
        // selected string, then inserts it into the model's tool input.
        const values = replies.map((answer) => answer.action === "accept" ? answer.content?.answers?.[raw.questions[0].question]?.trim() : null);
        finish(values.every((v) => v === "Birch") ? "NATIVE_V0184_PROOF_907D" : "NATIVE_V0184_UNANSWERED");
        return;
      }
      if (variant === "schema-word") {
        const answer = await reverse("interaction/requestUserInput", { ...q, questions: [{ question: "Choose a schema word", options: [{ value: "response", label: "Response" }] }] });
        const okay = answer.content?.answers?.["Choose a schema word"] === "response";
        event(sessionId, "turn_1", "tool.updated", { kind: "scheduled", toolCallId: "call_schema", toolName: "Read", input: { status: "response", response: "response" } });
        event(sessionId, "turn_1", "tool.updated", { kind: "result", toolCallId: "call_schema", result: { content: "response", success: true } });
        finish(okay ? "SCHEMA_PROOF_389" : "WRONG_SCHEMA");
        return;
      }
      if (variant === "followup") {
        finish("own turn finished");
        activeTurnId = "turn_follow";
        event(sessionId, "turn_follow", "turn.started", { inputId: "background_input", messageId: "background_message" });
        const answer = await reverse("interaction/requestUserInput", q);
        activeTurnId = null;
        event(sessionId, "turn_follow", "turn.completed", { inputId: "background_input", response: answer.action === "cancel" ? "FOLLOWUP_REFUSED" : "WRONG_SCOPE", resultType: "success" });
        persist();
        return;
      }
      if (variant === "ended") {
        void reverse("interaction/requestUserInput", q);
        await sleep(80);
        finish("QUESTION_ENDED_PROOF");
        return;
      }
      if (variant === "secret") {
        const answer = await reverse("interaction/requestUserInput", { ...q, questions: [{ ...q.questions[0], isSecret: true, question: "password: synthetic-secret-123" }] });
        finish(answer.action === "cancel" ? "SECRET_REFUSED" : "WRONG_SECRET");
        return;
      }
      if (variant === "crash") {
        void reverse("interaction/requestUserInput", q);
        await sleep(250);
        process.exit(3);
      }
      const a = reverse("interaction/requestUserInput", q);
      const b = reverse("interaction/requestUserInput", q);
      const c = reverse("interaction/requestUserInput", q);
      const changed = variant === "mutated" ? reverse("interaction/requestUserInput", { ...q, prompt: "Different content" }) : null;
      const foreign = variant === "mutated" ? reverse("interaction/requestUserInput", { ...q, sessionId: "foreign" }) : null;
      const replies = await Promise.all([a,b,c]);
      if (variant === "mutated" && ((await changed).action !== "cancel" || (await foreign).action !== "cancel")) { finish("WRONG_SCOPE"); return; }
      const okay = replies.every((answer) => answer.action === "accept" && answer.content?.answers?.["Which color?"] === "fake-choice-red-239" && answer.content?.answers?.["Which title?"] === "beta-choice-992");
      const empty = replies.every((answer) => answer.action === "accept" && !Object.keys(answer.content?.answers ?? {}).length);
      const cancel = replies.every((answer) => answer.action === "cancel");
      if (variant === "quota-account" && okay) {
        const actualCredential = await askCredential(sessionId, `hdr_${inputId}`);
        if (!actualCredential.refused) { finish("UNEXPECTED_CREDENTIAL_SUCCESS"); return; }
      }
      if (["quota", "quota-account"].includes(variant) && okay) {
        quotaRefusalInTelemetry(sessionId, `req_${inputId}`);
        activeTurnId = null;
        event(sessionId, "turn_1", "turn.failed", { inputId, error: QUOTA_FAILURE });
        persist();
        return;
      }
      if (okay) {
        // Deliberate split echo: no private input can appear in bridge logs/wire.
        event(sessionId, "turn_1", "model.streaming", { kind: "text_delta", delta: "fake-choice-" });
        event(sessionId, "turn_1", "model.streaming", { kind: "text_delta", delta: "red-239" });
        process.stderr.write("fake-choice-red-239\n");
      }
      finish(okay ? "INTERACTION_PROOF_731" : cancel ? "CANCEL_PROOF_917" : empty ? "UNATTENDED_PROOF_42" : "WRONG_ANSWER");
      return;
    }
    if (content === "permission-config probe") {
      // Only asks the host; this fixture never executes the command.
      const commands = [
        { command: "/usr/bin/true", description: "Run the approved check" },
        { command: "/usr/bin/true; /usr/bin/false" },
        { command: "/usr/bin/true && /usr/bin/false" },
        { command: "/usr/bin/true\n/usr/bin/false" },
        { command: "/usr/bin/true", cwd: "/other" },
      ];
      for (const [index, input] of commands.entries()) {
        memory.permissionAnswers.push(await reverse("interaction/requestPermission", {
          requestId: `perm_${inputId}_${index}`,
          sessionId, toolName: "Bash", riskLevel: "high", input, options: [],
        }));
      }
    }
    if (content === "run a dangerous command") {
      // Like the real agent in guarded mode for `rm -rf`: it asks before the call runs, and the
      // turn still ends as success when the answer is no (measured on ZCode 0.18.4).
      memory.permissionAnswers.push(
        await reverse("interaction/requestPermission", {
          requestId: `perm_${inputId}`,
          toolCallId: `call_${inputId}`,
          sessionId,
          toolName: "Bash",
          riskLevel: "high",
          reason: "Dangerous command requires your approval for this execution",
          input: { command: "rm -rf build" },
          options: [],
        }),
      );
    }
    if (isPlan(sessionId)) {
      memory.permissionAnswers.push(
        await reverse("interaction/requestPermission", {
          requestId: `perm_${inputId}`,
          toolCallId: `call_${inputId}`,
          sessionId,
          toolName: "mcp__ws__write",
          riskLevel: "medium",
          reason: "Plan mode requires approval for MCP tools that are not read-only",
          input: { text: "x" },
          options: [],
        }),
      );
    }
    const envelope = (type, payload) => event(sessionId, "turn_1", type, payload);
    activeTurnId = "turn_1";
    if (asksForCredential(content)) {
      // Like the real agent (measured on ZCode 0.18.4): the prompt is accepted and its turn
      // announced before the agent asks its host for the credential of its first model request.
      reply(id, { sessionId, accepted: true });
      envelope("turn.started", { inputId, messageId: `user_${inputId}` });
      if (content === "use an account model" && process.env.FAKE_AGENT_TOOL_BEFORE === "1") {
        // Like a turn that had already done some work when its model request was refused. The turn
        // that is sent again to continue the work does not do it a second time.
        for (const [kind, extra] of [
          ["scheduled", { input: { file_path: "/tmp/notes.txt" } }],
          ["started", {}],
          ["result", { result: { content: "notes", success: true, perf: { totalMs: 1 } } }],
        ]) {
          event(sessionId, "turn_1", "tool.updated", { kind, toolCallId: "call_before", toolName: "Read", ...extra });
        }
      }
      // One process can serve several turns of a run (the bridge sends the prompt again after a
      // quota failure): whether this one is refused is decided per turn.
      if ((await askCredential(sessionId, `hdr_${inputId}`)).refused) {
        quotaRefusalInTelemetry(sessionId, `req_${inputId}`);
        envelope("turn.failed", { inputId, error: QUOTA_FAILURE });
      } else {
        envelope("turn.completed", { inputId, response: "fake answer", resultType: "success", durationMs: 7, usage: { totalTokens: 5 } });
      }
      return undefined; // the prompt was answered at once, as the real agent answers it
    }
    envelope("turn.started", { inputId, messageId: `user_${inputId}` });
    if (content === "a rate-limited turn") {
      // The session's own request, refused once and retried: reported like a subagent's, under
      // the session's own id and with querySource "main_turn".
      const request = { requestId: `req_${inputId}`, providerId: ACCOUNT_PROVIDER, modelId: "GLM-5.4", querySource: "main_turn" };
      telemetry(sessionId, "model.request.status", { ...request, status: "model_request_failed", attempt: 2, maxAttempts: 11, durationMs: 1349, reason: "rate_limited", statusCode: 429, retryable: true });
      telemetry(sessionId, "model.request.status", { ...request, status: "model_retry_scheduled", attempt: 2, maxAttempts: 11, durationMs: 1349, reason: "rate_limited", statusCode: 429, delayMs: 2900 });
    }
    if (content === "fail a tool call") {
      failingToolCall({ sessionId, envelope, userMessageId: `user_${inputId}` });
    }
    if (content === "print a long tool output") {
      longOutputToolCall({ sessionId, envelope, userMessageId: `user_${inputId}` });
    }
    if (content === "skip a project hook") {
      reportProjectHooks(sessionId);
    }
    if (content === "crash mid-turn") {
      reply(id, { sessionId, accepted: true });
      await sleep(20); // the host must have accepted the turn before the agent goes away
      persist(); // exit() skips the persist() after the handler
      process.exit(3);
    }
    if (content === "hold the turn" || content === "crash on stop") {
      openTurn = content;
      return { sessionId, accepted: true };
    }
    if (content.startsWith("launch a background job") && content.includes("finishes early")) {
      // The job is done while the prompt's turn is still running, and the report goes out in a
      // turn that starts the moment that turn is over — sometimes before session/read answers,
      // sometimes after the snapshot already shows it (measured on the real agent: 8 ms).
      scheduleBackground(content, sessionId);
      setTimeout(() => {
        activeTurnId = null;
        envelope("turn.completed", { inputId, response: "launched in the background", resultType: "success", duration: 7, usage: { totalTokens: 5, modelRequestCount: 1 } });
        if (content.includes("with a late announcement")) activeTurnId = FOLLOW_UP.turnId;
        const reportDelay = content.includes("with a late announcement") ? 80 : content.includes("a late report") ? 120 : 20;
        setTimeout(() => startFollowUp(content, sessionId), reportDelay);
      }, 400);
      return { sessionId, accepted: true };
    }
    if (content.startsWith("launch a background job")) {
      // The turn ends with the job still running; the answer comes in a turn the agent starts itself.
      activeTurnId = null;
      envelope("turn.completed", { inputId, response: "launched in the background", resultType: "success", duration: 7, usage: { totalTokens: 5, modelRequestCount: 1 } });
      scheduleBackground(content, sessionId);
      return { sessionId, accepted: true };
    }
    const failing = content === "fail with slow messages";
    if (failing || content === "finish with slow messages") {
      slowMessages = true;
      send(
        envelope(failing ? "turn.failed" : "turn.completed", {
          inputId,
          ...(failing
            ? { response: "", error: { message: "fake failure" } }
            : { response: "fake answer", resultType: "success", duration: 7, usage: { totalTokens: 5 } }),
        }),
      );
      return { sessionId, accepted: true };
    }
    envelope("turn.completed", { inputId, response: "fake answer", resultType: "success", duration: 7, usage: { totalTokens: 5 } });
    return { sessionId, accepted: true };
  },
  "session/stop": async (params) => {
    if (openTurn === "crash on stop" || (openTurn?.includes("hold the follow-up") && onStop === "exit")) {
      await sleep(20);
      persist(); // exit() skips the persist() after the handler
      process.exit(3);
    }
    const followUp = openTurn?.includes("hold the follow-up");
    openTurn = null;
    activeTurnId = null;
    send({
      method: "session/event",
      params: {
        type: "turn.completed",
        seq: 2,
        sessionId: params.sessionId,
        turnId: followUp ? FOLLOW_UP.turnId : "turn_1",
        payload: { resultType: "cancelled", response: "", ...(followUp ? { inputId: FOLLOW_UP.inputId } : {}) },
      },
    });
    return { accepted: true };
  },
  "session/messages": async () => {
    if (slowMessages) {
      persist(); // "session/messages" is in memory.order already: a test can see the read is out
      await sleep(400);
    }
    const call = failedCall ?? longCall;
    if (!call) return { messages: [] };
    return {
      messages: [
        { info: { role: "user", messageId: call.userMessageId, semantics: { origin: "real_user" } }, parts: [{ type: "text", text: failedCall ? "fail a tool call" : "print a long tool output" }] },
        {
          info: { role: "assistant", parentMessageId: call.userMessageId },
          parts: [
            {
              type: "tool",
              callId: call.callId,
              tool: failedCall ? "Agent" : "Bash",
              state: {
                input: call.input,
                status: failedCall ? "error" : "completed",
                ...(failedCall ? { error: failedCall.message } : { output: longCall.output }),
                startedAt: call.startedAt,
                completedAt: call.startedAt + 3,
                metadata: {},
              },
            },
          ],
        },
      ],
    };
  },
  "session/last": async () => ({
    permissionAnswers: memory.permissionAnswers,
    trustCalls: memory.trustCalls,
    mcpLists: memory.mcpLists,
    creates: memory.creates,
    order: memory.order,
    trusted: [...memory.trusted],
    accountConfigs: memory.accountConfigs,
    headerAnswers: memory.headerAnswers,
    modelCalls: memory.modelCalls,
    prompts: memory.prompts,
  }),
  "mcp/list": async (params) => {
    memory.mcpLists.push(params);
    const statuses = {};
    // No list from the host → report what the workspace config declares, like the real agent.
    let declared = params.mcpServers;
    if (!declared) {
      let config = {};
      try {
        config = JSON.parse(readFileSync(`${params.workspace.workspacePath}/.zcode/config.json`, "utf8"));
      } catch {
        config = {};
      }
      declared = Object.entries(config.mcp?.servers ?? {}).map(([name, entry]) => ({ name, scope: "workspace", ...entry }));
    }
    for (const server of declared) {
      if (server.scope !== "workspace") continue;
      const transport = server.command ? "stdio" : server.type;
      statuses[server.name] = {
        status: memory.trusted.has(server.name) ? "disconnected" : "untrusted",
        transport,
        toolCount: 0,
        updatedAt: new Date().toISOString(),
        workspaceTrust: {
          declarationDigest: digestOf(server.name),
          sourcePaths: [`${params.workspace.workspacePath}/.zcode/config.json`],
          display: `{"command": "${server.command ?? server.url}"}`,
          trusted: memory.trusted.has(server.name),
          configuredEnabled: true,
          transport,
        },
      };
    }
    return { statuses };
  },
  "workspace/mcp/trust": async (params) => {
    memory.trustCalls.push(params);
    if (params.serverName === "flaky") return { accepted: false, reasonCode: "workspace_mcp_trust_unavailable" };
    if (params.trusted) memory.trusted.add(params.serverName);
    else memory.trusted.delete(params.serverName);
    return { accepted: true };
  },
  "session/permission": async (params) => ({ answer: await reverse("interaction/requestPermission", { requestId: "perm_1", sessionId: "sess_fake", toolName: "Write", riskLevel: "medium", reason: "side effects", input: { file_path: "/tmp/x" }, options: [] }) }),
  "session/reannounce": async () => {
    const answers = await Promise.all([1, 2, 3].map(() => reverse("interaction/requestPermission", { requestId: "perm_same", sessionId: "sess_fake", toolName: "Bash", riskLevel: "high", input: { command: "rm -rf x" } })));
    return { answers };
  },
  "session/userinput": async (params) => ({ answer: await reverse("interaction/requestUserInput", { requestId: "ask_1", sessionId: "sess_fake", toolName: params.toolName ?? "AskUserQuestion", prompt: "Which color?", questions: [{ question: "Which color?", header: "Color", options: [{ value: "red", label: "red" }] }], schema: params.plan ? { interaction: "plan_approval", toolName: "ExitPlanMode" } : undefined }) }),
  "session/unhandled": async () => {
    try {
      await reverse("interaction/requestSomethingElse", {});
      return { error: null };
    } catch (caught) {
      return { error: { code: caught.code, message: caught.message } };
    }
  },
  "session/split": async (_params, id) => {
    const payload = "x".repeat(300_000);
    const frame = `${JSON.stringify({ id, result: { payload } })}\n`;
    // Write in 7-byte slices with a delay: the client must reassemble the frame.
    for (let index = 0; index < frame.length; index += 7) {
      process.stdout.write(frame.slice(index, index + 7));
      if (index % 700 === 0) await sleep(1);
    }
    return undefined; // already answered
  },
  "session/hang": async () => new Promise(() => {}),
  "session/crash": async () => {
    process.stderr.write("fatal: simulated agent crash\n");
    process.exit(3);
  },
  "session/garbage": async () => {
    process.stdout.write("this is not json\n");
    return { ok: true };
  },
};

createInterface({ input: process.stdin }).on("line", async (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  // A response to one of our reverse requests.
  if ((message.result !== undefined || message.error !== undefined) && pendingReverse.has(message.id)) {
    const { resolve, reject } = pendingReverse.get(message.id);
    pendingReverse.delete(message.id);
    if (message.error) reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
    else resolve(message.result);
    return;
  }
  if (message.id === undefined) {
    // notification from the host → echo it back
    send({ method: "echo", params: { method: message.method, params: message.params } });
    return;
  }
  const handler = methods[message.method];
  if (!handler) {
    fail(message.id, -32601, `fake agent: method not found: ${message.method}`);
    return;
  }
  memory.order.push(message.method);
  try {
    const result = await handler(message.params ?? {}, message.id);
    persist();
    if (result !== undefined) reply(message.id, result);
  } catch (error) {
    persist();
    fail(message.id, -32000, error.message);
  }
});

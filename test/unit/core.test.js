import { test } from "node:test";
import assert from "node:assert/strict";
import { parseArgs, parseTaskArgs } from "../../src/args.js";
import { classifyOutcome, errorDocument, exitCodeForState, EXIT } from "../../src/result.js";
import { backgroundQuietMs, parseModelSelection, preferredReasoningLevel, shapeTurn, toolTitle, transcriptFromMessages } from "../../src/session.js";
import { withoutCredentials } from "../../src/bridge.js";
import { BridgeError } from "../../src/protocol.js";

test("parseArgs supports --opt value, --opt=value, flags, -- and positionals", () => {
  const parsed = parseArgs(
    ["--cwd=/tmp/a b", "--mode", "plan", "--quiet", "do the thing", "--", "--not-an-option"],
    { valueOptions: { "--cwd": "cwd", "--mode": "mode" }, flagOptions: { "--quiet": "quiet" }, command: "run" },
  );
  assert.deepEqual(parsed.options, { cwd: "/tmp/a b", mode: "plan", quiet: true });
  assert.deepEqual(parsed.positionals, ["do the thing", "--not-an-option"]);
  assert.deepEqual([...parsed.seen], ["--cwd", "--mode", "--quiet"]);
});

test("parseArgs rejects unknown options and value-less options", () => {
  const spec = { valueOptions: { "--cwd": "cwd" }, command: "run" };
  assert.throws(() => parseArgs(["--nope"], spec), { kind: "usage", message: /Unknown option "--nope"/ });
  assert.throws(() => parseArgs(["--cwd"], spec), { kind: "usage", message: /--cwd needs a value/ });
  assert.throws(() => parseArgs(["--cwd", "--mode"], spec), /--cwd needs a value/);
});

test("--debug and --compact are accepted on every command", () => {
  const parsed = parseArgs(["--debug", "--compact"], { command: "doctor" });
  assert.deepEqual(parsed.options, { debug: true, compact: true });
});

test("parseTaskArgs derives the request fields", () => {
  const parsed = parseTaskArgs(["fix", "the", "test", "--mode=build", "--timeout", "90", "--no-user-mcp", "--session", "sess_1"]);
  assert.equal(parsed.text, "fix the test");
  assert.equal(parsed.mode, "build");
  assert.equal(parsed.modeExplicit, true);
  assert.equal(parsed.timeoutMs, 90_000);
  assert.equal(parsed.includeUserMcp, false);
  assert.equal(parsed.includeWorkspaceMcp, undefined);
  assert.equal(parsed.sessionId, "sess_1");
  const defaults = parseTaskArgs([]);
  assert.equal(defaults.modeExplicit, false, "without --mode the default is applied later");
  assert.equal(defaults.timeoutMs, undefined);
  assert.equal(defaults.trustWorkspaceMcp, false, "workspace MCP servers are never trusted implicitly");
  assert.equal(parseTaskArgs(["x", "--trust-workspace-mcp"]).trustWorkspaceMcp, true);
});

test("parseTaskArgs rejects bad timeouts and mixed text sources", () => {
  assert.throws(() => parseTaskArgs(["--timeout", "soon"]), { kind: "usage" });
  assert.throws(() => parseTaskArgs(["--timeout", "-1"]), { kind: "usage" });
  assert.throws(() => parseTaskArgs(["some text", "--file", "/tmp/task.md"]), /not both/);
});

test("parseModelSelection accepts the picker format and rejects junk", () => {
  assert.deepEqual(parseModelSelection("bigmodel-api/GLM-5.4$max"), {
    providerId: "bigmodel-api",
    modelId: "GLM-5.4",
    options: { reasoningLevel: "max" },
  });
  assert.deepEqual(parseModelSelection("openai/gpt-x"), { providerId: "openai", modelId: "gpt-x" });
  // Model ids may themselves contain slashes (e.g. "openrouter/anthropic/claude-x").
  assert.deepEqual(parseModelSelection("openrouter/anthropic/claude-x"), { providerId: "openrouter", modelId: "anthropic/claude-x" });
  for (const bad of ["", "GLM-5.4", "openai/", "/model"]) {
    assert.throws(() => parseModelSelection(bad), { kind: "usage" }, bad);
  }
});

test("classifyOutcome maps outcomes to states and exit codes", () => {
  assert.deepEqual(classifyOutcome({ resultType: "success" }), { state: "completed", ok: true, exitCode: 0 });
  assert.equal(classifyOutcome({ resultType: "cancelled" }).state, "stopped");
  assert.equal(classifyOutcome({ resultType: "cancelled", stopReason: "timeout" }).state, "timeout");
  assert.equal(classifyOutcome({ resultType: "cancelled", stopReason: "timeout" }).exitCode, EXIT.timeout);
  assert.equal(classifyOutcome({ resultType: "error_max_turns" }).exitCode, EXIT.taskFailed);
  assert.equal(classifyOutcome({ resultType: "interrupted" }).ok, false);
  assert.equal(exitCodeForState("stopped"), EXIT.stopped);
});

test("errorDocument carries kind, hint and exit code", () => {
  const usage = errorDocument(new BridgeError("bad args", { kind: "usage" }));
  assert.equal(usage.exitCode, EXIT.usage);
  assert.equal(usage.state, "failed");
  assert.match(usage.hint, /--help/);
  const environment = errorDocument(new Error("no zcode"), { kind: "environment" });
  assert.equal(environment.exitCode, EXIT.environment);
  assert.match(environment.hint, /doctor/);
  assert.equal(errorDocument(new Error("x"), { kind: "timeout" }).state, "timeout");
  assert.equal(errorDocument(new Error("x")).exitCode, EXIT.taskFailed);
});

test("toolTitle prefers a path, then a command, then a compact JSON fallback", () => {
  assert.equal(toolTitle(null, { file_path: "/repo/src/a.ts" }, "/repo"), "src/a.ts");
  assert.equal(toolTitle(null, { file_path: "/elsewhere/a.ts" }, "/repo"), "/elsewhere/a.ts");
  assert.equal(toolTitle(null, { command: "git  status\n--short" }), "git status --short");
  assert.equal(toolTitle(null, { q: "x".repeat(300) }).length > 100, true);
  assert.equal(toolTitle("Given title", { command: "ls" }, "/repo"), "Given title");
  assert.equal(toolTitle(null, null, "/repo"), "");
});

function message(role, origin, parts, extra = {}) {
  return { info: { role, semantics: { origin }, messageId: `${role}-id`, ...extra }, parts };
}

test("shapeTurn merges live events with stored messages and keeps output bounded", () => {
  const turn = {
    turnId: "turn_1",
    userMessageId: "user-1",
    text: "partial",
    tools: new Map(),
    fileChangeItems: [{ path: "/repo/a.ts", additions: 3, deletions: 1, toolNames: ["Edit"] }],
    messages: {
      messages: [
        message("user", "real_user", [{ type: "text", text: "do it" }], { messageId: "user-1" }),
        message("user", "agent_runtime", [{ type: "text", text: "<environment>" }]),
        message("assistant", "agent_runtime", [{ type: "tool", callId: "call_1", tool: "Edit", state: { title: "Edit", input: { file_path: "/repo/a.ts" }, output: "ok", status: "completed", startedAt: 10, completedAt: 35 } }], { parentMessageId: "user-1" }),
        // An older turn's tool call must not leak into this result.
        message("assistant", "agent_runtime", [{ type: "tool", callId: "call_old", tool: "Bash", state: { input: { command: "old" }, output: "old", status: "completed" } }], { parentMessageId: "user-0" }),
        message("assistant", "agent_runtime", [{ type: "text", text: "done" }], { parentMessageId: "user-1" }),
      ],
    },
  };
  const result = shapeTurn({
    turn,
    outcome: { type: "turn.completed", turnId: "turn_1", payload: { response: "done", resultType: "success", duration: 1200, usage: { totalTokens: 99, modelRequestCount: 2 } } },
    sessionId: "sess_1",
    inputId: "in-1",
    cwd: "/repo",
    stopReason: null,
  });
  assert.equal(result.ok, true);
  assert.equal(result.response, "done");
  assert.equal(result.toolCalls.length, 1);
  assert.deepEqual(result.toolCalls[0], {
    toolCallId: "call_1",
    tool: "Edit",
    title: "a.ts",
    input: { file_path: "/repo/a.ts" },
    output: "ok",
    status: "completed",
    durationMs: 25,
    agentType: null, // the session's own call
  });
  assert.deepEqual(result.fileChanges, [{ path: "/repo/a.ts", additions: 3, deletions: 1, toolNames: ["Edit"] }]);
  assert.equal(result.usage.totalTokens, 99);
  assert.equal(result.messages, turn.messages, "raw messages travel along for the transcript");

  const huge = shapeTurn({
    turn: { ...turn, tools: new Map(), messages: { messages: [{ info: { role: "assistant", parentMessageId: "user-1" }, parts: [{ type: "tool", callId: "c", tool: "Read", state: { input: {}, output: "y".repeat(9_000), status: "completed" } }] }] } },
    outcome: { type: "turn.completed", payload: { response: "", resultType: "success" } },
    sessionId: "s",
    inputId: "i",
    cwd: "/repo",
    stopReason: null,
    maxOutputChars: 100,
  });
  assert.match(huge.toolCalls[0].output, /truncated/);
  assert.ok(huge.toolCalls[0].output.length < 250);
});

test("shapeTurn reports failures, timeouts and interrupted turns", () => {
  const base = { turn: { tools: new Map() }, sessionId: "s", inputId: "i", cwd: "/repo" };
  const failed = shapeTurn({ ...base, outcome: { type: "turn.failed", payload: { error: { message: "provider exploded", code: 503 }, turnPhase: "model" } }, stopReason: null });
  assert.equal(failed.resultType, "failed");
  assert.equal(failed.ok, false);
  assert.equal(failed.error.message, "provider exploded");
  const stopped = shapeTurn({ ...base, outcome: { type: "turn.completed", payload: { response: "", resultType: "cancelled" } }, stopReason: "timeout" });
  assert.equal(stopped.stopReason, "timeout");
  assert.equal(stopped.ok, false);
  const forced = shapeTurn({ ...base, outcome: { type: "forced", payload: {} }, stopReason: "stopped" });
  assert.equal(forced.resultType, "interrupted");
  assert.match(forced.error.message, /did not end/);
});

test("transcriptFromMessages keeps real prompts, assistant text and tool calls in order", () => {
  const transcript = transcriptFromMessages(
    {
      messages: [
        message("user", "real_user", [{ type: "text", text: "first" }]),
        message("user", "agent_runtime", [{ type: "text", text: "<system-reminder>" }]),
        message("assistant", "agent_runtime", [
          { type: "reasoning", text: "thinking…" },
          { type: "tool", callId: "c1", tool: "Bash", state: { title: "Bash", input: { command: "ls" }, output: "a", status: "completed" } },
        ]),
        message("assistant", "agent_runtime", [{ type: "text", text: "here you go" }]),
      ],
    },
    { cwd: "/repo" },
  );
  assert.deepEqual(
    transcript.map((entry) => entry.role),
    ["user", "assistant", "assistant"],
  );
  assert.equal(transcript[0].text, "first");
  assert.equal(transcript[1].toolCalls[0].title, "ls");
  assert.equal(transcript[2].text, "here you go");
});

test("preferredReasoningLevel: high for GLM-5.4, ZCode's own default for every other model", () => {
  // The shape of settings.model.available on ZCode 0.18.4.
  const available = [
    { ref: { providerId: "bigmodel-api", modelId: "GLM-5.4" }, reasoning: { levels: [{ value: "low" }, { value: "high" }, { value: "max" }], defaultLevel: "max" } },
    { ref: { providerId: "bigmodel-api", modelId: "GLM-5.3-Flash" }, reasoning: { levels: [{ value: "low" }, { value: "high" }] } },
  ];
  const pick = (providerId, modelId) => preferredReasoningLevel({ providerId, modelId }, available);
  assert.equal(pick("bigmodel-api", "GLM-5.4"), "high");
  assert.equal(pick("account:bigmodel-individual-coding-plan", "GLM-5.4"), "high", "it is the model that decides, not the provider");
  assert.equal(pick("bigmodel-api", "GLM-5.3-Flash"), "high", "no defaultLevel: the highest level the model lists");
  assert.equal(pick("bigmodel-api", "GLM-5.3"), null, "not in the list: nothing to go by");
  assert.equal(preferredReasoningLevel({ providerId: "p", modelId: "GLM-5.4" }, undefined), "high");
});

test("backgroundQuietMs: how long a reporting turn may still start after the last sign of background work", () => {
  const T0 = 1_000_000;
  const job = (taskId, status, completedAt) => ({ taskId, status, ...(completedAt === undefined ? {} : { completedAt: new Date(completedAt).toISOString() }) });
  // The latest turn ended at T0; 2 s have passed; the window is 5 s.
  const base = { lastTurnEndedAt: T0, now: T0 + 2_000, quietMs: 5_000 };
  // No job finished later than that turn: the window counts from the turn's end.
  assert.equal(backgroundQuietMs({ ...base, jobs: [] }), 3_000);
  // A job that finished after the turn ended is the later sign: the window counts from then.
  assert.equal(backgroundQuietMs({ ...base, jobs: [job("a", "completed", T0 + 1_000)] }), 4_000);
  // A job that finished before the turn ended was reported in it: the turn's end is the later sign.
  assert.equal(backgroundQuietMs({ ...base, jobs: [job("old", "completed", T0 - 30_000)] }), 3_000);
  // Over is over.
  assert.equal(backgroundQuietMs({ ...base, now: T0 + 9_000, jobs: [job("a", "completed", T0 + 3_000)] }), 0);
  // No timestamp: counts from when the run first saw it ended.
  assert.equal(backgroundQuietMs({ ...base, jobs: [job("b", "completed")] }), 3_000);
  assert.equal(backgroundQuietMs({ ...base, jobs: [job("b", "completed")], unstamped: new Map([["b", T0 + 1_500]]) }), 4_500);
  // A job that is still running is the caller's business; it opens no window by itself.
  assert.equal(backgroundQuietMs({ ...base, jobs: [job("c", "running")] }), 3_000);
  // Several jobs: the latest one.
  assert.equal(backgroundQuietMs({ ...base, jobs: [job("d", "completed", T0 + 500), job("e", "failed", T0 + 1_800)] }), 4_800);
  // A clock ahead of ours gets the whole window, and never more.
  assert.equal(backgroundQuietMs({ ...base, jobs: [job("a", "completed", T0 + 40_000)] }), 5_000);
});

test("shapeTurn sums what every turn of a run reported", () => {
  const turn = { tools: new Map() };
  const first = { type: "turn.completed", turnId: "turn_1", payload: { response: "launched", resultType: "success", duration: 7, usage: { totalTokens: 5, modelRequestCount: 1 } } };
  const second = { type: "turn.completed", turnId: "turn_2", payload: { response: "the answer", resultType: "success", duration: 11, usage: { totalTokens: 7, modelRequestCount: 2, inputTokens: 9 } } };
  const result = shapeTurn({ turn, outcome: second, chain: [first, second], sessionId: "s", inputId: "i", cwd: "/repo", stopReason: null });
  assert.deepEqual([result.response, result.turnId, result.turnCount, result.durationMs], ["the answer", "turn_2", 2, 18]);
  assert.deepEqual(result.usage, { modelRequestCount: 3, inputTokens: 9, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, totalTokens: 12 });
  // One turn: the same numbers as before there was a chain.
  const single = shapeTurn({ turn, outcome: first, sessionId: "s", inputId: "i", cwd: "/repo", stopReason: null });
  assert.deepEqual([single.turnCount, single.durationMs, single.usage.totalTokens], [1, 7, 5]);
});

test("shapeTurn takes tool calls from the follow-up turns of a run, and not from earlier turns", () => {
  const tool = (callId, command) => ({ type: "tool", callId, tool: "Bash", state: { input: { command }, output: "ok", status: "completed" } });
  const turn = {
    tools: new Map(),
    parentMessageIds: new Set(["user-1", "user-9"]),
    messages: {
      messages: [
        message("assistant", "agent_runtime", [tool("c_prompt", "first")], { parentMessageId: "user-1" }),
        message("assistant", "agent_runtime", [tool("c_follow", "then")], { parentMessageId: "user-9" }),
        message("assistant", "agent_runtime", [tool("c_old", "old")], { parentMessageId: "user-0" }),
      ],
    },
  };
  const result = shapeTurn({ turn, outcome: { type: "turn.completed", payload: { response: "x", resultType: "success" } }, sessionId: "s", inputId: "i", cwd: "/repo", stopReason: null });
  assert.deepEqual(result.toolCalls.map((call) => call.input.command), ["first", "then"]);
});

test("withoutCredentials keeps the credential out of a recorded frame and leaves other frames alone", () => {
  const frame = { id: "server-1", result: { headersApplied: true, requestAuth: { apiKey: "secret" } } };
  assert.deepEqual(withoutCredentials(frame), { id: "server-1", result: { headersApplied: true, requestAuth: "<redacted>" } });
  assert.equal(frame.result.requestAuth.apiKey, "secret", "the frame itself is not touched");
  const other = { id: "server-2", result: { decision: "allow" } };
  assert.equal(withoutCredentials(other), other);
  assert.equal(withoutCredentials({ method: "session/event", params: { result: { requestAuth: { apiKey: "x" } } } }).params.result.requestAuth.apiKey, "x", "only an answer carries it");
});

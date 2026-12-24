import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunStore, bridgeHome, createRunId, isProcessAlive, preview } from "../../src/runs.js";
import { createReporter, describeEvent, formatModel, formatTokens } from "../../src/reporter.js";

function storeWithClock(t) {
  const home = mkdtempSync(join(tmpdir(), "zcode-bridge-runs-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let now = new Date("2026-12-08T10:00:00Z").getTime();
  const store = new RunStore({ home, now: () => new Date((now += 1000)) });
  return { home, store, advance: (ms) => (now += ms) };
}

test("createRunId is sortable and unique", () => {
  const id = createRunId(new Date(2026, 11, 8, 23, 5, 9));
  assert.match(id, /^20261208-230509-[0-9a-f]{6}$/);
  assert.notEqual(createRunId(), createRunId());
});

test("bridgeHome honours ZCODE_BRIDGE_HOME", () => {
  assert.equal(bridgeHome({ ZCODE_BRIDGE_HOME: " /custom " }), "/custom");
  assert.match(bridgeHome({}), /\.zcode-bridge$/);
});

test("a run directory holds request, status, events and result", (t) => {
  const { store } = storeWithClock(t);
  const run = store.create({ text: "do the thing", cwd: "/repo", mode: "yolo" });
  assert.equal(store.readStatus(run.runId).state, "starting");
  assert.equal(store.readRequest(run.runId).text, "do the thing");
  assert.equal(store.readRequest(run.runId).runId, run.runId);
  assert.equal(store.readStatus(run.runId).promptPreview, "do the thing");
  assert.equal(store.readResult(run.runId), null);

  const updated = store.updateStatus(run.runId, { state: "running", pid: 4242, sessionId: "sess_1" });
  assert.equal(updated.state, "running");
  assert.equal(updated.cwd, "/repo", "patches merge, they do not replace");
  assert.equal(updated.pid, 4242);
  assert.equal(store.updateStatus("20990101-000000-abcdef", {}), null, "a run that does not exist is no error");

  // An id of another shape is refused before it becomes a path: with "../" in it, the record
  // that was reached lay outside the registry.
  assert.throws(() => store.readStatus("../outside"), /Not a run id/);
  assert.throws(() => store.path("../outside", "result.json"), /Not a run id/);
  assert.equal(store.exists("../outside"), false);

  // Callers find every artifact through `files`; the raw protocol dump only exists with --record-wire.
  assert.deepEqual(Object.keys(run.files), ["dir", "request", "status", "events", "result", "log"]);
  writeFileSync(join(run.files.dir, "wire.ndjson"), "{}\n");
  assert.equal(store.files(run.runId).wire, join(run.files.dir, "wire.ndjson"));

  store.appendEvents(run.runId, [{ t: "1", type: "tool.start", tool: "Write" }]);
  store.appendEvents(run.runId, [{ t: "2", type: "tool.end", tool: "Write" }]);
  assert.equal(store.readEvents(run.runId).length, 2);
  assert.equal(store.readEvents(run.runId, { tail: 1 })[0].type, "tool.end");

  // A half-written last line is not an event yet; the complete lines before it still are.
  appendFileSync(run.files.events, '{"t":"3","type":"text","text":"par');
  assert.equal(store.readEvents(run.runId).length, 2);

  store.appendLog(run.runId, "hello");
  store.appendLog(run.runId, "world\n");
  assert.equal(readFileSync(run.files.log, "utf8"), "hello\nworld\n");

  store.writeResult(run.runId, { state: "completed", ok: true });
  assert.deepEqual(store.readResult(run.runId), { state: "completed", ok: true });
  assert.equal(store.exists(run.runId), true);
  assert.equal(store.exists("missing"), false);
});

test("F6: launcher publishes its pid independently of committed worker state", (t) => {
  const { store } = storeWithClock(t);
  const run = store.create({ text: "fast worker", cwd: "/tmp" });
  store.updateStatus(run.runId, { state: "running", pid: 4242, sessionId: "sess_1" });
  store.writeResult(run.runId, { state: "completed", ok: true });
  store.updateStatus(run.runId, { state: "completed", finishedAt: store.now().toISOString() });
  const finalStatus = readFileSync(run.files.status, "utf8");
  store.recordLaunch(run.runId, 4242);
  assert.equal(readFileSync(run.files.status, "utf8"), finalStatus, "launcher must never write status.json");
  assert.equal(store.readStatus(run.runId).state, "completed");
  assert.equal(store.readStatus(run.runId).sessionId, "sess_1");
  assert.equal(store.readResult(run.runId).ok, true);
});

test("list is newest first and cleanup only removes old, finished runs", (t) => {
  const { store, advance } = storeWithClock(t);
  const older = store.create({ text: "older", cwd: "/a" });
  advance(60_000);
  const newer = store.create({ text: "newer", cwd: "/b" });
  const running = store.create({ text: "still running", cwd: "/c" });
  assert.deepEqual(
    store.list().map((run) => run.runId),
    [running.runId, newer.runId, older.runId],
  );
  assert.equal(store.latest(), running.runId);

  store.updateStatus(older.runId, { state: "completed", finishedAt: store.now().toISOString() });
  store.writeResult(older.runId, { state: "completed", ok: true });
  assert.equal(store.list().find((run) => run.runId === older.runId).hasResult, true);

  assert.equal(store.cleanup({ retentionDays: 14 }), 0, "nothing is old enough yet");
  advance(20 * 86_400_000);
  assert.equal(store.cleanup({ retentionDays: 14 }), 1, "only the finished, expired run goes");
  assert.equal(store.exists(older.runId), false);
  assert.equal(store.exists(newer.runId), true, "unfinished runs are never cleaned up");
  assert.equal(store.exists(running.runId), true);
  assert.equal(store.cleanup({ retentionDays: 0 }), 0, "0 disables cleanup");
});

test("isProcessAlive and preview behave", () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(2147483646), false);
  assert.equal(isProcessAlive(null), false);
  assert.equal(preview("  a   task\nwith   spaces  "), "a task with spaces");
  assert.equal(preview("x".repeat(200)).length, 120);
  assert.equal(preview(undefined), "");
});

test("the reporter coalesces text, persists curated events and formats readable lines", (t) => {
  const { store } = storeWithClock(t);
  const run = store.create({ text: "x", cwd: "/repo" });
  const log = [];
  const progress = [];
  const wire = [];
  const reporter = createReporter({
    appendEvents: (events) => store.appendEvents(run.runId, events),
    log: (line) => log.push(line),
    progress: (line) => progress.push(line),
    appendWire: (line) => wire.push(line),
  });
  reporter.onEvent("session", { sessionId: "sess_1", continued: false, permissionMode: "yolo", model: { providerId: "p", modelId: "m", options: { reasoningLevel: "max" } } });
  reporter.onEvent("turn.started", { turnId: "turn_1" });
  reporter.onEvent("text.delta", { delta: "Hello " });
  reporter.onEvent("text.delta", { delta: "世界" });
  reporter.onEvent("tool.start", { toolCallId: "c1", tool: "Write" });
  reporter.onEvent("tool.end", { toolCallId: "c1", tool: "Write", success: true, durationMs: 12 });
  reporter.onEvent("permission", { toolName: "Bash", riskLevel: "high", decision: "deny", decidedBy: "policy:deny" });
  reporter.onEvent("question", { kind: "plan_approval" });
  reporter.onEvent("warning", { message: "skipped a server" });
  reporter.onEvent("agent.stderr", { line: "ZCode Built-in stale revision=52" });
  reporter.onEvent("wire", { direction: "in", method: "x" });
  reporter.onEvent("v4/telemetry/event", { noisy: true });
  reporter.finish({ state: "completed", durationMs: 12_345, toolCalls: [{}], fileChanges: [{}, {}], usage: { totalTokens: 1234567 } });

  const types = store.readEvents(run.runId).map((event) => event.type);
  assert.deepEqual(types, ["session", "turn.started", "tool.start", "tool.end", "permission", "question", "warning", "text", "done"]);
  assert.equal(store.readEvents(run.runId).find((event) => event.type === "text").text, "Hello 世界", "deltas are merged into one text event");
  assert.equal(store.readEvents(run.runId).at(-1).state, "completed");
  // The dump starts with a note about what it leaves out (the next test), then comes as it was sent.
  assert.deepEqual(wire.length, 2);
  assert.equal(JSON.parse(wire[0]).dir, "note");
  assert.match(wire[1], /"dir":"in"/);

  assert.equal(progress[0], "session sess_1 created · mode yolo · model p/m$max");
  assert.equal(progress[1], "▶ Write");
  assert.equal(progress[2], "✓ Write · ok · 12 ms");
  assert.equal(progress[3], "permission DENIED: Bash (high) — via policy:deny");
  assert.equal(progress[4], "plan review requested → plan returned as the final answer (unattended)");
  assert.equal(progress[5], "warning: skipped a server");
  assert.equal(progress[6], "done in 12.3 s · 1 tool call · 2 files changed · 1,234,567 tokens");
  assert.ok(log.includes("[agent] ZCode Built-in stale revision=52"), "agent stderr goes to the log only");
  assert.equal(describeEvent("turn.started"), null);
  // A later turn is the agent picking up what its background work reported.
  assert.equal(describeEvent("turn.started", { followUp: true }), "↻ the agent continues with what its background work reported");
  // A subagent's tool call says which agent made it.
  assert.equal(describeEvent("tool.start", { tool: "Read", agentType: "poteto-worker" }), "▶ poteto-worker · Read");
  assert.equal(describeEvent("tool.end", { tool: "Read", agentType: "poteto-worker", success: true, durationMs: 2 }), "✓ poteto-worker · Read · ok · 2 ms");
  // A call that failed does not get the mark of one that went well.
  assert.equal(describeEvent("tool.end", { tool: "Agent", success: false, durationMs: null }), "✗ Agent · failed · ? ms");
  assert.equal(
    describeEvent("background", { phase: "wait", jobs: [{ taskKind: "subagent", status: "running", description: "read a file" }] }),
    "waiting for background work to report back: subagent: read a file",
  );
  assert.equal(describeEvent("background", { phase: "wait", jobs: [{ taskKind: "bash", status: "running" }] }), "waiting for background work to report back: bash");
  assert.match(describeEvent("background", { phase: "done", startedAt: Date.now() - 45_000, turnCount: 2 }), /^background work reported back after 45\.\d s · 2 follow-up turns$/);
  assert.match(describeEvent("background", { phase: "done", startedAt: Date.now() - 45_000, turnCount: 1, stopped: true }), /left behind by the stop after 45\.\d s · 1 follow-up turn$/);
  assert.equal(describeEvent("background.failed", { message: "boom" }), "could not read the background job list: boom");
  // Account models: routine steps are recorded only; a request the bridge cannot answer is news.
  assert.equal(describeEvent("account", { pushed: true, status: "received" }), null);
  assert.equal(describeEvent("account", { answered: true, providerId: "account:x" }), null);
  assert.equal(describeEvent("account", { answered: false, providerId: "account:x", mode: "off-peak" }), "account models: no credential for account:x (off-peak)");
});

test("the wire dump leaves out the streamed-chunk telemetry and says so in its first line", (t) => {
  const { store } = storeWithClock(t);
  const run = store.create({ text: "x", cwd: "/repo" });
  const wire = [];
  const reporter = createReporter({
    appendEvents: (events) => store.appendEvents(run.runId, events),
    appendWire: (line) => wire.push(line),
  });
  const chunk = { direction: "in", message: { method: "v4/telemetry/event", params: { kind: "stream.chunk", channel: "thought", chunkLength: 24 } } };
  reporter.onEvent("wire", chunk);
  reporter.onEvent("wire", { direction: "out", message: { method: "session/send", params: { content: "x" } } });
  reporter.onEvent("wire", chunk);
  reporter.onEvent("wire", { direction: "in", message: { method: "v4/telemetry/event", params: { kind: "usage.delta", totalTokens: 35 } } });
  reporter.onEvent("wire", { direction: "in", message: { method: "session/event", params: { type: "turn.started" } } });

  const dumped = wire.map((line) => JSON.parse(line));
  assert.equal(dumped[0].dir, "note", "the first line says what the dump leaves out");
  assert.match(dumped[0].note, /stream\.chunk/);
  const name = (frame) => [frame.method, frame.params?.kind, frame.params?.type].filter(Boolean).join(" ");
  assert.deepEqual(dumped.slice(1).map(name), ["session/send", "v4/telemetry/event usage.delta", "session/event turn.started"]);
  assert.equal(wire.filter((line) => line.includes("stream.chunk")).length, 1, "only the note mentions stream.chunk");
  // None of it is a curated event.
  assert.deepEqual(store.readEvents(run.runId), []);
});

test("the reporter names a retried model request, and a subagent's use next to the session's", (t) => {
  const { store } = storeWithClock(t);
  const run = store.create({ text: "x", cwd: "/repo" });
  const progress = [];
  const reporter = createReporter({
    appendEvents: (events) => store.appendEvents(run.runId, events),
    progress: (line) => progress.push(line),
  });
  reporter.onEvent("model.retry", { reason: "rate_limited", statusCode: 429, attempt: 3, maxAttempts: 11, delayMs: 6690, agentType: "poteto-agent" });
  reporter.onEvent("model.retry", { reason: "server_error", statusCode: 503, attempt: 1, maxAttempts: 11, delayMs: 2000, agentType: null });
  reporter.finish({ state: "completed", durationMs: 500, usage: { totalTokens: 1234567 }, subagentUsage: { totalTokens: 2345678 } });
  assert.deepEqual(store.readEvents(run.runId).map((event) => event.type), ["model.retry", "model.retry", "done"]);
  assert.equal(progress[0], "⚠ model request rate-limited (HTTP 429) · poteto-agent · attempt 3 of 11 · again in 6.7 s");
  // The session's own request comes without an agent, like its tool calls.
  assert.equal(progress[1], "⚠ model request failed (server_error, HTTP 503) · attempt 1 of 11 · again in 2.0 s");
  assert.equal(progress[2], "done in 0.5 s · 1,234,567 tokens (+2,345,678 in subagents)");
});

test("the reporter spells out plan mode and logs MCP notices", (t) => {
  const { store } = storeWithClock(t);
  const run = store.create({ text: "x", cwd: "/repo" });
  const progress = [];
  const reporter = createReporter({
    appendEvents: (events) => store.appendEvents(run.runId, events),
    progress: (line) => progress.push(line),
  });
  reporter.onEvent("session", { sessionId: "sess_1", continued: false, permissionMode: "build", planMode: true, effectiveMode: "plan", model: { providerId: "p", modelId: "m" } });
  reporter.onEvent("mcp", { message: 'ZCode has not trusted the workspace MCP server "ws"' });
  assert.equal(progress[0], "session sess_1 created · mode plan (read-only; permission mode build) · model p/m");
  assert.equal(progress[1], 'MCP: ZCode has not trusted the workspace MCP server "ws"');
  assert.deepEqual(store.readEvents(run.runId).map((event) => event.type), ["session", "mcp"]);
  assert.equal(describeEvent("session", { sessionId: "s", permissionMode: "yolo", planMode: false, effectiveMode: "yolo" }), "session s created · mode yolo · model unknown");
  // A plan session continued without plan is reported as what it now is: plain build.
  assert.equal(
    describeEvent("session", { sessionId: "s", continued: true, permissionMode: "build", planMode: false, effectiveMode: "build", model: { providerId: "p", modelId: "m" } }),
    "session s resumed · mode build · model p/m",
  );
});

test("reporter formatting helpers", () => {
  assert.equal(formatModel({ providerId: "p", modelId: "m" }), "p/m");
  assert.equal(formatModel({ modelId: "m", options: { reasoningLevel: "low" } }), "?/m$low");
  assert.equal(formatModel(undefined), "unknown");
  assert.equal(formatTokens(1234), "1,234");
  assert.equal(formatTokens(null), "—");
  assert.equal(describeEvent("done", { state: "failed", durationMs: 500, message: "boom" }), "finished as failed after 0.5 s — boom");
  assert.equal(describeEvent("done", { state: "completed", durationMs: 500 }), "done in 0.5 s · — tokens");
});

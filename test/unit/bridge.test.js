// Whole-chain tests against the fake agent (test/fixtures/fake-agent.mjs): what a task hands to
// ZCode, what comes back in the result document, and the two decisions the bridge makes on the
// user's behalf — workspace MCP trust and plan-mode permissions.

import { describe, it, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BRIDGE_ENV } from "../../src/env.js";
import { changeMcpTrust, executeTask, fetchMcpStatus, resumedFromPlan, retryWarnings, startAgent } from "../../src/bridge.js";
import { RunStore } from "../../src/runs.js";
import { createReporter } from "../../src/reporter.js";
import { EMPTY_LIST_PLACEHOLDER } from "../../src/mcp.js";
import { PLAN_MCP_DENY_REASON } from "../../src/host.js";
import { EXIT } from "../../src/result.js";
import { openSession, runTurn, workspaceRef } from "../../src/session.js";
import { HOST_REQUEST } from "../../src/protocol.js";

const FAKE_AGENT = fileURLToPath(new URL("../fixtures/fake-agent.mjs", import.meta.url));
const digestOf = (name) => createHash("sha256").update(name).digest("hex");
const RUN_WS = { type: "stdio", command: "run-ws" };

/** A throwaway ZCode home plus a repo whose .zcode/config.json declares the given servers. */
function sandbox(t, servers = { ws: RUN_WS }) {
  const root = mkdtempSync(join(tmpdir(), "zcode-bridge-chain-"));
  const state = join(root, "agent-state.json");
  t.after(() => {
    // A run that never ended leaves its agent process behind, and with it this process. Ending
    // the agent ends the run, so a test that lost its way fails by its own timeout and no longer.
    try {
      process.kill(JSON.parse(readFileSync(state, "utf8")).pid, "SIGKILL");
    } catch {
      // no agent was started, or it is gone already
    }
    rmSync(root, { recursive: true, force: true });
  });
  const home = join(root, "home");
  const repo = join(root, "repo");
  mkdirSync(join(home, ".zcode", "v2"), { recursive: true });
  mkdirSync(join(repo, ".zcode"), { recursive: true });
  const builtin = join(home, ".zcode", "v2", "zcode-builtin.json");
  writeFileSync(builtin, "{}\n");
  writeFileSync(join(home, ".zcode", "v2", "provider_config.json"), "{}\n");
  if (servers) writeFileSync(join(repo, ".zcode", "config.json"), JSON.stringify({ mcp: { servers } }));
  const env = {
    HOME: home,
    PATH: "/usr/bin:/bin",
    [BRIDGE_ENV.cliEntry]: FAKE_AGENT,
    [BRIDGE_ENV.providerBuiltin]: builtin,
    [BRIDGE_ENV.providerPersonal]: join(home, ".zcode", "v2", "provider_config.json"),
    ZCODE_DATA_BASE_DIR: home,
    FAKE_AGENT_STATE: state,
  };
  return { root, home, repo, env, state };
}

/** What the fake agent was asked and what it remembers. */
const agentMemory = (path) => JSON.parse(readFileSync(path, "utf8"));

async function run(sandboxed, request, onEvent = () => {}, signal) {
  return executeTask(
    // A continued session gets no mode unless the test asks for one, exactly like the CLI.
    { text: "use the workspace tool", cwd: sandboxed.repo, ...("mode" in request ? {} : { mode: "yolo" }), ...request },
    { env: sandboxed.env, onEvent, signal },
  );
}

test("a workspace MCP server nobody trusted is reported, never trusted on the bridge's own initiative", async (t) => {
  const box = sandbox(t);
  const events = [];
  const result = await run(box, {}, (type, data) => events.push([type, data]));

  assert.equal(result.state, "completed");
  assert.deepEqual(result.mcpServers, ["workspace:ws"], "still handed over: ZCode blocks it, the name tells the caller what was dropped");
  assert.deepEqual(result.mcpUntrusted, [{ name: "ws", sourcePaths: [`${box.repo}/.zcode/config.json`], display: '{"command": "run-ws"}' }]);
  assert.deepEqual(result.mcpTrusted, []);
  assert.equal(result.warnings.length, 1, result.warnings.join("\n"));
  assert.match(result.warnings[0], /has not trusted the workspace MCP server "ws"/);
  assert.match(result.warnings[0], /--trust-workspace-mcp/);

  const memory = agentMemory(box.state);
  assert.deepEqual(memory.trustCalls, []);
  assert.deepEqual(memory.mcpLists.map((call) => call.mode), ["status"], "the review is read-only: it must not connect anything");
  const notices = events.filter(([type]) => type === "mcp");
  assert.equal(notices.length, 1);
  assert.match(notices[0][1].message, /not connected/);
});

test("trustWorkspaceMcp records trust through ZCode's own RPC before the session is created", async (t) => {
  const box = sandbox(t);
  const events = [];
  const result = await run(box, { trustWorkspaceMcp: true }, (type, data) => events.push([type, data]));

  assert.deepEqual(result.mcpTrusted.map((server) => server.name), ["ws"]);
  assert.deepEqual(result.mcpUntrusted, []);
  assert.deepEqual(result.warnings, []);
  const memory = agentMemory(box.state);
  assert.deepEqual(memory.trustCalls, [
    { workspace: workspaceRef(box.repo), serverName: "ws", declarationDigest: digestOf("ws"), trusted: true },
  ]);
  assert.ok(memory.trusted.includes("ws"), "the agent now considers the declaration trusted");
  assert.ok(
    memory.order.indexOf("workspace/mcp/trust") < memory.order.indexOf("session/create"),
    `trust must precede the session: ${memory.order.join(" → ")}`,
  );
  assert.match(events.find(([type]) => type === "mcp")[1].message, /trusted workspace server "ws".*revoke with: zcode-bridge mcp untrust ws/);
});

test("a trust decision ZCode does not accept is reported as still untrusted", async (t) => {
  const box = sandbox(t, { flaky: RUN_WS });
  const result = await run(box, { trustWorkspaceMcp: true });
  assert.deepEqual(result.mcpTrusted, []);
  assert.deepEqual(result.mcpUntrusted.map((server) => server.name), ["flaky"]);
  assert.ok(result.warnings.some((warning) => /did not record trust.*flaky.*workspace_mcp_trust_unavailable/.test(warning)), result.warnings.join("\n"));
});

test("several untrusted servers are named in one warning", async (t) => {
  const box = sandbox(t, { alpha: RUN_WS, beta: RUN_WS });
  const result = await run(box, {});
  assert.deepEqual(result.mcpUntrusted.map((server) => server.name), ["alpha", "beta"]);
  assert.deepEqual(result.warnings, [
    'ZCode has not trusted the workspace MCP servers "alpha", "beta" declared in ' +
      `${box.repo}, so they are not connected and their tools are unavailable. ` +
      "Re-run with --trust-workspace-mcp to trust them, or open the project in the ZCode desktop app once.",
  ]);
});

test("no workspace server means no review round trip; --no-workspace-mcp sends the placeholder", async (t) => {
  const plain = sandbox(t, null);
  const result = await run(plain, {});
  assert.deepEqual([result.mcpServers, result.mcpUntrusted, result.mcpTrusted, result.warnings], [[], [], [], []]);
  assert.deepEqual(agentMemory(plain.state).mcpLists, [], "nothing to ask: the mcp/list round trip is skipped");
  assert.equal(agentMemory(plain.state).creates[0].mcpServers, null, "no list at all → ZCode reads its config files itself");

  const excluded = sandbox(t);
  const excludedResult = await run(excluded, { includeWorkspaceMcp: false, trustWorkspaceMcp: false });
  assert.deepEqual(excludedResult.mcpServers, [], "the placeholder is internal");
  assert.deepEqual([excludedResult.mcpUntrusted, excludedResult.warnings], [[], []]);
  const memory = agentMemory(excluded.state);
  assert.deepEqual(memory.creates[0].mcpServers, [EMPTY_LIST_PLACEHOLDER], "a non-empty list is what overrides the config files");
  assert.deepEqual(memory.mcpLists, [], "workspace servers excluded → no trust question to ask");
});

test("--trust-workspace-mcp together with --no-workspace-mcp is a usage error", async (t) => {
  const box = sandbox(t);
  await assert.rejects(run(box, { trustWorkspaceMcp: true, includeWorkspaceMcp: false }), {
    kind: "usage",
    message: /contradict each other/,
  });
});

test("plan mode: decided by the run, not by the snapshot — which says build even in plan", async (t) => {
  const box = sandbox(t);
  const events = [];
  const result = await run(box, { mode: "plan" }, (type, data) => events.push([type, data]));

  assert.equal(result.planMode, true);
  assert.equal(result.effectiveMode, "plan");
  assert.equal(result.permissionMode, "build", "plan is a flag on top of a permission mode");
  // (The sandbox declares a workspace MCP server, so the untrusted-server notice is expected.)
  assert.deepEqual(result.warnings.filter((warning) => /plan mode/i.test(warning)), []);
  assert.equal(result.permissions.length, 1, "the agent asked for an MCP tool that is not read-only");
  assert.equal(result.permissions[0].toolName, "mcp__ws__write");
  assert.equal(result.permissions[0].decision, "deny", "the policy is allow; plan must still win");
  assert.equal(result.permissions[0].decidedBy, "plan");
  assert.equal(result.permissions[0].decisionReason, PLAN_MCP_DENY_REASON);
  assert.equal(agentMemory(box.state).permissionAnswers[0].decision, "deny", "the agent was really told no");
  const sessionEvent = events.find(([type]) => type === "session")[1];
  assert.deepEqual([sessionEvent.planMode, sessionEvent.effectiveMode, sessionEvent.permissionMode], [true, "plan", "build"]);
});

test("plan mode: a human relay (onPermission) still decides, other modes keep the policy", async (t) => {
  const relayed = sandbox(t);
  const relayedResult = await run(relayed, { mode: "plan", onPermission: () => "allow" });
  assert.equal(relayedResult.permissions[0].decision, "allow");
  assert.equal(relayedResult.permissions[0].decidedBy, "hook");

  const build = sandbox(t);
  const buildResult = await run(build, { mode: "build" });
  assert.deepEqual([buildResult.planMode, buildResult.effectiveMode, buildResult.permissionMode], [false, "build", "build"]);
  assert.deepEqual(buildResult.permissions, [], "outside plan mode the fake agent asks nothing");
});

test("an agent that enters plan mode mid-session is caught by ZCode's own prompt reason", async () => {
  // The fake agent only asks in plan sessions, so drive the handler directly.
  const { createHostHandlers } = await import("../../src/host.js");
  const { HOST_REQUEST } = await import("../../src/protocol.js");
  const { handlers, record } = createHostHandlers({ planMode: () => false });
  const response = await handlers[HOST_REQUEST.permission]({
    requestId: "perm_self",
    toolName: "mcp__github__create_issue",
    riskLevel: "medium",
    reason: "Plan mode requires approval for MCP tools that are not read-only",
    input: {},
    options: [],
  });
  assert.equal(response.decision, "deny");
  assert.equal(record.permissions[0].decidedBy, "plan");
});

test("continuing a session that was last run in plan mode, without plan again, is flagged", async (t) => {
  const box = sandbox(t);
  const result = await run(box, { sessionId: "sess_known", mode: undefined, resumedFromPlan: true });
  assert.equal(result.continuedSession, true);
  assert.deepEqual([result.planMode, result.effectiveMode, result.permissionMode, result.mode], [false, "yolo", "yolo", null]);
  assert.equal(result.warnings.length, 2, "the untrusted-server notice, plus this one");
  const warning = result.warnings.find((item) => /plan mode/.test(item));
  assert.match(
    warning,
    /Session sess_known was last run by zcode-bridge in plan mode.*this run is in "yolo" mode and can change files.*--mode plan/,
  );
  // Asking for plan again on a continued session goes through session/setMode, and is plan.
  const again = await run(box, { sessionId: "sess_known", mode: "plan", resumedFromPlan: false });
  assert.deepEqual([again.planMode, again.effectiveMode, again.permissionMode], [true, "plan", "build"]);
  assert.equal(again.warnings.some((item) => /plan mode/.test(item)), false);
  assert.equal(agentMemory(box.state).creates.at(-1).method, "session/setMode", "a continued session changes mode through session/setMode");
});

test("resumedFromPlan looks at the session's latest bridge run only", (t) => {
  const root = mkdtempSync(join(tmpdir(), "zcode-bridge-plan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let clock = Date.now();
  const store = new RunStore({ home: root, now: () => new Date((clock += 1000)) });
  const record = (sessionId, mode) => {
    const run = store.create({ text: "x", cwd: "/repo", mode, sessionId });
    store.updateStatus(run.runId, { state: "completed", sessionId });
    return run.runId;
  };
  const session = "sess_1";
  assert.equal(resumedFromPlan(store, { sessionId: session }), false, "nothing recorded for this session");
  record(session, "plan");
  assert.equal(resumedFromPlan(store, { sessionId: session }), true);
  assert.equal(resumedFromPlan(store, { sessionId: session, mode: "plan" }), false, "asking for plan again is not a surprise");
  assert.equal(resumedFromPlan(store, { sessionId: "sess_other" }), false);
  record(session, "yolo");
  assert.equal(resumedFromPlan(store, { sessionId: session }), false, "a later non-plan run clears it");
});

test("permission decisions reach `warnings`: a refused step and an auto-approved dangerous command both leave the run a success", async (t) => {
  const DANGEROUS = "Dangerous command requires your approval for this execution";

  const allowedBox = sandbox(t, null);
  const allowed = await run(allowedBox, { text: "run a dangerous command" });
  assert.deepEqual([allowed.state, allowed.ok, allowed.exitCode], ["completed", true, 0]);
  assert.deepEqual(allowed.warnings, [
    `Unattended run: ZCode asked for approval before 1 tool call and the policy (allow) approved it without a person. ZCode's reason: "${DANGEROUS}". Approved: Bash: rm -rf build.`,
  ]);
  assert.equal(agentMemory(allowedBox.state).permissionAnswers[0].decision, "allow", "the agent was really told yes");

  const refusedBox = sandbox(t, null);
  const refused = await run(refusedBox, { text: "run a dangerous command", permissionPolicy: "deny" });
  // The turn ends as success either way: the warning is what tells the two apart at the top level.
  assert.deepEqual([refused.state, refused.ok, refused.exitCode], ["completed", true, 0]);
  assert.deepEqual([refused.permissions[0].decision, refused.permissions[0].decidedBy], ["deny", "policy:deny"]);
  assert.match(refused.warnings[0], /nobody could give it, so it was refused\. The agent was told to choose another approach.*Refused: Bash: rm -rf build\.$/);
  assert.equal(agentMemory(refusedBox.state).permissionAnswers[0].decision, "deny", "the agent was really told no");

  // A person who answered through onPermission made the decision: nothing to warn about.
  const humanBox = sandbox(t, null);
  const human = await run(humanBox, { text: "run a dangerous command", onPermission: () => "allow" });
  assert.equal(human.permissions[0].decidedBy, "hook");
  assert.deepEqual(human.warnings, []);
});

test("runTask opens new sessions in guarded and leaves a continued session's mode alone", async (t) => {
  const { runTask } = await import("../../src/index.js");
  const box = sandbox(t, null);
  const fresh = await runTask({ text: "use the workspace tool", cwd: box.repo }, { env: box.env });
  assert.deepEqual([fresh.mode, fresh.permissionMode, fresh.effectiveMode], ["guarded", "guarded", "guarded"]);
  assert.equal(fresh.permissions.length, 0, "a plain turn asks for nothing in guarded");

  const continued = await runTask({ text: "use the workspace tool", cwd: box.repo, sessionId: "sess_known" }, { env: box.env });
  assert.equal(continued.mode, null, "nothing requested or changed");
  assert.equal(continued.permissionMode, "yolo", "the session keeps the mode it was created with");

  const explicit = await runTask({ text: "use the workspace tool", cwd: box.repo, mode: "yolo" }, { env: box.env });
  assert.equal(explicit.permissionMode, "yolo");
});

test("fetchMcpStatus and changeMcpTrust talk to ZCode the way the desktop settings page does", async (t) => {
  const box = sandbox(t);
  const servers = () => fetchMcpStatus({ cwd: box.repo, env: box.env });
  assert.deepEqual((await servers()).map((server) => [server.name, server.scope, server.status, server.trusted, server.enabled]), [
    ["ws", "workspace", "untrusted", false, true],
  ]);

  assert.deepEqual(await changeMcpTrust({ cwd: box.repo, name: "ws", trusted: true, env: box.env }), {
    cwd: box.repo,
    name: "ws",
    trusted: true,
    sourcePaths: [`${box.repo}/.zcode/config.json`],
    accepted: true,
  });
  assert.equal((await servers())[0].trusted, true);
  assert.equal(agentMemory(box.state).trustCalls.at(-1).declarationDigest, digestOf("ws"), "the digest comes from ZCode's review, not from the bridge");

  await changeMcpTrust({ cwd: box.repo, name: "ws", trusted: false, env: box.env });
  assert.equal((await servers())[0].status, "untrusted");

  await assert.rejects(changeMcpTrust({ cwd: box.repo, name: "nope", trusted: true, env: box.env }), {
    kind: "usage",
    message: /"nope" is not a workspace-declared MCP server/,
  });
  const flaky = sandbox(t, { flaky: RUN_WS });
  await assert.rejects(changeMcpTrust({ cwd: flaky.repo, name: "flaky", trusted: true, env: flaky.env }), {
    kind: "mcp-trust",
    message: /did not record the change.*workspace_mcp_trust_unavailable/,
  });
});

test("a stop that arrives before the turn starts is honored: the prompt is never sent and the run ends as stopped", async (t) => {
  for (const when of ["before the task starts", "while the session opens"]) {
    const box = sandbox(t, null);
    const controller = new AbortController();
    if (when === "before the task starts") controller.abort();
    const result = await run(
      box,
      {},
      // executeTask emits `session` once openSession returns and before it calls runTurn.
      (type) => {
        if (when === "while the session opens" && type === "session") controller.abort();
      },
      controller.signal,
    );
    assert.equal(result.state, "stopped", when);
    assert.equal(result.ok, false, when);
    assert.equal(result.exitCode, EXIT.stopped, when);
    assert.equal([result.stopReason, result.resultType].join(" "), "stopped cancelled", when);
    assert.deepEqual(result.toolCalls, [], when);
    const order = agentMemory(box.state).order;
    assert.equal(order.includes("session/send"), false, `${when}: the prompt was sent anyway`);
    assert.equal(order.includes("session/stop"), false, `${when}: nothing was sent, so there was no turn to stop`);
  }
});

test("an agent that exits in the middle of a turn fails the run as agent-exit", { timeout: 10_000 }, async (t) => {
  const box = sandbox(t, null);
  await assert.rejects(run(box, { text: "crash mid-turn" }), (error) => {
    assert.equal(error.kind, "agent-exit");
    assert.match(error.message, /exited before the turn ended.*exited with code 3/s);
    return true;
  });
});

test("a stop during a turn ends it as cancelled, also when the agent exits while that stop is in flight", { timeout: 10_000 }, async (t) => {
  for (const [text, resultType] of [
    ["hold the turn", "cancelled"],
    ["crash on stop", "interrupted"],
  ]) {
    const box = sandbox(t, null);
    const controller = new AbortController();
    const result = await run(
      box,
      { text },
      (type) => {
        if (type === "turn.started") controller.abort();
      },
      controller.signal,
    );
    assert.ok(agentMemory(box.state).order.includes("session/stop"), `${text}: the agent was asked to stop`);
    assert.equal(result.state, "stopped", text);
    assert.equal(result.resultType, resultType, text);
    assert.equal(result.exitCode, EXIT.stopped, text);
  }
});

test("a stop that lands after the turn is over does not relabel it", { timeout: 10_000 }, async (t) => {
  // runTurn reads the stored messages once more after the agent ended the turn. A stop that
  // arrives while that read is out has nothing left to stop, so the report stays what the turn
  // itself decided.
  for (const [text, state, resultType, exitCode] of [
    ["finish with slow messages", "completed", "success", EXIT.completed],
    ["fail with slow messages", "failed", "failed", EXIT.taskFailed],
  ]) {
    const box = sandbox(t, null);
    const controller = new AbortController();
    // The fake agent lists "session/messages" in its state file before it holds that answer back.
    const whenAsked = setInterval(() => {
      try {
        const order = agentMemory(box.state).order;
        if (order.includes("session/send") && order.lastIndexOf("session/messages") > order.lastIndexOf("session/send")) {
          controller.abort();
        }
      } catch {
        // no state yet, or it is being rewritten
      }
    }, 5);
    t.after(() => clearInterval(whenAsked));
    const result = await run(box, { text }, undefined, controller.signal);
    clearInterval(whenAsked);
    assert.equal(result.state, state, text);
    assert.deepEqual([result.resultType, result.exitCode], [resultType, exitCode], text);
    assert.equal(
      agentMemory(box.state).order.includes("session/stop"),
      false,
      `${text}: the turn was over, so nothing was asked to stop`,
    );
  }
});

test("a tool call that fails is reported with its error: status error, and the message as its output", async (t) => {
  const box = sandbox(t, null);
  const events = [];
  const result = await run(box, { text: "fail a tool call" }, (type, data) => events.push([type, data]));
  // Measured on ZCode 0.18.4: an Agent call whose subagent cannot start. The turn itself succeeds:
  // the agent goes on and reports the failure in its answer.
  assert.deepEqual([result.state, result.turnCount, result.response], ["completed", 1, "fake answer"]);
  const input = { subagent_type: "fake-worker", prompt: "read a file" };
  assert.deepEqual(result.toolCalls, [
    {
      toolCallId: "call_fail",
      tool: "Agent",
      title: JSON.stringify(input),
      input,
      output: "Cannot start subagent: Account connection unavailable [reason=account-connection-unavailable]",
      status: "error",
      durationMs: 3,
      agentType: null,
    },
  ]);
  const ended = events.find(([type, data]) => type === "tool.end");
  assert.deepEqual([ended[1].tool, ended[1].success], ["Agent", false], "the progress says the call failed");
});

// ---- reasoning levels ---------------------------------------------------------------------------

test("a new session runs GLM-5.4 at high: the level is set right after the session opens", async (t) => {
  const box = sandbox(t, null);
  const result = await run(box, {});
  assert.deepEqual(result.model, { providerId: "bigmodel-api", modelId: "GLM-5.4", options: { reasoningLevel: "high" } });
  const memory = agentMemory(box.state);
  assert.equal(memory.creates[0].model, null, "session/create is not given the model: it would drop the level");
  assert.deepEqual(memory.modelCalls, [
    { method: "session/setThoughtLevel", sessionId: result.sessionId, thoughtLevel: "high", persistAsWorkspaceLastUsed: false },
  ]);
  assert.ok(memory.order.indexOf("session/setThoughtLevel") < memory.order.indexOf("session/send"), memory.order.join(" → "));
});

test("--model gets a level when it comes without one, and keeps the level it comes with", async (t) => {
  const cases = [
    ["bigmodel-api/GLM-5.3", "GLM-5.3", "max", "no level: ZCode's own default for that model"],
    ["bigmodel-api/GLM-5.4", "GLM-5.4", "high", "no level: the bridge's default for GLM-5.4"],
    ["bigmodel-api/GLM-5.3-Flash", "GLM-5.3-Flash", "max", "no level: ZCode's default for that model"],
    ["bigmodel-api/GLM-5.4$low", "GLM-5.4", "low", "an explicit level is the caller's"],
  ];
  for (const [model, modelId, level, why] of cases) {
    const box = sandbox(t, null);
    const result = await run(box, { model });
    assert.deepEqual(result.model, { providerId: "bigmodel-api", modelId, options: { reasoningLevel: level } }, `${model}: ${why}`);
    const calls = agentMemory(box.state).modelCalls;
    assert.deepEqual([calls.length, calls[0].method, calls[0].persistAsWorkspaceLastUsed], [1, "session/setModel", false], model);
  }
});

test("a model or level ZCode does not have is a usage error that names what was asked for", async (t) => {
  const box = sandbox(t, null);
  await assert.rejects(run(box, { model: "bigmodel-api/GLM-NOPE$max" }), {
    kind: "usage",
    // Given with a level, it is tried, and ZCode's own words say what is wrong with it.
    message: /ZCode rejected --model "bigmodel-api\/GLM-NOPE\$max": .*Provider Registry 中不存在 Model: bigmodel-api\/GLM-NOPE/,
  });
  // Given without one, there is no level to try it with: the bridge says what is on offer instead.
  await assert.rejects(run(box, { model: "bigmodel-api/GLM-NOPE" }), {
    kind: "usage",
    message: /--model "bigmodel-api\/GLM-NOPE" is not among the models ZCode offers this session \(bigmodel-api\/GLM-5\.4, bigmodel-api\/GLM-5\.3, bigmodel-api\/GLM-5\.3-Flash\), and it came without a reasoning level.*"providerId\/modelId\$level" to try this one anyway\./,
  });
  await assert.rejects(run(box, { model: "bigmodel-api/GLM-5.3-Flash$turbo" }), {
    kind: "usage",
    message: /ZCode rejected --model "bigmodel-api\/GLM-5\.3-Flash\$turbo": Reasoning effort "turbo" is not supported by bigmodel-api\/GLM-5\.3-Flash/,
  });
  await assert.rejects(run(box, { thoughtLevel: "turbo" }), { kind: "usage", message: /ZCode rejected --thought-level "turbo"/ });
});

test("--thought-level is honored on a new and on a continued session; a continued session asked for nothing keeps its model", async (t) => {
  const box = sandbox(t, null);
  const fresh = await run(box, { thoughtLevel: "max" });
  assert.equal(fresh.model.options.reasoningLevel, "max", "the caller's level wins over the bridge's default");
  assert.deepEqual(agentMemory(box.state).modelCalls.map((call) => [call.method, call.thoughtLevel]), [["session/setThoughtLevel", "max"]]);

  const untouched = sandbox(t, null);
  const continued = await run(untouched, { sessionId: "sess_known" });
  assert.deepEqual([continued.model.modelId, continued.model.options.reasoningLevel], ["GLM-5.4", "max"], "what the session already had");
  assert.deepEqual(agentMemory(untouched.state).modelCalls, []);

  const changed = sandbox(t, null);
  const resumed = await run(changed, { sessionId: "sess_known", thoughtLevel: "low" });
  assert.deepEqual([resumed.model.modelId, resumed.model.options.reasoningLevel], ["GLM-5.4", "low"]);
  const [call] = agentMemory(changed.state).modelCalls;
  assert.deepEqual([call.method, call.sessionId, call.persistAsWorkspaceLastUsed], ["session/setThoughtLevel", "sess_known", false]);
});

test("--model with its own level and --thought-level together: the level written on the model is the one used", async (t) => {
  const box = sandbox(t, null);
  const result = await run(box, { model: "bigmodel-api/GLM-5.4$low", thoughtLevel: "max" });
  assert.equal(result.model.options.reasoningLevel, "low");
  assert.deepEqual(agentMemory(box.state).modelCalls.map((call) => call.method), ["session/setModel"], "--thought-level adds nothing");
});

// ---- background work ----------------------------------------------------------------------------
// Side by side: every test here has its own fake agent and sandbox, and the waiting ones take
// seconds of real time (BACKGROUND_QUIET_MS is the product's, not a test's to shorten).
describe("background work", { concurrency: true }, () => {

it("background work is waited for: the result is the turn that reports it back, and usage covers both turns", { timeout: 10_000 }, async (t) => {
  const box = sandbox(t, null);
  const events = [];
  const result = await run(box, { text: "launch a background job" }, (type, data) => events.push([type, data]));

  assert.deepEqual([result.state, result.ok, result.response], ["completed", true, "background answer"]);
  assert.equal(result.turnCount, 2);
  assert.deepEqual([result.usage.totalTokens, result.usage.modelRequestCount, result.durationMs], [12, 3, 18]);
  assert.deepEqual(
    events.filter(([type]) => type === "turn.started").map(([, data]) => [data.turnId, data.followUp ?? false]),
    [["turn_1", false], ["turn_2", true]],
  );
  const waiting = events.find(([type, data]) => type === "background" && data.phase === "wait");
  assert.deepEqual(waiting[1].jobs, [{ taskKind: "subagent", status: "running", description: "read a file" }]);
  const done = events.find(([type, data]) => type === "background" && data.phase === "done");
  assert.deepEqual([done[1].turnCount, done[1].stopped], [1, false]);
});

it("a subagent's tool calls are in the report with their input and the agent that made them", { timeout: 10_000 }, async (t) => {
  const box = sandbox(t, null);
  const result = await run(box, { text: "launch a background job" });
  // The prompt's own turn made no call here, so every entry is the subagent's.
  assert.deepEqual(result.toolCalls, [
    {
      toolCallId: "tool_subagent_agent_1_call_sub",
      tool: "Read",
      // A path outside the task's directory is shown as it was given.
      title: "/workspace/package.json",
      input: { file_path: "/workspace/package.json" },
      output: '{"version": "0.1.0"}',
      status: "completed",
      durationMs: 2,
      agentType: "fake-worker",
    },
  ]);
});

it("what the subagent's own session used is reported next to `usage`, which stays the main session's alone", { timeout: 10_000 }, async (t) => {
  const box = sandbox(t, null);
  const result = await run(box, { text: "launch a background job" });
  // Two requests of the fake subagent, as its telemetry reported them; the turn payloads say nothing of them.
  assert.deepEqual(result.subagentUsage, { modelRequestCount: 2, inputTokens: 70, outputTokens: 12, cacheReadTokens: 50, cacheWriteTokens: 0, totalTokens: 82 });
  assert.deepEqual([result.usage.totalTokens, result.usage.modelRequestCount], [12, 3]);
  assert.equal("modelRetries" in result, false, "retries are reported as warnings, not as a field");
});

it("a run without a subagent reports no subagent use", { timeout: 10_000 }, async (t) => {
  const box = sandbox(t, null);
  const result = await run(box, { text: "just answer" });
  assert.equal(result.subagentUsage, null);
});

it("a model request ZCode retried is a progress line while the run is on and a warning in the result", { timeout: 10_000 }, async (t) => {
  const box = sandbox(t, null);
  const events = [];
  const result = await run(box, { text: "launch a background job that is rate-limited" }, (type, data) => events.push([type, data]));
  assert.deepEqual(
    events.filter(([type]) => type === "model.retry").map(([, data]) => data),
    [{ reason: "rate_limited", statusCode: 429, attempt: 1, maxAttempts: 11, delayMs: 6600, agentType: "fake-worker" }],
  );
  assert.deepEqual(result.warnings, [
    "ZCode retried 1 model request that was rate-limited (HTTP 429): fake-worker 1. The run took longer because of it.",
  ]);
  assert.equal(result.state, "completed", "a retried request is not a failure");
});

it("a retried request of the session itself is named as such and leaves subagent use empty", { timeout: 10_000 }, async (t) => {
  const box = sandbox(t, null);
  const events = [];
  const result = await run(box, { text: "a rate-limited turn" }, (type, data) => events.push([type, data]));
  assert.deepEqual(
    events.filter(([type]) => type === "model.retry").map(([, data]) => [data.agentType, data.attempt]),
    [[null, 2]],
  );
  assert.deepEqual(result.warnings, [
    "ZCode retried 1 model request that was rate-limited (HTTP 429): main session 1. The run took longer because of it.",
  ]);
  assert.equal(result.subagentUsage, null);
});

test("retryWarnings: one line per cause, counted by who made the request", () => {
  assert.deepEqual(
    retryWarnings([
      { reason: "rate_limited", statusCode: 429, agentType: "poteto-agent" },
      { reason: "rate_limited", statusCode: 429, agentType: "poteto-agent" },
      { reason: "rate_limited", statusCode: 429, agentType: "poteto-reviewer" },
      { reason: "server_error", statusCode: 503, agentType: null },
      { reason: null, statusCode: null, agentType: "poteto-worker" },
    ]),
    [
      "ZCode retried 3 model requests that were rate-limited (HTTP 429): poteto-agent 2, poteto-reviewer 1. The run took longer because of it.",
      "ZCode retried 1 model request that failed (server_error, HTTP 503): main session 1. The run took longer because of it.",
      "ZCode retried 1 model request that failed (unknown reason): poteto-worker 1. The run took longer because of it.",
    ],
  );
  assert.deepEqual(retryWarnings([]), []);
});

it("a reporting turn that fails ends the run as failed", { timeout: 10_000 }, async (t) => {
  const box = sandbox(t, null);
  const result = await run(box, { text: "launch a background job that fails" });
  assert.deepEqual([result.state, result.ok, result.resultType, result.turnCount], ["failed", false, "failed", 2]);
  assert.equal(result.error.message, "background failure");
});

it("a stop while a reporting turn runs asks the agent to stop that turn", { timeout: 10_000 }, async (t) => {
  const box = sandbox(t, null);
  const controller = new AbortController();
  const result = await run(
    box,
    { text: "launch a background job and hold the follow-up" },
    (type, data) => {
      if (type === "turn.started" && data.followUp) controller.abort();
    },
    controller.signal,
  );
  assert.deepEqual([result.state, result.resultType, result.stopReason, result.exitCode], ["stopped", "cancelled", "stopped", EXIT.stopped]);
  assert.ok(agentMemory(box.state).order.includes("session/stop"), "a turn was running, so there was something to stop");
});

it("a stop while background work is still running ends the run at once: between turns there is nothing to stop", { timeout: 10_000 }, async (t) => {
  const box = sandbox(t, null);
  const controller = new AbortController();
  const result = await run(
    box,
    { text: "launch a background job that stays running" },
    (type, data) => {
      if (type === "background" && data.phase === "wait") controller.abort();
    },
    controller.signal,
  );
  assert.deepEqual([result.state, result.resultType, result.stopReason, result.exitCode], ["stopped", "cancelled", "stopped", EXIT.stopped]);
  // The last answer stays, so the caller sees how far the task got.
  assert.equal(result.response, "launched in the background");
  assert.equal(result.turnCount, 1, "one turn ran; the stop is not a turn");
  assert.equal(agentMemory(box.state).order.includes("session/stop"), false, "no turn was running");
});

it("--timeout covers the time background work takes", { timeout: 10_000 }, async (t) => {
  const box = sandbox(t, null);
  const result = await run(box, { text: "launch a background job that stays running", timeoutMs: 400 });
  assert.deepEqual([result.state, result.stopReason, result.exitCode], ["timeout", "timeout", EXIT.timeout]);
});

it("an agent that exits while it reports background work back fails the run as agent-exit", { timeout: 10_000 }, async (t) => {
  const box = sandbox(t, null);
  await assert.rejects(run(box, { text: "launch a background job and crash" }), (error) => {
    assert.equal(error.kind, "agent-exit");
    assert.match(error.message, /exited while background work was still running.*exited with code 3/s);
    return true;
  });
});

/** runTurn on a fresh agent, with the waiting shortened the way only a test would. */
async function turnDirect(box, { text, quietMs, pollMs = 50 }) {
  const { client } = startAgent({ cwd: box.repo }, { env: box.env });
  try {
    const session = await openSession(client, { cwd: box.repo, mode: "yolo" });
    return await runTurn(client, { sessionId: session.sessionId, cwd: box.repo, text, inputId: "direct-1", quietMs, pollMs });
  } finally {
    await client.close();
  }
}

it("a job that finishes without a turn following it does not keep the run open beyond the quiet window", { timeout: 10_000 }, async (t) => {
  const outcomes = await Promise.all(
    ["launch a background job that never reports back", "launch a background job that never reports back without a timestamp"].map(async (text) => {
      const box = sandbox(t, null);
      const startedAt = Date.now();
      const turn = await turnDirect(box, { text, quietMs: 400 });
      return [text, turn, Date.now() - startedAt];
    }),
  );
  for (const [text, turn, elapsed] of outcomes) {
    assert.deepEqual([turn.resultType, turn.response, turn.turnCount], ["success", "launched in the background", 1], text);
    assert.ok(elapsed >= 400 && elapsed < 5_000, `${text}: ${elapsed} ms`);
  }
});

it("a turn that leaves nothing in the background ends the run with one read of the job list", { timeout: 10_000 }, async (t) => {
  const box = sandbox(t, null);
  const startedAt = Date.now();
  const result = await run(box, { text: "plain turn" });
  assert.deepEqual([result.state, result.response, result.turnCount], ["completed", "fake answer", 1]);
  const reads = agentMemory(box.state).order.filter((method) => method === "session/read");
  assert.equal(reads.length, 1, "no background work: one look, and done");
  assert.ok(Date.now() - startedAt < 1_500, `${Date.now() - startedAt} ms`);
});

it("a job that finishes before the prompt's turn does is waited for, however its reporting turn shows up", { timeout: 10_000 }, async (t) => {
  // Measured on ZCode 0.18.4: the subagent finished 19.8 s before the prompt's turn ended, and
  // the turn that reports it started 8 ms after that turn ended, while the bridge's first read
  // of the job list was still out; that read was answered 71 ms later and already named the new
  // turn. Three ways that moment can meet the bridge.
  const outcomes = await Promise.all(
    [
      "launch a background job that finishes early", // announced after the read answered
      "launch a background job that finishes early with a slow read", // announced while the read is out
      "launch a background job that finishes early with a late announcement", // only the snapshot shows it at first
    ].map(async (text) => {
      const box = sandbox(t, null);
      const startedAt = Date.now();
      const turn = await turnDirect(box, { text, quietMs: 400, pollMs: 50 });
      return [text, turn, Date.now() - startedAt];
    }),
  );
  for (const [text, turn, elapsed] of outcomes) {
    assert.deepEqual([turn.resultType, turn.response, turn.turnCount], ["success", "background answer", 2], text);
    assert.ok(elapsed < 4_000, `${text}: ${elapsed} ms`);
  }
});

it("an agent that exits when asked to stop a reporting turn ends the run as interrupted", { timeout: 10_000 }, async (t) => {
  const box = sandbox(t, null);
  const controller = new AbortController();
  const result = await run(
    box,
    { text: "launch a background job and hold the follow-up and exit on stop" },
    (type, data) => {
      if (type === "turn.started" && data.followUp) controller.abort();
    },
    controller.signal,
  );
  assert.deepEqual([result.state, result.resultType, result.stopReason, result.exitCode], ["stopped", "interrupted", "stopped", EXIT.stopped]);
  assert.match(result.error.message, /did not end after a stop request/);
});

it("a stop that lands while the job list is being read reaches the reporting turn that starts during that read", { timeout: 10_000 }, async (t) => {
  const box = sandbox(t, null);
  const controller = new AbortController();
  // The prompt's turn is over and the read of the job list is out, so no turn is running as far
  // as the bridge knows: the stop reaches no turn. The reporting turn starts 100 ms later and is
  // held open until the agent is asked to stop it; the read is answered later still.
  let stoppedAt = 0;
  const whenReading = setInterval(() => {
    let order;
    try {
      order = agentMemory(box.state).order;
    } catch {
      return; // no state yet, or it is being rewritten
    }
    if (!order.includes("session/read")) return;
    clearInterval(whenReading);
    stoppedAt = Date.now();
    controller.abort();
  }, 5);
  t.after(() => clearInterval(whenReading));
  let followUpStartedAt = 0;
  const result = await run(
    box,
    { text: "launch a background job that finishes early with a slow read, a late report, and hold the follow-up" },
    (type, data) => {
      if (type === "turn.started" && data.followUp) followUpStartedAt = Date.now();
    },
    controller.signal,
  );
  assert.ok(stoppedAt > 0 && followUpStartedAt > stoppedAt, `the stop must land first: stop ${stoppedAt}, reporting turn ${followUpStartedAt}`);
  assert.deepEqual([result.state, result.resultType, result.stopReason, result.exitCode], ["stopped", "cancelled", "stopped", EXIT.stopped]);
  const order = agentMemory(box.state).order;
  assert.ok(order.includes("session/stop"), "the turn that began after the stop landed was asked to stop");
  assert.ok(order.indexOf("session/read") < order.indexOf("session/stop"), "and only once the read had been asked for");
});
});

// ---- account models -----------------------------------------------------------------------------

const KEY = "sk-test-coding-plan-key-000";
const ACCOUNT = "account:bigmodel-individual-coding-plan";

/** A ZCode home with what the desktop app leaves behind: a coding plan key and a built-in revision. */
function withCodingPlanKey(box, { revision = 53 } = {}) {
  writeFileSync(join(box.home, ".zcode", "v2", "zcode-builtin.json"), JSON.stringify(revision === null ? {} : { revision }));
  writeFileSync(
    join(box.home, ".zcode", "v2", "provider_config.json"),
    JSON.stringify({
      config: {
        providerConfigRules: {
          providerRules: [
            { providerId: ACCOUNT, config: { modelOrder: ["GLM-5.3"] } },
            { providerId: "bigmodel-api", templateId: "bigmodel-api", config: { access: { type: "zhipu-coding-plan-api-key", apiKey: KEY } } },
          ],
        },
      },
    }),
  );
  return join(box.home, ".zcode", "v2", "zcode-builtin.json");
}

test("account models: the bridge delivers the account state and answers the credential request with ZCode's stored key", async (t) => {
  const box = sandbox(t, null);
  const builtin = withCodingPlanKey(box);
  const events = [];
  const result = await run(box, { text: "use an account model" }, (type, data) => events.push([type, data]));

  const memory = agentMemory(box.state);
  const [push] = memory.accountConfigs;
  assert.deepEqual(push.providers, { [ACCOUNT]: { access: { type: "zhipu-account", entitled: true } } });
  assert.deepEqual(push.states, { [ACCOUNT]: { availability: "available", entitled: true, current: true } });
  // The agent's own revision of its built-in layer; anything else is acknowledged and ignored.
  assert.equal(push.basedOnZCodeBuiltinRevision, `zcode-builtin:53:${createHash("sha256").update(builtin).digest("hex")}`);
  assert.ok(memory.order.indexOf("provider/updateAccountConfig") < memory.order.indexOf("session/create"), memory.order.join(" → "));
  assert.deepEqual(memory.headerAnswers, [{ headersApplied: true, hasKey: true }]);
  // Like a session created in the desktop app once the account state is there: the account
  // family comes first, and GLM-5.4 still gets "high".
  assert.deepEqual(result.model, { providerId: ACCOUNT, modelId: "GLM-5.4", options: { reasoningLevel: "high" } });
  assert.deepEqual(result.warnings, []);
  assert.equal(result.hostRequestsNotServed.includes(HOST_REQUEST.providerRuntimeHeaders), false);
  assert.equal(
    [result, events, memory].some((part) => JSON.stringify(part).includes(KEY)),
    false,
    "the key exists only in the answer to the agent",
  );
});

test("account models stay off when asked, and stay off by themselves when ZCode has no coding plan key", async (t) => {
  const off = sandbox(t, null);
  withCodingPlanKey(off);
  const offResult = await run(off, { text: "use an account model", accountModels: false });
  assert.deepEqual(agentMemory(off.state).accountConfigs, [], "nothing is delivered");
  assert.equal(offResult.model.providerId, "bigmodel-api");
  assert.deepEqual(agentMemory(off.state).headerAnswers, [{ headersApplied: false, hasKey: false, notImplemented: true }], "and there is nobody to answer the request");
  assert.ok(offResult.hostRequestsNotServed.includes(HOST_REQUEST.providerRuntimeHeaders));

  const noKey = sandbox(t, null);
  const noKeyResult = await run(noKey, { text: "use an account model" });
  assert.deepEqual(agentMemory(noKey.state).accountConfigs, []);
  assert.equal(noKeyResult.model.providerId, "bigmodel-api");
  assert.deepEqual([noKeyResult.warnings, noKeyResult.hostRequestsNotServed.includes(HOST_REQUEST.providerRuntimeHeaders)], [[], true], "no key is not a problem to report");
});

test("account models: a ZCode that does not apply the state is reported instead of believed", async (t) => {
  // Acknowledged but not applied: what a ZCode with a different revision format would do.
  const ignored = sandbox(t, null);
  withCodingPlanKey(ignored);
  ignored.env.FAKE_AGENT_IGNORE_ACCOUNT = "1";
  const ignoredResult = await run(ignored, { text: "use the workspace tool" });
  assert.equal(agentMemory(ignored.state).accountConfigs.length, 1, "the state was delivered");
  assert.equal(ignoredResult.model.providerId, "bigmodel-api", "but the session does not offer the account models");
  assert.match(ignoredResult.warnings.join("\n"), /ZCode does not offer the account:bigmodel-individual-coding-plan models.*acknowledged the account configuration but did not apply it.*bigmodel-api\/<model> works either way/);

  // Delivered to no effect: a built-in config with no revision to base the state on.
  const baseless = sandbox(t, null);
  withCodingPlanKey(baseless, { revision: null });
  const baselessResult = await run(baseless, { text: "use the workspace tool" });
  assert.deepEqual(agentMemory(baseless.state).accountConfigs, []);
  assert.match(baselessResult.warnings.join("\n"), /The account configuration could not be delivered/);
  assert.equal(baselessResult.state, "completed", "a report, not a failure");
});

test("--record-wire leaves the credential out of the wire dump", async (t) => {
  const box = sandbox(t, null);
  withCodingPlanKey(box);
  const events = [];
  await run(box, { text: "use an account model", recordWire: true }, (type, data) => events.push([type, data]));
  const answers = events.filter(([type, data]) => type === "wire" && data.direction === "out" && data.message?.result?.requestAuth !== undefined);
  assert.equal(answers.length, 1);
  assert.deepEqual(answers[0][1].message.result, { headersApplied: true, requestAuth: "<redacted>" });
  assert.equal(JSON.stringify(events).includes(KEY), false, "the key exists only in the answer to the agent");
});

test("--record-wire writes what the agent really sends, except the streamed chunks, with the key still left out", { timeout: 10_000 }, async (t) => {
  const box = sandbox(t, null);
  withCodingPlanKey(box);
  const lines = [];
  // The reporter is what --record-wire writes through; the run is one with a subagent, whose
  // telemetry the fake agent sends like the real one does.
  const reporter = createReporter({ appendWire: (line) => lines.push(line) });
  await run(box, { text: "launch a background job", recordWire: true }, (type, data) => reporter.onEvent(type, data));

  const dumped = lines.map((line) => JSON.parse(line));
  assert.equal(dumped[0].dir, "note");
  assert.equal(dumped.some((frame) => frame.params?.kind === "stream.chunk"), false, "the chunk notifications are left out");
  assert.equal(dumped.filter((frame) => frame.params?.kind === "usage.delta").length, 2, "the rest of the telemetry is kept");
  assert.ok(dumped.some((frame) => frame.method === "session/send" && frame.dir === "out"));
  assert.equal(lines.join("").includes(KEY), false, "the key is in none of the lines");
});


test("account models: a run that picks its model with --model still has them, and says nothing", async (t) => {
  // Measured on ZCode 0.18.4: the answer to session/setModel lists the chosen model and nothing
  // else, so a bridge that reads the session's model list off that answer would report the
  // account models as missing after every --model.
  const box = sandbox(t, null);
  withCodingPlanKey(box);
  const result = await run(box, { text: "use an account model", model: "bigmodel-api/GLM-5.4$low" });
  assert.deepEqual(result.model, { providerId: "bigmodel-api", modelId: "GLM-5.4", options: { reasoningLevel: "low" } });
  assert.deepEqual(result.warnings, []);
  assert.equal(agentMemory(box.state).headerAnswers[0].hasKey, true, "the credential request was still answered");
});

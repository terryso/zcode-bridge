// Whole-chain tests against the fake agent (test/fixtures/fake-agent.mjs): what a task hands to
// ZCode, what comes back in the result document, and the two decisions the bridge makes on the
// user's behalf — workspace MCP trust and plan-mode permissions.

import { describe, it, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BRIDGE_ENV } from "../../src/env.js";
import {
  QUOTA_CONTINUE_PROMPT,
  changeMcpTrust,
  executeTask,
  fetchMcpStatus,
  hookWarnings,
  mergeAttempts,
  quotaFailure,
  resumedFromPlan,
  retryWarnings,
  startAgent,
} from "../../src/bridge.js";
import { RunStore, bridgeHome } from "../../src/runs.js";
import { createReporter, describeEvent } from "../../src/reporter.js";
import { EMPTY_LIST_PLACEHOLDER } from "../../src/mcp.js";
import { PLAN_MCP_DENY_REASON } from "../../src/host.js";
import { EXIT } from "../../src/result.js";
import { openSession, runTurn, workspaceRef } from "../../src/session.js";
import { HOST_REQUEST } from "../../src/protocol.js";
import { InteractionControl } from "../../src/interactive.js";
import { createLocationCache } from "../../src/plan-login.js";
import { markExhausted, readQuotaState } from "../../src/quota.js";
import { OTHER_KEY, PAT, SECRETS, STORE_KEY, filesUnder, localClock, tokenEndpoint, writeStore } from "../fixtures/login-store.mjs";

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
    // The bridge's own directory: where it remembers which credential is out of quota.
    ZCODE_BRIDGE_HOME: join(root, "bridge"),
    FAKE_AGENT_STATE: state,
  };
  return { root, home, repo, env, state };
}

/** What the fake agent was asked and what it remembers. */
const agentMemory = (path) => JSON.parse(readFileSync(path, "utf8"));

async function run(sandboxed, request, onEvent = () => {}, signal, options = {}) {
  return executeTask(
    // A continued session gets no mode unless the test asks for one, exactly like the CLI.
    { text: "use the workspace tool", cwd: sandboxed.repo, ...("mode" in request ? {} : { mode: "yolo" }), ...request },
    { env: sandboxed.env, onEvent, signal, ...options },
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

it("project hooks ZCode did not run are named in warnings; hooks that ran are not mistaken for them", { timeout: 10_000 }, async (t) => {
  const box = sandbox(t, null);
  const events = [];
  const result = await run(box, { text: "skip a project hook" }, (type, data) => events.push([type, data]));
  // The fake agent is a process of its own, so it reports the real path (/private/var on macOS).
  const config = join(realpathSync(box.repo), ".zcode", "config.json");

  // The turn itself is a success: measured on ZCode 4.2.0, the exit code was 0 and nothing said so.
  assert.equal(result.state, "completed");
  assert.deepEqual(result.warnings, [
    `ZCode did not run 2 hooks declared in this project (workspace_hooks_pending_trust): SessionStart (startup) from ${config}; PreToolUse (Bash) from ${config}, 3 times. ` +
      "The task went on without them. ZCode runs a project's hooks only once their declaration is trusted: see ZCode's own \"zcode hooks trust\" command, then start a new session.",
  ]);
  // Said while it happens, once per hook and not once per tool call.
  assert.deepEqual(
    events.filter(([type]) => type === "warning").map(([, data]) => data.message),
    [
      `ZCode did not run the SessionStart (startup) hook declared in ${config} (workspace_hooks_pending_trust).`,
      `ZCode did not run the PreToolUse (Bash) hook declared in ${config} (workspace_hooks_pending_trust).`,
    ],
  );
  assert.equal("skippedHooks" in result, false, "the list itself is not part of the document, the warning is");
});

it("a hook skipped in a run that sent its prompt again counts the skips of both attempts", () => {
  const skipped = (key, count) => ({ key, event: "UserPromptSubmit", source: "/w/.zcode/config.json", reason: "workspace_hooks_pending_trust", count });
  assert.deepEqual(mergeAttempts([{ skippedHooks: [skipped("a", 1)] }, { skippedHooks: [skipped("a", 2), skipped("b", 1)] }]).skippedHooks, [
    skipped("a", 3),
    skipped("b", 1),
  ]);
});

test("hookWarnings: one entry for all the hooks that were left out, each with its event and its file", () => {
  const howTo = "ZCode runs a project's hooks only once their declaration is trusted: see ZCode's own \"zcode hooks trust\" command, then start a new session.";
  assert.deepEqual(hookWarnings([]), []);
  assert.deepEqual(
    hookWarnings([{ key: "a", event: "SessionStart", source: "/w/.zcode/config.json", reason: "workspace_hooks_pending_trust", count: 1 }]),
    [
      `ZCode did not run the SessionStart hook declared in /w/.zcode/config.json (workspace_hooks_pending_trust). The task went on without the hook. ${howTo}`,
    ],
  );
  // One hook that was left out more than once says how often, as the list for several does.
  assert.deepEqual(
    hookWarnings([{ key: "a", event: "PreToolUse", source: "/w/.zcode/config.json", reason: "workspace_hooks_pending_trust", count: 4, matcher: "Bash" }]),
    [
      `ZCode did not run the PreToolUse (Bash) hook declared in /w/.zcode/config.json (workspace_hooks_pending_trust). It was left out 4 times. The task went on without the hook. ${howTo}`,
    ],
  );
  // Several: every reason, every hook with its file, and how often it was left out.
  assert.deepEqual(
    hookWarnings([
      { key: "a", event: "SessionStart", source: "/w/.zcode/config.json", reason: "workspace_hooks_pending_trust", count: 1 },
      { key: "b", event: "PreToolUse", source: "/w/.zcode/config.json", reason: "workspace_hooks_pending_trust", count: 4, matcher: "Bash" },
      { key: "c", event: "Stop", source: "/w/zcode.json", reason: "workspace_hooks_revoked", count: 1 },
    ]),
    [
      `ZCode did not run 3 hooks declared in this project (workspace_hooks_pending_trust, workspace_hooks_revoked): SessionStart from /w/.zcode/config.json; ` +
        `PreToolUse (Bash) from /w/.zcode/config.json, 4 times; Stop from /w/zcode.json. The task went on without them. ${howTo}`,
    ],
  );
  // A long list is cut, and one without a file still names the event.
  const many = Array.from({ length: 9 }, (_, index) => ({ key: `k${index}`, event: "PreToolUse", source: null, reason: "r", count: 1, matcher: `m${index}` }));
  const [cut] = hookWarnings(many);
  assert.match(cut, /ZCode did not run 9 hooks declared in this project \(r\): PreToolUse \(m0\); PreToolUse \(m1\); .* PreToolUse \(m7\); and 1 more\. The task went on without them\. /);
  assert.doesNotMatch(cut, /m8\)/);
  // A reason that trust would not fix gets no advice to trust: the entry says it was ZCode's decision.
  const notTrust = "That was ZCode's decision, for the reason in brackets; the bridge has no part in it.";
  assert.deepEqual(
    hookWarnings([{ key: "p", event: "PreToolUse", source: "/w/.zcode/config.json", reason: "workspace_hooks_blocked_by_policy", count: 2, matcher: "Bash" }]),
    [
      `ZCode did not run the PreToolUse (Bash) hook declared in /w/.zcode/config.json (workspace_hooks_blocked_by_policy). It was left out 2 times. The task went on without the hook. ${notTrust}`,
    ],
  );
  // One such hook among the rest is enough: what the entry says then has to hold for all of them.
  const [mixed] = hookWarnings([
    { key: "a", event: "SessionStart", source: "/w/.zcode/config.json", reason: "workspace_hooks_pending_trust", count: 1 },
    { key: "d", event: "Stop", source: "/w/.zcode/config.json", reason: "workspace_hooks_feature_disabled", count: 1 },
  ]);
  assert.match(mixed, /\(workspace_hooks_pending_trust, workspace_hooks_feature_disabled\): SessionStart from \/w\/\.zcode\/config\.json; Stop from \/w\/\.zcode\/config\.json\. The task went on without them\. /);
  assert.ok(mixed.endsWith(notTrust), mixed);
  assert.doesNotMatch(mixed, /zcode hooks trust/);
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

// ---- which quota a run spends ---------------------------------------------------------------------

/** The fake agent's reset time for a refused quota (FAKE_AGENT_QUOTA_RESET): 2099-01-01 15:45 in Beijing. */
const QUOTA_BACK_AT = Date.UTC(2099, 0, 1, 7, 45, 0);
const quotaEvents = (events) => events.filter(([type]) => type === "quota").map(([, { at, ...data }]) => data);
/** The `account` events about a credential; the one that says the account state was delivered is left out. */
const accountEvents = (events) => events.filter(([type, data]) => type === "account" && !data.pushed).map(([, data]) => data);
/** No secret, in any of these records. */
function holdsNoSecret(records, where) {
  for (const record of records) {
    const text = typeof record === "string" ? record : JSON.stringify(record);
    for (const secret of SECRETS) {
      assert.equal(text.includes(secret), false, `${secret.slice(0, 12)}… is in ${where}`);
    }
  }
}
/** What the bridge itself wrote under a sandbox: its quota note, and the key's location. Empty until there is one. */
const bridgeFiles = (box) => {
  try {
    return filesUnder(bridgeHome(box.env));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
};
/** Resolves once `condition` holds; fails the test after five seconds. */
async function until(condition, what) {
  const limit = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > limit) throw new Error(`timed out waiting for ${what}`);
    await new Promise((settle) => setTimeout(settle, 10));
  }
}

/** A ZCode home with a coding plan key (withCodingPlanKey) and a signed-in personal account. */
function withBothCredentials(box) {
  withCodingPlanKey(box);
  return writeStore(join(box.home, ".zcode", "v2"));
}

/**
 * What stands in for the Keychain and for BigModel's login API during a run: the store is read
 * with `key`, or not at all when the Keychain answers `reason`, and every request for a token is
 * answered from the fixture. `clock` is the bridge's own; a test that freezes time passes it as
 * `io.now`.
 */
function loginStandins(root, { key = STORE_KEY, reason = null } = {}) {
  const api = tokenEndpoint();
  let keychainReads = 0;
  const clock = { at: Date.now() };
  const io = {
    readSealingKey: async () => {
      keychainReads += 1;
      return reason ? { key: null, reason } : { key, reason: null };
    },
    request: api.request,
    location: createLocationCache(join(root, "plan-key-location.json")),
  };
  return { api, io, clock, keychainReads: () => keychainReads };
}

test("by default a run spends the personal account's quota: a short-lived token answers the credential request", async (t) => {
  const box = sandbox(t, null);
  withBothCredentials(box);
  const standins = loginStandins(box.root);
  const events = [];
  const result = await run(box, { text: "use an account model" }, (type, data) => events.push([type, data]), undefined, { io: standins.io });

  assert.deepEqual([result.state, result.credentialSources, result.warnings], ["completed", ["login"], []], "the default way needs no warning");
  assert.deepEqual(agentMemory(box.state).headerAnswers, [{ headersApplied: true, hasKey: true }]);
  assert.deepEqual(accountEvents(events), [{ answered: true, providerId: ACCOUNT, source: "login" }]);
  assert.deepEqual([standins.keychainReads(), standins.api.mints()], [1, 1]);
  holdsNoSecret([result, events, agentMemory(box.state)], "the result, the events or what the agent remembers");
  holdsNoSecret(bridgeFiles(box), "a file the bridge wrote"); // ZCode's own files hold ZCode's own key: not the bridge's doing
  assert.deepEqual(readQuotaState(bridgeHome(box.env)), {});
});

test("the personal account's quota is used up: the run goes on with the API key, and the prompt is sent again in the same session", async (t) => {
  const box = sandbox(t, null);
  withBothCredentials(box);
  box.env.FAKE_AGENT_QUOTA_ON = PAT; // every request made with the token is refused
  const standins = loginStandins(box.root);
  const events = [];
  const result = await run(box, { text: "use an account model" }, (type, data) => events.push([type, data]), undefined, { io: standins.io });
  const memory = agentMemory(box.state);

  assert.deepEqual(
    [result.state, result.resultType, result.exitCode, result.turnCount, result.credentialSources, result.response],
    ["completed", "success", EXIT.completed, 2, ["login", "api-key"], "fake answer"],
  );
  assert.deepEqual(memory.prompts, ["use an account model", "use an account model"], "nothing had been done: the prompt again, not a request to continue");
  assert.equal(memory.creates.length, 1, "in the session the first attempt ran in");
  assert.deepEqual(memory.headerAnswers, [{ headersApplied: true, hasKey: true }, { headersApplied: true, hasKey: true }]);
  assert.deepEqual(quotaEvents(events), [{ phase: "switched", from: "login", source: "login", code: "1308", until: QUOTA_BACK_AT, to: "api-key" }]);
  assert.deepEqual(result.warnings, [
    `ZCode refused a model request with error 1308: the personal account's quota is exhausted until ${localClock(QUOTA_BACK_AT)}. ` +
      "The run went on with the coding plan API key.",
  ]);
  // Remembered for the next run: the source, the time, the code.
  const state = readQuotaState(bridgeHome(box.env));
  assert.deepEqual(Object.keys(state), ["login"]);
  assert.deepEqual([state.login.exhaustedUntil, state.login.code], ["2099-01-01T07:45:00.000Z", "1308"]);
  assert.ok(Number.isFinite(Date.parse(state.login.at)));
  holdsNoSecret([result, events, memory, ...bridgeFiles(box)], "a record, or a file the bridge wrote after the switch");
});

test("with every credential refused the run fails with ZCode's own error, after trying each once", async (t) => {
  const box = sandbox(t, null);
  withBothCredentials(box);
  box.env.FAKE_AGENT_QUOTA_ON = `${PAT},${KEY}`; // the token and the API key
  const standins = loginStandins(box.root);
  const events = [];
  const result = await run(box, { text: "use an account model" }, (type, data) => events.push([type, data]), undefined, { io: standins.io });

  assert.deepEqual([result.state, result.exitCode, result.turnCount, result.credentialSources], ["failed", EXIT.taskFailed, 2, ["login", "api-key"]]);
  assert.deepEqual([result.error.code, result.error.message], ["1308", "[1308][已达到 5 小时的使用上限。您的限额将在 2099-01-01 15:45:00 重置。][202612101520375fdacd98d72945ec]"]);
  assert.deepEqual(
    quotaEvents(events).map(({ phase, source, to }) => [phase, source, to]),
    [["switched", "login", "api-key"], ["exhausted", "api-key", null]],
    "said once each: the refusal reaches the bridge twice, in telemetry and when the turn ends",
  );
  const back = localClock(QUOTA_BACK_AT);
  assert.deepEqual(result.warnings, [
    `ZCode refused a model request with error 1308: the personal account's quota is exhausted until ${back}. The run went on with the coding plan API key.`,
    `Every credential is out of quota: the personal account until ${back}, the coding plan API key until ${back}. A run started before then fails the same way.`,
  ]);

  // A run started before the quota comes back: the first credential gets to say so itself — the
  // note may be stale — and there is nothing to send the prompt again on.
  const later = [];
  const again = await run(box, { text: "use an account model" }, (type, data) => later.push([type, data]), undefined, { io: standins.io });
  assert.deepEqual([again.state, again.turnCount, again.credentialSources], ["failed", 1, ["login"]]);
  assert.deepEqual(
    quotaEvents(later).map(({ phase, source, to }) => [phase, source, to]),
    [["exhausted", "login", null]],
  );
  assert.deepEqual(again.warnings, [result.warnings[1]]);
});

test("a later run, before the quota comes back, starts on the API key and says why", async (t) => {
  const box = sandbox(t, null);
  withBothCredentials(box);
  const until = Date.now() + 3_600_000;
  markExhausted(bridgeHome(box.env), "login", { until, code: "1308" });
  const standins = loginStandins(box.root);
  const events = [];
  const result = await run(box, { text: "use an account model" }, (type, data) => events.push([type, data]), undefined, { io: standins.io });

  assert.deepEqual([result.state, result.turnCount, result.credentialSources], ["completed", 1, ["api-key"]], "no turn is lost to a refusal first");
  assert.deepEqual([standins.keychainReads(), standins.api.mints()], [0, 0], "the account is not asked at all before its time");
  assert.deepEqual(quotaEvents(events), [{ phase: "skipped", source: "login", until, to: "api-key" }]);
  assert.deepEqual(result.warnings, [
    `This run did not start on the personal account: an earlier run found its quota exhausted until ${localClock(until)}, ` +
      "so it used the coding plan API key instead.",
  ]);
});

test("a subagent's request refused for quota switches the credential while the run is on; nothing is sent again", async (t) => {
  const box = sandbox(t, null);
  withBothCredentials(box);
  box.env.FAKE_AGENT_QUOTA_ON = PAT;
  const standins = loginStandins(box.root);
  const events = [];
  const result = await run(box, { text: "launch a background job that is out of quota" }, (type, data) => events.push([type, data]), undefined, {
    io: standins.io,
  });

  assert.deepEqual([result.state, result.turnCount, result.credentialSources, result.response], ["completed", 2, ["login", "api-key"], "background answer"]);
  assert.deepEqual(agentMemory(box.state).prompts, ["launch a background job that is out of quota"], "the session's own turn did not fail: the prompt is not sent again");
  assert.equal(result.subagentUsage, null, "the subagent's request was refused, so it used nothing");
  assert.deepEqual(quotaEvents(events), [
    { phase: "switched", from: "login", source: "login", code: "1308", until: QUOTA_BACK_AT, to: "api-key", agentType: "fake-worker" },
  ]);
  assert.deepEqual(result.warnings, [
    `ZCode refused a model request with error 1308: the personal account's quota is exhausted until ${localClock(QUOTA_BACK_AT)}. ` +
      "The run went on with the coding plan API key.",
  ]);

  // Asked for the personal account alone, the run fails when its own next request is refused.
  const alone = sandbox(t, null);
  withBothCredentials(alone);
  alone.env.FAKE_AGENT_QUOTA_ON = PAT;
  const aloneStandins = loginStandins(alone.root);
  const failed = await run(alone, { text: "launch a background job that is out of quota", credential: "login" }, undefined, undefined, { io: aloneStandins.io });
  assert.deepEqual([failed.state, failed.error.code, failed.credentialSources, agentMemory(alone.state).prompts.length], ["failed", "1308", ["login"], 1]);
});

test("a turn that had begun to work when the quota ran out is asked to continue, not to start over", async (t) => {
  const box = sandbox(t, null);
  withBothCredentials(box);
  Object.assign(box.env, { FAKE_AGENT_QUOTA_ON: PAT, FAKE_AGENT_TOOL_BEFORE: "1" });
  const events = [];
  const result = await run(box, { text: "use an account model" }, (type, data) => events.push([type, data]), undefined, { io: loginStandins(box.root).io });

  assert.deepEqual([result.state, result.turnCount, result.credentialSources], ["completed", 2, ["login", "api-key"]]);
  assert.deepEqual(agentMemory(box.state).prompts, ["use an account model", QUOTA_CONTINUE_PROMPT]);
  assert.deepEqual(
    result.toolCalls.map(({ tool, toolCallId }) => [tool, toolCallId]),
    [["Read", "call_before"]],
    "what the first attempt did is part of the run, and is not done a second time",
  );
});

test("a quota failure after the run's time ran out is not tried on the other credential", async (t) => {
  const box = sandbox(t, null);
  withBothCredentials(box);
  box.env.FAKE_AGENT_QUOTA_ON = PAT;
  const standins = loginStandins(box.root);
  // The bridge's clock: it jumps two minutes ahead the moment the refusal is dealt with, past the
  // run's one minute.
  const io = { ...standins.io, now: () => standins.clock.at };
  const result = await run(
    box,
    { text: "use an account model", timeoutMs: 60_000 },
    (type) => {
      if (type === "quota") standins.clock.at += 120_000;
    },
    undefined,
    { io },
  );

  assert.deepEqual([result.state, result.resultType, result.stopReason, result.turnCount, result.credentialSources], ["failed", "failed", null, 1, ["login"]]);
  assert.deepEqual(result.warnings, [
    `ZCode refused a model request with error 1308: the personal account's quota is exhausted until ${localClock(QUOTA_BACK_AT)}. ` +
      "The run ended before a request was made on the coding plan API key.",
  ]);
});

test("the Keychain says no: the run goes on with the API key, and the result and the log say why", async (t) => {
  const box = sandbox(t, null);
  withBothCredentials(box);
  const standins = loginStandins(box.root, { reason: "keychain-denied" });
  const events = [];
  const result = await run(box, { text: "use an account model" }, (type, data) => events.push([type, data]), undefined, { io: standins.io });

  assert.deepEqual([result.state, result.credentialSources], ["completed", ["api-key"]]);
  assert.deepEqual(result.warnings, [
    "The personal account could not be used (macOS did not let zcode-bridge read the key that seals ZCode's credential store), " +
      "so the run went on with the coding plan API key.",
  ]);
  assert.deepEqual(accountEvents(events), [
    { source: "login", failed: true, reason: "keychain-denied", next: "api-key" },
    { answered: true, providerId: ACCOUNT, source: "api-key" },
  ]);
  assert.deepEqual([standins.keychainReads(), standins.api.mints()], [1, 0], "asked once, then left alone");

  // The Keychain's key is not the one that sealed the store, or a value in the store is damaged:
  // the same run, in other words — the reason tells the two apart.
  const otherKey = sandbox(t, null);
  withBothCredentials(otherKey);
  const otherResult = await run(otherKey, { text: "use an account model" }, undefined, undefined, { io: loginStandins(otherKey.root, { key: OTHER_KEY }).io });
  assert.deepEqual([otherResult.state, otherResult.credentialSources], ["completed", ["api-key"]]);
  assert.deepEqual(otherResult.warnings, [
    "The personal account could not be used (the key in the macOS Keychain is not the one that sealed ZCode's credential store), " +
      "so the run went on with the coding plan API key.",
  ]);

  const damaged = sandbox(t, null);
  withBothCredentials(damaged);
  writeFileSync(join(damaged.home, ".zcode", "v2", "credentials.json"), "{not json");
  const damagedResult = await run(damaged, { text: "use an account model" }, undefined, undefined, { io: loginStandins(damaged.root).io });
  assert.deepEqual([damagedResult.state, damagedResult.credentialSources], ["completed", ["api-key"]]);
  assert.deepEqual(damagedResult.warnings, ["The personal account could not be used (ZCode's credential store could not be opened), so the run went on with the coding plan API key."]);
});

test("a Keychain question still open when the agent goes away is taken back, and nothing is written to the dead agent", { timeout: 15_000 }, async (t) => {
  const box = sandbox(t, null);
  withBothCredentials(box);
  // The Keychain while macOS shows its dialog: it answers only once the question is taken back.
  let question = null;
  const standins = loginStandins(box.root);
  const io = {
    ...standins.io,
    readSealingKey: (file, { signal }) =>
      new Promise((settle) => {
        question = signal;
        signal.addEventListener("abort", () => settle({ key: null, reason: "keychain-cancelled" }), { once: true });
      }),
  };
  const controller = new AbortController();
  const events = [];
  const running = run(box, { text: "use an account model" }, (type, data) => events.push([type, data]), controller.signal, { io });
  await until(() => question !== null, "the agent asks for the credential");
  controller.abort(); // Ctrl-C while the dialog is up
  const result = await running;
  await until(() => question.aborted, "the question is taken back once the agent is gone");
  await new Promise((settle) => setImmediate(settle)); // the answer that was in the making arrives late

  assert.deepEqual([result.state, result.resultType, result.stopReason, result.exitCode], ["stopped", "cancelled", "stopped", EXIT.stopped]);
  assert.deepEqual([result.credentialSources, result.warnings, accountEvents(events)], [[], [], []], "a run that was stopped neither switched nor failed: nothing to report");
  assert.deepEqual(agentMemory(box.state).headerAnswers, [], "the agent never got an answer");
  // Nothing is left unhandled: the test runner would take an unhandled rejection for a failure here
  // (verify-lifecycle, F3).
});

test("--credential api-key keeps a run away from the personal account; --credential login has nothing to fall back on", async (t) => {
  const keyBox = sandbox(t, null);
  withBothCredentials(keyBox);
  keyBox.env.FAKE_AGENT_QUOTA_ON = PAT;
  const untouched = {
    readSealingKey: async () => {
      throw new Error("--credential api-key must not read the Keychain");
    },
    request: async () => {
      throw new Error("--credential api-key must not ask BigModel for a token");
    },
  };
  const keyResult = await run(keyBox, { text: "use an account model", credential: "api-key" }, undefined, undefined, { io: untouched });
  assert.deepEqual([keyResult.state, keyResult.credentialSources, keyResult.warnings], ["completed", ["api-key"], []], "the token's refusal does not touch a run that never uses it");

  const loginBox = sandbox(t, null);
  withBothCredentials(loginBox);
  loginBox.env.FAKE_AGENT_QUOTA_ON = PAT;
  const standins = loginStandins(loginBox.root);
  const loginResult = await run(loginBox, { text: "use an account model", credential: "login" }, undefined, undefined, { io: standins.io });
  assert.deepEqual([loginResult.state, loginResult.turnCount, loginResult.credentialSources], ["failed", 1, ["login"]], "nothing to send the prompt again on");
  assert.deepEqual(loginResult.warnings, [
    `The personal account's quota is exhausted until ${localClock(QUOTA_BACK_AT)}, and this run was asked for no other credential (--credential login).`,
  ]);

  for (const credential of ["Auto", "both", ""]) {
    await assert.rejects(run(sandbox(t, null), { text: "x", credential }), { kind: "usage", message: /--credential/ });
  }
});

test("--record-wire leaves the minted token out of the wire dump, like the API key", async (t) => {
  const box = sandbox(t, null);
  withBothCredentials(box);
  const events = [];
  await run(box, { text: "use an account model", recordWire: true }, (type, data) => events.push([type, data]), undefined, { io: loginStandins(box.root).io });
  const answers = events.filter(([type, data]) => type === "wire" && data.direction === "out" && data.message?.result?.requestAuth !== undefined);
  assert.deepEqual(
    answers.map(([, data]) => data.message.result),
    [{ headersApplied: true, requestAuth: "<redacted>" }],
  );
  holdsNoSecret([events], "the wire events");

  // And out of the dump as the reporter writes it.
  const lines = [];
  const reporter = createReporter({ appendWire: (line) => lines.push(line) });
  await run(box, { text: "use an account model", recordWire: true }, (type, data) => reporter.onEvent(type, data), undefined, {
    io: loginStandins(box.root).io,
  });
  assert.ok(lines.some((line) => line.includes('"requestAuth":"<redacted>"')), "the answer is in the dump, redacted");
  holdsNoSecret(lines, "the wire dump");
});

test("the log lines for a credential that was skipped, switched or could not be used", () => {
  const until = Date.UTC(2026, 11, 10, 7, 45, 0);
  const back = localClock(until);
  const lines = [
    ["quota", { phase: "skipped", source: "login", until, to: "api-key" }],
    ["quota", { phase: "switched", source: "login", code: "1308", until, to: "api-key" }],
    ["quota", { phase: "switched", source: "login", code: "1308", until, to: "api-key", agentType: "poteto-worker" }],
    ["quota", { phase: "exhausted", source: "api-key", code: "1308", until, to: null }],
    ["account", { source: "login", failed: true, reason: "keychain-denied", next: "api-key" }],
    ["account", { source: "login", failed: true, reason: "keychain-timeout", next: null }],
    ["account", { answered: false, providerId: ACCOUNT, mode: "individual-coding-plan", reason: "no_credential_source" }],
    ["account", { answered: true, providerId: ACCOUNT, source: "login" }],
  ];
  assert.deepEqual(
    lines.map(([type, data]) => describeEvent(type, data)),
    [
      `⚠ the personal account's quota was found exhausted until ${back} (by an earlier run) — going on with the coding plan API key`,
      `⚠ the personal account's quota is exhausted until ${back} (ZCode error 1308) — going on with the coding plan API key`,
      `⚠ poteto-worker: the personal account's quota is exhausted until ${back} (ZCode error 1308) — going on with the coding plan API key`,
      `⚠ the API key's quota is exhausted until ${back} (ZCode error 1308) — no other credential is left`,
      "account models: the personal account could not be used (macOS did not let zcode-bridge read the key that seals ZCode's credential store) — going on with the coding plan API key",
      "account models: the personal account could not be used (the Keychain question was not answered in time) — no other credential is left",
      "account models: no credential for account:bigmodel-individual-coding-plan (individual-coding-plan): no credential is configured",
      null, // delivered and answered are in events.ndjson; they are not news
    ],
  );
});

test("a turn is known to have failed on quota by ZCode's code alone, and not when the caller ended it", () => {
  const message = "[1308][已达到 5 小时的使用上限。您的限额将在 2099-01-01 15:45:00 重置。][x]";
  const failed = (over) => ({ resultType: "failed", stopReason: null, error: { code: "1308", message }, ...over });
  assert.deepEqual(quotaFailure(failed({})), { code: "1308", message, until: Date.UTC(2099, 0, 1, 7, 45, 0) });
  for (const turn of [
    failed({ resultType: "success" }),
    failed({ error: { code: "ECONNRESET", message } }),
    failed({ error: { code: null, message } }),
    failed({ error: null }),
    failed({ stopReason: "timeout" }),
    failed({ stopReason: "stopped" }),
    null,
  ]) {
    assert.equal(quotaFailure(turn), null);
  }
});

test("a run that sent its prompt again is reported as one: the last attempt's result, with what all of them did", () => {
  const attempt = (over) => ({
    ok: true,
    resultType: "success",
    stopReason: null,
    response: "fake answer",
    error: null,
    sessionId: "sess_1",
    inputId: "bridge-1",
    turnId: "turn_1",
    turnCount: 1,
    durationMs: 10,
    usage: { modelRequestCount: 1, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15 },
    subagentUsage: null,
    toolCalls: [],
    fileChanges: [],
    messages: null,
    modelRetries: [],
    ...over,
  });
  const usage = (modelRequestCount, inputTokens, totalTokens) => ({ modelRequestCount, inputTokens, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens });
  const first = attempt({
    ok: false,
    resultType: "failed",
    error: { code: "1308", message: "…" },
    response: "",
    inputId: "the caller's own",
    durationMs: 4,
    usage: null,
    toolCalls: [{ toolCallId: "c1", tool: "Read" }],
    fileChanges: [{ path: "a.js", additions: 3, deletions: 1, toolNames: ["Edit"] }],
    modelRetries: [{ reason: "rate_limited" }],
  });
  const second = attempt({
    turnCount: 2,
    durationMs: 20,
    usage: usage(2, 20, 25),
    toolCalls: [{ toolCallId: "c2", tool: "Bash" }],
    fileChanges: [
      { path: "a.js", additions: 1, deletions: 0, toolNames: ["Write"] },
      { path: "b.js", additions: 7, deletions: 2, toolNames: ["Edit"] },
    ],
  });
  const third = attempt({ turnCount: 1, durationMs: 5, usage: usage(1, 7, 9), subagentUsage: usage(3, 100, 120) });

  const merged = mergeAttempts([first, second, third]);
  assert.deepEqual([merged.ok, merged.resultType, merged.inputId, merged.turnId, merged.response, merged.error], [true, "success", "bridge-1", "turn_1", "fake answer", null], "the last attempt's");
  assert.deepEqual([merged.turnCount, merged.durationMs], [4, 29]);
  // What only the attempts that ran cost; the refused one reported no use and adds nothing.
  assert.deepEqual(merged.usage, { modelRequestCount: 3, inputTokens: 27, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 34 });
  assert.deepEqual(merged.subagentUsage, usage(3, 100, 120));
  assert.deepEqual(merged.toolCalls.map(({ toolCallId }) => toolCallId), ["c1", "c2"]);
  assert.deepEqual(merged.fileChanges, [
    { path: "a.js", additions: 4, deletions: 1, toolNames: ["Edit", "Write"] },
    { path: "b.js", additions: 7, deletions: 2, toolNames: ["Edit"] },
  ]);
  assert.deepEqual(merged.modelRetries, [{ reason: "rate_limited" }]);

  assert.equal(mergeAttempts([second]), second, "one attempt is the report");
  assert.equal(mergeAttempts([]), undefined);
  assert.equal(mergeAttempts([first, undefined]).inputId, "the caller's own", "a turn that never came back is left out");
});

test("runTask accepts a policy snapshot without inheriting the default allow policy", async (t) => {
  const { runTask } = await import("../../src/index.js");
  const box = sandbox(t, null);
  const permissionConfig = { version: 1, allow: [{ toolName: "Bash", input: { command: "/usr/bin/true" } }] };
  const result = await runTask({ text: "permission-config probe", cwd: box.repo, permissionConfig }, { env: box.env });
  assert.equal(result.ok, true);
  assert.deepEqual(result.permissions.map(({ decision, decidedBy }) => [decision, decidedBy]), [
    ["allow", "config"], ["deny", "config"], ["deny", "config"], ["deny", "config"], ["deny", "config"],
  ]);
  const denied = await runTask({ text: "permission-config probe", cwd: box.repo, mode: "plan", permissionConfig: { version: 1, allow: [] } }, { env: box.env });
  assert.equal(denied.permissions.at(-1).decidedBy, "plan");
  assert.equal(denied.permissions.at(-1).decision, "deny");
  await assert.rejects(runTask({ text: "x", cwd: box.repo, permissionConfig, onPermission: () => "allow" }, { env: box.env }), /cannot be combined/);
  // If the agent reports yolo despite the requested Plan mode, abort before sending the task.
  const wrong = sandbox(t, null);
  await assert.rejects(runTask({ text: "permission-config probe", cwd: wrong.repo, mode: "plan", permissionConfig }, {
    env: { ...wrong.env, FAKE_AGENT_PERMISSION_MODE: "yolo" },
  }), /cannot run in yolo/);
  assert.equal(agentMemory(wrong.state).prompts.length, 0);
});

test("interactive quota loss with both fake credentials never switches or replays a submitted question", async (t) => {
  const box=sandbox(t,null);
  withBothCredentials(box);
  box.env.FAKE_AGENT_QUOTA_ON=PAT;
  const standins=loginStandins(box.root);
  const events=[];
  const control=new InteractionControl({runId:"fake-interactive-run",checkpoint:()=>{},emit:(_type,meta)=>{
    const status=control.handle({runId:"fake-interactive-run",deadline:Date.now()+10000,command:"status"});
    const item=status.pending.find((p)=>p.id===meta.id);
    const text=item.question==="Which color?" ? "fake-choice-red-239" : "beta-choice-992";
    const ack=control.handle({runId:"fake-interactive-run",sessionId:meta.sessionId,turnId:meta.turnId,deadline:Date.now()+10000,command:"answer",id:meta.id,opId:meta.id,text});
    assert.equal(ack.ok,true);
  }});
  const result=await run(box,{mode:"guarded",interactive:true,text:"interactive fixture quota-account"},(type,data)=>events.push([type,data]),undefined,{io:standins.io,interaction:control});
  assert.equal(result.state,"failed");
  assert.equal(String(result.error.code),"1308");
  assert.equal(result.turnCount,1);
  assert.deepEqual(result.credentialSources,["login"]);
  assert.deepEqual(agentMemory(box.state).prompts,["interactive fixture quota-account"]);
  assert.deepEqual(agentMemory(box.state).headerAnswers,[{headersApplied:true,hasKey:true}]);
  assert.ok(quotaEvents(events).every((e)=>e.to===null));
  assert.equal(standins.api.mints(),1);
  holdsNoSecret([result,events,agentMemory(box.state),...bridgeFiles(box)],"interactive fake quota evidence");
});

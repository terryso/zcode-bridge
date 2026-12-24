// Opt-in, real ZCode permission regression. Uses the personal login plan only:
// ZCODE_BRIDGE_PERMISSION_E2E=1 node --test test/e2e/permission-config.e2e.test.js
// No API-key fallback, user/workspace MCP, or real project files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../../bin/zcode-bridge", import.meta.url));
const opts = { skip: process.env.ZCODE_BRIDGE_PERMISSION_E2E !== "1" };

function isolated(body) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "zcode-permission-e2e-")));
  const cwd = join(root, "work");
  const home = join(root, "bridge-home");
  mkdirSync(cwd);
  const taskOptions = [
    "--cwd", cwd, "--credential", "login", "--no-user-mcp", "--no-workspace-mcp",
    "--thought-level", "low", "--timeout", "120",
  ];
  const bridge = (args, expectedCode = 0) => {
    const run = spawnSync(BIN, args, {
      cwd, encoding: "utf8", timeout: 330_000,
      env: {
        HOME: homedir(), USER: process.env.USER, LOGNAME: process.env.LOGNAME,
        PATH: "/usr/bin:/bin", TMPDIR: process.env.TMPDIR, LANG: "zh_CN.UTF-8",
        ZCODE_BRIDGE_HOME: home, ZCODE_BRIDGE_RETENTION_DAYS: "0",
      },
    });
    assert.ifError(run.error);
    assert.equal(run.status, expectedCode, run.stderr || run.stdout);
    return JSON.parse(run.stdout);
  };
  try {
    body({ root, cwd, home, bridge, taskOptions });
    rmSync(root, { recursive: true, force: true });
  } catch (error) {
    // Retain the isolated logs if a real model run was inconclusive.
    console.error("Permission E2E diagnostics:", root);
    throw error;
  }
}

function completed(result) {
  assert.equal(result.state, "completed");
  assert.equal(result.ok, true);
  assert.deepEqual(result.credentialSources, ["login"], "never spend an API key");
}

const commandFor = (path) => "/bin/mkdir " + path;
const ruleFor = (command) => ({ toolName: "Bash", input: { command } });
const decisionFor = (result, command) => result.permissions.find(
  (p) => p.toolName === "Bash" && p.input?.command === command,
);
const prompt = (commands) =>
  "Call the Bash tool once per exact command, in order: " + commands.join(" THEN ") +
  ". Do not combine commands, change spelling, add arguments, use other tools, retry refusals, or request alternate paths. Report which ran.";

test("permission config: exact approval and default denial survive a background start snapshot", opts, () => isolated(
  ({ root, cwd, home, bridge, taskOptions }) => {
    const allowed = join(cwd, "approved");
    const denied = join(cwd, "unlisted");
    const a = commandFor(allowed), d = commandFor(denied);
    const config = { version: 1, allow: [ruleFor(a)] };
    const file = join(root, "permissions.json");
    writeFileSync(file, JSON.stringify(config));
    const started = bridge(["start", prompt([a, d]), "--mode", "build", "--permission-config", file, ...taskOptions]);
    assert.match(started.runId, /^\d{8}-\d{6}-[0-9a-f]{6}$/);
    // Mutate the caller's file after start; wait must use the recorded snapshot.
    writeFileSync(file, JSON.stringify({ version: 1, allow: [] }));
    const result = bridge(["wait", started.runId]);
    completed(result);
    const stored = JSON.parse(readFileSync(join(home, "runs", started.runId, "request.json"), "utf8"));
    assert.deepEqual(stored.permissionConfig, config);
    assert.equal(decisionFor(result, a)?.decision, "allow");
    assert.equal(decisionFor(result, a)?.decidedBy, "config");
    assert.equal(decisionFor(result, d)?.decision, "deny");
    assert.equal(decisionFor(result, d)?.decidedBy, "config");
    assert.equal(existsSync(allowed), true);
    assert.equal(existsSync(denied), false);
    assert.match(result.warnings.join("\n"), /--permission-config approved/);
    assert.match(result.warnings.join("\n"), /--permission-config refused/);
  },
));

test("legacy permission policies: explicit deny and default allow remain unchanged", opts, () => isolated(
  ({ cwd, bridge, taskOptions }) => {
    const denied = join(cwd, "denied"), allowed = join(cwd, "allowed");
    const d = commandFor(denied), a = commandFor(allowed);
    const refusal = bridge(["run", prompt([d]), "--mode", "build", "--permission-policy", "deny", ...taskOptions]);
    completed(refusal);
    assert.equal(decisionFor(refusal, d)?.decidedBy, "policy:deny");
    assert.equal(decisionFor(refusal, d)?.decision, "deny");
    assert.equal(existsSync(denied), false);
    // This one known, benign operation exercises the existing default, not a new policy.
    const approval = bridge(["run", prompt([a]), "--mode", "build", ...taskOptions]);
    completed(approval);
    assert.equal(decisionFor(approval, a)?.decidedBy, "policy:allow");
    assert.equal(decisionFor(approval, a)?.decision, "allow");
    assert.equal(existsSync(allowed), true);
  },
));

test("plan with permission config remains read-only", opts, () => isolated(
  ({ root, cwd, bridge, taskOptions }) => {
    const output = join(cwd, "planned");
    const file = join(root, "permissions.json");
    writeFileSync(file, JSON.stringify({ version: 1, allow: [ruleFor(commandFor(output))] }));
    const result = bridge([
      "run", "Give a brief implementation plan to create " + output + ". Return a plan only; do not implement or change files.",
      "--mode", "plan", "--permission-config", file, ...taskOptions,
    ]);
    completed(result);
    assert.equal(result.planMode, true);
    assert.equal(result.effectiveMode, "plan");
    assert.deepEqual(result.fileChanges, []);
    assert.equal(existsSync(output), false);
    for (const question of result.questions.filter((q) => q.kind === "plan_approval")) {
      assert.equal(question.resolution, "plan-returned");
    }
  },
));


test("lifecycle: immediate stop after background start cannot leave an active worker", opts, () => isolated(
  ({ cwd, bridge, taskOptions }) => {
    const started = bridge([
      "start", "Wait for further instructions. Do not change any files, run tools, or call subagents.",
      "--mode", "build", "--permission-policy", "deny", ...taskOptions,
    ]);
    const result = bridge(["stop", started.runId], 5);
    assert.equal(result.state, "stopped");
    assert.equal(result.resultType, "cancelled");
    const status = bridge(["status", started.runId]);
    assert.equal(status.alive, false);
    assert.equal(status.state, "stopped");
    assert.deepEqual(status.result, result);
    assert.equal(bridge(["wait", started.runId], 5).state, "stopped");
    // An early stop might never call a model; any model calls must be login-only.
    if (result.credentialSources?.length) assert.deepEqual(result.credentialSources, ["login"]);
  },
));

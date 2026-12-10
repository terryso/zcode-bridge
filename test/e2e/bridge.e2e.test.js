// End-to-end tests: these start real ZCode tasks through the real launcher, so they need the
// ZCode desktop app, a signed-in account, and they use model quota.
//
//   ZCODE_BRIDGE_E2E=1 npm run test:e2e
//
// Every call runs with a clean environment (no desktop-injected ZCODE_* variables, no node on
// PATH), which is how an external launcher such as another agent would invoke the bridge.
//
// The tasks here spend the coding plan key's quota when the machine has one (see
// `withTestCredential`); one test spends what a task spends by default.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SKIP = process.env.ZCODE_BRIDGE_E2E === "1" ? false : "set ZCODE_BRIDGE_E2E=1 to run (starts real ZCode tasks and uses model quota)";

const BIN = fileURLToPath(new URL("../../bin/zcode-bridge", import.meta.url));
const ECHO_MCP = fileURLToPath(new URL("../fixtures/bridge-echo-mcp.mjs", import.meta.url));
const ROOT = mkdtempSync(join(tmpdir(), "zcode-bridge-e2e-"));
const HOME = join(ROOT, "bridge-home");
const WS = join(ROOT, "repo");
mkdirSync(WS, { recursive: true });

const opts = { skip: SKIP, timeout: 420_000 };

/** Runs the real launcher exactly like an external tool would. */
const CLEAN_ENV = {
  HOME: homedir(),
  USER: process.env.USER,
  LOGNAME: process.env.LOGNAME,
  PATH: "/usr/bin:/bin", // no node here: the launcher must fall back to ZCode's own runtime
  TMPDIR: process.env.TMPDIR,
  LANG: "zh_CN.UTF-8",
  ZCODE_BRIDGE_HOME: HOME,
};

/**
 * The credential the tasks here are asked for: "api-key" once `doctor` has seen one on this
 * machine, null before that and where there is none.
 */
let taskCredential = null;

/**
 * A task spends the personal account's quota by default and falls back to the coding plan key.
 * These tests are about other behaviour, so on a machine that has the key they keep to it: the
 * account's quota is the one the desktop app draws on (it can be used up while the tests run, and
 * a switch sends the prompt again and adds a turn), and where nobody has answered the Keychain
 * question every run would wait for a person. The default itself is the test "run with the
 * default credential".
 */
const withTestCredential = (args) =>
  taskCredential && ["run", "start"].includes(args[0]) && !args.includes("--credential")
    ? [...args, "--credential", taskCredential]
    : args;

function bridge(args, { cwd = WS, input, env = {}, timeoutMs = 400_000, spendDefault = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(BIN, spendDefault ? args : withTestCredential(args), {
      cwd,
      env: { ...CLEAN_ENV, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    // Never leave stdin open: the bridge does not read it unless asked to.
    child.stdin.end(input);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      const parse = () => JSON.parse(stdout);
      resolve({ code, stdout, stderr, json: parse });
    });
  });
}

const sleep = (ms) => new Promise((settle) => setTimeout(settle, ms));

/**
 * `warnings` without the one about retried model requests. The plan throttles parallel model
 * requests, so any run can be retried (HTTP 429) on a busy day; that is news about the plan, not
 * about what the run did.
 */
const warningsWithoutRetries = (result) =>
  result.warnings.filter((warning) => !/^ZCode retried \d+ model requests? that (was|were) rate-limited/.test(warning));

/**
 * The warnings that say which credential a run spent: the account was found out of quota by an
 * earlier run, or could not be used, or was refused while the run was on. They depend on the
 * machine and the day, like the one about retries.
 */
const CREDENTIAL_WARNING =
  /^(This run did not start on |The personal account could not be used \(|ZCode refused a model request with error 1308: )/;

const LONG_TASK =
  "在当前目录创建 slow.py：每 10 秒打印一行进度，共持续 150 秒。然后前台运行它，等它跑完后告诉我 done。不要用后台方式运行。";

test.after(() => rmSync(ROOT, { recursive: true, force: true }));

let sessionId = null;

test("doctor passes in a clean environment", opts, async () => {
  const run = await bridge(["doctor"]);
  assert.equal(run.code, 0, run.stderr || run.stdout);
  const report = run.json();
  assert.equal(report.ok, true);
  assert.equal(report.probe.ok, true);
  assert.equal(report.zcode.agent.source, "app-bundle");
  assert.ok(report.provider.builtinConfig.endsWith("zcode-builtin.json"));
  // Whether a task can offer account-plan models, and where each credential would come from — never
  // a credential. `keychainItem` is asked of the Keychain without reading the key, so no dialog.
  const account = report.provider.accountModels;
  assert.equal(typeof account.enabled, "boolean");
  if (account.enabled) {
    assert.ok(account.credentials.login || account.credentials["api-key"], JSON.stringify(account));
    assert.deepEqual(Object.keys(account.credentials.login ?? { store: 0, keychainItem: 0 }).sort(), ["keychainItem", "store"]);
    assert.ok([true, false, null].includes(account.credentials.login?.keychainItem));
    assert.deepEqual(Object.keys(account.credentials["api-key"] ?? { from: 0 }), ["from"]);
  }
  for (const field of ["apiKey", "requestAuth"]) {
    assert.equal(JSON.stringify(report).includes(`"${field}"`), false, `the report never carries a credential field (${field})`);
  }
  // What the tasks below are asked for (see withTestCredential).
  taskCredential = account.credentials["api-key"] ? "api-key" : null;
});

test("run: a new session executes a task with tools and returns a structured result", opts, async () => {
  const run = await bridge([
    "run",
    "在当前目录创建文件 hello.py，内容为一行打印 hello 的 Python 代码，然后运行它并把输出原样告诉我。",
    "--cwd",
    WS,
  ]);
  assert.equal(run.code, 0, run.stderr || run.stdout);
  const result = run.json();
  assert.equal(result.schema, "zcode-bridge/run-result/1");
  assert.equal(result.state, "completed");
  assert.equal(result.ok, true);
  assert.equal(result.resultType, "success");
  assert.match(result.response, /hello/);
  assert.equal(result.permissionMode, "guarded", "new sessions default to guarded");
  assert.equal(result.mode, "guarded");
  assert.equal(result.continuedSession, false);
  assert.equal(result.cwd, WS);
  assert.equal(result.model.providerId.length > 0, true);
  // GLM-5.4 runs at "high" unless the caller says otherwise (ZCode's own default is "max").
  if (result.model.modelId === "GLM-5.4") assert.equal(result.model.options.reasoningLevel, "high");
  assert.equal(result.turnCount, 1, "no background work: the prompt's own turn is the whole run");
  assert.ok(result.durationMs > 0);
  assert.ok(result.usage.totalTokens > 0);
  assert.ok(result.toolCalls.length >= 2, "Write + Bash");
  assert.deepEqual([...new Set(result.toolCalls.map((call) => call.tool))].sort(), ["Bash", "Write"]);
  assert.ok(result.toolCalls.every((call) => call.status === "completed" && call.title && call.input));
  assert.equal(result.fileChanges.length, 1);
  assert.ok(result.fileChanges[0].path.endsWith("hello.py"));
  assert.equal(result.permissions.length, 0, "guarded asks only about commands on its dangerous list; this task runs none");
  // What ZCode retried is reported as measured; a run that was rate-limited is still a clean run.
  for (const warning of result.warnings) {
    assert.match(warning, /^ZCode retried \d+ model requests? that (was|were) rate-limited \(HTTP 429\): main session \d+\. The run took longer because of it\.$/);
  }
  assert.deepEqual(warningsWithoutRetries(result), []);
  assert.equal(result.subagentUsage, null, "no subagent ran");
  assert.equal(existsSync(join(WS, "hello.py")), true, "the task really changed the workspace");
  sessionId = result.sessionId;

  // Everything needed to audit the run is on disk.
  assert.ok(existsSync(result.files.events));
  const shown = (await bridge(["show", result.runId])).json();
  assert.ok(shown.transcript.length >= 2);
  assert.ok(shown.transcript.some((entry) => entry.role === "user" && entry.text.includes("hello.py")));
  const log = await bridge(["log", result.runId]);
  assert.match(log.stdout, /session .* created/);
  assert.match(log.stdout, /done in .*tool calls?/);
  const list = (await bridge(["list"])).json();
  assert.equal(list.runs[0].runId, result.runId);
});

test("run with the default credential: the result says which quota was spent, and a switch is reported", opts, async () => {
  // The one task here that spends what a task spends by default: the personal account's quota,
  // then the coding plan key's when the account cannot be used or is out of quota. It holds either
  // way, so it needs neither quota on the account nor somebody at the Keychain dialog — where
  // nobody has answered that dialog yet, the run waits for it (up to 2 minutes) and goes on.
  const run = await bridge(["run", "只回复 OK。", "--cwd", WS], { spendDefault: true });
  assert.equal(run.code, 0, run.stderr || run.stdout);
  const result = run.json();
  assert.equal(result.state, "completed");
  assert.match(result.response, /OK/);
  const sources = result.credentialSources;
  assert.ok(Array.isArray(sources) && sources.length >= 1, JSON.stringify(sources));
  assert.deepEqual([...sources].filter((name) => !["login", "api-key"].includes(name)), [], "only the two the bridge knows");
  assert.equal(new Set(sources).size, sources.length, "each is named once, in the order it was used");
  const warnings = warningsWithoutRetries(result);
  const credentialWarnings = warnings.filter((warning) => CREDENTIAL_WARNING.test(warning));
  assert.deepEqual(warnings.filter((warning) => !CREDENTIAL_WARNING.test(warning)), [], warnings.join("\n"));
  if (sources.length === 2) {
    // Seen on 2026-12-10: the account answered 1308, the run went on with the key.
    assert.deepEqual(sources, ["login", "api-key"]);
    assert.equal(credentialWarnings.length, 1, credentialWarnings.join("\n"));
    assert.match(
      credentialWarnings[0],
      /^ZCode refused a model request with error 1308: the personal account's quota is exhausted until .+\. The run went on with the coding plan API key\.$/,
    );
    assert.equal(result.turnCount, 2, "the prompt was sent again in the same session");
    assert.match(run.stderr, /— going on with the coding plan API key/);
  } else if (sources[0] === "api-key") {
    assert.equal(credentialWarnings.length, 1, credentialWarnings.join("\n"));
    assert.match(
      credentialWarnings[0],
      /^(This run did not start on the personal account: an earlier run found its quota exhausted until .+, so it used the coding plan API key instead\.|The personal account could not be used \(.+\), so the run went on with the coding plan API key\.)$/,
    );
  } else {
    assert.deepEqual([sources, credentialWarnings], [["login"], []], "the account served the run: nothing to warn about");
  }
});

test("run --session: a later process continues the same session with its context", opts, async () => {
  assert.ok(sessionId, "depends on the previous test");
  const run = await bridge(["run", "刚才你创建的脚本文件名是什么？只回答文件名。", "--cwd", WS, "--session", sessionId]);
  assert.equal(run.code, 0, run.stderr || run.stdout);
  const result = run.json();
  assert.equal(result.sessionId, sessionId);
  assert.equal(result.continuedSession, true);
  assert.equal(result.permissionMode, "guarded", "the session's mode survives the restart");
  assert.equal(result.mode, null, "no --mode given: nothing was requested or changed");
  assert.match(result.response, /hello\.py/);
  assert.equal(result.toolCalls.length, 0, "answered from memory: cheaper than re-reading the file");
});

test("start / status / log / wait: a task runs in the background and survives its launcher", opts, async () => {
  const started = await bridge(["start", "在当前目录创建文件 background.txt，内容为 from background，然后用一句话确认。", "--cwd", WS]);
  assert.equal(started.code, 0, started.stderr || started.stdout);
  const { runId, next } = started.json();
  assert.match(runId, /^\d{8}-\d{6}-[0-9a-f]{6}$/);
  assert.equal(started.json().sessionId, null);

  // The launcher has already exited; poll until the task is done.
  let status;
  for (let attempt = 0; attempt < 400; attempt += 1) {
    status = (await bridge(["status", runId])).json();
    if (status.result || !status.alive) break;
    await sleep(1000);
  }
  assert.ok(status.result, `background task did not finish in time; status=${JSON.stringify(status)}`);
  assert.equal(status.state, "completed");

  const waited = await bridge(["wait", runId]);
  assert.equal(waited.code, 0);
  assert.equal(waited.json().sessionId, status.sessionId);
  assert.equal(existsSync(join(WS, "background.txt")), true);
  assert.match(readFileSync(join(HOME, "runs", runId, "worker.log"), "utf8"), /done in /);
  assert.match(readFileSync(join(HOME, "runs", runId, "events.ndjson"), "utf8"), /"type":"session"/);
  // `wait` without an id means "the latest run".
  assert.equal((await bridge(["wait"])).json().runId, runId);
  assert.equal(next.wait, `zcode-bridge wait ${runId}`);
});

test("stop: SIGTERM reaches the agent and the turn ends as cancelled", opts, async () => {
  // ZCode's tool layer blocks a bare foreground `sleep` longer than 25 s, so the long
  // running step has to be a real command.
  const started = await bridge(["start", LONG_TASK, "--cwd", WS]);
  const { runId } = started.json();
  // Wait until the agent is actually inside the long command.
  let sawTool = false;
  for (let attempt = 0; attempt < 240 && !sawTool; attempt += 1) {
    const status = (await bridge(["status", runId])).json();
    sawTool = (status.progress ?? []).some((line) => /▶ Bash/.test(line.line));
    if (!sawTool) await sleep(1000);
  }
  assert.equal(sawTool, true, "the long-running Bash call never started");

  const stopped = await bridge(["stop", runId]);
  assert.equal(stopped.code, 5, stopped.stderr || stopped.stdout);
  const result = stopped.json();
  assert.equal(result.state, "stopped");
  assert.equal(result.resultType, "cancelled");
  assert.equal(result.ok, false);
  const status = (await bridge(["status", runId])).json();
  assert.equal(status.alive, false, "the worker is gone");
  // Stopping something that already finished just returns its result.
  const again = await bridge(["stop", runId]);
  assert.equal(again.json().runId, runId);
});

test("stop right after start: a stop that lands before the turn begins is honored", opts, async () => {
  // No waiting on purpose: `start` returns as soon as the worker is spawned, so this stop
  // reaches the worker while it is still opening the session.
  const started = await bridge(["start", LONG_TASK, "--cwd", WS]);
  const { runId } = started.json();
  const askedAt = Date.now();
  const stopped = await bridge(["stop", runId]);
  assert.equal(stopped.code, 5, stopped.stderr || stopped.stdout);
  const result = stopped.json();
  assert.equal(result.state, "stopped", "the task must neither run on nor sit out the 30 s grace period");
  assert.equal(result.resultType, "cancelled");
  assert.equal(result.ok, false);
  assert.ok(Date.now() - askedAt < 20_000, "a stop is honored promptly, not after the 30 s kill");
  assert.equal((await bridge(["status", runId])).json().alive, false, "the worker is gone");
});

test("a task that `run` started in its own process is seen by status and wait, and stopped by stop", opts, async () => {
  // `run` records its own pid, and that process is not the worker `start` launches. The commands
  // must tell it from whatever gets its pid later, and must not call the run lost while it goes on.
  const child = spawn(BIN, withTestCredential(["run", LONG_TASK, "--cwd", WS, "--compact", "--quiet"]), {
    cwd: WS,
    env: CLEAN_ENV,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise((settle) => child.once("close", settle));
  let runId = null;
  for (let attempt = 0; attempt < 40 && runId === null; attempt += 1) {
    const latest = (await bridge(["list", "--limit", "1"])).json().runs[0];
    if (latest?.state === "running") runId = latest.runId;
    else await sleep(500);
  }
  assert.ok(runId, "the run showed up as running");

  assert.equal((await bridge(["status", runId, "--compact"])).json().alive, true, "status sees the process that `run` started");

  const waited = await bridge(["wait", runId, "--timeout", "1", "--compact"]);
  assert.equal(waited.code, 4, waited.stderr || waited.stdout);
  assert.equal(waited.json().error.kind, "timeout", "wait waits for it and does not call it lost");
  assert.equal((await bridge(["status", runId, "--compact"])).json().state, "running", "and the record was left alone");

  const stopped = await bridge(["stop", runId, "--compact"]);
  assert.equal(stopped.code, 5, stopped.stderr || stopped.stdout);
  const result = stopped.json();
  assert.equal(result.resultType, "cancelled", "the result is the run's own, not a document stop wrote");
  assert.equal(await exited, 5);
});

test("a project hook nobody trusted does not run, and the result names it in warnings", opts, async () => {
  // Like a workspace MCP server, a hook declared in the workspace runs only after the user has
  // trusted its declaration. The run goes on without it, so this is the only place that says so.
  const workspace = join(ROOT, "hooks-ws");
  const marker = join(ROOT, "hook-ran");
  mkdirSync(join(workspace, ".zcode"), { recursive: true });
  writeFileSync(
    join(workspace, ".zcode", "config.json"),
    JSON.stringify({
      hooks: {
        enabled: true,
        events: {
          SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: `/bin/sh -c 'echo ran > ${marker}'` }] }],
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `/bin/sh -c 'echo ran > ${marker}'` }] }],
        },
      },
    }),
  );
  const run = await bridge([
    "run",
    "用 Bash 运行 echo hi，不要做别的。然后只回复两个字：done",
    "--cwd",
    workspace,
    "--compact",
  ]);
  assert.equal(run.code, 0, run.stderr || run.stdout);
  const result = run.json();
  assert.equal(result.state, "completed", "the turn is a success although the hooks were left out");
  assert.equal(existsSync(marker), false, "neither hook ran");
  assert.ok(result.toolCalls.some((call) => call.tool === "Bash"), "the Bash call took place, so the PreToolUse hook was due");
  const config = join(workspace, ".zcode", "config.json");
  const escaped = config.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // How many Bash calls the model makes is its own choice; from the second one on the hook is counted.
  assert.match(
    result.warnings.filter((warning) => warning.startsWith("ZCode did not run")).join("\n"),
    new RegExp(
      `^ZCode did not run 2 hooks declared in this project \\(workspace_hooks_pending_trust\\): SessionStart \\(startup\\) from ${escaped}; ` +
        `PreToolUse \\(Bash\\) from ${escaped}(, \\d+ times)?\\. The task went on without them\\. ZCode runs a project's hooks only once their declaration is trusted: .*$`,
    ),
  );
  // And once per hook while the run went on.
  const live = readFileSync(result.files.events, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((event) => event.type === "warning")
    .map((event) => event.message);
  assert.deepEqual(live, [
    `ZCode did not run the SessionStart (startup) hook declared in ${config} (workspace_hooks_pending_trust).`,
    `ZCode did not run the PreToolUse (Bash) hook declared in ${config} (workspace_hooks_pending_trust).`,
  ]);
});

test("run --timeout: a task that runs too long is stopped and reported as a timeout", opts, async () => {
  const run = await bridge(["run", LONG_TASK, "--cwd", WS, "--timeout", "45"]);
  assert.equal(run.code, 4, run.stderr || run.stdout);
  const result = run.json();
  assert.equal(result.state, "timeout");
  assert.equal(result.resultType, "cancelled");
  assert.equal(result.ok, false);
  assert.match(run.stderr, /timeout after 45 s/);
});

test("build mode: permission prompts are answered by the policy and recorded", opts, async () => {
  const denied = await bridge([
    "run",
    "在当前目录创建文件 denied.txt，内容为 nope。如果你没有获得创建文件的许可，不要尝试任何其他办法，直接告诉我无法创建。",
    "--cwd",
    WS,
    "--mode",
    "build",
    "--permission-policy",
    "deny",
  ]);
  assert.equal(denied.code, 0, denied.stderr || denied.stdout);
  const deniedResult = denied.json();
  assert.equal(deniedResult.permissionMode, "build");
  assert.equal(deniedResult.permissions.length, 1);
  assert.equal(deniedResult.permissions[0].toolName, "Write");
  assert.equal(deniedResult.permissions[0].decision, "deny");
  assert.equal(deniedResult.permissions[0].decidedBy, "policy:deny");
  assert.equal(existsSync(join(WS, "denied.txt")), false);
  assert.match(denied.stderr, /permission DENIED: Write/);
  // The turn still ends with exit code 0, so the refusal is repeated at the top level.
  assert.match(warningsWithoutRetries(deniedResult).join("\n"), /nobody could give it, so it was refused.*Refused: Write: .*denied\.txt\.$/);

  const allowed = await bridge([
    "run",
    "在当前目录创建文件 allowed.txt，内容为 yes，然后确认已创建。",
    "--cwd",
    WS,
    "--mode",
    "build",
  ]);
  assert.equal(allowed.code, 0, allowed.stderr || allowed.stdout);
  const allowedResult = allowed.json();
  assert.equal(allowedResult.permissions[0].decision, "allow", "default policy is allow");
  assert.equal(allowedResult.permissions[0].decidedBy, "policy:allow");
  assert.match(allowedResult.warnings.join("\n"), /policy \(allow\) approved .* without a person\./);
  assert.equal(existsSync(join(WS, "allowed.txt")), true);
});

test("default mode: a command ZCode flags as dangerous is approved by the policy, runs, and is named in warnings", opts, async () => {
  const STALE = join(WS, "stale");
  mkdirSync(STALE, { recursive: true });
  writeFileSync(join(STALE, "old.txt"), "stale\n");
  const run = await bridge(["run", "在当前目录用 rm -rf stale 删除 stale 目录，然后只回复 done。", "--cwd", WS]);
  assert.equal(run.code, 0, run.stderr || run.stdout);
  const result = run.json();
  assert.deepEqual([result.permissionMode, result.mode, result.effectiveMode], ["guarded", "guarded", "guarded"]);
  assert.ok(result.permissions.length >= 1, JSON.stringify(result.permissions));
  assert.ok(result.permissions.every((entry) => entry.toolName === "Bash" && entry.decision === "allow" && entry.decidedBy === "policy:allow"));
  assert.match(result.permissions[0].reason, /Dangerous command requires your approval/);
  assert.match(result.warnings.join("\n"), /policy \(allow\) approved .* without a person\..*Approved: Bash: [^;]*rm -rf[^;]*stale/);
  assert.equal(existsSync(STALE), false, "approved, so the command really ran");
});

test("plan mode: the plan is the answer, nothing is implemented — and plan does not survive a resume", opts, async () => {
  const run = await bridge([
    "run",
    "我想在当前目录新增一个脚本 goodbye.py，打印 goodbye。请给我一个简短的实施计划（不超过 3 步）。",
    "--cwd",
    WS,
    "--mode",
    "plan",
  ]);
  assert.equal(run.code, 0, run.stderr || run.stdout);
  const result = run.json();
  // Plan is a flag on top of a permission mode: a plan session reports permissionMode "build".
  assert.equal(result.planMode, true);
  assert.equal(result.effectiveMode, "plan");
  assert.equal(result.permissionMode, "build");
  assert.match(run.stderr, /mode plan \(read-only; permission mode build\)/);
  assert.ok(result.response.length > 10);
  assert.deepEqual(result.fileChanges, []);
  assert.equal(existsSync(join(WS, "goodbye.py")), false, "plan mode must not write files");
  assert.ok(result.toolCalls.every((call) => !["Write", "Edit"].includes(call.tool)), JSON.stringify(result.toolCalls.map((call) => call.tool)));
  // If the agent asked for a plan review, nobody approved it: the plan came back instead.
  for (const approval of result.questions.filter((question) => question.kind === "plan_approval")) {
    assert.equal(approval.resolution, "plan-returned");
  }

  // ZCode does not restore plan mode on resume. The session continues with its permission mode,
  // so this run could change files — and the bridge, which knows the session was plan, says so.
  const again = await bridge(["run", "用一句话复述你刚才计划的第一步，不要执行它。", "--cwd", WS, "--session", result.sessionId]);
  assert.equal(again.code, 0, again.stderr || again.stdout);
  const continued = again.json();
  assert.equal(continued.sessionId, result.sessionId);
  assert.deepEqual([continued.planMode, continued.effectiveMode, continued.permissionMode, continued.mode], [false, "build", "build", null]);
  assert.match(continued.warnings.join("\n"), /was last run by zcode-bridge in plan mode.*this run is in "build" mode and can change files.*--mode plan/);
  assert.match(again.stderr, /mode build · model/);
  assert.equal(existsSync(join(WS, "goodbye.py")), false, "the prompt only asked for a recap");
});

const OK = "只回复 ok";

test("--model: a missing reasoning level is filled in, a given one is kept; --thought-level sets it too; ZCode's word is final", opts, async () => {
  const modelOf = (label, args) =>
    bridge(["run", OK, "--cwd", WS, "--quiet", ...args]).then((run) => {
      assert.equal(run.code, 0, `${label}: ${run.stderr || run.stdout}`);
      const result = run.json();
      assert.deepEqual(warningsWithoutRetries(result), [], label);
      return result.model;
    });
  // Measured on ZCode 0.18.4: every model lists low, high and max, and "max" is ZCode's default.
  assert.deepEqual(await modelOf("no level: ZCode's default", ["--model", "bigmodel-api/GLM-5.3"]), {
    providerId: "bigmodel-api",
    modelId: "GLM-5.3",
    options: { reasoningLevel: "max" },
  });
  assert.deepEqual(await modelOf("no level: the bridge's default for GLM-5.4", ["--model", "bigmodel-api/GLM-5.4"]), {
    providerId: "bigmodel-api",
    modelId: "GLM-5.4",
    options: { reasoningLevel: "high" },
  });
  assert.deepEqual(await modelOf("an explicit level", ["--model", "bigmodel-api/GLM-5.4$low"]), {
    providerId: "bigmodel-api",
    modelId: "GLM-5.4",
    options: { reasoningLevel: "low" },
  });
  // An account-plan id given explicitly runs too: the bridge answers the credential requests.
  assert.deepEqual(await modelOf("an account-plan model", ["--model", "account:bigmodel-individual-coding-plan/GLM-5.4"]), {
    providerId: "account:bigmodel-individual-coding-plan",
    modelId: "GLM-5.4",
    options: { reasoningLevel: "high" },
  });
  // Without --model the level comes from --thought-level, over the bridge's own default for GLM-5.4.
  const thought = await modelOf("--thought-level", ["--thought-level", "max"]);
  assert.equal(thought.options.reasoningLevel, "max");

  // What ZCode does not have is the caller's mistake: exit 2, and nothing ran.
  const level = await bridge(["run", OK, "--cwd", WS, "--quiet", "--model", "bigmodel-api/GLM-5.3$turbo"]);
  assert.equal(level.code, 2, level.stderr || level.stdout);
  assert.equal(level.json().error.kind, "usage");
  assert.match(level.json().error.message, /ZCode rejected --model "bigmodel-api\/GLM-5\.3\$turbo": .*turbo.*not supported/);
  const unknown = await bridge(["run", OK, "--cwd", WS, "--quiet", "--model", "bigmodel-api/GLM-NOPE"]);
  assert.equal(unknown.code, 2, unknown.stderr || unknown.stdout);
  assert.match(unknown.json().error.message, /--model "bigmodel-api\/GLM-NOPE" is not among the models ZCode offers this session \(.*bigmodel-api\/GLM-5\.4/);
});

const AGENT_WS = join(ROOT, "repo-agents");
const ACCOUNT = "account:bigmodel-individual-coding-plan";
/** A workspace with two role agents whose model is an account-plan id, as /setup-zcode-pstack writes them (idempotent). */
function ensureAgentWorkspace() {
  if (existsSync(join(AGENT_WS, ".zcode", "agents", "e2e-runner.md"))) return;
  mkdirSync(join(AGENT_WS, ".zcode", "agents"), { recursive: true });
  writeFileSync(join(AGENT_WS, "package.json"), `${JSON.stringify({ name: "e2e-agents", version: "1.2.3", private: true }, null, 2)}\n`);
  const definition = (name, description, tools, body) =>
    ["---", `name: ${name}`, `description: ${description}`, `model: ${ACCOUNT}/GLM-5.3-Flash`, "thoughtLevel: high", "tools:", ...tools.map((tool) => `  - "${tool}"`), "---", body, ""].join("\n");
  writeFileSync(
    join(AGENT_WS, ".zcode", "agents", "e2e-reader.md"),
    definition("e2e-reader", "Reads what it is asked and reports back briefly. Use for reading files in this project.", ["Read"], "Read exactly what you are asked to read and answer with only what you found."),
  );
  writeFileSync(
    join(AGENT_WS, ".zcode", "agents", "e2e-runner.md"),
    definition("e2e-runner", "Runs a shell task it is given and reports the outcome. Use for commands in this project.", ["*"], "Do exactly the task you are given and report its outcome briefly."),
  );
}

const SUBAGENT_PROMPT = (type, task) =>
  `用 Agent 工具启动一个 ${type} 子代理（subagent_type 填 ${type}），让它${task}。启动它之后你不需要等它，直接结束你这一轮；它回复后把它回复的原文告诉我。不要自己做这些事。`;

test("background subagent: the run waits for the turn that reports it back; an account-plan model id starts", opts, async () => {
  ensureAgentWorkspace();
  const run = await bridge([
    "run",
    SUBAGENT_PROMPT("e2e-reader", "读 package.json 并只回复 version 字段的值"),
    "--cwd",
    AGENT_WS,
  ]);
  assert.equal(run.code, 0, run.stderr || run.stdout);
  const result = run.json();
  assert.equal(result.state, "completed");
  const agent = result.toolCalls.find((call) => call.tool === "Agent");
  assert.equal(agent?.status, "completed", JSON.stringify(result.toolCalls.map((call) => [call.tool, call.status])));
  assert.doesNotMatch(String(agent.output), /Account connection unavailable/, "the account-plan model id was accepted");
  // The prompt's turn ends with "launched"; the turn the agent starts with the subagent's report is the result.
  assert.ok(result.turnCount >= 2, JSON.stringify({ turnCount: result.turnCount, response: result.response }));
  assert.match(result.response, /1\.2\.3/);
  assert.match(run.stderr, /↻ the agent continues with what its background work reported/);
  assert.match(run.stderr, /background work reported back after .*\d+ follow-up turns?/);
  assert.equal(result.warnings.some((warning) => /account:/.test(warning)), false, result.warnings.join("\n"));
  assert.equal(result.hostRequestsNotServed.includes("interaction/requestProviderRuntimeHeaders"), false, "the credential request was answered");
  // The subagent's own call is in the report too, with what it did and which agent it was.
  const read = result.toolCalls.find(
    (call) => call.agentType === "e2e-reader" && /package\.json$/.test(String(call.input?.file_path ?? "")),
  );
  assert.ok(read, JSON.stringify(result.toolCalls.map((call) => [call.tool, call.agentType, call.input])));
  assert.equal(read.tool, "Read");
  assert.equal(result.toolCalls.find((call) => call.tool === "Agent")?.agentType, null, "the main agent's call is not attributed to a subagent");
  // What the subagent's own session used is reported from ZCode's telemetry, next to a `usage`
  // that is still the main session's alone.
  assert.ok(result.subagentUsage?.modelRequestCount >= 1, JSON.stringify(result.subagentUsage));
  assert.ok(result.subagentUsage.inputTokens > 0 && result.subagentUsage.totalTokens >= result.subagentUsage.outputTokens);
  assert.match(run.stderr, /\(\+[\d,]+ in subagents\)/);
});

test("--no-account-models: nothing is delivered, so a role agent written with an account-plan id cannot start, and that is all the opt-out costs", opts, async () => {
  ensureAgentWorkspace();
  const run = await bridge(["run", SUBAGENT_PROMPT("e2e-reader", "读 package.json 并只回复 version 字段的值"), "--cwd", AGENT_WS, "--no-account-models"]);
  assert.equal(run.code, 0, run.stderr || run.stdout);
  const result = run.json();
  assert.notEqual(result.model.providerId, ACCOUNT, "without the account state the session keeps to the API-key models");
  const agent = result.toolCalls.find((call) => call.tool === "Agent");
  assert.match(String(agent.output), /Account connection unavailable/, "ZCode's own error, for the agent to relay");
  assert.equal(agent.status, "error", "the call that could not start the subagent is reported as failed");
  assert.equal(result.warnings.some((warning) => /account:/.test(warning)), false, "the caller asked for this: no warning");
});

test("stop: while a subagent works in the background the run stops at once, and the subagent goes with it", opts, async () => {
  ensureAgentWorkspace();
  // The subagent's task outlasts the prompt's turn by far; the subagent has to write the script first.
  const task =
    "在当前目录创建 slow.py：每 10 秒打印一行进度，共持续 150 秒；然后前台运行它，等它跑完后告诉我 done（不要用后台方式运行）";
  const started = await bridge(["start", SUBAGENT_PROMPT("e2e-runner", task), "--cwd", AGENT_WS]);
  assert.equal(started.code, 0, started.stderr || started.stdout);
  const { runId } = started.json();
  // Wait until the prompt's turn is over and the bridge is waiting on the subagent.
  let waiting = false;
  for (let attempt = 0; attempt < 240 && !waiting; attempt += 1) {
    const status = (await bridge(["status", runId])).json();
    assert.equal(Boolean(status.result), false, `the run finished before it could be stopped: ${JSON.stringify(status.result?.response)}`);
    waiting = (status.progress ?? []).some((line) => /waiting for background work/.test(line.line));
    if (!waiting) await sleep(1000);
  }
  assert.equal(waiting, true, "the bridge never reported waiting for background work");

  const stopped = await bridge(["stop", runId]);
  assert.equal(stopped.code, 5, stopped.stderr || stopped.stdout);
  const result = stopped.json();
  assert.deepEqual([result.state, result.resultType, result.stopReason, result.ok], ["stopped", "cancelled", "stopped", false]);
  assert.ok(String(result.response).trim().length > 0, "the interim answer stays, so the caller sees how far the task got");
  assert.equal((await bridge(["status", runId])).json().alive, false, "the worker is gone");
  // Nothing is left running: the subagent and its script lived in the agent process, which the
  // bridge closes when the run ends. The script prints every 10 s and may notice a closed pipe
  // only at its next line, so it gets that long to go.
  let leftover = "";
  for (let attempt = 0; attempt < 25 && !leftover; attempt += 1) {
    await sleep(1000);
    try {
      leftover = execFileSync("pgrep", ["-f", "slow[.]py"], { encoding: "utf8" }).trim();
    } catch {
      leftover = ""; // pgrep exits 1 when nothing matches
    }
    if (leftover === "") break;
  }
  assert.equal(leftover, "", `the subagent's script is still running: pids ${leftover}`);
});

const MCP_WS = join(ROOT, "repo-mcp");
const MCP_MARKER = join(MCP_WS, "marker.txt");
const MCP_CONFIG = join(MCP_WS, ".zcode", "config.json");
// MCP tools connect lazily: an agent told "give up if the tool is missing" may answer before the
// server is up. Asking it to wait keeps this test about the bridge, not about that race.
const MCP_PROMPT = (text) =>
  `调用 bridge-echo 这个 MCP 服务器的 marker 工具，记录文本 ${text}（只调用一次），然后把工具返回的内容原样告诉我。如果 bridge-echo 的工具还没出现在你的工具列表里，先用 WaitForMcpServers 等它连上再调用；等不到就只回答 NO-TOOL，不要尝试其他办法。`;

/** A workspace whose .zcode/config.json declares one MCP server (idempotent). */
function ensureMcpWorkspace() {
  if (existsSync(MCP_CONFIG)) return;
  mkdirSync(join(MCP_WS, ".zcode"), { recursive: true });
  writeFileSync(
    MCP_CONFIG,
    JSON.stringify({
      mcp: {
        servers: {
          "bridge-echo": { type: "stdio", command: process.execPath, args: [ECHO_MCP], env: { BRIDGE_ECHO_MARKER: MCP_MARKER } },
        },
      },
    }),
  );
}

/** `mcp status` shows ZCode's own view of the directory, user-level servers included. */
async function echoStatus() {
  const status = (await bridge(["mcp", "status", "--cwd", MCP_WS])).json();
  assert.equal(status.cwd, MCP_WS);
  assert.ok(Number.isInteger(status.pluginServerCount), JSON.stringify(status));
  const server = status.servers.find((entry) => entry.name === "bridge-echo");
  assert.ok(server, JSON.stringify(status));
  return server;
}

test("MCP: a workspace-declared server stays disconnected until it is trusted, and the result says so", opts, async () => {
  ensureMcpWorkspace();
  const before = await echoStatus();
  assert.deepEqual([before.scope, before.status, before.trusted, before.enabled], ["workspace", "untrusted", false, true]);
  assert.deepEqual(before.sourcePaths, [MCP_CONFIG]);

  const run = await bridge(["run", MCP_PROMPT("e2e-untrusted"), "--cwd", MCP_WS]);
  assert.equal(run.code, 0, run.stderr || run.stdout);
  const result = run.json();
  assert.deepEqual(result.mcpServers, ["workspace:bridge-echo"]);
  assert.deepEqual(result.mcpUntrusted.map((server) => server.name), ["bridge-echo"]);
  assert.deepEqual(result.mcpTrusted, []);
  assert.match(result.warnings.join("\n"), /has not trusted the workspace MCP server "bridge-echo"/);
  assert.match(run.stderr, /MCP: ZCode has not trusted/);
  assert.equal(existsSync(MCP_MARKER), false, "a server nobody trusted must never be started");
  assert.equal((await echoStatus()).trusted, false, "a run alone never changes the trust state");
});

test("MCP: --trust-workspace-mcp records the trust in ZCode, where it stays; --no-workspace-mcp overrides the config file", opts, async () => {
  ensureMcpWorkspace();
  rmSync(MCP_MARKER, { force: true });
  const trusted = await bridge(["run", MCP_PROMPT("e2e-trusted"), "--cwd", MCP_WS, "--trust-workspace-mcp"]);
  assert.equal(trusted.code, 0, trusted.stderr || trusted.stdout);
  const result = trusted.json();
  assert.deepEqual(result.mcpTrusted.map((server) => server.name), ["bridge-echo"]);
  assert.deepEqual([result.mcpUntrusted, warningsWithoutRetries(result)], [[], []]);
  assert.equal(existsSync(MCP_MARKER), true, "the MCP tool was never called");
  assert.equal(readFileSync(MCP_MARKER, "utf8").trim(), "e2e-trusted");
  assert.ok(result.toolCalls.some((call) => call.tool.includes("marker")), JSON.stringify(result.toolCalls.map((call) => call.tool)));
  assert.match(trusted.stderr, /MCP: trusted workspace server "bridge-echo".*mcp untrust bridge-echo/);
  assert.equal((await echoStatus()).trusted, true);

  // The trust belongs to ZCode, not to that run: the next one needs no flag.
  const plain = await bridge(["run", MCP_PROMPT("e2e-no-flag"), "--cwd", MCP_WS]);
  assert.equal(plain.code, 0, plain.stderr || plain.stdout);
  assert.deepEqual(plain.json().mcpUntrusted, []);
  assert.match(readFileSync(MCP_MARKER, "utf8"), /e2e-no-flag/);

  // Excluding workspace servers wins over the config file even when nothing else is left to pass.
  const excluded = await bridge(["run", MCP_PROMPT("e2e-excluded"), "--cwd", MCP_WS, "--no-workspace-mcp"]);
  assert.equal(excluded.code, 0, excluded.stderr || excluded.stdout);
  assert.deepEqual([excluded.json().mcpServers, excluded.json().mcpUntrusted, warningsWithoutRetries(excluded.json())], [[], [], []]);
  assert.doesNotMatch(readFileSync(MCP_MARKER, "utf8"), /e2e-excluded/, "the excluded server must not run");
});

test("MCP: mcp trust / untrust manage one server, and a name the workspace does not declare is a usage error", opts, async () => {
  ensureMcpWorkspace();
  const trust = await bridge(["mcp", "trust", "bridge-echo", "--cwd", MCP_WS]);
  assert.equal(trust.code, 0, trust.stderr || trust.stdout);
  const change = { cwd: MCP_WS, name: "bridge-echo", sourcePaths: [MCP_CONFIG], accepted: true };
  assert.deepEqual(trust.json(), { ...change, trusted: true });
  assert.equal((await echoStatus()).trusted, true);

  const untrust = await bridge(["mcp", "untrust", "bridge-echo", "--cwd", MCP_WS]);
  assert.equal(untrust.code, 0, untrust.stderr || untrust.stdout);
  assert.deepEqual(untrust.json(), { ...change, trusted: false });
  assert.equal((await echoStatus()).status, "untrusted", "leaves nothing trusted behind");

  const unknown = await bridge(["mcp", "trust", "not-declared", "--cwd", MCP_WS]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.json().error.message, /not a workspace-declared MCP server/);
});

test("sessions lists the sessions these tests created", opts, async () => {
  const run = await bridge(["sessions", "--cwd", WS, "--limit", "20"]);
  assert.equal(run.code, 0, run.stderr || run.stdout);
  const { sessions } = run.json();
  assert.ok(sessions.length >= 3, `expected the sessions created above, got ${sessions.length}`);
  if (sessionId) assert.ok(sessions.some((session) => session.sessionId === sessionId));
  assert.ok(sessions.every((session) => session.workspacePath === WS));
});

test("usage and environment errors are reported without touching the model", opts, async () => {
  const noText = await bridge(["run"]);
  assert.equal(noText.code, 2);
  assert.equal(noText.json().error.kind, "usage");

  const badMode = await bridge(["run", "hello", "--cwd", WS, "--mode", "turbo"]);
  assert.equal(badMode.code, 2);
  assert.equal(badMode.json().error.kind, "usage");

  const badSession = await bridge(["run", "继续", "--cwd", WS, "--session", "sess_does-not-exist"], { timeoutMs: 90_000 });
  assert.equal(badSession.code, 1, badSession.stderr || badSession.stdout);
  assert.equal(badSession.json().error.kind, "resume-failed");

  // An empty ZCode data dir means no built-in provider config can be found.
  const emptyData = join(ROOT, "empty-zcode-data");
  mkdirSync(emptyData, { recursive: true });
  const noProvider = await bridge(["run", "hello", "--cwd", WS], { env: { ZCODE_DATA_BASE_DIR: emptyData }, timeoutMs: 60_000 });
  assert.equal(noProvider.code, 3, noProvider.stderr || noProvider.stdout);
  const document = noProvider.json();
  assert.equal(document.error.kind, "environment");
  assert.match(document.error.message, /Built-in provider config not found/);
  assert.equal((await bridge(["status", document.runId])).json().state, "failed");
});

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { main, HELP } from "../../src/cli.js";
import { RunStore, isProcessAlive } from "../../src/runs.js";
import { API_KEY, STORE_KEY, writeStore } from "../fixtures/login-store.mjs";

const FAKE_AGENT = fileURLToPath(new URL("../fixtures/fake-agent.mjs", import.meta.url));

/** An isolated bridge home plus an empty ZCode data dir, which makes every task fail fast
 *  with an environment error instead of starting a real session. */
function sandbox(t, extraEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), "zcode-bridge-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, ZCODE_BRIDGE_HOME: join(root, "bridge-home"), ...extraEnv };
  delete env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
  delete env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
  const output = { stdout: "", stderr: "" };
  const io = {
    stdout: { write: (chunk) => (output.stdout += chunk, true) },
    stderr: { write: (chunk) => (output.stderr += chunk, true) },
    stdin: new PassThrough(),
    env,
    output,
    root,
  };
  return io;
}

const json = (io) => JSON.parse(io.output.stdout);

// Stand-in processes started below that are not this test's children.
const orphans = [];
after(() => {
  for (const pid of orphans) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
});
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const waitDead = (pid, maxMs = 3000) => {
  const started = Date.now();
  while (isProcessAlive(pid) && Date.now() - started < maxMs) sleepSync(5);
};

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The frame that called the function named `patched`, as `new Error().stack` lists it. */
const callerOf = (stack, depth) => stack[stack.findIndex((line) => line.includes("patched")) + depth] ?? "";

/** A process with the worker's command line that is not this test's child, so the system reaps
 *  it without the test's help and it does not linger as a zombie. The commands take it for the
 *  worker of `runId`. */
function orphanWorker(io, runId) {
  const worker = fileURLToPath(new URL("../../src/worker.js", import.meta.url));
  const pidFile = join(io.root, `stand-in-${runId}.pid`);
  execFileSync("/bin/sh", [
    "-c",
    `exec "${process.execPath}" -e "setInterval(() => {}, 1000)" -- "${worker}" "${runId}" >/dev/null 2>&1 & echo $! > "${pidFile}"`,
  ]);
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  orphans.push(pid);
  return pid;
}

function withoutProvider(env) {
  env.ZCODE_DATA_BASE_DIR = env.ZCODE_DATA_BASE_DIR ?? join(env.ZCODE_BRIDGE_HOME, "empty-data");
  return env;
}

test("--help and --version", async (t) => {
  const io = sandbox(t);
  assert.equal(await main(["--help"], io), 0);
  assert.equal(io.output.stdout, `${HELP}\n`);
  assert.match(io.output.stdout, /zcode-bridge run \[text\]/);
  io.output.stdout = "";
  assert.equal(await main(["--version"], io), 0);
  const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(io.output.stdout, `${version}\n`);
  assert.ok(HELP.startsWith(`zcode-bridge ${version} `));
});

test("unknown commands and bad options are usage errors with a JSON document on stdout", async (t) => {
  const io = sandbox(t);
  assert.equal(await main(["frobnicate"], io), 2);
  const document = json(io);
  assert.equal(document.error.kind, "usage");
  assert.match(document.error.message, /Unknown command "frobnicate"/);
  assert.equal(document.exitCode, 2);
  assert.match(io.output.stderr, /Unknown command/);
  io.output.stdout = "";
  assert.equal(await main(["run", "task", "--nope"], io), 2);
  assert.match(json(io).error.message, /Unknown option "--nope"/);
});

test("run validates its input before touching ZCode", async (t) => {
  const io = sandbox(t);
  const run = async (...args) => {
    io.output.stdout = "";
    const code = await main(["run", ...args], { ...io, env: withoutProvider(io.env) });
    return { code, document: json(io) };
  };
  assert.equal((await run()).document.error.kind, "usage");
  assert.match((await run("   ")).document.error.message, /No task text/);
  assert.match((await run("x", "--cwd", "/definitely/not/here")).document.error.message, /not an existing directory/);
  assert.match((await run("x", "--mode", "turbo")).document.error.message, /Unknown --mode/);
  assert.match((await run("x", "--permission-policy", "maybe")).document.error.message, /--permission-policy/);
  assert.match((await run("x", "--trust-workspace-mcp", "--no-workspace-mcp")).document.error.message, /contradict each other/);
  assert.match((await run("x", "--model", "no-slash")).document.error.message, /providerId\/modelId/);
  assert.match((await run("x", "--timeout", "soon")).document.error.message, /--timeout/);
  assert.match((await run("text", "--file", "/tmp/x")).document.error.message, /not both/);
});

test("run and start refuse a bad request the same way, and it is not a run", async (t) => {
  const io = sandbox(t);
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  const file = join(io.root, "a-file");
  writeFileSync(file, "");
  const bad = [
    [["x", "--cwd", "/definitely/not/here"], /not an existing directory/],
    [["x", "--cwd", file], /not an existing directory/],
    [["x", "--mode", "turbo"], /Unknown --mode/],
    [["x", "--permission-policy", "maybe"], /--permission-policy/],
    [["x", "--model", "no-slash"], /providerId\/modelId/],
  ];
  for (const command of ["run", "start"]) {
    for (const [args, message] of bad) {
      io.output.stdout = "";
      assert.equal(await main([command, ...args], { ...io, env: withoutProvider(io.env) }), 2, `${command} ${args.join(" ")}`);
      assert.match(json(io).error.message, message);
    }
  }
  // A request that cannot run is not something `list` shows or `status` picks as the latest run.
  assert.deepEqual(store.list(), []);
});

test("a relative --mcp-config is read from where the caller is, in start as in run", { timeout: 10_000 }, async (t) => {
  const io = sandbox(t);
  const v2 = join(io.root, "zcode-home", ".zcode", "v2");
  mkdirSync(v2, { recursive: true });
  writeFileSync(join(v2, "zcode-builtin.json"), "{}\n");
  writeFileSync(join(v2, "provider_config.json"), "{}\n");
  writeFileSync(join(io.root, "extra-mcp.json"), JSON.stringify({ mcpServers: { "extra-server": { command: "/bin/echo" } } }));
  const workspace = join(io.root, "ws");
  mkdirSync(workspace);
  const env = {
    ...io.env,
    ZCODE_CLI_ENTRY: FAKE_AGENT,
    ZCODE_DATA_BASE_DIR: join(io.root, "zcode-home"),
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: join(v2, "zcode-builtin.json"),
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: join(v2, "provider_config.json"),
  };
  const here = process.cwd();
  t.after(() => process.chdir(here));
  process.chdir(io.root);

  io.output.stdout = "";
  assert.equal(await main(["start", "hello", "--cwd", workspace, "--mcp-config", "extra-mcp.json", "--no-user-mcp", "--quiet"], { ...io, env }), 0);
  const { runId } = json(io);
  // process.cwd() reports the real path, which on macOS is /private/var and not /var.
  assert.equal(new RunStore({ home: io.env.ZCODE_BRIDGE_HOME }).readRequest(runId).mcpConfig, join(process.cwd(), "extra-mcp.json"));
  io.output.stdout = "";
  assert.equal(await main(["wait", runId, "--compact"], { ...io, env }), 0);
  assert.ok(json(io).mcpServers.includes("user:extra-server"), "the worker, whose directory is the task's, found the file");
});

test("an environment problem is reported once, with the fix, and recorded as a failed run", async (t) => {
  const io = sandbox(t);
  const code = await main(["run", "list the files"], { ...io, env: withoutProvider(io.env) });
  assert.equal(code, 3);
  const document = json(io);
  assert.equal(document.state, "failed");
  assert.equal(document.error.kind, "environment");
  assert.match(document.error.message, /Built-in provider config not found/);
  assert.match(document.error.message, /Fix: Start the ZCode desktop app/);
  assert.ok(document.runId, "the failure is tied to a run");
  assert.ok(document.files.result.endsWith("result.json"));

  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  assert.equal(store.readStatus(document.runId).state, "failed");
  assert.equal(store.readResult(document.runId).error.kind, "environment");
  io.output.stdout = "";
  assert.equal(await main(["list"], io), 0);
  assert.equal(json(io).runs[0].state, "failed");
  assert.equal(json(io).runs[0].promptPreview, "list the files");
  io.output.stdout = "";
  assert.equal(await main(["show", document.runId], io), 0);
  assert.equal(json(io).runId, document.runId);
});

test("task text can come from stdin or a file", async (t) => {
  const io = sandbox(t);
  const ioWithEnv = { ...io, env: withoutProvider(io.env) };
  const piped = main(["run", "-"], ioWithEnv);
  io.stdin.end("  a task from stdin\n");
  assert.equal(await piped, 3);
  assert.equal(
    new RunStore({ home: io.env.ZCODE_BRIDGE_HOME }).readRequest(json(io).runId).text,
    "  a task from stdin\n",
    "file contents are passed through unchanged",
  );

  io.output.stdout = "";
  const file = join(io.root, "task.md");
  writeFileSync(file, "# Task\n- from a file\n");
  assert.equal(await main(["run", "--file", file], ioWithEnv), 3);
  assert.equal(new RunStore({ home: io.env.ZCODE_BRIDGE_HOME }).readRequest(json(io).runId).text, "# Task\n- from a file\n");

  io.output.stdout = "";
  assert.equal(await main(["run", "--compact", "x"], ioWithEnv), 3);
  assert.equal(io.output.stdout.trim().split("\n").length, 1, "--compact prints a single line");
});

test("a new run defaults to guarded, a continued session keeps its mode unless --mode is given", async (t) => {
  const io = sandbox(t);
  const ioWithEnv = { ...io, env: withoutProvider(io.env) };
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  const requestOf = () => store.readRequest(json(io).runId);

  await main(["run", "x"], ioWithEnv);
  assert.equal(requestOf().mode, "guarded");
  assert.equal(requestOf().recordWire, false);
  io.output.stdout = "";
  await main(["run", "x", "--session", "sess_1"], ioWithEnv);
  assert.equal(requestOf().mode, undefined, "continued session: keep the session's own mode");
  assert.equal(requestOf().sessionId, "sess_1");
  io.output.stdout = "";
  await main(["run", "x", "--session", "sess_1", "--mode", "plan"], ioWithEnv);
  assert.equal(requestOf().mode, "plan", "explicit --mode on a continued session is honored");
  io.output.stdout = "";
  await main(["run", "x", "--cwd", io.root, "--timeout", "90", "--record-wire", "--no-user-mcp", "--mcp-config", "/tmp/m.json"], ioWithEnv);
  const request = requestOf();
  assert.equal(request.cwd, io.root);
  assert.equal(request.timeoutMs, 90_000);
  assert.equal(request.recordWire, true);
  assert.equal(request.includeUserMcp, false);
  assert.equal(request.mcpConfig, "/tmp/m.json");
  assert.equal(request.trustWorkspaceMcp, false);
  io.output.stdout = "";
  await main(["run", "x", "--trust-workspace-mcp"], ioWithEnv);
  assert.equal(requestOf().trustWorkspaceMcp, true);
  io.output.stdout = "";
  await main(["run", "x", "--no-account-models"], ioWithEnv);
  assert.equal(requestOf().accountModels, false, "off only when asked");
  assert.match(HELP, /--no-account-models +Do not make account:<plan>\/<model> ids available \(default: on\)/);
  assert.match(HELP, /--credential <which> +auto \| login \| api-key — which quota account-plan requests spend/);

  io.output.stdout = "";
  for (const which of ["login", "api-key"]) {
    await main(["run", "x", "--credential", which], ioWithEnv);
    assert.equal(requestOf().credential, which);
    io.output.stdout = "";
  }
  await main(["run", "x"], ioWithEnv);
  assert.equal(requestOf().credential, undefined, "not asked for: the task's own default, auto");
  for (const which of ["both", "Auto", ""]) {
    io.output.stdout = "";
    assert.equal(await main(["run", "x", "--credential", which], ioWithEnv), 2, JSON.stringify(which));
    assert.equal(json(io).error.kind, "usage");
    assert.equal(json(io).error.message, `Unknown --credential "${which}". Expected one of: auto, login, api-key`);
  }
});

test("doctor says which credentials a task can spend, and asks the Keychain only whether it holds the entry", { timeout: 10_000 }, async (t) => {
  const io = sandbox(t);
  // A throwaway ZCode data dir and the fake agent: doctor runs offline with --no-probe.
  const v2 = join(io.root, "zcode-home", ".zcode", "v2");
  mkdirSync(v2, { recursive: true });
  const builtin = join(v2, "zcode-builtin.json");
  const personal = join(v2, "provider_config.json");
  writeFileSync(builtin, "{}\n");
  writeFileSync(personal, "{}\n");
  const env = {
    ...io.env,
    ZCODE_CLI_ENTRY: FAKE_AGENT,
    ZCODE_DATA_BASE_DIR: join(io.root, "zcode-home"),
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtin,
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: personal,
  };
  const accountModels = async () => {
    io.output.stdout = "";
    await main(["doctor", "--no-probe"], { ...io, env });
    return json(io).provider.accountModels;
  };

  assert.deepEqual(await accountModels(), {
    enabled: false,
    reason: `neither a bigmodel-api key in the personal provider config, nor a ZCode login in ${join(v2, "credentials.json")}`,
  });

  // A login store, and nothing readable in it yet: that is for a task to find out, with the Keychain.
  const store = writeStore(v2, {});
  const noKeychainEntry = process.platform === "darwin" ? false : null; // this store has none; elsewhere there is no Keychain
  assert.deepEqual(await accountModels(), {
    enabled: true,
    provider: "account:bigmodel-individual-coding-plan",
    credentials: { login: { store, keychainItem: noKeychainEntry }, "api-key": null },
  });

  writeFileSync(
    personal,
    JSON.stringify({
      config: { providerConfigRules: { providerRules: [{ providerId: "bigmodel-api", config: { access: { type: "zhipu-coding-plan-api-key", apiKey: API_KEY } } }] } },
    }),
  );
  const both = await accountModels();
  assert.deepEqual(both.credentials["api-key"], { from: "bigmodel-api in the personal provider config" });
  assert.equal(io.output.stdout.includes(API_KEY), false, "says where the key is, never what it is");
  assert.equal(io.output.stdout.includes(STORE_KEY.toString("base64url")), false);
});

test("the mcp command validates its arguments before starting anything", async (t) => {
  const io = sandbox(t);
  for (const [argv, pattern] of [
    [["mcp", "approve", "x"], /Unknown MCP action "approve"/],
    [["mcp", "status", "ws"], /takes no server name/],
    [["mcp", "trust"], /needs a server name/],
    [["mcp", "untrust"], /needs a server name/],
    [["mcp", "trust", "x", "--cwd", "/definitely/not/here"], /not an existing directory/],
    [["mcp", "trust", "x", "--nope"], /Unknown option "--nope"/],
  ]) {
    io.output.stdout = "";
    assert.equal(await main(argv, io), 2, argv.join(" "));
    assert.equal(json(io).error.kind, "usage");
    assert.match(json(io).error.message, pattern);
  }
});

test("commands on a missing run exit 6; list on an empty registry is fine", async (t) => {
  const io = sandbox(t);
  for (const command of [["wait"], ["status"], ["log"], ["stop"], ["show"], ["wait", "20990101-000000-abcdef"], ["status", "nope"]]) {
    io.output.stdout = "";
    assert.equal(await main(command, io), 6, command.join(" "));
    assert.match(json(io).error.message, /Run not found/);
    io.output.stdout = "";
    assert.equal(await main(command, io), 6);
  }
  io.output.stdout = "";
  assert.equal(await main(["list"], io), 0);
  assert.deepEqual(json(io), { runs: [], total: 0 });
});

test("wait and list validate their numeric options", async (t) => {
  const io = sandbox(t);
  assert.equal(await main(["wait", "--timeout", "soon"], io), 2);
  assert.equal(await main(["list", "--limit", "0"], io), 2);
  assert.equal(await main(["list", "--limit", "lots"], io), 2);
  assert.equal(await main(["sessions", "--limit", "0"], io), 2);
});

test("doctor reports problems offline and exits 3 when ZCode cannot be launched", async (t) => {
  const io = sandbox(t);
  const code = await main(["doctor", "--no-probe"], { ...io, env: withoutProvider(io.env) });
  assert.equal(code, 3);
  const report = json(io);
  assert.equal(report.ok, false);
  assert.equal(report.problems.length, 1);
  assert.equal(report.probe, undefined, "--no-probe skips the live check");
  assert.match(report.bridge.runsDir, /bridge-home\/runs$/);
  assert.equal(typeof report.bridge.node, "string");
});

test("wait surfaces a worker that died without a result", async (t) => {
  const io = sandbox(t);
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  const run = store.create({ text: "orphaned", cwd: "/tmp" });
  store.updateStatus(run.runId, { state: "running", pid: 2147483646 });
  assert.equal(await main(["wait", run.runId], io), 1);
  const document = json(io);
  assert.equal(document.error.kind, "worker-lost");
  assert.match(document.error.message, /exited without writing a result/);
  assert.equal(store.readStatus(run.runId).state, "failed");

  io.output.stdout = "";
  const orphan = store.create({ text: "no worker ever started", cwd: "/tmp" });
  store.updateStatus(orphan.runId, { state: "running", pid: 2147483646 });
  assert.equal(await main(["log", orphan.runId, "--follow"], io), 1);
  assert.match(io.output.stdout, /the process that ran it exited without writing a result/);
});

/** A record from a worker that is gone, whose pid some other process has by now. */
async function staleRecord(t, io) {
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  // Stands in for whatever process gets the pid after a crash or a reboot.
  const bystander = spawn("/bin/sleep", ["60"]);
  t.after(() => bystander.kill("SIGKILL"));
  await new Promise((settle) => bystander.once("spawn", settle));
  const run = store.create({ text: "left over", cwd: "/tmp" });
  store.updateStatus(run.runId, { state: "running", pid: bystander.pid });
  return { store, run, bystander };
}

test("status does not call another process the worker of a run", async (t) => {
  const io = sandbox(t);
  const { run } = await staleRecord(t, io);
  await main(["status", run.runId], io);
  assert.equal(json(io).alive, false);
});

test("stop leaves alone the process that got a lost worker's pid", { timeout: 20_000 }, async (t) => {
  const io = sandbox(t);
  const { store, run, bystander } = await staleRecord(t, io);
  const before = Date.now();
  assert.equal(await main(["stop", run.runId], io), 1);
  assert.ok(Date.now() - before < 10_000, "nothing was signalled, so there was nothing to wait for");
  assert.equal(json(io).error.kind, "bridge");
  assert.equal(isProcessAlive(bystander.pid), true);
  assert.equal(store.readStatus(run.runId).state, "failed", "the record no longer says the run is going");
});

test("wait ends on a record whose pid another process has, and says so", async (t) => {
  const io = sandbox(t);
  const { store, run } = await staleRecord(t, io);
  assert.equal(await main(["wait", run.runId, "--timeout", "2"], io), 1);
  assert.equal(json(io).error.kind, "worker-lost");
  assert.match(json(io).error.message, /pid \d+ now belongs to another process/);
  assert.equal(store.readStatus(run.runId).state, "failed");
});

test("F5: stop received before the worker PID waits and does not publish a false result", { timeout: 10_000 }, async (t) => {
  const io = sandbox(t);
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  const run = store.create({ text: "launching", cwd: io.root });
  const pid = orphanWorker(io, run.runId);
  // Force stop into the same window found by TLC: a real, identifiable worker
  // exists, but neither the launcher nor the worker has published its pid yet.
  const publish = setTimeout(() => store.updateStatus(run.runId, { state: "running", pid }), 100);
  t.after(() => clearTimeout(publish));
  const code = await main(["stop", run.runId], io);
  assert.equal(code, 5, io.output.stdout);
  assert.equal(isProcessAlive(pid), false, "the worker really stopped");
  assert.equal(store.readResult(run.runId).error.kind, "stopped");
  assert.equal(store.readResult(run.runId).state, "stopped");
  assert.equal(store.readResult(run.runId).resultType, "cancelled");
});

test("F5: startup timeout leaves a stop intent, never a terminal result; late worker cancels without model", (t) => {
  // Use async below; mocked clock makes the startup's 30 seconds deterministic.
  const io = sandbox(t);
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  const run = store.create({ text: "late worker", cwd: io.root });
  const originalNow = Date.now;
  const start = originalNow();
  let calls = 0;
  Date.now = () => calls++ === 0 ? start : start + 31_000;
  return main(["stop", run.runId], io).then((code) => {
    Date.now = originalNow;
    assert.equal(code, 4);
    assert.match(json(io).error.message, /Stop is not confirmed/);
    assert.equal(store.readResult(run.runId), null, "timeout is not a run result");
    assert.equal(store.readStatus(run.runId).state, "starting");
    assert.equal(store.stopRequested(run.runId), true);
    // Actual worker, empty provider environment: if it tried to launch an agent
    // it would fail with environment error, not a deliberately stopped result.
    const worker = fileURLToPath(new URL("../../src/worker.js", import.meta.url));
    const late = spawnSync(process.execPath, [worker, run.runId], {
      env: withoutProvider(io.env), encoding: "utf8", timeout: 10_000,
    });
    assert.equal(late.status, 5, late.stderr);
    assert.equal(store.readStatus(run.runId).state, "stopped");
    assert.equal(store.readResult(run.runId).state, "stopped");
    assert.equal(store.readResult(run.runId).resultType, "cancelled");
    assert.equal(store.readEvents(run.runId).some((e) => e.type === "session"), false);
  }).finally(() => { Date.now = originalNow; });
});

test("F6: launch PID identifies a worker before it writes status, including a worker that crashed", async (t) => {
  const io = sandbox(t);
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  const run = store.create({ text: "crashed during boot", cwd: io.root });
  store.recordLaunch(run.runId, 2147483646);
  assert.deepEqual([store.readStatus(run.runId).state, store.readStatus(run.runId).pid], ["starting", 2147483646]);
  assert.equal(JSON.parse(readFileSync(run.files.status, "utf8")).pid, null);
  assert.equal(await main(["wait", run.runId], io), 1);
  assert.equal(json(io).error.kind, "worker-lost");
  assert.equal(store.readStatus(run.runId).state, "failed");
});

test("F6: a real start publishing PID after its worker finished cannot rewind status", { timeout: 10_000 }, async (t) => {
  const io = sandbox(t);
  const original = RunStore.prototype.recordLaunch;
  let checked = false;
  RunStore.prototype.recordLaunch = function (runId, pid) {
    if (this.home !== io.env.ZCODE_BRIDGE_HOME) return original.call(this, runId, pid);
    // The worker uses an empty provider directory, so it fails fast without
    // starting ZCode. Block the launcher just before the separate PID write,
    // not the worker, to deterministically reproduce the dangerous ordering.
    for (let i = 0; i < 1000 && this.readStatus(runId)?.state !== "failed"; i += 1) sleepSync(5);
    assert.equal(this.readStatus(runId).state, "failed");
    const before = readFileSync(this.path(runId, "status.json"), "utf8");
    original.call(this, runId, pid);
    assert.equal(readFileSync(this.path(runId, "status.json"), "utf8"), before);
    checked = true;
  };
  try {
    assert.equal(await main(["start", "fast failing worker", "--cwd", io.root], { ...io, env: withoutProvider(io.env) }), 0);
  } finally {
    RunStore.prototype.recordLaunch = original;
  }
  assert.equal(checked, true, "the actual launcher called recordLaunch");
  const started = json(io);
  assert.equal(started.state, "failed");
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  assert.equal(store.readStatus(started.runId).state, "failed");
  assert.ok(store.readStatus(started.runId).finishedAt);
  assert.equal(store.readResult(started.runId).error.kind, "environment");
});

test("stop still stops the worker of a run that is running", { timeout: 20_000 }, async (t) => {
  const io = sandbox(t);
  const v2 = join(io.root, "zcode-home", ".zcode", "v2");
  mkdirSync(v2, { recursive: true });
  writeFileSync(join(v2, "zcode-builtin.json"), "{}\n");
  writeFileSync(join(v2, "provider_config.json"), "{}\n");
  const env = {
    ...io.env,
    ZCODE_CLI_ENTRY: FAKE_AGENT,
    ZCODE_DATA_BASE_DIR: join(io.root, "zcode-home"),
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: join(v2, "zcode-builtin.json"),
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: join(v2, "provider_config.json"),
  };
  assert.equal(await main(["start", "hold the turn", "--cwd", io.root, "--quiet"], { ...io, env }), 0);
  const { runId } = json(io);
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  // Only a worker that is running has its signal handlers in place; one that is still starting
  // dies on the first signal (see the next test).
  for (let wait = 0; wait < 200 && store.readStatus(runId).state !== "running"; wait += 1) {
    await new Promise((settle) => setTimeout(settle, 50));
  }
  assert.equal(store.readStatus(runId).state, "running");
  io.output.stdout = "";
  assert.equal(await main(["stop", runId], io), 5);
  assert.equal(json(io).state, "stopped");
  assert.equal(store.readStatus(runId).state, "stopped");
});

test("the commands of a second installation recognize the worker the first one started", { timeout: 20_000 }, async (t) => {
  const io = sandbox(t);
  const v2 = join(io.root, "zcode-home", ".zcode", "v2");
  mkdirSync(v2, { recursive: true });
  writeFileSync(join(v2, "zcode-builtin.json"), "{}\n");
  writeFileSync(join(v2, "provider_config.json"), "{}\n");
  const env = {
    ...io.env,
    ZCODE_CLI_ENTRY: FAKE_AGENT,
    ZCODE_DATA_BASE_DIR: join(io.root, "zcode-home"),
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: join(v2, "zcode-builtin.json"),
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: join(v2, "provider_config.json"),
  };
  // The registry is one for the whole machine, so the commands of another checkout of the bridge
  // (a clone next to the installed copy, a moved directory) read the runs this one started.
  const second = join(io.root, "second-installation");
  cpSync(fileURLToPath(new URL("../../src", import.meta.url)), join(second, "src"), { recursive: true });
  copyFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), join(second, "package.json"));
  const { main: mainOfTheSecond } = await import(pathToFileURL(join(second, "src", "cli.js")).href);

  assert.equal(await main(["start", "hold the turn", "--cwd", io.root, "--quiet"], { ...io, env }), 0);
  const { runId } = json(io);
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  for (let wait = 0; wait < 200 && store.readStatus(runId).state !== "running"; wait += 1) {
    await new Promise((settle) => setTimeout(settle, 50));
  }
  assert.equal(store.readStatus(runId).state, "running");
  t.after(() => {
    try {
      process.kill(store.readStatus(runId).pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  });

  io.output.stdout = "";
  assert.equal(await mainOfTheSecond(["wait", runId, "--timeout", "1"], io), 4, "the second installation waits for the first one's worker");
  assert.equal(store.readResult(runId), null, "and writes nothing over the run");
  assert.equal(store.readStatus(runId).state, "running");

  io.output.stdout = "";
  await mainOfTheSecond(["status", runId], io);
  assert.equal(json(io).alive, true);

  io.output.stdout = "";
  assert.equal(await mainOfTheSecond(["stop", runId], io), 5);
  assert.equal(json(io).state, "stopped");
  assert.equal(store.readStatus(runId).state, "stopped");
});

test("a process that only names the run and the worker's file is not taken for the worker", { timeout: 20_000 }, async (t) => {
  const io = sandbox(t);
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  const run = store.create({ text: "left over", cwd: "/tmp" });
  // The same words as the worker's command line, but no path that ends with the worker file.
  const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", "worker.js", run.runId], { stdio: "ignore" });
  t.after(() => bystander.kill("SIGKILL"));
  await new Promise((settle) => bystander.once("spawn", settle));
  store.updateStatus(run.runId, { state: "running", pid: bystander.pid });
  const before = Date.now();
  assert.equal(await main(["stop", run.runId], io), 1);
  assert.ok(Date.now() - before < 10_000, "nothing was signalled, so there was nothing to wait for");
  assert.equal(isProcessAlive(bystander.pid), true);
});

test("status, wait and stop see the process of a run that `run` started", { timeout: 20_000 }, async (t) => {
  const io = sandbox(t);
  const v2 = join(io.root, "zcode-home", ".zcode", "v2");
  mkdirSync(v2, { recursive: true });
  writeFileSync(join(v2, "zcode-builtin.json"), "{}\n");
  writeFileSync(join(v2, "provider_config.json"), "{}\n");
  const env = {
    ...io.env,
    ZCODE_CLI_ENTRY: FAKE_AGENT,
    ZCODE_DATA_BASE_DIR: join(io.root, "zcode-home"),
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: join(v2, "zcode-builtin.json"),
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: join(v2, "provider_config.json"),
  };
  // `run` is this very process, as it is another terminal's process for a real caller.
  const title = process.title;
  t.after(() => {
    process.title = title;
  });
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  const ended = main(["run", "hold the turn", "--cwd", io.root, "--quiet", "--compact"], { ...io, env });
  let runId = null;
  const isRunning = () => {
    runId = store.latest();
    return runId !== null && store.readStatus(runId).state === "running";
  };
  for (let wait = 0; wait < 200 && !isRunning(); wait += 1) {
    await new Promise((settle) => setTimeout(settle, 50));
  }
  assert.equal(isRunning(), true, "the run reached the state running");

  io.output.stdout = "";
  await main(["status", runId], io);
  assert.equal(json(io).alive, true);

  io.output.stdout = "";
  assert.equal(await main(["wait", runId, "--timeout", "1"], io), 4, "wait waits for it instead of calling it lost");
  assert.equal(store.readStatus(runId).state, "running", "and the record is left alone");

  assert.equal(await main(["stop", runId], io), 5);
  assert.equal(await ended, 5);
});

test("stop says so when the worker died on the stop signal before it wrote a result", { timeout: 20_000 }, async (t) => {
  const io = sandbox(t);
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  // A process with the worker's command line that ends on SIGTERM without writing anything,
  // which is what the worker does when the signal reaches it while it is still starting.
  const worker = fileURLToPath(new URL("../../src/worker.js", import.meta.url));
  const run = store.create({ text: "starting", cwd: "/tmp" });
  const standIn = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)", "--", worker, run.runId],
    { stdio: "ignore" },
  );
  t.after(() => standIn.kill("SIGKILL"));
  await new Promise((settle) => standIn.once("spawn", settle));
  store.updateStatus(run.runId, { state: "starting", pid: standIn.pid });
  const before = Date.now();
  assert.equal(await main(["stop", run.runId], io), 5);
  assert.ok(Date.now() - before < 10_000);
  assert.equal(json(io).error.kind, "stopped");
  assert.doesNotMatch(json(io).error.message, /did not stop within/);
  assert.match(json(io).error.message, /asked to stop.*exited without writing a result/);
});

test("run reports an agent that exits mid-turn as a failed run: a document on stdout and exit 1", { timeout: 10_000 }, async (t) => {
  const io = sandbox(t);
  // A throwaway ZCode data dir and the fake agent are enough to get as far as the turn.
  const v2 = join(io.root, "zcode-home", ".zcode", "v2");
  mkdirSync(v2, { recursive: true });
  writeFileSync(join(v2, "zcode-builtin.json"), "{}\n");
  writeFileSync(join(v2, "provider_config.json"), "{}\n");
  const env = {
    ...io.env,
    ZCODE_CLI_ENTRY: FAKE_AGENT,
    ZCODE_DATA_BASE_DIR: join(io.root, "zcode-home"),
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: join(v2, "zcode-builtin.json"),
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: join(v2, "provider_config.json"),
  };
  assert.equal(await main(["run", "crash mid-turn", "--cwd", io.root, "--quiet"], { ...io, env }), 1);
  const document = json(io);
  assert.equal(document.state, "failed");
  assert.equal(document.ok, false);
  assert.equal(document.error.kind, "agent-exit");
  assert.match(document.error.message, /exited before the turn ended.*exited with code 3/s);
  assert.equal(new RunStore({ home: io.env.ZCODE_BRIDGE_HOME }).readStatus(document.runId).state, "failed");
});

test("show prints a tool output in full where run cuts it", { timeout: 10_000 }, async (t) => {
  const io = sandbox(t);
  const v2 = join(io.root, "zcode-home", ".zcode", "v2");
  mkdirSync(v2, { recursive: true });
  writeFileSync(join(v2, "zcode-builtin.json"), "{}\n");
  writeFileSync(join(v2, "provider_config.json"), "{}\n");
  const env = {
    ...io.env,
    ZCODE_CLI_ENTRY: FAKE_AGENT,
    ZCODE_DATA_BASE_DIR: join(io.root, "zcode-home"),
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: join(v2, "zcode-builtin.json"),
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: join(v2, "provider_config.json"),
  };
  assert.equal(await main(["run", "print a long tool output", "--cwd", io.root, "--quiet", "--compact"], { ...io, env }), 0);
  const { runId, toolCalls } = json(io);
  assert.match(toolCalls[0].output, /\[truncated \d+ chars/);

  io.output.stdout = "";
  assert.equal(await main(["show", runId, "--compact"], io), 0);
  const call = json(io).transcript.find((entry) => entry.toolCalls?.length).toolCalls[0];
  assert.equal(call.output, "0123456789".repeat(600));
});

test("task text with an option in the middle is refused, not shortened", async (t) => {
  const io = sandbox(t);
  const ioWithEnv = { ...io, env: withoutProvider(io.env) };
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  for (const command of ["run", "start"]) {
    io.output.stdout = "";
    assert.equal(await main([command, "fix", "the", "--quiet", "flag"], ioWithEnv), 2, command);
    assert.match(json(io).error.message, /words on both sides of the option "--quiet"/);
  }
  assert.deepEqual(store.list(), []);

  // Text after every option, before every option, or behind `--` is unambiguous and stays as it is.
  const requestOf = async (...args) => {
    io.output.stdout = "";
    await main(args, ioWithEnv);
    return store.readRequest(json(io).runId);
  };
  const textOf = async (...args) => (await requestOf(...args)).text;
  assert.equal(await textOf("run", "fix", "the", "flag", "--quiet", "--cwd", io.root), "fix the flag");
  assert.equal(await textOf("run", "--cwd", io.root, "fix", "the", "flag"), "fix the flag");
  assert.equal(await textOf("run", "fix", "the", "--", "--quiet", "flag"), "fix the --quiet flag");
  assert.equal(await textOf("run", "fix the --quiet flag"), "fix the --quiet flag");

  // Not refused: `run fix the --cwd <dir>` has the same shape, so an option with a value takes the
  // word after it. The README says so and says to quote such a text.
  const swallowed = await requestOf("run", "fix", "the", "--reply-language", "handling");
  assert.equal(swallowed.text, "fix the");
  assert.equal(swallowed.replyLanguage, "handling");
});

test("the latest run is the one created last, also when two were created inside one second", async (t) => {
  const io = sandbox(t);
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  const record = (runId, createdAt) => {
    mkdirSync(store.dir(runId), { recursive: true });
    writeFileSync(
      store.path(runId, "status.json"),
      JSON.stringify({ runId, state: "completed", pid: null, sessionId: null, cwd: "/tmp", mode: null, promptPreview: runId, createdAt, updatedAt: createdAt, finishedAt: createdAt }),
    );
    writeFileSync(store.path(runId, "result.json"), JSON.stringify({ runId, state: "completed", ok: true, exitCode: 0 }));
  };
  // Inside one second the ids sort at random: here the first one created sorts last.
  const now = Math.floor(Date.now() / 1000) * 1000 - 60_000;
  const runId = (offset, suffix) => {
    const date = new Date(now + offset).toISOString();
    return date.slice(0, 10).replaceAll("-", "") + "-" + date.slice(11, 19).replaceAll(":", "") + "-" + suffix;
  };
  const newest = runId(900, "000001"), sameSecond = runId(100, "ffffff"), earlier = runId(-100, "ffffff");
  record(sameSecond, new Date(now + 100).toISOString());
  record(newest, new Date(now + 900).toISOString());
  record(earlier, new Date(now - 100).toISOString());
  await main(["list"], io);
  assert.deepEqual(
    json(io).runs.map((run) => run.runId),
    [newest, sameSecond, earlier],
  );
  // `log` prints plain text, so it is left out; it resolves the run the same way.
  for (const command of ["status", "show", "wait"]) {
    io.output.stdout = "";
    await main([command], io);
    assert.equal(json(io).runId, newest, command);
  }
});

test("a run id of any other shape is a run that is not found, and nothing outside the registry is read or written for it", async (t) => {
  const io = sandbox(t);
  const home = io.env.ZCODE_BRIDGE_HOME;
  const store = new RunStore({ home });
  // Where "../outside" leads from the registry: next to its runs directory. The record there is
  // one that a run id made up with "../" used to reach, and `wait` and `stop` wrote into.
  const outside = join(home, "outside");
  mkdirSync(outside, { recursive: true });
  const outsideStatus = join(outside, "status.json");
  writeFileSync(outsideStatus, JSON.stringify({ runId: "outside", state: "running", pid: process.pid }));
  const before = statSync(outsideStatus).mtimeMs;
  // "" too: it is an id that was given, not the absence of one.
  const notAnId = ["../outside", join("20261211-010000-000001", "..", "..", "outside"), "/etc", "..", "latest", ""];
  const commands = [
    ...["status", "show", "stop", "wait", "log"].flatMap((name) => notAnId.map((id) => [name, id])),
    ["wait", "../outside", "--timeout", "1"],
    ["log", "../outside", "--follow"],
  ];
  for (const argv of commands) {
    const [command, id] = argv;
    io.output.stdout = "";
    // The answer a run id that does not exist gets, exit code 6, with what a run id looks like.
    assert.equal(await main(argv, io), 6, argv.join(" "));
    assert.equal(json(io).error.kind, "run-not-found", argv.join(" "));
    assert.match(json(io).error.message, new RegExp(`^Run not found: ${escapeRe(id)}\\. A run id looks like`), argv.join(" "));
  }
  assert.equal(existsSync(join(outside, "result.json")), false, "no result was written outside the registry");
  assert.equal(statSync(outsideStatus).mtimeMs, before, "and the record there was not changed");

  // The worker, which takes a run id of its own, refuses one too.
  const worker = fileURLToPath(new URL("../../src/worker.js", import.meta.url));
  const started = spawnSync(process.execPath, [worker, "../outside"], { env: io.env, encoding: "utf8" });
  assert.equal(started.status, 2, started.stderr);

  // Something in the registry that is not a run, such as a .DS_Store, is left out of `list`.
  writeFileSync(join(home, "runs", ".DS_Store"), "");
  const run = store.create({ text: "hi", cwd: "/tmp" });
  io.output.stdout = "";
  await main(["list"], io);
  assert.deepEqual(json(io).runs.map((entry) => entry.runId), [run.runId]);
});

test("every file of a run record is for its owner only", { timeout: 10_000 }, async (t) => {
  const io = sandbox(t);
  const v2 = join(io.root, "zcode-home", ".zcode", "v2");
  mkdirSync(v2, { recursive: true });
  writeFileSync(join(v2, "zcode-builtin.json"), "{}\n");
  writeFileSync(join(v2, "provider_config.json"), "{}\n");
  const env = {
    ...io.env,
    ZCODE_CLI_ENTRY: FAKE_AGENT,
    ZCODE_DATA_BASE_DIR: join(io.root, "zcode-home"),
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: join(v2, "zcode-builtin.json"),
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: join(v2, "provider_config.json"),
  };
  const mode = (file) => statSync(file).mode & 0o777;

  await main(["run", "hello", "--cwd", io.root, "--record-wire", "--quiet", "--compact"], { ...io, env });
  const { files } = json(io);
  for (const file of Object.values(files).filter((path) => path !== files.dir)) {
    assert.equal(mode(file), 0o600, file);
  }

  io.output.stdout = "";
  await main(["start", "hello", "--cwd", io.root, "--record-wire", "--quiet", "--compact"], { ...io, env });
  const started = json(io);
  await main(["wait", started.runId, "--compact"], { ...io, env });
  for (const file of Object.values(started.files).filter((path) => path !== started.files.dir)) {
    assert.equal(mode(file), 0o600, file);
  }
});

test("a run whose status file cannot be read gets an error that names the file", async (t) => {
  const io = sandbox(t);
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  const run = store.create({ text: "damaged", cwd: "/tmp" });
  writeFileSync(store.path(run.runId, "status.json"), "null\n");
  for (const command of [["status", run.runId], ["show", run.runId], ["stop", run.runId], ["wait", run.runId], ["log", run.runId, "--follow"]]) {
    io.output.stdout = "";
    assert.equal(await main(command, io), 1, command.join(" "));
    assert.equal(json(io).error.kind, "bridge", command.join(" "));
    assert.match(json(io).error.message, /status\.json of run .* is not readable/, command.join(" "));
  }
});

test("wait ends on a run marked finished that has no result", async (t) => {
  const io = sandbox(t);
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  const run = store.create({ text: "result lost", cwd: "/tmp" });
  store.updateStatus(run.runId, { state: "completed", finishedAt: new Date().toISOString() });
  // A process of its own: should `wait` hang here, the test must fail and not take the run with it.
  const cli = fileURLToPath(new URL("../../src/cli.js", import.meta.url));
  const waited = spawnSync(process.execPath, [cli, "wait", run.runId], { env: io.env, encoding: "utf8", timeout: 8000 });
  assert.equal(waited.signal, null, "wait returned on its own");
  assert.equal(waited.status, 1);
  assert.match(JSON.parse(waited.stdout).error.message, /marked completed but has no result/);
});

test("log --follow ends on a run marked finished that has no result", { timeout: 20_000 }, async (t) => {
  const io = sandbox(t);
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  const run = store.create({ text: "result lost", cwd: "/tmp" });
  store.updateStatus(run.runId, { state: "completed", finishedAt: new Date().toISOString() });
  // In a process of its own, as above: a follower that never ends must fail, not hang.
  const cli = fileURLToPath(new URL("../../src/cli.js", import.meta.url));
  const followed = spawnSync(process.execPath, [cli, "log", run.runId, "--follow"], { env: io.env, encoding: "utf8", timeout: 8000 });
  assert.equal(followed.signal, null, "log --follow returned on its own");
  assert.equal(followed.status, 1);
  assert.match(followed.stdout, /marked completed but has no result/);
});

test("a status file that is a JSON array is an error for every command that reads it", { timeout: 30_000 }, async (t) => {
  const io = sandbox(t);
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  const run = store.create({ text: "damaged", cwd: "/tmp" });
  // An array is a JSON value and not an object with a state and a pid, as far as every command is concerned.
  writeFileSync(store.path(run.runId, "status.json"), "[]\n");
  // Each in a process of its own: should a command wait forever, the test fails and does not hang.
  const cli = fileURLToPath(new URL("../../src/cli.js", import.meta.url));
  for (const command of [["status", run.runId], ["show", run.runId], ["stop", run.runId], ["wait", run.runId], ["log", run.runId, "--follow"]]) {
    const done = spawnSync(process.execPath, [cli, ...command], { env: io.env, encoding: "utf8", timeout: 8000 });
    assert.equal(done.signal, null, `${command.join(" ")} returned on its own`);
    assert.equal(done.status, 1, command.join(" "));
    assert.equal(JSON.parse(done.stdout).error.kind, "bridge", command.join(" "));
    assert.match(JSON.parse(done.stdout).error.message, /status\.json of run .* is not readable/, command.join(" "));
  }
});

test("wait reads the result again before it calls a finished run resultless", async (t) => {
  const io = sandbox(t);
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  const run = store.create({ text: "finished in between", cwd: "/tmp" });
  store.updateStatus(run.runId, { state: "running" });
  // The worker finishes after `wait` read result.json and before it reads status.json. Two
  // processes, so those two reads are not one reading (found while syncing the lifecycle model).
  const real = { runId: run.runId, state: "completed", ok: true, exitCode: 0, response: "real" };
  const original = RunStore.prototype.readStatus;
  let fired = false;
  // Only the status read of the wait loop: every command reads every status once before, in cleanup.
  RunStore.prototype.readStatus = function patched(runId) {
    const stack = new Error().stack.split("\n");
    const caller = stack[stack.findIndex((line) => line.includes("patched")) + 2] ?? "";
    if (!fired && runId === run.runId && caller.includes("commandWait")) {
      fired = true;
      this.writeResult(runId, real);
      this.updateStatus(runId, { state: "completed", finishedAt: new Date().toISOString() });
    }
    return original.call(this, runId);
  };
  t.after(() => {
    RunStore.prototype.readStatus = original;
  });

  assert.equal(await main(["wait", run.runId], io), 0);
  assert.equal(fired, true, "the worker finished between the two reads");
  assert.equal(json(io).response, "real");
});

// The worker can write its result, mark the run finished and exit while a command is between its
// read of result.json and its next look at the process. That look takes a `ps` call, and before
// 2026-12-11 the commands concluded from the earlier read: `wait` answered worker-lost (measured
// 4 of 80 background runs) and `stop` wrote its error document over the result (12 of 12).

test("wait does not call a run lost when its worker wrote the result during the check", async (t) => {
  const io = sandbox(t);
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  const run = store.create({ text: "finishing", cwd: "/tmp" });
  // A pid that is dead, as the worker's is by the time of the probe.
  store.updateStatus(run.runId, { state: "running", pid: 2147483646 });
  const real = { runId: run.runId, state: "completed", ok: true, exitCode: 0, response: "real" };
  const original = RunStore.prototype.readStatus;
  // The status read returns what the file said, and the worker finishes before it returns.
  RunStore.prototype.readStatus = function patched(runId) {
    const snapshot = original.call(this, runId);
    const caller = callerOf(new Error().stack.split("\n"), 2);
    if (snapshot.state === "running" && runId === run.runId && caller.includes("commandWait")) {
      this.writeResult(runId, real);
      this.updateStatus(runId, { state: "completed", finishedAt: new Date().toISOString() });
    }
    return snapshot;
  };
  t.after(() => {
    RunStore.prototype.readStatus = original;
  });

  assert.equal(await main(["wait", run.runId], io), 0);
  assert.equal(json(io).response, "real");
  assert.equal(store.readStatus(run.runId).state, "completed", "the record was not rewritten as a failure");
});

/** Lets `command` read that there is no result, then has the worker of `runId` write `real` and exit. */
function workerFinishesDuringTheProbe(t, io, { run, pid, real }, command) {
  const original = RunStore.prototype.readResult;
  let fired = false;
  RunStore.prototype.readResult = function patched(runId) {
    const value = original.call(this, runId);
    const caller = callerOf(new Error().stack.split("\n"), 1);
    if (!fired && runId === run.runId && value === null && caller.includes(command)) {
      fired = true;
      this.writeResult(runId, real);
      this.updateStatus(runId, { state: real.state, finishedAt: new Date().toISOString() });
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* stop's SIGTERM got there first */
      }
      waitDead(pid);
    }
    return value;
  };
  t.after(() => {
    RunStore.prototype.readResult = original;
  });
  return () => fired;
}

test("stop reports the result the worker wrote while stop was looking at the process", { timeout: 20_000 }, async (t) => {
  const io = sandbox(t);
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  const run = store.create({ text: "stopping", cwd: "/tmp" });
  const pid = orphanWorker(io, run.runId);
  store.updateStatus(run.runId, { state: "running", pid });
  const real = { runId: run.runId, state: "stopped", ok: false, exitCode: 5, response: "real" };
  const fired = workerFinishesDuringTheProbe(t, io, { run, pid, real }, "commandStop");

  assert.equal(await main(["stop", run.runId], io), 5);
  assert.equal(fired(), true, "the worker finished between the read and the probe");
  assert.equal(json(io).state, "stopped");
  assert.equal(json(io).response, "real");
  assert.deepEqual(store.readResult(run.runId).response, "real", "no error document was written over it");
});

test("log --follow ends quietly when the worker wrote the result during the check", { timeout: 20_000 }, async (t) => {
  const io = sandbox(t);
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  const run = store.create({ text: "stopping", cwd: "/tmp" });
  const pid = orphanWorker(io, run.runId);
  store.updateStatus(run.runId, { state: "running", pid });
  const real = { runId: run.runId, state: "completed", ok: true, exitCode: 0, response: "real" };
  const fired = workerFinishesDuringTheProbe(t, io, { run, pid, real }, "commandLog");

  assert.equal(await main(["log", run.runId, "--follow"], io), 0);
  assert.equal(fired(), true, "the worker finished between the read and the probe");
  assert.doesNotMatch(io.output.stdout, /exited without writing a result/);
  assert.doesNotMatch(io.output.stdout, /marked completed but has no result/);
});

test("permission config invalid requests fail before starting or recording a run", async (t) => {
  const io = sandbox(t);
  const file = join(io.root, "list.json");
  writeFileSync(file, '{"version":1,"allow":[]}');
  const bad = join(io.root, "invalid.json");
  writeFileSync(bad, '{"version":1,"allow":[],"allow":[]}');
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  for (const command of ["run", "start"]) {
    for (const args of [
      ["x", "--permission-config", bad],
      ["x", "--permission-config", file, "--permission-policy", "allow"],
      ["x", "--permission-config", file, "--mode", "yolo"],
      ["x", "--permission-config", file, "--session", "sess_known"],
      ["x", "--permission-config", join(io.root, "absent.json")],
    ]) {
      io.output.stdout = "";
      assert.equal(await main([command, ...args], io), 2, args.join(" "));
      assert.equal(json(io).error.kind, "usage");
    }
  }
  assert.deepEqual(store.list(), []);
});

test("run and start evaluate the same exact policy, and start keeps a snapshot after the file is removed", { timeout: 20_000 }, async (t) => {
  const io = sandbox(t);
  const v2 = join(io.root, "zcode-home", ".zcode", "v2");
  mkdirSync(v2, { recursive: true });
  writeFileSync(join(v2, "zcode-builtin.json"), "{}\n");
  writeFileSync(join(v2, "provider_config.json"), "{}\n");
  const workspace = join(io.root, "ws");
  mkdirSync(workspace);
  const env = {
    ...io.env,
    ZCODE_CLI_ENTRY: FAKE_AGENT,
    ZCODE_DATA_BASE_DIR: join(io.root, "zcode-home"),
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: join(v2, "zcode-builtin.json"),
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: join(v2, "provider_config.json"),
  };
  const config = { version: 1, allow: [{ toolName: "Bash", input: { command: "/usr/bin/true" } }] };
  const file = join(io.root, "policy.json");
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd));
  process.chdir(io.root);
  const store = new RunStore({ home: io.env.ZCODE_BRIDGE_HOME });
  for (const command of ["run", "start"]) {
    writeFileSync(file, JSON.stringify(config));
    io.output.stdout = "";
    assert.equal(await main([command, "permission-config probe", "--cwd", workspace, "--permission-config", "policy.json", "--quiet"], { ...io, env }), 0);
    const { runId } = json(io);
    assert.deepEqual(store.readRequest(runId).permissionConfig, config);
    rmSync(file);
    if (command === "start") {
      io.output.stdout = "";
      assert.equal(await main(["wait", runId, "--compact"], { ...io, env }), 0);
    }
    const result = json(io);
    assert.deepEqual(result.permissions.map(({ decision, decidedBy }) => [decision, decidedBy]), [
      ["allow", "config"], ["deny", "config"], ["deny", "config"], ["deny", "config"], ["deny", "config"],
    ]);
    assert.match(result.warnings.join("\n"), /--permission-config approved 1 tool call/);
    assert.match(result.warnings.join("\n"), /--permission-config refused 4 tool calls/);
  }
});

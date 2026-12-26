#!/usr/bin/env node
// zcode-bridge command line.
//
// Contract for callers (scripts, agents):
//   • stdout always holds exactly one JSON document — the result, or an error document.
//   • stderr carries human-readable progress; it can be ignored.
//   • the exit code sums up the outcome (see EXIT in src/result.js).

import { appendFileSync, openSync, readFileSync, realpathSync } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { parseArgs, parseTaskArgs } from "./args.js";
import { loadPermissionConfig } from "./permission-config.js";
import {
  changeMcpTrust,
  environmentProblems,
  fetchMcpStatus,
  fetchSessions,
  probeAgent,
  resumedFromPlan,
  validateRequest,
} from "./bridge.js";
import { inspectEnvironment, isDirectory } from "./env.js";
import { readDesktopSettings } from "./settings.js";
import { createReporter, describeEvent } from "./reporter.js";
import { BridgeError } from "./protocol.js";
import { CREDENTIAL_CHOICES, CODING_PLAN_PAIRS, loadAccountModels } from "./account.js";
import { credentialsFile, keychainItemExists } from "./plan-login.js";
import { RunStore, bridgeHome, isProcessAlive, isRunId, processArgs, preview } from "./runs.js";
import { EXIT, FINAL_STATES, errorDocument, exitCodeForState } from "./result.js";
import { executeOwned } from "./owner.js";
import { sendControl, cleanLostControl } from "./control-socket.js";
import { validText, MAX_INPUT_BYTES } from "./interactive.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(readFileSync(join(HERE, "..", "package.json"), "utf8")).version;
const WORKER_FILE = "worker.js";
const WORKER = join(HERE, WORKER_FILE);
/** What `run` names its own process once it has a run id, so the other commands can tell it from whatever gets its pid later (see ownerAlive). */
const RUN_TITLE = "zcode-bridge run";
/**
 * New sessions open in guarded. It reaches as far as yolo and nothing stops: the policy approves
 * what ZCode asks for. The difference is that a command ZCode flags as dangerous is then on
 * record in `permissions[]` and `warnings`, which is what makes an unattended run reviewable.
 * `zcode --prompt` itself defaults to yolo; `--mode yolo` asks for that.
 */
const DEFAULT_MODE = "guarded";
const POLL_MS = 500;
const STOP_GRACE_MS = 30_000;
/** How long `stop` gives a killed process to be gone before it reads the result once more. */
const KILL_WAIT_MS = 2000;
const NO_TASK = "No task text. Pass it as arguments, with --file <path>, or with - to read stdin.";

const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((settle) => setTimeout(settle, ms));

export const HELP = `zcode-bridge ${VERSION} — launch tasks in ZCode from scripts and agents

Usage:
  zcode-bridge run [text] [options]        Run a task, wait, print the result as JSON
  zcode-bridge start [text] [options]      Start a task in the background; prints {"runId": ...}
  zcode-bridge wait [runId] [--timeout S]  Wait for a background task and print its result
  zcode-bridge status [runId]              Progress so far (runId defaults to the latest run)
  zcode-bridge answer <runId> <questionId> [-]  Submit one exact option value on stdin to the active question
  zcode-bridge approve <runId> <approvalId>     Approve the exact displayed request once
  zcode-bridge deny <runId> <approvalId>        Deny the exact displayed request
  zcode-bridge log [runId] [--follow]      Progress as plain text
  zcode-bridge stop [runId]                Stop a running task
  zcode-bridge list [--limit N]            Recent runs, newest first
  zcode-bridge show [runId]                Result and full transcript of a run
  zcode-bridge sessions [--cwd DIR]        ZCode sessions (to find a --session id)
  zcode-bridge mcp status [--cwd DIR]        MCP servers ZCode sees for a directory, and their trust
  zcode-bridge mcp trust <name> [--cwd DIR]    Trust a server the workspace config declares
  zcode-bridge mcp untrust <name> [--cwd DIR]  Withdraw that trust
  zcode-bridge doctor [--no-probe]           Check that ZCode can be launched

Task text: pass it as arguments, or with --file <path>, or "-" to read stdin.
  Words on both sides of an option that takes no value are refused (run fix the --quiet
  flag): the task would come out shorter. An option that takes a value keeps the word after
  it (run fix the --reply-language handling runs "fix the"). Quote the text as one
  argument, or put the options first.

Options for run / start:
  --cwd <dir>              Workspace for the task (default: current directory)
  --mode <mode>            plan | build | edit | yolo | guarded          (default: guarded)
  --session <id>           Continue an existing session instead of creating one
  --model <sel>            providerId/modelId[$level]  (no $level: GLM-5.4 at high, others at ZCode's default)
                           (default: your ZCode default model — GLM-5.4, so high)
  --thought-level <level>  low | high | max — used when --model carries no $level
  --interactive            Wait for a local caller on ordinary questions and approvals
  --interaction-timeout <sec>  Local per-request deadline (default: 120, max: 240)
  --permission-policy P    allow | deny — answer to permission prompts    (default: allow)
  --permission-config <file>  Exact JSON rules for permission prompts; unmatched requests denied
  --timeout <sec>          Give up after <sec>; 0 = no limit             (default: 0)
  --mcp-config <file>      Extra MCP servers, {"mcpServers": {...}}
  --no-user-mcp            Do not pass your user-level ZCode MCP servers
  --no-workspace-mcp       Do not pass MCP servers from <cwd>/.zcode/config.json
  --no-account-models      Do not make account:<plan>/<model> ids available (default: on)
  --credential <which>     auto | login | api-key — which quota account-plan requests spend
                           (unattended default: auto; interactive default: login, no fallback)
  --trust-workspace-mcp    Trust the MCP servers the workspace declares  (default: never)
  --reply-language <text>  Desktop "reply language" setting for this run (default: desktop setting)
  --record-wire            Also dump protocol frames to wire.ndjson (debug; stream.chunk telemetry left out)
  --quiet                  No progress lines on stderr
  --compact                Single-line JSON output
  --help, --version

Exit codes: 0 success | 1 task failed | 2 usage | 3 environment | 4 timeout | 5 stopped | 6 run not found`;

function readStdin(stdin) {
  return new Promise((settle, reject) => {
    let text = "";
    stdin.setEncoding("utf8");
    stdin.on("data", (chunk) => {
      text += chunk;
    });
    stdin.on("end", () => settle(text));
    stdin.on("error", reject);
  });
}

/** The result without the bulky transcript; `show` prints the full document. */
function publicResult(result) {
  if (!result) return null;
  const { transcript, ...rest } = result;
  return rest;
}

function clock(iso) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "--:--:--" : date.toTimeString().slice(0, 8);
}

function formatEvent(event) {
  if (event.type === "text") return event.text;
  const line = describeEvent(event.type, event);
  return line ? `[${clock(event.t)}] ${line}` : null;
}

function parseLimit(value) {
  const limit = Number(value ?? 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new BridgeError(`--limit expects an integer between 1 and 1000, got "${value}"`, { kind: "usage" });
  }
  return limit;
}

function parseSeconds(value, option) {
  if (value === undefined) return 0;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new BridgeError(`${option} expects seconds (0 = no limit), got "${value}"`, { kind: "usage" });
  }
  return Math.round(seconds * 1000);
}

function storeFor(env) {
  const store = new RunStore({ home: bridgeHome(env) });
  store.cleanup({ retentionDays: Number(env.ZCODE_BRIDGE_RETENTION_DAYS ?? 14) });
  return store;
}

function resolveRun(store, runId) {
  const id = runId ?? store.latest();
  if (!id || !store.exists(id)) return null;
  return id;
}

function notFound(ctx, runId) {
  // An id of another shape never reaches a record (RunStore refuses to make a path of it), so it
  // is a run that was not found, and the answer says what a run id looks like. "" is an id too:
  // only a command that was given none speaks of an empty registry.
  const given = runId !== undefined;
  const shape = given && !isRunId(runId) ? ". A run id looks like 20261208-231500-a1b2c3; zcode-bridge list shows them" : "";
  const document = errorDocument(
    new Error(`Run not found${given ? `: ${runId}` : " (there are no runs yet)"}${shape}.`),
    { kind: "run-not-found" },
  );
  ctx.emit(document);
  return document.exitCode;
}

/**
 * Whether `status` still has the process that runs the task: the worker `start` launched, or the
 * `run` command itself. A live pid is not enough: the record of a process that died in a crash or
 * a reboot keeps its pid, and once the system hands that pid to another process `stop` used to
 * signal it (measured 2026-12-11). So the process is recognized by what `ps` says of it. A
 * worker's command line ends with its file and the run id. The file's directory is not compared:
 * the registry is shared by every checkout of the bridge on the machine, and the commands of a
 * second checkout answered worker-lost over a live run of the first and wrote their error
 * document over its record (found in review, measured 2026-12-11). The run id has to follow the
 * worker file: a process that only mentions the id is not the worker. `run` has no run id on its
 * command line, so it takes the name RUN_TITLE as soon as it has one (measured on macOS, with
 * the system's Node and with the runtime bundled in ZCode: `ps` shows the new name).
 */
function ownerAlive(status) {
  const { pid, runId } = status;
  if (!pid || !isProcessAlive(pid) || !isRunId(runId)) return false;
  const args = processArgs(pid);
  if (args === null) return false;
  return args.startsWith(`${RUN_TITLE} ${runId}`) || args.endsWith(`/${WORKER_FILE} ${runId}`);
}

/** Which case a run without its process is in: it exited, or its pid is another process's now. */
function ownerGone(status) {
  return isProcessAlive(status.pid)
    ? `the process that ran it is gone and pid ${status.pid} now belongs to another process`
    : "the process that ran it exited without writing a result";
}

/** Why a run marked finished has nothing to print. `wait` and `log --follow` end on it, in the same words. */
function finishedWithoutResult(store, runId, status) {
  return `Run ${runId} is marked ${status.state} but has no result: ${store.path(runId, "result.json")} is missing or not readable.`;
}

/** Prints a result the way `run` and `wait` print it, with the exit code that goes with it. */
function deliver(ctx, result) {
  ctx.emit(publicResult(result));
  return result.exitCode ?? exitCodeForState(result.state);
}

/** The status of a run that exists. A damaged status file is named, not read as "no pid". An
 *  array is a JSON value and not a status: through here it read as one with every field missing. */
function statusOf(store, runId) {
  const status = store.readStatus(runId);
  if (!status || typeof status !== "object" || Array.isArray(status)) {
    throw new BridgeError(`The status.json of run ${runId} is not readable as a JSON object: ${store.path(runId, "status.json")}`, {
      kind: "bridge",
      runId,
    });
  }
  return status;
}

async function resolveTaskText(parsed, stdin) {
  if (parsed.file === "-") return readStdin(stdin);
  if (parsed.file) return readFileSync(parsed.file, "utf8");
  return parsed.text === "-" ? readStdin(stdin) : parsed.text;
}

/** Normalizes CLI input into the request stored in request.json and passed to executeTask. */
function buildRequest(parsed, text) {
  const continued = Boolean(parsed.sessionId);
  return {
    text,
    cwd: parsed.cwd ? resolve(parsed.cwd) : process.cwd(),
    // A new session defaults to guarded (see DEFAULT_MODE). A continued session keeps its own
    // mode unless --mode was given explicitly, because changing it would also rewrite the
    // project's default mode (session/setMode persists it).
    mode: continued ? (parsed.modeExplicit ? parsed.mode : undefined) : (parsed.mode ?? DEFAULT_MODE),
    sessionId: parsed.sessionId,
    model: parsed.model,
    thoughtLevel: parsed.thoughtLevel,
    permissionPolicy: parsed.permissionPolicy,
    // Read before recording/spawning: start persists the validated policy, never an external path.
    permissionConfig: parsed.permissionConfig !== undefined ? loadPermissionConfig(resolve(parsed.permissionConfig)) : undefined,
    timeoutMs: parsed.timeoutMs,
    ...(parsed.interactive ? { interactive: true } : {}),
    interactionTimeoutMs: parsed.interactionTimeoutMs,
    // Absolute, because `start` reads it in the worker, whose directory is the task's.
    mcpConfig: parsed.mcpConfig ? resolve(parsed.mcpConfig) : undefined,
    includeUserMcp: parsed.includeUserMcp,
    includeWorkspaceMcp: parsed.includeWorkspaceMcp,
    accountModels: parsed.accountModels,
    credential: parsed.credential,
    trustWorkspaceMcp: parsed.trustWorkspaceMcp,
    replyLanguage: parsed.replyLanguage,
    recordWire: Boolean(parsed.recordWire),
  };
}

function finalizeRun(store, runId, result) {
  result.files = store.files(runId);
  store.writeResult(runId, result);
  store.updateStatus(runId, {
    state: result.state,
    sessionId: result.sessionId ?? store.readStatus(runId)?.sessionId ?? null,
    finishedAt: new Date().toISOString(),
    error: result.error?.message ?? null,
    ...(result.deferredQuestions ? { deferredQuestions: result.deferredQuestions, continuation: result.continuation, controlActive: false, pending: [] } : {}),
  });
}

function reporterFor(store, runId, request, { quiet, stderr }) {
  return createReporter({
    appendEvents: (events) => store.appendEvents(runId, events),
    log: (line) => store.appendLog(runId, line),
    progress: quiet ? undefined : (line) => stderr.write(`${clock(new Date().toISOString())} ${line}\n`),
    appendWire: request.recordWire
      ? (line) => appendFileSync(store.path(runId, "wire.ndjson"), line, { mode: 0o600 })
      : undefined,
  });
}

async function commandRun(argv, ctx) {
  const parsed = parseTaskArgs(argv, "run");
  const text = await resolveTaskText(parsed, ctx.stdin);
  if (!String(text ?? "").trim()) throw new BridgeError(NO_TASK, { kind: "usage" });
  const request = buildRequest(parsed, text);
  // A request that cannot run is not a run, so it is checked before anything is recorded.
  // executeTask checks it again, which is what covers the worker of `start`.
  validateRequest(request);
  const store = storeFor(ctx.env);
  const run = store.create(request);
  request.runId = run.runId;
  request.resumedFromPlan = resumedFromPlan(store, request);
  process.title = `${RUN_TITLE} ${run.runId}`;
  const reporter = reporterFor(store, run.runId, request, { quiet: parsed.quiet, stderr: ctx.stderr });

  // Ctrl-C / SIGTERM: stop the ZCode turn cleanly and still report what happened.
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  // Publish the PID only after the stop handler is installed; an early stop
  // that could not see the PID leaves a durable intent instead.
  store.updateStatus(run.runId, { state: "running", pid: process.pid });
  if (store.stopRequested(run.runId)) controller.abort();

  let result;
  try {
    result = controller.signal.aborted
      ? { ...errorDocument(new Error("Stop requested before the task started."), { kind: "stopped", exitCode: EXIT.stopped, runId: run.runId }), state: "stopped", resultType: "cancelled" }
      : await executeOwned(request, store, { env: ctx.env, onEvent: reporter.onEvent, signal: controller.signal });
  } catch (error) {
    result = errorDocument(error, { runId: run.runId });
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
  reporter.finish(result);
  finalizeRun(store, run.runId, result);
  ctx.emit(publicResult(result));
  return result.exitCode;
}

async function commandStart(argv, ctx) {
  const parsed = parseTaskArgs(argv, "start");
  const text = await resolveTaskText(parsed, ctx.stdin);
  if (!String(text ?? "").trim()) throw new BridgeError(NO_TASK, { kind: "usage" });
  const request = buildRequest(parsed, text);
  validateRequest(request); // as in `run`: answered here, before a record and a process exist
  const store = storeFor(ctx.env);
  const run = store.create(request);
  const logFd = openSync(store.path(run.runId, "worker.log"), "a", 0o600);
  const child = spawn(process.execPath, [WORKER, run.runId], {
    cwd: request.cwd,
    detached: true, // survives the caller's shell; the run directory is the only link
    stdio: ["ignore", logFd, logFd],
    env: ctx.env,
  });
  const spawned = await new Promise((settle) => {
    child.once("spawn", () => settle(true));
    child.once("error", (error) => settle(error));
  });
  child.unref();
  if (spawned !== true) {
    const document = errorDocument(spawned, { kind: "environment", runId: run.runId });
    finalizeRun(store, run.runId, document);
    ctx.emit(document);
    return document.exitCode;
  }
  // A detached worker may already have published running or even completed.
  // Publish the PID separately; writing status.json from here is a lost-update
  // race even if the logical patch only contains the PID (F6).
  store.recordLaunch(run.runId, child.pid);
  ctx.emit({
    runId: run.runId,
    state: store.readStatus(run.runId)?.state ?? "starting",
    pid: child.pid,
    cwd: request.cwd,
    mode: request.mode ?? null,
    sessionId: request.sessionId ?? null,
    promptPreview: preview(text),
    files: store.files(run.runId),
    next: {
      wait: `zcode-bridge wait ${run.runId}`,
      status: `zcode-bridge status ${run.runId}`,
      log: `zcode-bridge log ${run.runId} --follow`,
      stop: `zcode-bridge stop ${run.runId}`,
    },
  });
  return 0;
}

// Only called after an exited owner cannot receive another response. The
// checkpoint contains public ids, never question bodies, so recovery cannot
// reconstruct or resend an answer whose delivery was unknown.
function lostInteraction(store, runId, status) {
  if (!store.readRequest(runId)?.interactive) return {};
  const deferredQuestions = (Array.isArray(status.pending) ? status.pending : [])
    .filter((p) => p.kind === "question" && /^[a-f0-9-]{36}$/.test(p.id))
    .slice(0, 16)
    .map(({ id }) => ({ id, kind: "question", disposition: "continuation_unavailable", resolution: "owner-lost" }));
  return { deferredQuestions, continuation: { available: false, reason: "The original control is unavailable; answer delivery cannot be verified." } };
}

async function commandWait(argv, ctx) {
  const { options, positionals } = parseArgs(argv, { valueOptions: { "--timeout": "timeout" }, command: "wait" });
  const timeoutMs = parseSeconds(options.timeout, "--timeout");
  const store = storeFor(ctx.env);
  const runId = resolveRun(store, positionals[0]);
  if (!runId) return notFound(ctx, positionals[0]);
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0;
  for (;;) {
    const result = store.readResult(runId);
    if (result) return deliver(ctx, result);
    const status = statusOf(store, runId);
    // Both facts were read after the result at the head of the loop, and the worker may have
    // finished in between: it writes result.json, marks the run finished and exits. So before
    // either is acted on, the result is read once more.
    //   - A finished status without a result takes a deleted or damaged file; until 2026-12-11
    //     `wait` had no end there.
    //   - A process that is gone writes nothing more. Concluding from the earlier read answered
    //     worker-lost over a result that was on disk (measured 2026-12-11: 4 of 80 runs).
    if (FINAL_STATES.includes(status.state) || (status.pid && !ownerAlive(status))) {
      const written = store.readResult(runId);
      if (written) return deliver(ctx, written);
      let document;
      if (FINAL_STATES.includes(status.state)) {
        const message = finishedWithoutResult(store, runId, status);
        document = errorDocument(new Error(message), { kind: "bridge", runId });
        ctx.emit(document);
      } else {
        const message = `Run ${runId} has no process running it: ${ownerGone(status)}. See ${store.path(runId, "worker.log")}`;
        document = { ...errorDocument(new Error(message), { kind: "worker-lost", runId }), ...lostInteraction(store, runId, status) };
        if (store.readRequest(runId)?.interactive) cleanLostControl(runId);
        finalizeRun(store, runId, document);
        ctx.emit(document);
      }
      return document.exitCode;
    }
    if (deadline && Date.now() > deadline) {
      const document = errorDocument(
        new Error(`Run ${runId} is still ${status.state} after ${Math.round(timeoutMs / 1000)} s. It keeps running; call wait again.`),
        { kind: "timeout", runId },
      );
      ctx.emit(document);
      return document.exitCode;
    }
    await sleep(POLL_MS);
  }
}

async function commandStatus(argv, ctx) {
  const { positionals } = parseArgs(argv, { command: "status" });
  const store = storeFor(ctx.env);
  const runId = resolveRun(store, positionals[0]);
  if (!runId) return notFound(ctx, positionals[0]);
  const status = statusOf(store, runId);
  const progress = store
    .readEvents(runId)
    .flatMap((event) => {
      const line = describeEvent(event.type, event);
      return line ? [{ t: event.t, line }] : [];
    })
    .slice(-15);
  const alive = ownerAlive(status);
  const result = store.readResult(runId);
  let controls = {};
  if (store.readRequest(runId)?.interactive) {
    const live = alive && !result ? await sendControl({ runId, command: "status" }).catch(() => null) : null;
    controls = live?.ok ? {
      state: live.state, pending: live.pending, controlActive: live.controlActive,
      ...(live.sessionId ? { sessionId: live.sessionId, turnId: live.turnId } : {}),
    } : { pending: [], controlActive: false,
      ...(result ? { state: result.state } : !alive && status.pid ? { state: "failed", error: "worker-lost", ...lostInteraction(store, runId, status) } : {}),
    };
    if (!alive && status.pid) cleanLostControl(runId);
  }
  ctx.emit({
    ...status, ...controls, alive, progress,
    result: publicResult(result),
  });
  return 0;
}

// One explicit local control operation. Never put input text into argv or disk.
function commandControl(command) {
  return async (argv, ctx) => {
    const args = argv.filter((arg) => arg !== "--compact" && arg !== "--debug");
    if (command === "answer" && args.at(-1) === "-") args.pop();
    const [runId, id] = args;
    if (args.length !== 2 || !isRunId(runId) || !/^[a-f0-9-]{36}$/.test(id)) {
      throw new BridgeError(`${command} requires an explicit run id and pending id; an answer uses stdin.`, { kind: "usage" });
    }
    const store = storeFor(ctx.env);
    if (!store.exists(runId)) return notFound(ctx, runId);
    const status = statusOf(store, runId);
    if (!store.readRequest(runId)?.interactive || store.readResult(runId) || !ownerAlive(status)) {
      throw new BridgeError("The original control is not active; no new turn will be started.", { kind: "control-unavailable", runId });
    }
    let text;
    if (command === "answer") {
      text = "";
      ctx.stdin.setEncoding("utf8");
      for await (const chunk of ctx.stdin) {
        text += chunk;
        if (Buffer.byteLength(text) > MAX_INPUT_BYTES + 2) throw new BridgeError("Answer is too long.", { kind: "usage" });
      }
      text = text.replace(/\r?\n$/, "");
      if (!validText(text)) throw new BridgeError("An exact non-secret option value is required.", { kind: "usage" });
    }
    const route = await sendControl({ runId, command: "status" });
    if (!route.ok || !route.controlActive) throw new BridgeError("No active turn; check status.", { kind: "control-unavailable", runId });
    const ack = await sendControl({ runId, command, id, sessionId: route.sessionId, turnId: route.turnId, ...(text !== undefined ? { text } : {}) });
    if (!ack.ok) throw new BridgeError("Control request refused; check status. Never automatically retry.", { kind: ack.reason, runId });
    ctx.emit({ ok: true, command, runId, id, sessionId: route.sessionId, turnId: route.turnId, status: ack.status });
    return 0;
  };
}

async function commandLog(argv, ctx) {
  const { options, positionals } = parseArgs(argv, {
    valueOptions: { "--tail": "tail" },
    flagOptions: { "--follow": "follow" },
    command: "log",
  });
  const store = storeFor(ctx.env);
  const runId = resolveRun(store, positionals[0]);
  if (!runId) return notFound(ctx, positionals[0]);
  const out = (text) => text && ctx.stdout.write(`${text}\n`);
  const tail = options.tail === undefined ? Infinity : parseLimit(options.tail);

  if (!options.follow) {
    for (const event of store.readEvents(runId, { tail })) out(formatEvent(event));
    return 0;
  }
  let printed = 0;
  for (;;) {
    const events = store.readEvents(runId);
    for (const event of events.slice(Math.max(printed, events.length - tail))) out(formatEvent(event));
    printed = events.length;
    if (store.readResult(runId)) return 0;
    // The two cases that end `wait`, in the same order (see commandWait): a run marked finished,
    // and a run whose process is gone. The result is read once more in both, because the worker
    // may have written it after the read above.
    const status = statusOf(store, runId);
    if (FINAL_STATES.includes(status.state) || (status.pid && !ownerAlive(status))) {
      if (store.readResult(runId)) return 0;
      out(`zcode-bridge: ${FINAL_STATES.includes(status.state) ? finishedWithoutResult(store, runId, status) : ownerGone(status)}`);
      return 1;
    }
    await sleep(POLL_MS);
  }
}

async function commandStop(argv, ctx) {
  const { positionals } = parseArgs(argv, { command: "stop" });
  const store = storeFor(ctx.env);
  const runId = resolveRun(store, positionals[0]);
  if (!runId) return notFound(ctx, positionals[0]);

  let status = statusOf(store, runId);
  if (status.state === "starting" && !status.pid) {
    // No PID does not mean no worker (F5). Record the intent before re-reading
    // status: the worker publishes its PID and then checks the intent, so either
    // it observes the stop before executing or we can identify and signal it.
    store.requestStop(runId);
    const launchDeadline = Date.now() + STOP_GRACE_MS;
    for (;;) {
      const result = store.readResult(runId);
      if (result) return deliver(ctx, result);
      status = statusOf(store, runId);
      if (status.pid || status.state !== "starting") break;
      if (Date.now() >= launchDeadline) {
        // Like wait --timeout, this is a command timeout, not a task result.
        // Do not finalize a run whose launcher/worker has not identified itself.
        const document = errorDocument(new Error(
          `Run ${runId} has a recorded stop request, but its worker has not published a pid. Stop is not confirmed; call stop or wait again.`,
        ), { kind: "timeout", runId });
        ctx.emit(document);
        return document.exitCode;
      }
      await sleep(POLL_MS);
    }
  }
  if (FINAL_STATES.includes(status.state) || !ownerAlive(status)) {
    // Also false for a pid another process has by now: that one is never signalled.
    const result = store.readResult(runId);
    if (result) return deliver(ctx, result);
    const document = { ...errorDocument(
      new Error(`Run ${runId} is not running (state: ${status.state}) and has no result.`),
      { runId },
    ), ...lostInteraction(store, runId, status) };
    finalizeRun(store, runId, document);
    ctx.emit(document);
    return document.exitCode;
  }

  // The worker turns SIGTERM into `session/stop`, waits for the turn to end as
  // "cancelled", writes result.json and exits.
  try {
    process.kill(status.pid, "SIGTERM");
  } catch (error) {
    if (error.code !== "ESRCH") throw error; // worker may have exited after the probe
  }
  const deadline = Date.now() + STOP_GRACE_MS;
  while (Date.now() < deadline) {
    const result = store.readResult(runId);
    if (result) return deliver(ctx, result);
    if (!ownerAlive(status)) break;
    await sleep(POLL_MS);
  }
  let killed = false;
  if (ownerAlive(status)) {
    try {
      process.kill(status.pid, "SIGKILL");
      killed = true;
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
    // The worker writes nothing once the kill has landed, and only then is the reading below final.
    for (let waited = 0; waited < KILL_WAIT_MS && isProcessAlive(status.pid); waited += POLL_MS) {
      await sleep(POLL_MS);
    }
  }
  // The worker may have written its result between the last read of the loop and the reading that
  // found it gone: that reading takes a `ps` call, and a worker that stops fast has exited by then
  // (measured 2026-12-11: 12 of 12 stops of a task started with `run` replaced the "cancelled"
  // result with the error document below).
  const written = store.readResult(runId);
  if (written) return deliver(ctx, written);
  if (ownerAlive(status)) {
    const document = errorDocument(new Error(
      `Run ${runId} has been asked to stop, but its worker is still present. Stop is not confirmed; call stop or wait again.`,
    ), { kind: "timeout", runId });
    ctx.emit(document);
    return document.exitCode;
  }
  // The worker may have written its result while the last liveness probe ran.
  const finalResult = store.readResult(runId);
  if (finalResult) return deliver(ctx, finalResult);
  // A worker that is still starting has no handler for the signal yet and dies on the spot
  // (measured 2026-12-11: `stop` right after `start`).
  const message = killed
    ? `Run ${runId} did not stop within ${Math.round(STOP_GRACE_MS / 1000)} s and was killed.`
    : `Run ${runId} was asked to stop, and its worker exited without writing a result.`;
  const document = { ...errorDocument(new Error(message), { kind: "stopped", exitCode: EXIT.stopped, runId }), state: "stopped", resultType: "cancelled",
    ...lostInteraction(store, runId, statusOf(store, runId)) };
  if (store.readRequest(runId)?.interactive) cleanLostControl(runId);
  finalizeRun(store, runId, document);
  ctx.emit(document);
  return document.exitCode;
}

async function commandList(argv, ctx) {
  const { options } = parseArgs(argv, { valueOptions: { "--limit": "limit" }, command: "list" });
  const runs = storeFor(ctx.env).list().slice(0, parseLimit(options.limit));
  ctx.emit({ runs, total: runs.length });
  return 0;
}

async function commandShow(argv, ctx) {
  const { positionals } = parseArgs(argv, { command: "show" });
  const store = storeFor(ctx.env);
  const runId = resolveRun(store, positionals[0]);
  if (!runId) return notFound(ctx, positionals[0]);
  const result = store.readResult(runId);
  if (result) {
    ctx.emit(result); // full document, transcript included
    return 0;
  }
  const status = statusOf(store, runId);
  ctx.emit({ ...status, alive: ownerAlive(status), result: null });
  return 0;
}

async function commandSessions(argv, ctx) {
  const { options } = parseArgs(argv, {
    valueOptions: { "--cwd": "cwd", "--limit": "limit" },
    command: "sessions",
  });
  const sessions = await fetchSessions({
    cwd: options.cwd ? resolve(options.cwd) : undefined,
    limit: parseLimit(options.limit),
    env: ctx.env,
  });
  ctx.emit({ sessions, total: sessions.length });
  return 0;
}

const MCP_ACTIONS = ["status", "trust", "untrust"];

/** `mcp status | trust <name> | untrust <name>` — what ZCode would do with a directory's MCP servers. */
async function commandMcp(argv, ctx) {
  const { options, positionals } = parseArgs(argv, { valueOptions: { "--cwd": "cwd" }, command: "mcp" });
  const [action = "status", name] = positionals;
  if (!MCP_ACTIONS.includes(action)) {
    throw new BridgeError(`Unknown MCP action "${action}". Expected: status, trust <name>, untrust <name>.`, { kind: "usage" });
  }
  if (action === "status" ? name : !name) {
    throw new BridgeError(
      action === "status" ? "`mcp status` takes no server name." : `\`mcp ${action}\` needs a server name; \`zcode-bridge mcp status\` lists them.`,
      { kind: "usage" },
    );
  }
  const cwd = resolve(options.cwd ?? process.cwd());
  if (!isDirectory(cwd)) throw new BridgeError(`--cwd "${cwd}" is not an existing directory.`, { kind: "usage" });

  if (action === "status") {
    const all = await fetchMcpStatus({ cwd, env: ctx.env });
    const servers = all.filter((server) => server.scope !== "plugin");
    ctx.emit({
      cwd,
      servers,
      total: servers.length,
      // Plugin servers are not something the bridge controls; in a read-only snapshot they all
      // read "disconnected", so they would only be noise here.
      pluginServerCount: all.length - servers.length,
      note: "Read-only snapshot, nothing is connected by this command: \"disconnected\" is normal, \"untrusted\" and \"disabled\" are the findings.",
    });
    return 0;
  }
  ctx.emit(await changeMcpTrust({ cwd, name, trusted: action === "trust", env: ctx.env }));
  return 0;
}

async function agentVersion(agent, env) {
  if (!agent) return null;
  try {
    const { stdout } = await execFileAsync(
      agent.command,
      agent.source === "path" ? ["--version"] : [agent.cli, "--version"],
      { timeout: 15_000, env: { ...env, ...(agent.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}) } },
    );
    return stdout.trim();
  } catch (error) {
    return `unavailable (${String(error.message).split("\n")[0]})`;
  }
}

async function commandDoctor(argv, ctx) {
  const { options } = parseArgs(argv, { flagOptions: { "--no-probe": "noProbe" }, command: "doctor" });
  const environment = inspectEnvironment({ env: ctx.env, home: homedir() });
  const problems = environmentProblems(environment);
  const settings = readDesktopSettings(environment.settingsFile);
  // With the environment doctor was given, as everywhere else here: a task looks for the store there too.
  const account = problems.length === 0
    ? loadAccountModels({ personal: environment.provider.personal, builtin: environment.provider.builtin, env: ctx.env, home: homedir() })
    : null;
  const report = {
    ok: problems.length === 0,
    bridge: {
      version: VERSION,
      node: process.version,
      nodePath: process.execPath,
      runsDir: join(bridgeHome(ctx.env), "runs"),
    },
    zcode: {
      app: environment.app?.path ?? null,
      appVersion: environment.app?.version ?? null,
      agent: environment.agent
        ? {
            source: environment.agent.source,
            command: environment.agent.command,
            args: environment.agent.args,
            cliVersion: await agentVersion(environment.agent, ctx.env),
          }
        : null,
    },
    provider: {
      builtinConfig: environment.provider.builtin,
      personalConfig: environment.provider.personal,
      personalConfigExists: environment.provider.personalExists,
      // Whether a task can offer `account:<plan>/<model>` ids, and which credentials it can then
      // spend (src/account.js). Says where each comes from, never what it is. The Keychain is
      // asked whether it holds the entry for ZCode's store, not for the key: `keychainItem` is
      // true when a run will find one (and macOS asks the first time), false when there is none,
      // null when it could not be told.
      accountModels: account
        ? {
            enabled: true,
            provider: account.accountProvider,
            credentials: {
              login: account.credentialsFile
                ? { store: account.credentialsFile, keychainItem: await keychainItemExists(account.credentialsFile) }
                : null,
              "api-key": account.apiKey ? { from: `${account.keyProvider} in the personal provider config` } : null,
            },
          }
        : {
            enabled: false,
            reason:
              `neither a ${CODING_PLAN_PAIRS[0].keyProvider} key in the personal provider config, ` +
              `nor a ZCode login in ${credentialsFile({ env: ctx.env, home: homedir() })}`,
          },
    },
    // Desktop settings mirrored into bridge-launched sessions (see src/settings.js).
    desktopSettings: settings
      ? {
          file: environment.settingsFile,
          memoryEnabled: settings.memoryEnabled === true,
          nativeSearchEnhancementsEnabled: settings.nativeSearchEnhancementsEnabled !== false,
          toolSearchMode: settings.toolSearchMode ?? "off",
          askUserQuestionAutoResolutionEnabled: settings.askUserQuestionAutoResolutionEnabled !== false,
          replyLanguage: settings.replyLanguage ?? null,
        }
      : null,
    preinstalledTools: environment.preinstalledTools,
    problems,
  };
  if (!options.noProbe && problems.length === 0) {
    report.probe = await probeAgent({ env: ctx.env });
    if (!report.probe.ok) report.ok = false;
  }
  ctx.emit(report);
  return report.ok ? 0 : EXIT.environment;
}

const COMMANDS = {
  run: commandRun,
  start: commandStart,
  wait: commandWait,
  status: commandStatus,
  answer: commandControl("answer"),
  approve: commandControl("approve"),
  deny: commandControl("deny"),
  log: commandLog,
  stop: commandStop,
  list: commandList,
  show: commandShow,
  sessions: commandSessions,
  mcp: commandMcp,
  doctor: commandDoctor,
};

/** @param {string[]} argv arguments after the program name */
export async function main(argv, io = {}) {
  const ctx = {
    stdout: io.stdout ?? process.stdout,
    stderr: io.stderr ?? process.stderr,
    stdin: io.stdin ?? process.stdin,
    env: io.env ?? process.env,
    compact: argv.includes("--compact"),
    debug: argv.includes("--debug"),
  };
  ctx.emit = (document) => ctx.stdout.write(`${JSON.stringify(document, null, ctx.compact ? 0 : 2)}\n`);

  const [command, ...rest] = argv;
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    ctx.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (command === "--version" || command === "-V") {
    ctx.stdout.write(`${VERSION}\n`);
    return 0;
  }
  try {
    const handler = COMMANDS[command];
    if (!handler) throw new BridgeError(`Unknown command "${command}". Run zcode-bridge --help.`, { kind: "usage" });
    return await handler(rest, ctx);
  } catch (error) {
    const document = errorDocument(error);
    ctx.stderr.write(`zcode-bridge: error: ${document.error.message}\n`);
    if (ctx.debug) ctx.stderr.write(`${error?.stack ?? error}\n`);
    ctx.emit(document);
    return document.exitCode;
  }
}

function isEntryPoint() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  // Set exitCode rather than calling process.exit(): stdout may be a pipe, where a hard
  // exit can drop the JSON document that was just written.
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`zcode-bridge: ${error?.stack ?? error}\n`);
      process.exitCode = EXIT.taskFailed;
    },
  );
}

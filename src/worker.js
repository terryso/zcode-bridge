// Background worker: `zcode-bridge _worker <runId>`.
// Started detached by `zcode-bridge start`; owns the agent process and the run directory,
// and exits when the task ends. SIGTERM/SIGINT ask it to stop the task gracefully.

import { appendFileSync, writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resumedFromPlan } from "./bridge.js";
import { executeOwned } from "./owner.js";
import { RunStore, bridgeHome, isRunId } from "./runs.js";
import { createReporter } from "./reporter.js";
import { errorDocument, EXIT } from "./result.js";

export async function runWorker(runId, { env = process.env } = {}) {
  const store = new RunStore({ home: bridgeHome(env) });
  const request = store.readRequest(runId);
  if (!request) return 2;
  request.runId = runId;
  request.resumedFromPlan = resumedFromPlan(store, request);
  const logFd = store.openLog(runId);
  const log = (text) => writeSync(logFd, text.endsWith("\n") ? text : `${text}\n`);
  const wirePath = store.path(runId, "wire.ndjson");

  const controller = new AbortController();
  let stopping = false;
  const onStop = (signal) => {
    if (stopping) return;
    stopping = true;
    log(`received ${signal} — stopping the task`);
    controller.abort();
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => onStop(signal));

  store.updateStatus(runId, { state: "running", pid: process.pid });
  // The stop intent is written before the caller re-reads the published PID.
  // Therefore it cannot slip between this check and a subsequent stop signal.
  if (store.stopRequested(runId)) onStop("early stop request");
  const reporter = createReporter({
    appendEvents: (events) => store.appendEvents(runId, events),
    log,
    appendWire: request.recordWire ? (line) => appendFileSync(wirePath, line, { mode: 0o600 }) : undefined,
  });

  let result;
  try {
    result = controller.signal.aborted
      ? { ...errorDocument(new Error("Stop requested before the task started."), { kind: "stopped", exitCode: EXIT.stopped, runId }), state: "stopped", resultType: "cancelled" }
      : await executeOwned(request, store, { env, onEvent: reporter.onEvent, signal: controller.signal });
  } catch (error) {
    result = errorDocument(error, { runId });
  }
  reporter.finish(result);
  result.files = store.files(runId);
  store.writeResult(runId, result);
  store.updateStatus(runId, {
    state: result.state,
    sessionId: result.sessionId ?? store.readStatus(runId)?.sessionId ?? null,
    finishedAt: new Date().toISOString(),
    error: result.error?.message ?? null,
    ...(result.deferredQuestions ? { deferredQuestions: result.deferredQuestions, continuation: result.continuation } : {}),
  });
  log(`finished: ${result.state}${result.error ? ` — ${result.error.message}` : ""}`);
  return result.exitCode;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const runId = process.argv[2];
  if (!isRunId(runId)) {
    process.stderr.write("usage: zcode-bridge _worker <runId>\n");
    process.exit(2);
  }
  runWorker(runId)
    .then((code) => process.exit(code))
    .catch((error) => {
      process.stderr.write(`zcode-bridge worker crashed: ${error?.stack ?? error}\n`);
      process.exit(1);
    });
}

// The result document every command prints, and how an outcome maps to an exit code.
//
// This shape is the public contract of zcode-bridge. A field may be added under the same
// `schema` value: a reader ignores what it does not know, and the README's field table lists
// every field. A field that is removed or renamed, or whose meaning changes, comes with a new value.

export const RESULT_SCHEMA = "zcode-bridge/run-result/1";

/** Exit codes (documented in README). 0 is the only "task succeeded" code. */
export const EXIT = {
  completed: 0,
  taskFailed: 1,
  usage: 2,
  environment: 3,
  timeout: 4,
  stopped: 5,
  runNotFound: 6,
};

export const FINAL_STATES = ["completed", "failed", "stopped", "timeout"];

/** Maps a turn outcome to the run `state` and process exit code. */
export function classifyOutcome({ resultType, stopReason }) {
  if (stopReason === "timeout") return { state: "timeout", ok: false, exitCode: EXIT.timeout };
  if (stopReason === "stopped" || resultType === "cancelled") {
    return { state: "stopped", ok: false, exitCode: EXIT.stopped };
  }
  if (resultType === "success") return { state: "completed", ok: true, exitCode: EXIT.completed };
  return { state: "failed", ok: false, exitCode: EXIT.taskFailed };
}

export function exitCodeForState(state) {
  return (
    {
      completed: EXIT.completed,
      failed: EXIT.taskFailed,
      timeout: EXIT.timeout,
      stopped: EXIT.stopped,
    }[state] ?? EXIT.taskFailed
  );
}

const HINTS = {
  usage: "Run `zcode-bridge --help` for the exact syntax.",
  environment:
    "Run `zcode-bridge doctor`. It must find ZCode.app and a built-in provider config; start the ZCode desktop app and sign in once if it does not.",
  "agent-exit": "See `stderr` in this document. Run `zcode-bridge doctor` if the agent keeps exiting.",
  timeout: "Raise --timeout (seconds; 0 disables) or run the task in the background with `zcode-bridge start` + `wait`.",
  busy: "Wait for the running prompt to finish before sending another one to this session.",
  spawn: "Run `zcode-bridge doctor` to check how the ZCode agent is launched.",
};

/** Error document printed for failures that happen outside a turn. */
export function errorDocument(error, { kind, exitCode, runId = null } = {}) {
  const resolvedKind = kind ?? error?.kind ?? "bridge";
  const exit =
    exitCode ??
    {
      usage: EXIT.usage,
      environment: EXIT.environment,
      timeout: EXIT.timeout,
      "run-not-found": EXIT.runNotFound,
    }[resolvedKind] ??
    EXIT.taskFailed;
  return {
    schema: RESULT_SCHEMA,
    runId,
    state: resolvedKind === "timeout" ? "timeout" : "failed",
    ok: false,
    resultType: "failed",
    exitCode: exit,
    response: "",
    error: {
      kind: resolvedKind,
      message: error?.message ?? String(error),
      code: error?.code ?? null,
      data: error?.data ?? null,
    },
    hint: HINTS[resolvedKind] ?? HINTS[error?.kind] ?? null,
  };
}

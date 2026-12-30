# Development

## Tests and checks

```bash
npm test                              # unit tests: no ZCode start, no model call, about 15 s
ZCODE_BRIDGE_E2E=1 npm run test:e2e   # end to end: starts real ZCode tasks, spends model quota, about 8 min
ZCODE_BRIDGE_PERMISSION_E2E=1 node --test test/e2e/permission-config.e2e.test.js  # separate permission regression: personal login quota only, no API key fallback
npm run verify:lifecycle              # formal lifecycle check with TLC, no ZCode start, about 2.5 s
```

Unit tests use neither ZCode nor a model. `bridge.test.js` runs the whole flow, from launch to result, against an agent that speaks the same protocol (`test/fixtures/fake-agent.mjs`). The fixture `test/fixtures/login-store.mjs` supplies the login store and BigModel replies using synthetic credentials. Extend these fixtures when you need another method.

The end-to-end suite invokes the real `bin/zcode-bridge` in the same clean environment an external caller sees (`PATH=/usr/bin:/bin` and no variables injected by the desktop app). It grants and then revokes trust in a temporary workspace, leaving no trust record. It also starts a real subagent with an `account:` model and a role defined under `.zcode/agents/` in a temporary directory. Tasks normally use the personal account. When the coding plan key is available, the suite passes `--credential api-key` to spare the quota the desktop app uses. One case uses the default and works with or without personal quota. On a machine where nobody has answered the Keychain dialog, that case waits up to 2 minutes. The full suite needs coding plan key quota. On 2026-12-10, three cases passed with the new tests in place (`doctor`, default credentials, and a task that created a file). The file case ran after the API key quota reset. The full suite passed on the evening of 2026-12-10, with all 20 tests passing in 7 minutes and 53 seconds.

The separate permission regression requires `ZCODE_BRIDGE_PERMISSION_E2E=1`. It fixes credentials to `--credential login`, skips API key fallback, loads neither user nor workspace MCP, and runs harmless commands only in isolated test directories. It covers the background launch policy snapshot, exact Bash matches and denials of unlisted requests, explicit denial and default approval under the original policy, and read-only plan execution with the config. On 2026-12-24, three cases passed on ZCode desktop 4.2.1 (built-in CLI 0.18.4) in about 81 seconds. After the F5/F6 fixes, a fourth case checked immediate start and stop through the real entry point. It confirmed that the worker had exited and that `wait` returned the same terminal result. All 4/4 cases passed in about 108 seconds. The full end-to-end suite was last run as described above.

## How it works

The ZCode desktop app starts an agent process and talks to it over the app-server protocol. While it runs, the agent sends requests back to its host. It asks for the session's runtime settings, asks to confirm a command, and asks for credentials for a model request. zcode-bridge implements the host. It starts the same agent with the same command line as the desktop app. The agent uses the model configuration and settings on your machine.

The protocol goes both ways. When the host does not answer these requests, creating the session times out and fails. The desktop app and the bridge pass settings to the agent by answering these requests.

See the [protocol notes (Chinese)](protocol.md) for frames, measured sequences, and source references.

## The flow of one task

```
zcode-bridge run/start
  │  Locate ZCode.app, model config, and desktop settings    src/env.js  src/settings.js
  │  Collect the MCP servers for the session                src/mcp.js
  │  Launch the agent with the desktop app's command line
  ▼
ZCode Helper (ELECTRON_RUN_AS_NODE) zcode.cjs app-server --stdio
  │  NDJSON over stdio                                      src/protocol.js
  │  provider/updateAccountConfig → enable plan models      src/account.js
  │  mcp/list (read only) → check workspace MCP trust        src/mcp.js
  │  session/create or session/resume                       src/session.js
  │  session/setModel / setThoughtLevel (with model or level)
  │  session/subscribe → session/send
  │  Receive events and answer reverse requests             src/host.js
  │    Credential request → personal token (Keychain → login store → BigModel), then plan key if unavailable
  │                                                         src/account.js  src/plan-login.js
  │    Error 1308 in telemetry or turn.failed → record reset time, switch credentials, resend
  │                                                         src/bridge.js  src/quota.js
  │  turn.completed → wait for the background reporting turn  src/session.js
  │  session/messages
  ▼
Result document                                             src/bridge.js  src/result.js
```

## The formal check

`npm run verify:lifecycle` uses TLC (TLA+) to exhaustively check two models. One models a single turn. The other models concurrent access to `status.json`, `result.json`, `launch.json`, and `stop.json` by `start`, `wait`, `stop`, and the worker. The check compares the results with `.agents/skills/verify-lifecycle/coverage.json`.

- Exit code `0` means the results match the record. F5/F6 were fixed on 2026-12-24 and their regression replays are retained. The record has no known violations.
- Exit code `1` means the check found an unrecorded violation or could no longer reproduce a recorded one.
- Exit code `2` means the scripts are missing, as in a clone, or TLC or Java is unavailable. The check needs Java 11 or later. The first run downloads `tla2tools.jar` and verifies its digest.
- Exit code `3` means covered source files changed since the last sync. Update the models to match the code. After verifying the match, run `node .agents/skills/verify-lifecycle/scripts/check.mjs --resync` to update the record.

See `.agents/skills/verify-lifecycle/SKILL.md` for how to read the results and update the models. The scripts, models, and records are under `.agents/skills/verify-lifecycle/`. The repository does not publish that directory. The command in `package.json` goes through `scripts/verify-lifecycle.mjs`. When the scripts are present, it passes through arguments, output, and the exit code. Otherwise it prints the reason and exits with code 2.

Run the check after changing how a turn starts, stops, times out, or exits, or how `start`, `wait`, `stop`, and the worker read and write `status.json` or `result.json`. Keep reads and writes separated by an `await` or a process boundary as distinct steps in the model. Preserve the invariants when updating the check.

## What each file is for

| File | Responsibility |
|---|---|
| `bin/zcode-bridge` | Finds a Node runtime, including the one bundled with ZCode, and runs `src/cli.js` |
| `src/cli.js` | Subcommands, stdout and stderr, and exit codes |
| `src/worker.js` | The separate background process |
| `src/bridge.js` | Runs the task from environment setup through agent launch, account models, MCP trust, session, turn and background reports, and result. Switches credentials and resends the prompt when quota runs out |
| `src/session.js` | Creates or resumes a session, selects the model and reasoning level, runs the turn, waits for background work, and gathers results. Reads subagent usage and model retries or quota denials from telemetry |
| `src/account.js` | Enables `account:<plan>/<model>`, supplies account state, and answers credential requests. It tries the personal account first and then the plan key when quota runs out. It keeps credentials out of records |
| `src/plan-login.js` | Reads the sealing key from Keychain and opens ZCode's login store to exchange the login token for a short-lived BigModel token. The port follows ZCode source and uses read-only access |
| `src/quota.js` | `quota.json` records which quota ran out and when it resets |
| `src/protocol.js` | Protocol client for framing, requests, replies, and reverse requests |
| `src/host.js` | Host replies for permissions, questions, runtime settings, and model credentials |
| `src/env.js` | Locates ZCode and the model configuration and builds the agent's environment |
| `src/settings.js` | Mirrors desktop app settings |
| `src/mcp.js` | Collects MCP servers and handles workspace trust (`mcp/list` and `workspace/mcp/trust`) |
| `src/runs.js` / `src/reporter.js` / `src/result.js` | Run records, progress events and logs, and results and exit codes |
| `test/unit/` | Unit tests with no ZCode start or model call. `bridge.test.js` tests the full protocol flow with `test/fixtures/fake-agent.mjs`. The fixture `test/fixtures/login-store.mjs` supplies a synthetic login store and BigModel replies |
| `test/e2e/` | End-to-end tests |
| `.agents/skills/verify-lifecycle/` | Unpublished formal checks. Contains TLA+ models, TLC checks and self-tests, regression replays, and `coverage.json`. Start with `SKILL.md` |
| `scripts/verify-lifecycle.mjs` | Entry point for `verify:lifecycle`. Runs the check when present and reports the reason when absent |
| [`docs/protocol.md` (Chinese)](protocol.md) | Protocol notes covering the sequence, reverse requests, events, modes, MCP, and source locations |
| Other pages under `docs/` | Bilingual operational reference, including the CLI (`cli.md`), workflows (`workflows.md`), results, unattended behavior, subagents, troubleshooting, and development. The English files end in `.en.md` |

## Conventions

- Keep ZCode and the desktop app's private database untouched. Apply explicitly requested MCP trust changes through ZCode's own protocol.
- Leave trust decisions to the user. Permissions, plan approval, and workspace MCP trust either use a documented unattended default or require an explicit option.
- Keep the desktop app's signed-in state read-only and access it only from `src/plan-login.js`. Read only the ZCode credential store and its Keychain sealing key. Match the steps to ZCode source and cite it. The desktop app creates any key on the user's account during login.
- Pass credentials only in replies to credential requests from the agent. This applies to the coding plan key from `src/account.js`, the short-lived token from `src/plan-login.js`, and the sealing keys and login tokens used along the way. Keep them out of results, events, logs, `error`, and `quota.json`. Redact them with `withoutCredentials` before recording frames with `--record-wire`. Use fixed error codes and report only field names and shapes in diagnostics. Add a unit test for secret redaction when adding a path that handles credentials.
- Print exactly one JSON document to stdout for a task. Send progress to stderr.
- Handle new reverse requests in `src/host.js` or report them in `hostRequestsNotServed`.
- Back each documented behavior with a measurement or mark it as read from the source and untested. If they differ, document the measured behavior and record the difference in [`docs/protocol.md` (Chinese)](protocol.md).
- Treat the result format (`RESULT_SCHEMA` in `src/result.js`) as a public contract. Keep `schema` for added fields and change it for removals, renames, or changes in meaning. Update both [`docs/result.md`](result.md) and [`docs/result.en.md`](result.en.md). The test `test/unit/readme.test.js` checks both field tables.
- License the code under Apache-2.0. When porting a file from ZCode or writing against its source, name that source in the file header and in `NOTICE`.
- Keep `README.md` and `README.en.md` short and in sync. Put lookup tables, operational details, and development information in the paired pages under `docs/` (`X.md` and `X.en.md`). Update both versions together. The test `test/unit/readme.test.js` checks them. The README's Documentation section lists the pages.

## Use as a Node library

```js
import { runTask } from "./zcode-bridge/src/index.js";

const result = await runTask({
  text: "Fix the timezone bug in src/utils/date.ts and run the related tests",
  cwd: "/path/to/my-repo",
  mode: "build",
  timeoutMs: 20 * 60_000,
  // Forward permission requests to a person (optional). Return "allow" / "deny".
  onPermission: async ({ toolName, input }) => askTheUser(`${toolName}: ${JSON.stringify(input)}`),
  onEvent: (type, data) => {
    if (type === "tool.end") console.error(`${data.tool} ${data.success ? "ok" : "failed"}`);
  },
});
console.log(result.response);
```

Adjust the import path to where you cloned the repository. The options have the same names and meanings as on the command line.

`runTask` returns the CLI result as an object with one extra field, `transcript`. New sessions default to `guarded`, and resumed sessions keep their mode. The default `permissionPolicy` is `allow`. Pass `permissionConfig` as a JSON object with the same shape as the CLI policy file. It is mutually exclusive with `permissionPolicy` and `onPermission`. The options `model` and `thoughtLevel` match `--model` and `--thought-level`. The default `accountModels` is `true`. Setting it to `false` corresponds to `--no-account-models`. The option `credential` matches `--credential` (`"auto"`, `"login"`, or `"api-key"`).

Usage and environment problems throw `BridgeError` with `error.kind`. The agent exiting during a task also throws (`error.kind: "agent-exit"`). A failed task returns normally with `ok: false`. Abort the supplied `signal` to stop a task and return `stopped`. If the turn has already ended, the function returns the task's own result.

When the agent delegates to a background task, `await runTask(...)` waits for the turn that processes its report. This can take much longer than the original prompt's turn. The `signal` can also stop that wait.

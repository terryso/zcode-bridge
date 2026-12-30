# Command-line reference

This page is the reference of the commands, the options, the task text, the exit codes, and the environment variables. For a first task read the [README](../README.en.md). The steps for background tasks, continuing a session, and interactive mode are in [workflows.en.md](workflows.en.md).

Optional: from the checked-out repository, link the launcher into an existing writable directory on your PATH.

```bash
ln -s "$PWD/bin/zcode-bridge" /usr/local/bin/zcode-bridge
```

The examples below use `zcode-bridge` from your `PATH`. Without the symlink, replace it with `bin/zcode-bridge` in the repository. An agent's shell may not have that directory on its `PATH`. Then write the full path in each command, and do not count on a variable set by an earlier command:

```bash
/path/to/zcode-bridge/bin/zcode-bridge run "…" --cwd ~/code/my-repo
```

## Commands

| Command | What it does |
|---|---|
| `run [text] [options]` | Runs a task, waits for the end, and prints the result |
| `start [text] [options]` | Runs a task in the background and returns `runId` at once |
| `wait [runId] [--timeout S]` | Waits for a background task and prints the result. Without a runId it takes the latest run |
| `status [runId]` | The current state and the latest progress. A finished run includes its result |
| `answer <runId> <questionId> [-]` | Submit the exact option value (equal to label for native 0.18.4 single-choice questions) on stdin to a current pending question |
| `approve <runId> <approvalId>` | Explicitly approve the displayed one-time Bash request |
| `deny <runId> <approvalId>` | Deny the displayed request |
| `log [runId] [--follow] [--tail N]` | Shows progress as plain text. `--follow` keeps following |
| `stop [runId]` | Stops the task, and the agent ends as "cancelled". If the task ended before `stop` arrived, `stop` prints the task's own result and does not relabel it as "stopped". When the process that ran the task is already gone, `stop` signals no process, not even one that has taken over its pid |
| `list [--limit N]` | Recent runs, newest first |
| `show [runId]` | The result and the full transcript, with the input and output of every tool call |
| `sessions [--cwd DIR] [--limit N]` | Sessions that exist in ZCode, to find the id for `--session` |
| `mcp status [--cwd DIR]` | The MCP servers ZCode sees in that directory, and the trust state of workspace servers. Read only |
| `mcp trust <name> [--cwd DIR]` | Trusts one server that the workspace config declares. This is the same as clicking "Trust" in the desktop app |
| `mcp untrust <name> [--cwd DIR]` | Withdraws that trust |
| `doctor [--no-probe]` | Checks the environment. By default it starts an agent once to verify, without calling a model |

## Options

Options of `run` and `start`:

| Option | Description |
|---|---|
| `--cwd <dir>` | The working directory of the task. It must exist. The default is the current directory |
| `--mode <mode>` | `plan`, `build`, `edit`, `yolo`, or `guarded`. A new session defaults to `guarded` |
| `--session <id>` | Continues an existing session instead of creating one |
| `--model <sel>` | `providerId/modelId`, optionally with `$level`, for example `bigmodel-api/GLM-5.4$low`. Without `$level`, GLM-5.4 runs at `high` and other models run at ZCode's default level. ZCode's own default for GLM-5.4 is `max`. Without the option, the run uses your default model in ZCode. An id of the form `account:<plan>/<model>` works too |
| `--thought-level <lvl>` | The reasoning depth, one of the levels the model supports. It applies when `--model` is absent, or when `--model` has no `$level`. When both give a level, `$level` wins |
| `--interactive` | In a new session, wait for a local caller on ordinary questions and safely displayed Bash approvals; never approve automatically |
| `--interaction-timeout <sec>` | Local deadline for an active request, default 120 seconds, maximum 240 seconds |
| `--permission-policy <allow\|deny>` | How to answer when a mode asks for permission. The default is `allow` |
| `--permission-config <file>` | Task-level exact JSON permission rules; unmatched requests are denied |
| `--timeout <sec>` | Stops the task after the timeout. `0` means no limit, and it is the default |
| `--mcp-config <file>` | Extra MCP servers in the format `{"mcpServers": {...}}`, treated as user-level. A relative path is read from the directory the command runs in |
| `--no-user-mcp` and `--no-workspace-mcp` | Leave out the user-level MCP servers, or the workspace-level ones |
| `--no-account-models` | Disables the `account:<plan>/<model>` models that are available by default. With this flag, a role whose `model` in `.zcode/agents/*.md` is an `account:` ID cannot start |
| `--credential <which>` | Which quota the requests on `account:` models spend. `auto` is the default. It uses the personal account first and switches to the API key when the account cannot be used or is out of quota. `login` allows only the personal account, and `api-key` allows only the API key |
| `--trust-workspace-mcp` | Trusts the MCP servers that the config in `<cwd>` declares and that nobody has trusted yet. The command writes the trust into ZCode, where it stays in effect, so it is off by default |
| `--reply-language <text>` | Overrides the "reply language" setting. The default follows the desktop app's setting |
| `--record-wire` | Writes the raw protocol frames to `wire.ndjson` for debugging. It leaves out the `stream.chunk` telemetry frames. See [result.en.md](result.en.md) |
| `--quiet` | Prints no progress to stderr |
| `--compact` | Prints the JSON on one line |
| `--debug` | Prints a stack trace to stderr on an error |

## Task text

There are three ways to give the task text: as arguments (several arguments are joined with spaces), with `--file <path>`, or with `-` to read stdin, which suits a long prompt:

```bash
zcode-bridge run - --cwd ~/code/my-repo <<'EOF'
Check src/api for unhandled promise rejections,
fix each one, then run npm test and report the result.
EOF
```

When the task text is not quoted and has an option in the middle, what happens depends on the option. An option with a value takes the word after it as that value: measured, `run fix the --reply-language handling` ran the task "fix the" with the reply language set to "handling", exit code 0. When words follow an option that takes no value (`run fix the --quiet flag`), the command refuses to run: it cannot tell whether those words are text or options, and shortening the text without a word would run a different task. When the text has a word that starts with `--`, pass the text as one quoted argument, use `--file`, or put the options before the text.

## Exit codes

| Code | Meaning | What to do |
|---|---|---|
| `0` | The task succeeded, `state: "completed"` | Read `response`. The exit code is also 0 when the agent says a tool does not exist or it cannot do something, and it is also 0 when the policy refused one step. Read `warnings` in those cases |
| `1` | The task failed. The agent reported an error, the session could not be continued, the background process exited, or the agent process exited in the middle of the task | Read `error`. Ask a follow-up question with `--session`, or retry in a new session |
| `2` | Usage error in an argument, a directory, or the task text | Read `error.message` and fix the command. `run` and `start` both check before starting anything: ZCode does not start, and no run record is left |
| `3` | Environment problem. ZCode or the model configuration was not found | Run `doctor` |
| `4` | Stopped after a timeout, `state: "timeout"` | Read `response` first. It may already be a complete answer. Then raise `--timeout`, or use `start` + `wait` |
| `5` | Stopped by hand, `state: "stopped"` | Nothing to do |
| `6` | The runId was not found | Use `list` |
| `127` | The launcher found no Node.js runtime, so no task started (`bin/zcode-bridge`, from the source, not measured) | stderr holds one line and stdout is empty. Install Node.js 20 or later, set `ZCODE_BRIDGE_NODE`, or install ZCode.app |

In a task result, `4` and `5` mean the task was stopped; a command-level timeout (exit code 4) from `wait --timeout` or `stop` does not mean the task ended. If `stop` reports that stopping is unconfirmed, retry `stop` or `wait` rather than treating that timeout as a completed stop. A stop request (`stop`, Ctrl-C, SIGTERM, or `--timeout` running out) can arrive after the turn has ended and while the bridge is still finishing. The report and the exit code are then the task's own. They are not changed to `timeout` or `stopped`.

One case is different. The prompt's turn has ended, and the background tasks that the agent started are still running, so the bridge is waiting for them to report back. `stop` then ends the task as `stopped`. `response` keeps the agent's answer up to that point, so the caller can see how far the task got.

The 127 of a `command not found` message is the shell's own exit code, not the bridge's. What to do is in [troubleshooting.en.md](troubleshooting.en.md).

## Configuration

Everything goes through environment variables, and usually you set none of them:

| Variable | Purpose |
|---|---|
| `ZCODE_APP` | The path of ZCode.app. When it is set, the default locations are not searched |
| `ZCODE_CLI_ENTRY` | The path of the entry to start (`zcode.cjs`). It wins over the ZCode.app that was found. The entry runs with the Node that runs the bridge |
| `ZCODE_BRIDGE_NODE` | The Node executable that runs the bridge |
| `ZCODE_BRIDGE_HOME` | The root of the bridge's own files, `~/.zcode-bridge` by default. Run records are under its `runs/` and are kept for 14 days (`ZCODE_BRIDGE_RETENTION_DAYS`, `0` turns that off) |
| `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` / `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` | Where the model configuration files are. By default the bridge finds them |

Every other environment variable is passed to ZCode as it is (proxy settings, `ZCODE_BASE_URL`, and the like). The bridge removes the variables that would tie the child process to "another ZCode session / host" (such as `ZCODE_SESSION_ID`, `ZCODE_OFFICIAL_ENDPOINT*`, `ZCODE_CUA_*`), so it also works from ZCode's own terminal.

The agent's shell inherits the `PATH` of the bridge process. When the caller's environment is very clean (only `PATH=/usr/bin:/bin`, for example), the agent's shell has no `node` or `git`. Then say in the task text where the tools are, and do not count on the model finding them.

The bridge mirrors these desktop app settings, so that a session it starts behaves like one created in the desktop app: the Memory switch, enhanced search, tool search, the automatic continue after a question, and the reply language. `doctor` shows the values it read.

`zcode-bridge --help`, `-h`, `help`, and a call without arguments print plain-text usage on stdout with exit code 0. `--version` and `-V` print the version. Both commands print plain text.

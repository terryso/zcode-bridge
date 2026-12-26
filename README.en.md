# zcode-bridge

[中文](README.md)

zcode-bridge lets an external program (a script, or another agent) start a task in ZCode (Z.ai's coding agent) and get a structured result. It plays the role that `claude -p` plays for Claude Code. It is a command-line tool with no dependencies, and it is also a Node library. It is not an official ZCode project.

Verified on macOS arm64 with ZCode desktop 4.2.0 (built-in CLI 0.18.4).

## Goal

A script or another agent needs to hand a piece of work to ZCode and then judge the result in code. When the task ends, stdout holds exactly one JSON document. It holds the agent's final reply, the exit state, every tool call, the files that changed, and the token use. Progress goes to stderr. The exit code and that document are all a caller has to read.

## How it works

The ZCode desktop app starts an agent process and talks to it over the app-server protocol. While it runs, the agent sends requests back to its host. It asks for the session's runtime settings, asks to confirm a command, and asks for credentials for a model request. zcode-bridge does the host's half of that. It starts the same agent with the same command line as the desktop app, so the work is done by the real ZCode with the model configuration and settings on your machine.

```
zcode-bridge run / start
  │  find ZCode.app, the model configuration and the desktop settings, collect the MCP servers
  ▼
ZCode agent (zcode.cjs app-server --stdio, NDJSON over stdio)
  │  create or resume the session, send the task
  │  receive events and answer the agent's requests (settings, permissions, credentials)
  │  with background tasks, wait for the turn that handles their results
  ▼
the result document (one JSON on stdout)
```

The protocol goes both ways. When the host does not answer these requests, creating the session times out and fails. The desktop app passes its settings to the agent by answering them, and the bridge does the same thing.

There are things it does not do:

- It makes no trust decision for the user. Whatever the desktop app shows a dialog for (permissions, plan approval, trust in workspace MCP servers) has either a conservative default that this page states, or it needs an explicit option.
- It does not modify ZCode, and it does not write the desktop app's private database. The only write that reaches ZCode is an MCP trust change that was asked for, and it goes through ZCode's own protocol.
- The desktop app's signed-in state is read only. The bridge writes none of ZCode's files, and it creates no key on the user's account.
- No secret it hands to the agent reaches any record. It is in neither the result document, the events, the logs, nor the debug record of the frames.

The frame-level notes, the measured sequence of a task, and the source references are in [docs/protocol.md](docs/protocol.md) (in Chinese).

## Install

You need macOS with the ZCode desktop app installed, and signed in at least once, because the app generates the model configuration file. Node.js is not required on the system. Without it, the bridge uses the runtime bundled with ZCode.app.

```bash
git clone https://github.com/terryso/zcode-bridge.git
cd zcode-bridge
ln -s "$PWD/bin/zcode-bridge" /usr/local/bin/zcode-bridge   # or any directory on your PATH
zcode-bridge doctor          # checks the environment, spends no tokens
```

The examples below write `zcode-bridge` directly. Without the symlink, replace it with `bin/zcode-bridge` in the repository. An agent's shell may not have that directory on its `PATH`. Then write the full path in each command, and do not count on a variable set by an earlier command:

```bash
/path/to/zcode-bridge/bin/zcode-bridge run "…" --cwd ~/code/my-repo
```

The usage note written for agents is [skills/zcode-bridge/SKILL.md](skills/zcode-bridge/SKILL.md). It is in English, it is shorter than this page, and it covers how to run tasks and the common mistakes. If your agent reads skills from `~/.agents/skills/`, install it:

```bash
ln -s "$PWD/skills/zcode-bridge" ~/.agents/skills/zcode-bridge
```

## Usage

### The shortest usage for an agent

```bash
zcode-bridge doctor                                  # checks the environment, about 1 s, spends no tokens
zcode-bridge run "Fix the timezone bug in src/utils/date.ts and run the related tests" --cwd ~/code/my-repo
```

`run` blocks until the task ends. stdout holds exactly one JSON document. stderr holds progress, which you can ignore. Read two things to judge the result:

1. The exit code. `0` means success. "Exit codes" lists the other values.
2. In the JSON, read `ok`, `state`, `response` (the agent's final reply), `sessionId`, `toolCalls`, and `fileChanges`.

A task can run longer than your shell's timeout. Put such a task in the background:

```bash
zcode-bridge start "Refactor the payment module and make the tests pass" --cwd ~/code/my-repo   # returns {"runId": ...} at once
zcode-bridge wait  <runId>                        # blocks until the end and prints the result JSON
zcode-bridge status <runId>                       # shows progress at any time
zcode-bridge stop  <runId>                        # stops the task
```

To continue the same session, which keeps its context and suits a follow-up change:

```bash
zcode-bridge run "Add a unit test for the change you just made" --cwd ~/code/my-repo --session <sessionId>
```

Seven rules for an agent:

- The task succeeded only when the process exits with code 0 and `ok` is `true`. `toolCalls` and `fileChanges` record what the agent did. Do not judge by the wording of `response`.
- Use `start` and `wait` for a task that can exceed your shell's timeout. Do not let `run` block your shell.
- Keep one line of work in one session. Use `--session` to ask a follow-up question, and start a new session for a new topic.
- The default mode is `guarded`, and the agent does not stop to ask for permission. When it asks to confirm a dangerous command (`rm -rf`, a force push, and the like), the bridge approves the command automatically and records it in `warnings` and `permissions[]`. Pass that record on to the user. Use `--mode plan` when you want only a plan. Pass `--mode plan` again when you continue a plan session, because otherwise that turn changes files.
- Read `warnings` first when the task did not get done. It lists the operations that were refused and the dangerous commands that were approved automatically. Two causes explain most cases of a tool that does not work. The workspace declared an MCP server that nobody trusted (`warnings` says what to do), or the MCP tools have not connected yet (tell the agent in the prompt to wait). When a credential runs out of quota, the bridge switches to the next one, the task still completes, and a note appears here. `credentialSources` lists the quotas the run used.
- Questions ZCode asked on the way are in `questions[]`, and it went on with its own judgment after each one. When you know the answers, run once more with `--session` and put them in the prompt.
- The agent can start subagents with the `Agent` tool. Subagents run in the background. `run` returns after they report back and the agent gives its last answer, and `response` is that answer. The wait has no upper limit, so a task that starts subagents (a pstack playbook, for example) always uses `start` and `wait` with `--timeout 14400`, which is 4 hours. One measured arena run took 2 hours 14 minutes. Read `response` when the exit code is 4 too, because the main agent may have finished, and only a background task that did not stop keeps the run open.

### Commands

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
| `--no-account-models` | Does not hand the `account:<plan>/<model>` models to the session. It is on by default. With it off, a role whose `model` in `.zcode/agents/*.md` is an `account:` id cannot start |
| `--credential <which>` | Which quota the requests on `account:` models spend. `auto` is the default. It uses the personal account first and switches to the API key when the account cannot be used or is out of quota. `login` allows only the personal account, and `api-key` allows only the API key |
| `--trust-workspace-mcp` | Trusts the MCP servers that the config in `<cwd>` declares and that nobody has trusted yet. The command writes the trust into ZCode, where it stays in effect, so it is off by default |
| `--reply-language <text>` | Overrides the "reply language" setting. The default follows the desktop app's setting |
| `--record-wire` | Writes the raw protocol frames to `wire.ndjson` for debugging. It leaves out the `stream.chunk` telemetry frames. See [docs/result.md](docs/result.md) |
| `--quiet` | Prints no progress to stderr |
| `--compact` | Prints the JSON on one line |
| `--debug` | Prints a stack trace to stderr on an error |

There are three ways to give the task text: as arguments (several arguments are joined with spaces), with `--file <path>`, or with `-` to read stdin, which suits a long prompt:

```bash
zcode-bridge run - --cwd ~/code/my-repo <<'EOF'
Check src/api for unhandled promise rejections,
fix each one, then run npm test and report the result.
EOF
```

When the task text is not quoted and has an option in the middle, what happens depends on the option. An option with a value takes the word after it as that value: measured, `run fix the --reply-language handling` ran the task "fix the" with the reply language set to "handling", exit code 0. When words follow an option that takes no value (`run fix the --quiet flag`), the command refuses to run: it cannot tell whether those words are text or options, and shortening the text without a word would run a different task. When the text has a word that starts with `--`, pass the text as one quoted argument, use `--file`, or put the options before the text.

Interact with the original turn (verified with the version-matched fake app-server; the real ZCode smoke cancelled on the former unknown question tag, which was corrected against the installed source; a real non-empty answer remains unverified):

```bash
zcode-bridge start --interactive --mode plan --timeout 300 "Ask what to analyze before making a plan"
zcode-bridge status "$runId"
printf '%s\n' '<exact option.value>' | zcode-bridge answer "$runId" "$questionId"
zcode-bridge wait "$runId"
```

`status.pending` shows local IDs, deadlines, and choices for the active session and turn. Ordinary questions give `waiting_for_input`; Bash approval gives `waiting_for_approval`. Answer each question separately. Only a complete batch submits a single answer to the original reverse RPC. `staged` means held in memory; `submitted` means the owner accepted the decision, not that the server or model consumed it. Obtain explicit user consent for approvals and use `approve` or `deny`. Incomplete or unknown requests, plan approvals, MCP forms, unverified child sessions, and background reporting turns never gain approval or guessed answers. Plan mode returns the plan without starting implementation.

Interaction is available only in new sessions and cannot be combined with permission policies, permission config, `yolo`, or workspace trust changes. It controls requests that reach the host, not a sandbox. The run disables automatic question resolution through runtime preferences (without writing desktop settings); its local deadline cancels or denies conservatively. For `account:` models the credential is fixed: `login` by default, or explicit `api-key`. An implicit non-account model or unavailable requested source is refused before sending; choose other providers explicitly. `auto` is refused, and a 1308 failure cannot resend the prompt. Send only non-secret options on stdin. Interactive wire records carry frame metadata only; live text and agent stderr are omitted.

After the original turn ends, expires, or loses its owner, no pending control route remains. Unfinished safe questions are recorded as `deferredQuestions` (`disposition: continuation_unavailable`), with `continuation.available: false`. ZCode does not yet have a verified latest durable turn anchor and expected-turn send interface. There is no `steer` or `continue`; the bridge never starts a new turn or automatically retries. Ordinary `--session` is the existing command to explicitly start a different turn, not interaction recovery.

### Exit codes

| Code | Meaning | What to do |
|---|---|---|
| `0` | The task succeeded, `state: "completed"` | Read `response`. The exit code is also 0 when the agent says a tool does not exist or it cannot do something, and it is also 0 when the policy refused one step. Read `warnings` in those cases |
| `1` | The task failed. The agent reported an error, the session could not be continued, the background process exited, or the agent process exited in the middle of the task | Read `error`. Ask a follow-up question with `--session`, or retry in a new session |
| `2` | Usage error in an argument, a directory, or the task text | Read `error.message` and fix the command. `run` and `start` both check before starting anything: ZCode does not start, and no run record is left |
| `3` | Environment problem. ZCode or the model configuration was not found | Run `doctor` |
| `4` | Stopped after a timeout, `state: "timeout"` | Read `response` first. It may already be a complete answer. Then raise `--timeout`, or use `start` + `wait` |
| `5` | Stopped by hand, `state: "stopped"` | Nothing to do |
| `6` | The runId was not found | Use `list` |

In a task result, `4` and `5` mean the task was stopped; a command-level timeout (exit code 4) from `wait --timeout` or `stop` does not mean the task ended. If `stop` reports that stopping is unconfirmed, retry `stop` or `wait` rather than treating that timeout as a completed stop. A stop request (`stop`, Ctrl-C, SIGTERM, or `--timeout` running out) can arrive after the turn has ended and while the bridge is still finishing. The report and the exit code are then the task's own. They are not changed to `timeout` or `stopped`.

One case is different. The prompt's turn has ended, and the background tasks that the agent started are still running, so the bridge is waiting for them to report back. `stop` then ends the task as `stopped`. `response` keeps the agent's answer up to that point, so the caller can see how far the task got.

### The result document

`run` and `wait` print the same document that `result.json` stores. Below is an excerpt of a real output, with some fields left out. The complete one, the details of each field, and the file format of `--record-wire` are in [docs/result.md](docs/result.md):

```json
{
  "schema": "zcode-bridge/run-result/1",
  "runId": "20261210-122120-fdef18",
  "state": "completed",
  "ok": true,
  "exitCode": 0,
  "resultType": "success",
  "response": "已在当前目录创建 `hello.py`，内容为：\n\n```python\nprint(\"hello\")\n```\n\n运行后的输出原样如下：\n\n```\nhello\n```",
  "sessionId": "sess_db3e59f4-2133-45f3-856b-a44253763dd6",
  "turnCount": 1,
  "durationMs": 28264,
  "usage": { "modelRequestCount": 3, "inputTokens": 79492, "outputTokens": 105, "cacheReadTokens": 46208, "cacheWriteTokens": 0, "totalTokens": 79597 },
  "subagentUsage": null,
  "toolCalls": [
    {
      "toolCallId": "call_70f6cbc82c5a4b138322d462",
      "tool": "Write",
      "title": "hello.py",
      "input": { "file_path": "/tmp/zcode-bridge-e2e/ws-doc/hello.py", "content": "print(\"hello\")\n" },
      "output": "File created successfully at: /tmp/zcode-bridge-e2e/ws-doc/hello.py (…)",
      "status": "completed",
      "durationMs": 59,
      "agentType": null
    }
  ],
  "fileChanges": [ { "path": "/tmp/zcode-bridge-e2e/ws-doc/hello.py", "additions": 1, "deletions": 0, "toolNames": [ "Write" ] } ],
  "mode": "guarded",
  "permissionMode": "guarded",
  "planMode": false,
  "effectiveMode": "guarded",
  "model": { "providerId": "account:bigmodel-individual-coding-plan", "modelId": "GLM-5.4", "options": { "reasoningLevel": "high" } },
  "permissions": [],
  "questions": [],
  "warnings": [ "ZCode retried 2 model requests that were rate-limited (HTTP 429): main session 2. The run took longer because of it." ],
  "mcpServers": [],
  "hostRequestsNotServed": [
    "interaction/requestCredentialCipher",
    "interaction/requestOfficialMcpAuthHeaders"
  ],
  "agent": { "source": "app-bundle", "cli": "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs", "app": "/Applications/ZCode.app" },
  "files": {
    "dir": "…/runs/20261210-122120-fdef18",
    "result": "…/runs/20261210-122120-fdef18/result.json",
    "log": "…/runs/20261210-122120-fdef18/worker.log"
  }
}
```

The example was captured before `credentialSources` was added to the result document. The task text was in Chinese, so `response` is in Chinese too.

| Field | Description |
|---|---|
| `schema` | The version of the result document, currently `zcode-bridge/run-result/1`. Adding a field does not change this value, and a reader can ignore a field it does not know. A removed or renamed field, or a changed meaning, gets a new value |
| `state`, `ok`, `exitCode` | `completed` means success. `failed`, `stopped`, and `timeout` all count as not completed, and `ok` is `false` |
| `response` | The text of the agent's final reply. With background tasks, it is the agent's last answer after they report back. When the task was stopped, it can be empty or incomplete |
| `resultType` | ZCode's own conclusion, for example `success`, `cancelled`, `failed`, or `error_max_turns` |
| `error` | The cause of a failure. A failure inside the task is `{message, code, turnPhase}`. Before the task starts, it is `{kind, message, code, data}` |
| `sessionId` | The id of the ZCode session. Pass it to `--session` to continue |
| `runId`, `cwd`, `continuedSession`, `title`, `inputId`, `turnId`, `stopReason` | The id of the run, the working directory, whether this run continued an existing session, the title ZCode gave the task or the session, the ids of the prompt input and its turn, and the stop cause the bridge recorded itself (`stopped` or `timeout`, and `null` when nothing stopped the turn) |
| `mode` | The mode you asked for. It is `null` when you continue a session without `--mode` |
| `model` | The model and reasoning level this run actually used. A new session without `--model` uses your default model in ZCode. A continued session keeps its model unless you pass `--model` or `--thought-level` |
| `credentialSources` | The quotas that this run's model requests spent, in the order they were used. `login` is the personal account signed in to the desktop app. `api-key` is the coding-plan API key. `login` alone is the default, and `api-key` alone is the default on a machine that has only the key. Both mean the run switched in the middle, and `warnings` says why. A run that spends neither quota has an empty array |
| `permissionMode`, `planMode`, `effectiveMode` | The permission mode ZCode reports, whether plan was requested in this run, and the mode that was in effect. Use `effectiveMode` to decide. Plan is a layer on top of the permission mode. In a plan session `permissionMode` is `build`, `planMode` is `true`, and `effectiveMode` is `"plan"` |
| `toolCalls[]` | Every tool call in this run, summed over the turns: tool name, readable title, input, output, status, and duration. An output longer than 4000 characters is cut. Use `show` for the full content. When a call fails, `status` is `error` and `output` is the error message, for example `Cannot start subagent: …` when a subagent cannot start. A subagent's own calls are listed too, with its role name as `agentType`, for example `poteto-worker`. For the main agent's own calls, `agentType` is `null` |
| `turnCount` | The number of turns this run took. When the agent starts background tasks, each report back makes it start another turn. The bridge returns only after the last turn ends, so `response` is the agent's last answer. When the credential switched in the middle, this is the sum of the turns of all attempts |
| `fileChanges[]` | The files the main agent changed in this run, with added and deleted lines, summed over the turns |
| `permissions[]` | When permission is needed, the operations that were asked about and the bridge's answers. `decidedBy` is `policy:allow`, `policy:deny`, `plan`, or `hook`. Every request also has a summary line in `warnings` |
| `questions[]` | The agent's questions and plan approvals, and how each one ended |
| `warnings` | Notes that did not stop the task but change how you should read the run. Read them first when the task did not get done. They record the operations ZCode asked to confirm, with one line for what the policy approved automatically and one for what it refused. They also say why a tool could not be used, for example a server the bridge could not pass in, or a workspace server that ZCode does not trust. When the `account:` models could not be handed to the session, the note is here. Model requests that ZCode retried are recorded here too, for example when several subagents start at once and reach the plan's rate limit. Credential events are here as well, for example a switch to the API key because the personal account could not be used, a quota that ran out, or every credential at its limit. Hooks of the workspace that did not run are named here too, each with its event and the file that declares it |
| `mcpServers` | The MCP servers passed into the session, written as `scope:name`. Servers bundled with plugins are not listed. They always load with the session |
| `mcpUntrusted`, `mcpTrusted` | `mcpUntrusted` holds the workspace servers that were not connected because nobody trusted them. `mcpTrusted` holds the servers this run trusted. Each entry has `name`, `sourcePaths`, and `display`, where `display` is the declaration summary ZCode shows to people |
| `usage`, `durationMs` | Token use and duration of the main session, summed over the turns. A subagent's own use is not in `usage`. It is in `subagentUsage` |
| `subagentUsage` | What the subagents' own model requests used. The fields are the same as in `usage`, and the data comes from ZCode's telemetry. It counts only the requests that finished before the run ended. It is `null` when there was no subagent, or when ZCode reported no telemetry. A request in the main session that belongs to no turn (generating the title, for example) is in neither field |
| `hostRequestsNotServed` | Requests the agent sent to the host that the bridge does not implement. See "Known limits" in [docs/troubleshooting.md](docs/troubleshooting.md) |
| `agent` | Which ZCode was started: its source, the path of `zcode.cjs`, and the path of the app |
| `files` | The record files of this run: the paths of `request`, `status`, `events`, `log`, and `result`, and the directory `dir`. With `--record-wire` there is also `wire` |

The document that `show <runId>` prints has one more field, `transcript`. It lists every user message, assistant reply, and tool call in order, with the full input and output.

Usage errors, environment problems, and a missing run all happen before a task starts. They are JSON as well, for example `{ "state": "failed", "ok": false, "exitCode": 3, "error": { "kind": "environment", "message": "…" }, "hint": "…" }`.

### Default behavior without a person present

Nobody sits in front of a task that the bridge starts to click "Allow". Wherever the desktop app shows a dialog, the bridge has one fixed default.

| `--mode` | What the agent can do | Does it trigger permission requests? |
|---|---|---|
| `guarded` (default) | The same as `yolo`, but a command that ZCode clearly identifies as dangerous (`rm -rf`, `git reset --hard`, a force push, and the like) asks for confirmation, and the policy below answers | Yes |
| `yolo` | Reads and writes files and runs commands without stopping. It records no dangerous commands | No |
| `build` | Asks for confirmation before it changes a file | Yes |
| `edit` | Applies edits automatically | For some operations |
| `plan` | Analyzes read-only and gives a plan. ZCode refuses file writes and commands outright, without asking | It asks to "approve the plan". A non-read-only MCP tool asks for permission |

The policy answers when permission is needed. The default, `allow`, approves only that one request and writes no "always allow" rule. With `--permission-policy deny` every request is refused. The refusal reason tells the agent that nobody can approve it, and to find another way or report honestly that it cannot. Changing only the mode to `guarded` therefore stops nothing. Confirmation requests are approved as before, and the difference is that the dangerous commands are recorded. To stop them, pass `--permission-policy deny` as well. Every permission request has one entry in `permissions[]` and one summary line in `warnings`.

To approve only the specific commands needed by one task, pass `--permission-config <file>`. It is mutually exclusive with `--permission-policy`. New sessions default to `guarded`; `yolo` is not supported, and a continued session requires an explicit non-`yolo` mode. Example config (replace the command with one you reviewed):

```json
{"version":1,"allow":[{"toolName":"Bash","input":{"command":"/usr/bin/true"}}]}
```

```bash
zcode-bridge start "Run the approved check" --cwd ~/code/my-repo --permission-config ./policy.json
```

Only exact `Bash` inputs match. The top-level request `description` is ignored (it is not allowed in a rule). All other fields and values must match exactly; prefixes, wildcards and regular expressions are not supported. Unmatched requests are denied; an empty list denies every permission request. The config is validated and copied before launch. Background runs do not reread the file. Automated decisions are labeled `config` in `permissions[]` and summarized in `warnings`. This handles permission prompts sent by ZCode to the host. It is not an operating-system sandbox and cannot restrict operations ZCode already permits or the side effects of commands and scripts. Do not include credentials in the config because it is retained in local run records. These behaviors are verified with mock protocol unit tests, not a real ZCode run.


Three more defaults:

- When the agent calls AskUserQuestion, the bridge answers at once with "the user did not answer, use your best judgment and continue". The question is recorded in `questions[]`.
- In `--mode plan`, the agent asks for approval to start implementing after it finishes the plan. The bridge answers "nobody is present, do not start implementing, give the plan as the final answer", so `response` is the plan itself. Pass `--mode plan` again when you continue a plan session, because otherwise that turn changes files.
- A continued session keeps its own permission mode. A new session defaults to `guarded`, not to the `yolo` that `zcode --prompt` defaults to. GLM-5.4 runs at `high` by default. This is the bridge's choice, and ZCode's own default is `max`.

The measurements behind each default, the content of the `guarded` list, and how to write a model with a level are in [docs/unattended.md](docs/unattended.md).

### Accounts and quotas

The bridge can use two credentials that have nothing to do with each other, and each has its own quota. `login` is the personal account signed in to the desktop app. `api-key` is the coding-plan API key.

| `--credential` | Behavior |
|---|---|
| `auto` (default) | Spends the personal account's quota first. When the account cannot be used or is out of quota, it switches to the API key at once and sends the prompt again in the same session |
| `login` | Uses only the personal account |
| `api-key` | Uses only the API key |

`credentialSources` in the result says which ones the run used, and `warnings` says why it switched. The task fails only when both are out of quota. The exit code is then 1, and `error.message` is ZCode's own words. The bridge does not wait for a quota to reset. A run that starts before the reset time starts on the other credential.

Reading the personal account's credentials goes through the macOS Keychain, and the first time it can show a dialog for a person to click "Allow". With nobody there, the bridge waits up to 120 s (from the code; this limit was never reached on a real dialog), then goes on with the API key. Pass `--credential api-key` to keep away from the Keychain entirely.

How the token is obtained, what exactly happens when a quota runs out, and which plans are not covered are in [docs/unattended.md](docs/unattended.md).

### Subagents and background tasks

The agent can start subagents with the `Agent` tool, and subagents run in the background. `run` returns after they report back and the agent gives its last answer, and `response` is that answer. The wait has no upper limit, so always pass `--timeout` for a task that starts subagents. `14400` is a good value, which is 4 hours. One measured arena run took 2 hours 14 minutes. Read `response` when the exit code is 4 too, because the main agent may have finished, and only a background task that did not stop keeps the run open.

When several sessions make requests at once, they reach the plan's rate limit. ZCode retries with a backoff by itself. The result is not affected, the run only takes longer, and the count is in `warnings`.

The steps of the wait, the measured times, the ways a run ends, and the record of one arena run are in [docs/subagents.md](docs/subagents.md).

### MCP

The MCP servers of a session come from four places: the ones bundled with plugins, the user level (`~/.zcode/cli/config.json`), the workspace level (`<cwd>/.zcode/config.json`), and `--mcp-config <file>`.

An MCP declaration in the workspace config is a command to execute. So ZCode connects it only after the user has trusted that declaration, and the desktop app works the same way. The bridge makes no such decision for you. A server that is not trusted is not connected, the agent does not see its tools, `mcpUntrusted` and `warnings` name it, and the exit code is still 0.

| What you want | What to do |
|---|---|
| See the state | `zcode-bridge mcp status --cwd <dir>` |
| Trust or withdraw one server | `zcode-bridge mcp trust <name> --cwd <dir>`, or `mcp untrust` |
| Trust every not yet trusted server that `<cwd>` declares, for this run | Add `--trust-workspace-mcp`. ZCode records the trust, and after that the desktop app and the bridge both keep trusting it until it is withdrawn. Use it only on a repository you trust |

MCP tools connect late. When a task depends on an MCP tool, say in the prompt "if the tool has not appeared, wait for it to connect". Otherwise the agent can answer "the tool does not exist" (measured, and the exit code was 0).

The details of the four places are in [docs/unattended.md](docs/unattended.md).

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

## Known limits

The complete list of 17, with what was measured for each, is in [docs/troubleshooting.md](docs/troubleshooting.md). The ones you meet most often:

- A session the bridge started does not show in the desktop app's sidebar while the app keeps running. After the task, restart the desktop app: the session is then in the list of the project that `--cwd` named (measured once: within 15 s of the restart), and it opens with the bridge's turn (a message typed in the desktop app was not tried). Until then `sessions` lists it, and `--session` continues it.
- Not every MCP server bundled with a plugin connects. A server of an official plugin that asks the desktop host for identity headers cannot be used, and an MCP OAuth server that depends on the desktop's encrypted credentials cannot authenticate. The requests that were not answered are listed in `hostRequestsNotServed`.
- The account models cover the individual coding plan only. The off-peak plan, the speed card, team plans, and z.ai accounts are not covered.
- Hooks declared in a project run only after they are trusted, and the bridge has no command for that trust. A hook that did not run is named in `warnings` (measured). Abilities that the desktop host executes, such as Computer Use and the built-in browser control, are not available. Attachments are not supported. Put the file path in the prompt, and the agent reads it.
- Do not continue a session that is open and running in the desktop app.
- A simple task costs about 30,000 to 80,000 tokens per turn, nearly all of it the system prompt as a cache hit. A task that starts subagents costs far more.
- The wait for background tasks has no upper limit, and it ends with a quiet window of 2.5 s. What was measured is one level of delegation and one complete arena run. The other pstack playbooks and delegation across several levels have not run through the bridge.
- Verified on macOS only. The protocol can change after a ZCode upgrade, so run `doctor` and `npm test` once after one.
- The two startup races (F5/F6) are fixed: the launcher records the PID separately, and an early stop records its intent and waits for confirmation. If neither launcher nor worker publishes the PID, stop reports an unconfirmed timeout after 30 seconds without overwriting the run result. See [docs/troubleshooting.md](docs/troubleshooting.md).

## Troubleshooting

| Symptom | What to do |
|---|---|
| `command not found: zcode-bridge` | There is no symlink, or this shell's `PATH` does not have it. Create the symlink as in "Install", or write the full path of the repository in the command |
| Exit code 3, `ZCode was not found` or `Built-in provider config not found` | Install ZCode, start the desktop app once, and sign in. Or set `ZCODE_APP` / `ZCODE_CLI_ENTRY` / `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` |
| Exit code 0, but the agent says an MCP tool does not exist | Most likely the workspace declared a server that nobody trusted. Read `warnings` and `mcpUntrusted`. `mcp status` shows the whole picture. Add `--trust-workspace-mcp` when you trust the repository |
| Exit code 0 and `ok: true`, but the agent says one step was not done | `--permission-policy deny` refused that step. `warnings` and `permissions[]` say which one |
| A subagent cannot start, `Account connection unavailable` | The session has no `account:` model. `doctor` shows `provider.accountModels`, and the reason is in `warnings` |
| Exit code 4, and `response` is a complete answer | The main agent was done, and only a background task that did not stop kept the run open. You can use the answer. Pass `--timeout 14400` next time |
| Exit code 2, `has words on both sides of the option` | The task text was not quoted, and words followed an option that takes no value, so the command refused it. Pass the text as one quoted argument, use `--file`, or put the options before the text |
| `warnings` says the personal account could not be used and the run went on with the API key | The reason is in the brackets. A common one is that nobody clicked "Allow" on the Keychain dialog. The task completed on the API key |
| A `rate-limited` entry in `warnings` | The plan's rate limit. ZCode retried by itself. The result is not affected, the run only took longer |

The complete table and how to read the run records are in [docs/troubleshooting.md](docs/troubleshooting.md). When in doubt, run `zcode-bridge doctor` for the environment, `zcode-bridge status <runId>` and `log <runId>` for the task, and `show <runId>` for the whole process.

## Development

```bash
npm test                              # unit tests: no ZCode start, no model call, about 15 s
ZCODE_BRIDGE_E2E=1 npm run test:e2e   # end to end: starts real ZCode tasks, spends model quota, about 8 min
ZCODE_BRIDGE_PERMISSION_E2E=1 node --test test/e2e/permission-config.e2e.test.js  # permission and start/stop regression: personal login quota only
npm run verify:lifecycle              # formal check of the lifecycle models, no ZCode start, about 2.5 s
```

The scripts and models behind `npm run verify:lifecycle` are under `.agents/skills/verify-lifecycle/`. That directory is not published with the repository. In a clone the command says so and exits with code 2.

What the tests cover, how to read the check, the responsibility of each file, and the conventions of this repository are in [docs/development.md](docs/development.md).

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

Write the path as it is where you cloned the repository. `runTask` returns the same document that the command line prints, with one more field, `transcript`. Its options have the same names and meanings as on the command line. The details of the options and the errors are in [docs/development.md](docs/development.md).

## Documentation

| File | Content |
|---|---|
| [docs/result.md](docs/result.md) | The complete example of a result document, the details of each field, the file format of `--record-wire` |
| [docs/unattended.md](docs/unattended.md) | Behavior without a person present: permissions, modes, plan, model levels, accounts and credentials, MCP trust |
| [docs/subagents.md](docs/subagents.md) | Subagents and background tasks: the steps of the wait, rate limits, the ways a run ends, the record of one arena run |
| [docs/troubleshooting.md](docs/troubleshooting.md) | How to read the run records, the complete troubleshooting table, the complete list of known limits |
| [docs/development.md](docs/development.md) | Development: tests, the formal check, the responsibility of each file, conventions, the options of the Node library |
| [docs/protocol.md](docs/protocol.md) | Notes on the ZCode app-server protocol: sequence, requests to the host, events, modes, MCP, source locations |

The files under `docs/` are in Chinese.

## License

Apache-2.0. The full text is in [LICENSE](LICENSE). Four files, `src/plan-login.js` among them, were ported from or written against the source of ZCode. [NOTICE](NOTICE) names the sources. This is not an official ZCode project.
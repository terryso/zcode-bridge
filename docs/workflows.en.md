# Common procedures

This page walks through the things you do most: run a first task, move a task to the background, continue the same session, and use interactive mode to answer while the turn is open. The reference of the commands and options is in [cli.en.md](cli.en.md), and the basis of each default is in [unattended.en.md](unattended.en.md).

## The shortest usage for an agent

```bash
zcode-bridge doctor                                  # checks the environment, about 1 s, spends no tokens
zcode-bridge run "Fix the timezone bug in src/utils/date.ts and run the related tests" --cwd ~/code/my-repo
```

`run` blocks until the task ends. stdout holds exactly one JSON document. stderr holds progress, which you can ignore. Read two things to judge the result:

1. The exit code. `0` means the task ran to its end. [Exit codes](cli.en.md#exit-codes) lists the other values.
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

## Rules for an agent

Seven rules for an agent:

- Exit code 0 with `ok: true` means the task ran to its end. It does not mean the task got done. `toolCalls` and `fileChanges` record what the agent did. Do not judge by the wording of `response`.
- Use `start` and `wait` for a task that can exceed your shell's timeout. Do not let `run` block your shell.
- Keep one line of work in one session. Use `--session` to ask a follow-up question, and start a new session for a new topic.
- The default mode is `guarded`, and the agent does not stop to ask for permission. When it asks to confirm a dangerous command (`rm -rf`, a force push, and the like), the bridge approves the command automatically and records it in `warnings` and `permissions[]`. Pass that record on to the user. Use `--mode plan` when you want only a plan. Pass `--mode plan` again when you continue a plan session, because otherwise that turn changes files.
- Read `warnings` first when the task did not get done. It lists the operations that were refused and the dangerous commands that were approved automatically. Two causes explain most cases of a tool that does not work. The workspace declared an MCP server that nobody trusted (`warnings` says what to do), or the MCP tools have not connected yet (tell the agent in the prompt to wait). When a credential runs out of quota, the bridge switches to the next one, the task still completes, and a note appears here. `credentialSources` lists the quotas the run used.
- Questions ZCode asked on the way are in `questions[]`, and it went on with its own judgment after each one. When you know the answers, run once more with `--session` and put them in the prompt.
- The agent can start subagents with the `Agent` tool. Subagents run in the background. `run` returns after they report back and the agent gives its last answer, and `response` is that answer. The wait has no upper limit, so a task that starts subagents (a pstack playbook, for example) always uses `start` and `wait` with `--timeout 14400`, which is 4 hours. One measured arena run took 2 hours 14 minutes. Read `response` when the exit code is 4 too, because the main agent may have finished, and only a background task that did not stop keeps the run open.

## Interactive mode

Interact with the original turn (verified with the version-matched fake app-server and one real ordinary single-choice interaction on ZCode 4.2.1 / CLI 0.18.4; other approval and race paths remain offline-only):

```bash
zcode-bridge start --interactive --mode plan --timeout 300 "Ask what to analyze before making a plan"
zcode-bridge status "$runId"
printf '%s\n' '<exact option.value>' | zcode-bridge answer "$runId" "$questionId"
zcode-bridge wait "$runId"
```

`status.pending` shows local IDs, deadlines, and choices for the active session and turn. Ordinary questions give `waiting_for_input`; Bash approval gives `waiting_for_approval`. Answer each question separately. Only a complete batch submits a single answer to the original reverse RPC. `staged` means held in memory; `submitted` means the owner accepted the decision, not that the server or model consumed it. Obtain explicit user consent for approvals and use `approve` or `deny`. Incomplete or unknown requests, plan approvals, MCP forms, unverified child sessions, and background reporting turns never gain approval or guessed answers. Plan mode returns the plan without starting implementation.

Interaction is available only in new sessions and cannot be combined with permission policies, permission config, `yolo`, or workspace trust changes. It controls requests that reach the host, not a sandbox. The run disables automatic question resolution through runtime preferences (without writing desktop settings); its local deadline cancels or denies conservatively. For `account:` models the credential is fixed: `login` by default, or explicit `api-key`. An implicit non-account model or unavailable requested source is refused before sending; choose other providers explicitly. `auto` is refused, and a 1308 failure cannot resend the prompt. Send only non-secret options on stdin. Interactive wire records carry frame metadata only; live text and agent stderr are omitted.

After the original turn ends, expires, or loses its owner, no pending control route remains. Unfinished safe questions are recorded as `deferredQuestions` (`disposition: continuation_unavailable`), with `continuation.available: false`. ZCode does not yet have a verified latest durable turn anchor and expected-turn send interface. There is no `steer` or `continue`; the bridge never starts a new turn or automatically retries. Ordinary `--session` is the existing command to explicitly start a different turn, not interaction recovery.

See [Wait for a local caller](unattended.en.md#wait-for-a-local-caller) for the scope and verification of interactive mode.

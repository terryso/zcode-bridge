---
name: zcode-bridge
description: Use when a task should be handed to ZCode (Z.ai's coding agent) from another agent or script - running a coding task in a repo, continuing an earlier ZCode session, planning before implementing, starting long tasks in the background, delegating to ZCode subagents, or checking what a ZCode run did. Also covers ZCode's MCP server trust when a task needs an MCP tool.
keywords:
  - zcode
  - zcode-bridge
  - ZCode
  - launch task
  - coding agent
  - background task
---

# zcode-bridge

Run real ZCode tasks from the shell and get a structured result back — the same role `claude -p` plays for Claude Code. ZCode keeps its own model, tools, plugins and skills; this only launches it and reports what happened.

```bash
command -v zcode-bridge            # prints its path when the short name works
B=<repository>/bin/zcode-bridge    # otherwise
```

The bridge is `bin/zcode-bridge` in the repository that holds this skill, which lives at `<repository>/skills/zcode-bridge/SKILL.md`. When `bin/zcode-bridge` was symlinked into a directory on the `PATH`, `command -v zcode-bridge` finds it, and the examples below work with `zcode-bridge` in place of `$B`. Otherwise the skill is usually a symlink: `ls -l` on the directory of this skill shows where it points, and the repository is the directory above its `skills/` folder. An agent's shell may not have that directory on its `PATH`, so check before you count on the short name.

Full reference, each page in English (`X.en.md`) and Chinese (`X.md`): `<repository>/docs/cli.en.md` (commands, options, exit codes, environment variables), `<repository>/docs/workflows.en.md` (procedures and interactive mode), `<repository>/docs/result.en.md` (the result document), `<repository>/docs/unattended.en.md` (defaults, permissions, credentials, MCP trust). Historical protocol notes (Chinese) are in `<repository>/docs/protocol.md`. The two READMEs are a short quick start.

`$B` exists only in the shell where it was set, so set it in the same shell line that uses it. An agent that runs the next command in a new shell otherwise ends up with the bare command name.

## Decide how to run

| Situation | Command |
|---|---|
| Short task | `$B run "<task>" --cwd <repo>` — blocks, prints one JSON document |
| May outlive your shell timeout | `$B start "<task>" --cwd <repo>` → `{"runId" …}`, then `$B wait <runId>` |
| Ask a person while a new run is active | `$B start "<task>" --cwd <repo> --interactive --timeout 300`, then `$B status <runId>`. See below |
| Follow-up on the same work | `$B run "<task>" --cwd <repo> --session <sessionId>`. `<sessionId>` is the `sessionId` field of the result you continue. See "A run is one process" below |
| Only a plan, no changes | add `--mode plan` |
| Long prompt | `$B run - --cwd <repo> <<'EOF' … EOF` |
| Another model or reasoning level | `--model '<providerId>/<modelId>$<level>'`, e.g. `bigmodel-api/GLM-5.4$max`; without `$<level>` GLM-5.4 runs at `high` |
| Spend only one of the two quotas | add `--credential login` (the account signed in to the desktop app) or `--credential api-key`; by default the run starts on the personal account and falls back to the API key |
| The task delegates to subagents, or runs a playbook that fans out | `$B start "<task>" --cwd <repo>` → `{"runId" …}`, then `$B wait <runId> --timeout 14400` (4 h). The run lasts until they report back; one arena run took 2 h 14 min |

Write the task the way you would for a capable engineer who cannot ask questions: goal, relevant paths, constraints, how to verify. In the default unattended mode, nobody answers prompts while it runs — permission prompts are answered by `--permission-policy` (default `allow`) or by `--permission-config <file>` (an exact JSON Bash-input allowlist; unmatched requests denied; see `docs/unattended.en.md`). The options are mutually exclusive, and the config is not an OS sandbox. Questions are auto-continued.

## Opt-in native interaction

Use this only for a new session and when you can watch `status` while the task runs. The native dialog shape is derived from installed CLI 0.18.4 and verified offline. One real smoke on ZCode 4.2.1 / CLI 0.18.4 confirmed a non-empty single-choice answer reached the model in the same turn. Other approval and race paths remain offline-only. Ordinary single-choice questions appear in `pending[]`; get the user's actual choice and pipe the exact offered `option.value` (not a secret) to `$B answer <runId> <questionId>`. Answer each question of a batch separately. `staged` is memory-only; `submitted` is a local decision, not a model acknowledgement. Explicit one-time Bash approvals use `$B approve <runId> <approvalId>` after the user approves the full displayed command, or `deny` otherwise. Plan approval and MCP form requests never start implementation or grant permission.

An expired/ended/unconfirmed request has no live answer route. Do not retry, silently start a new turn, or use `--session` as a substitute. `continuation.available: false` is intentional until the protocol can prove latest-turn identity and safe resume. Interactive runs default to fixed `login` for account models, with no automatic API-key fallback or 1308 resend; they require explicit approval before any separate new model task. The original unattended behavior is unchanged.

## Read the result

- **Exit code first.** `0` is the only success. `1` task failed · `2` usage · `3` environment (run `$B doctor`) · `4` timeout · `5` stopped · `6` unknown run · `127` the launcher found no Node.js runtime (one line on stderr, nothing on stdout, no JSON). On `4`, read `response` before anything else: the main agent may already be done, with only a background job still holding the run open (that case is read from the code, not yet seen in a real run).
- Then the JSON: `ok`, `state`, `response` (the agent's final reply), `toolCalls`, `fileChanges`, `sessionId`, `effectiveMode`, `turnCount`, `usage`, `subagentUsage`, `credentialSources`.
- **Exit code 0 does not mean the job got done.** The turn can succeed while the agent reports it could not do something. Check `warnings`, and check `toolCalls` / `fileChanges` against what the task asked for instead of trusting the wording of `response`. A `warnings` entry that says a tool call was **refused** names a step that did not run.
- `show <runId>` prints the full transcript with every tool input and output.
- **ZCode's own questions are in `questions[]`.** In unattended mode nobody answers them while the run is open: the bridge answers each one at once with "the user did not answer, use your best judgment", and the agent goes on with assumptions. Measured once: a one-line task in `--mode plan` ("add login to this project") drew three questions (which kind of login, how accounts are created, how long the sign-in lasts), and the plan named what it had assumed. When you know the answers, you often do, from the conversation you are handling, run once more with `--session <sessionId>` and give them.

## Things that will surprise you

- **Default mode is `guarded`**: the agent edits files and runs commands without stopping. When it runs a command ZCode flags as dangerous (`rm -rf`, `git push --force`, `git reset --hard`, …), the bridge approves it and lists it in `warnings` and `permissions[]`. Pass that list on to the user. `--mode yolo` behaves the same and keeps no record. For a read-only plan use `--mode plan`. When such a command must not run without a human, add `--permission-policy deny` (or use `--mode build --permission-policy deny`): the turn then still ends with exit code 0, so read `warnings` to learn what was refused.
- **Plan mode is not carried over when you continue a session.** `$B run … --session <id>` after a plan run continues in `build` mode and can change files — that is how you approve a plan. To stay read-only, pass `--mode plan` again. The result's `warnings` reminds you when the bridge knows the session was last in plan.
- **`stop` does not always end in exit code 5.** When the task finished before the stop landed, `$B stop` prints the task's own result and exit code (`0` or `1`). Read it like any other result. When the process that ran the task is already gone (after a crash or a reboot), `stop` signals nothing and answers with exit code 1. If startup has not published a PID yet, stop records an intent and waits; exit 4 with an unconfirmed stop is a command timeout, not a stored task result. Retry stop or wait.
- **Quote the task text when it has a word that starts with `--`.** Unquoted, `$B run fix the --quiet flag` exits with 2 instead of running a shortened task. An option with a value is worse: `$B run fix the --reply-language handling` runs "fix the" with the reply language set to "handling", and exits with 0. Pass the text as one quoted argument, as the examples above do, or put the options before the text.
- **Subagents run in the background, and the run waits for them — with no upper bound.** The `Agent` tool only launches in the background: the agent ends its turn, then starts another when the subagent reports back. Two more things start turns of the agent's own: a running subagent's message to it, and ZCode's stall report (15 minutes without a finished model request or tool call, which a long-thinking model trips too). `$B run` follows that chain and returns the agent's last answer; `turnCount` says how many turns ran (2 for one delegated subagent). A run that delegates therefore takes much longer than its first turn — use `start` + `wait` with `--timeout 14400` (4 h; one arena run took 2 h 14 min), never a blocking `run` under a short timeout. If `status` shows `waiting for background work` for a long time with nothing new, a subagent is stuck: `stop` it.
- **A failed subagent does not fail the run.** When a subagent fails, the run can still end with exit code 0, the last turn being the main agent reporting it. Look for `toolCalls[]` entries with `status: "error"` — the `Agent` call when the subagent could not start (`output` holds ZCode's error), the subagent's own calls, named by `agentType`, when it failed inside — and read `response`. What the subagents cost is in `subagentUsage`; `usage` is the main session's alone.
- **Several sessions at once hit the plan's rate limit.** Model requests fail with HTTP 429 and ZCode retries them itself (1–60 s apart, up to 11 attempts). The bridge prints `⚠ model request rate-limited (HTTP 429) · <agent> · attempt N of 11` for each and counts them in `warnings`. Nothing to fix; the run is only slower. Fan out to fewer subagents at once to avoid it.
- **Time and tokens are not quality.** In one arena run through this bridge, GLM-5.3 candidates delivered in 12–36 minutes on 0.7–1.6M tokens, while two GLM-5.4 (`high`) candidates took 84–88 minutes on 7.5–9.5M tokens — and the main agent and the cross-judge both ranked the GLM-5.4 candidates first and second. Judge a seat by what it delivers before changing `.zcode/pstack-models.md`.
- **GLM-5.4 runs at `high` by default.** That is the bridge's choice; ZCode's own default is `max`. Pass `--thought-level max` (or `--model '…/GLM-5.4$max'`) to change it. Quote any model id that contains `$`.
- **Role agents written with `account:<plan>/<model>` work.** The bridge makes those ids available with the account signed in to the ZCode desktop app, and falls back to the coding-plan key stored in ZCode's config (`--no-account-models` turns the ids off). If one fails to start with `Account connection unavailable`, `warnings` says why unless the opt-out was passed; `bigmodel-api/<model>` works on a machine that has the key stored.
- **MCP tools connect lazily.** If the task needs an MCP tool, say in the prompt: "if the tool is not in your list yet, wait for the server with WaitForMcpServers". Otherwise the agent may answer "tool does not exist" — with exit code 0.
- **Workspace MCP servers need trust.** A server declared in `<repo>/.zcode/config.json` can run any command, so ZCode connects it only after the user has trusted that declaration. By default it is skipped and named in `warnings` / `mcpUntrusted`. `$B mcp status --cwd <repo>` shows the state. Trust it only for a repository the user vouches for: `$B run … --trust-workspace-mcp` (all of them) or `$B mcp trust <name> --cwd <repo>` (one). The trust is stored by ZCode and sticks, for the desktop app too; `$B mcp untrust <name> --cwd <repo>` withdraws it.
- **Hooks declared in a project do not run until the user trusts them, and `warnings` names each one.** A hook in `<repo>/.zcode/config.json` or `<repo>/zcode.json` stays left out until then, the exit code is still 0, and the `warnings` entry starts with `ZCode did not run` (measured: a `SessionStart` and a `PreToolUse` hook, both left out of a run that went on). Trust it with ZCode's own `zcode hooks trust review`, then `zcode hooks trust grant`, and start a new session afterwards (read from ZCode's source and usage doc; not run). Hooks that come with plugins run.
- **One session, one thread of work.** For a new topic start a new session. Never continue a session that is running in the ZCode desktop app.
- **Sessions started here show in the desktop app only after it rebuilds the project's list.** While the desktop app keeps running they are not in its sidebar. After the user restarts the desktop app, the session is in the list of the project that `--cwd` named (measured once: within 15 s of the restart, and it opens with the bridge's turn; a message typed in the desktop app was not tried). So when the user may want to go on in the desktop app, pass their real project directory as `--cwd`, not a copy in a temporary directory. Until then `$B sessions --cwd <repo>` lists the sessions and `--session` continues them.
- **A run is one process, not a conversation.** `run` sends one prompt, waits, prints one JSON document and exits, and the agent process goes with it. Nothing stays to reply to. To go on with the context kept, run again with `--session <sessionId>`; without it the run starts a new session. The id is the `sessionId` field of the earlier result, or one that `$B sessions --cwd <repo>` lists. Like `$B`, a shell variable does not reach an agent's next command, so keep the id in a file: `$B run … --compact > run.json`, then read `sessionId` out of that file with whatever JSON tool you have.
- A simple turn costs tens of thousands of tokens (mostly cached system prompt), a run that delegates far more: one arena run (five candidates and a judge) took 2 h 14 min and about 40M tokens. Do not poll with extra runs; use `status` / `log --follow`.
- **The agent's shell inherits the bridge's `PATH`.** With a minimal environment (`PATH=/usr/bin:/bin`) there is no `node` or `git` in it. In one run the agents found `/opt/homebrew/bin/node` themselves, but that is up to the model: when the caller's environment is minimal, say in the prompt where the tools are.
- **An unattended run spends the personal account's quota first, and switches by itself when it is used up.** The two quotas are `login` (the account signed in to the desktop app) and `api-key` (the coding-plan key in ZCode's config). When one answers error 1308, the bridge moves to the other and sends the prompt again in the same session: the run still completes, `credentialSources` lists both, and `warnings` says which ran out and until when. Runs started before that time begin on the other quota. Only when every credential available to the run is out does it fail: exit code 1, ZCode's message with the reset time in `error.message`. Do not retry before that time. `--credential login` / `api-key` restricts a run to one of them.
- **The first run on a new machine may wait for a macOS Keychain dialog.** Reading the personal account's login needs the key that seals ZCode's credential store, and macOS asks before it hands that key to a program that is not ZCode. With nobody there to click, the bridge waits up to 120 s (from the code; never timed on a real dialog), then goes on with the API key in unattended auto mode and says so in `warnings`; interactive mode does not fall back. On a machine that runs unattended, click "Always Allow" once — and know that macOS then trusts `/usr/bin/security` for that item, not this bridge alone (by how Keychain access control works; not tested with a second program).

## When something fails

```bash
$B doctor                     # environment check, starts the agent once, no model call
$B status <runId>             # state + last progress lines
$B log <runId>                # readable progress, includes the agent's stderr
$B mcp status --cwd <repo>    # MCP servers and their trust state
```

Report failures as they are, including the `error` object. Do not retry a failed task in a loop; each attempt costs tokens.

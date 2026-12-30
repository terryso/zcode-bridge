# zcode-bridge

[中文](README.md)

<a id="goal"></a>

zcode-bridge lets an external program (a script, or another agent) start a task in ZCode (Z.ai's coding agent) and get a structured result. It plays the role that `claude -p` plays for Claude Code. It is a command-line tool with no dependencies, and it is also a Node library. When the task ends, stdout holds exactly one JSON document with the agent's final reply, the exit state, every tool call, the files that changed, and the token use. Progress goes to stderr. This is not an official ZCode project, and it does not modify ZCode. Tasks spend the quota of your ZCode plan.

## Install

You need macOS with the ZCode desktop app installed, and signed in at least once, because the app generates the model configuration file. Verified on macOS arm64 with ZCode desktop 4.2.0 (built-in CLI 0.18.4). Node.js is not required on the system. Without it, the bridge uses the runtime bundled with ZCode.app.

```bash
git clone https://github.com/terryso/zcode-bridge.git
cd zcode-bridge
./bin/zcode-bridge doctor     # checks the environment, about 1 s, spends no tokens
```

## Usage

> **The default approves automatically.** A new session defaults to `guarded` mode. The agent edits files and runs commands without stopping for permission. When it asks to confirm a dangerous command (`rm -rf`, a force push, and the like), the bridge approves the command and records it in `warnings` and `permissions[]` of the result. To stop these commands, add `--permission-policy deny`. For a plan only, add `--mode plan`. The five modes are in [docs/unattended.en.md](docs/unattended.en.md).

```bash
./bin/zcode-bridge run "Read README.md and list the prerequisites. Do not change files." --cwd . --mode plan --permission-policy deny
```

For the shorter commands below, optionally add the launcher to PATH as described in the [CLI reference](docs/cli.en.md), or keep using `./bin/zcode-bridge`.

`run` blocks until the task ends. Judge the result by two things: the exit code, and in the JSON `ok`, `state`, `response` (the agent's final reply), `toolCalls`, `fileChanges`, and `warnings`. Exit code 0 with `ok: true` only means the task ran to its end. It does not mean the task got done. The exit code is also 0 when the agent says a tool does not exist or it cannot do something. It is also 0 when the policy refused one step. Then read `warnings`, and compare `toolCalls` and `fileChanges` with what the task asked for instead of trusting the wording of `response`. The fields are described in [docs/result.en.md](docs/result.en.md).

A task can run longer than your shell's timeout. Put such a task in the background. To continue the same session, which keeps its context and suits a follow-up change, pass the `sessionId` of the earlier result:

```bash
zcode-bridge start "Refactor the payment module and make the tests pass" --cwd ~/code/my-repo   # returns {"runId": ...} at once
zcode-bridge wait   <runId>     # blocks until the end and prints the result JSON
zcode-bridge status <runId>     # shows progress at any time; log <runId> shows plain text, stop <runId> stops the task
zcode-bridge run "Add a unit test for the change you just made" --cwd ~/code/my-repo --session <sessionId>
```

Three rules are easy to get wrong:

- **Credentials and quota.** `--credential` decides which quota the requests on `account:` models spend. The default is `auto`. It spends the quota of the personal account signed in to the desktop app (`login`) first. When that account cannot be used or is out of quota, the bridge switches to the coding plan API key (`api-key`) at once and sends the prompt again in the same session, so the task still completes. `credentialSources` in the result lists the quotas the run used, and `warnings` says why it switched. The task fails only when every credential available to the run is out of quota, with exit code 1. `--credential login` or `api-key` allows only one of them. `--interactive` runs differ: the credential is fixed, `login` by default or an explicit `api-key`, with no switch and no resend.
- **Continuing a plan session.** Plan mode is not carried over. Without `--mode`, the continued turn runs in `build` mode and changes files. That is how you approve a plan. To stay read-only, pass `--mode plan` again. When the earlier plan run was started by the bridge too, `warnings` reminds you.
- **Subagents and background tasks.** Subagents started with the `Agent` tool run in the background. `run` returns only after they report back and the agent gives its last answer, and the wait has no upper limit. A task that starts subagents always uses `start` + `wait` with `--timeout 14400`, which is 4 hours. Read `response` when the exit code is 4 too, because the main agent may have finished, and only a background task that did not stop keeps the run open.

Without the symlink, replace `zcode-bridge` in the examples with `bin/zcode-bridge` in the repository. An agent's shell may not have that directory on its `PATH`. Then write the full path in each command, and do not count on a variable set by an earlier command. The usage note written for agents is [skills/zcode-bridge/SKILL.md](skills/zcode-bridge/SKILL.md). It is shorter than this page and covers how to run tasks and the common mistakes. If your agent reads skills from `~/.agents/skills/`, install it: `ln -s "$PWD/skills/zcode-bridge" ~/.agents/skills/zcode-bridge`.

## Configuration

Everything goes through environment variables, and usually you set none of them. The table is in [docs/cli.en.md](docs/cli.en.md).

## Troubleshooting

The most common case is exit code 0 and `ok: true` while the agent says an MCP tool does not exist. Most likely the workspace declared an MCP server that nobody has trusted. Read `warnings` and `mcpUntrusted`. The complete table and the complete list of 17 known limits are in [docs/troubleshooting.en.md](docs/troubleshooting.en.md). When in doubt, run `zcode-bridge doctor` for the environment, `status <runId>` and `log <runId>` for the task, and `show <runId>` for the whole process.

## Development

```bash
npm test                              # unit tests: no ZCode start, no model call, about 15 s
```

The tests, the formal check, the responsibility of each file, and the conventions are in [docs/development.en.md](docs/development.en.md), with the options of the Node library (`runTask`).

## Documentation

| File | Content |
|---|---|
| <a id="commands"></a><a id="exit-codes"></a>[docs/cli.en.md](docs/cli.en.md) | The commands, every option of `run` and `start`, how to give the task text, exit codes, environment variables |
| <a id="the-shortest-usage-for-an-agent"></a>[docs/workflows.en.md](docs/workflows.en.md) | Common procedures: background tasks, continuing a session, the rules for an agent, questions and approvals of interactive mode |
| <a id="the-result-document"></a>[docs/result.en.md](docs/result.en.md) | The result document: the complete example, every field, the file format of `--record-wire` |
| <a id="default-behavior-without-a-person-present"></a><a id="accounts-and-quotas"></a><a id="mcp"></a>[docs/unattended.en.md](docs/unattended.en.md) | Behavior without a person present: permissions, modes, plan, model levels, accounts and credentials, MCP trust |
| <a id="subagents-and-background-tasks"></a>[docs/subagents.en.md](docs/subagents.en.md) | Subagents and background tasks: the steps of the wait, rate limits, the ways a run ends, the record of one arena run |
| <a id="known-limits"></a>[docs/troubleshooting.en.md](docs/troubleshooting.en.md) | How to read the run records, the complete troubleshooting table, the complete list of known limits |
| <a id="how-it-works"></a><a id="use-as-a-node-library"></a>[docs/development.en.md](docs/development.en.md) | Development: how it works, tests, the formal check, the responsibility of each file, conventions, the options of the Node library |
| [docs/protocol.md (Chinese)](docs/protocol.md) | Notes on the ZCode app-server protocol: sequence, requests to the host, events, modes, MCP, source locations |

The operational pages have Chinese and English versions (`.md` and `.en.md`). The historical protocol notes are in Chinese.

## License

Apache-2.0. The full text is in [LICENSE](LICENSE). Four files, `src/plan-login.js` among them, were ported from or written against the source of ZCode. [NOTICE](NOTICE) names the sources. This is not an official ZCode project.

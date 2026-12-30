# Behavior without a person present

[README.en.md](../README.en.md) only says that the default approves automatically. This page gives the basis of each default, what was measured, and the cases not covered. Then it covers accounts and credentials, and MCP trust. The environment used for verification is in the README.

Nobody sits in front of a task that the bridge starts to click "Allow". Wherever the desktop app shows a dialog, the bridge has one fixed default.

## Modes

| `--mode` | What the agent can do | Does it trigger permission requests? |
|---|---|---|
| `guarded` (default) | The same as `yolo`, but a command that ZCode clearly identifies as dangerous (`rm -rf`, `git reset --hard`, a force push, and the like) asks for confirmation, and the policy below answers | Yes |
| `yolo` | Reads and writes files and runs commands without stopping. It records no dangerous commands | No |
| `build` | Asks for confirmation before it changes a file | Yes |
| `edit` | Applies edits automatically | For some operations |
| `plan` | Analyzes read-only and gives a plan. ZCode refuses file writes and commands outright, without asking | It asks to "approve the plan". A non-read-only MCP tool asks for permission |

## Permission requests and `--permission-policy`

The policy answers when permission is needed. The default, `allow`, approves only that one request and writes no "always allow" rule. Every answer is recorded in the result's `permissions[]`. With `--permission-policy deny` every request is refused. The refusal reason tells the agent that nobody can approve it, and to find another way or report honestly that it cannot.

To approve only the specific commands needed by one task, pass `--permission-config <file>`. It is mutually exclusive with `--permission-policy`, and also with `onPermission` of the Node library, which forwards the request to a person (see [development.en.md](development.en.md)). New sessions default to `guarded`; `yolo` is not supported, and a continued session requires an explicit non-`yolo` mode. Example config (replace it with the complete command you reviewed):

```json
{"version":1,"allow":[{"toolName":"Bash","input":{"command":"/usr/bin/true"}}]}
```

```bash
zcode-bridge start "Run the approved check" --cwd ~/code/my-repo --permission-config ./policy.json
```

It approves only the `Bash` requests that match a rule completely. Only exact `Bash` inputs match. When comparing, the request's top-level `description` is ignored (a rule may not contain that field). All other JSON keys and values must be exactly equal; prefixes, wildcards and regular expressions are not supported. Unmatched requests are denied; an empty list denies every permission request. In plan mode the refusal of a non-read-only MCP tool still wins. The config is validated before launch, and a copy of it goes into this run's `request.json`. Background runs do not reread the file. Automated decisions are labeled `config` in `permissions[]` and summarized in `warnings`. This handles permission prompts sent by ZCode to the host. It is not an operating-system sandbox and cannot restrict operations ZCode already permits, or the actual side effects of commands and scripts. Do not include credentials in the config because it is retained in local run records. These behaviors are verified with mock protocol unit tests, not a real ZCode run.

Changing only the mode to `guarded` therefore stops nothing. Confirmation requests are approved automatically, the task goes on as usual, and the only difference is that the dangerous commands are recorded. To really stop them, pass `--permission-policy deny` as well.

A refusal does not change the result of the turn. Measured (ZCode 0.18.4): after `--mode guarded --permission-policy deny` refused an `rm -rf`, the agent did not switch to another command to get around it. It created the other file in the task and wrote in its reply that the directory was not deleted. The turn was still `ok: true`, exit code 0. So every permission request has one summary line in `warnings`, including the one the policy approved automatically and the one it refused. Requests a person approved through `onPermission` are not counted. A caller that reads only the exit code relies on this summary to find that the task was not completed.

The `guarded` list is decided by ZCode (from the source, not measured item by item). The list has `rm` with `-r`, with a wildcard, or deleting several paths at once, `find -delete` and `find -exec`, `git reset --hard`, `git clean -f`, `git push --force`, `git checkout -f`, `git restore .`, `git stash clear`, `git worktree remove`, `dd`, `mkfs`, `mount`, and `rsync` with `--delete`. Commands that start with `bash -c`, `python`, `node`, or `eval` are not on the list. This list guards against mistakes. It does not stop an agent that means to get around it.

## Continue on the agent's own when it asks

When the agent calls AskUserQuestion, the bridge answers at once with "the user did not answer, use your best judgment and continue". The result is the same as when ZCode continues on its own after 5 minutes, only that it does not wait 5 minutes. The question is recorded in `questions[]`. You can mention it when you report to the user.

Measured (2026-12-10, `plan` mode): on a local command-line todo tool of 7 lines, the task was one sentence, "帮我给这个项目加个登录" (add a login to this project). ZCode asked three questions in one go: which kind of login was wanted, how accounts are created, and how long the login state lasts. The bridge answered by the rule above. ZCode then gave a plan by the most common practice and wrote at the start of its answer "刚才的三个问题没有收到回答，所以下面是按最常规做法定的方案" (the three questions just now received no answer, so the plan below follows the most common practice). The turn took 428.6 seconds, and the main session used 273,000 tokens. The workflow reminder of `plan` mode already asks it to clarify the requirement (from the source). `guarded` mode has no such requirement. The 11 runs measured were all tasks written with specifics, and it did not ask once. When the caller knows the answers, run once more with `--session` and tell it the answers.

## Wait for a local caller

`--interactive` is allowed only for a new session. For an ordinary AskUserQuestion with its known single-choice structure, the bridge waits for a local caller over the original reverse RPC. Each item is answered with the exact option.value shown in `status.pending`. An ordinary question on the installed version 4.2.1 / CLI 0.18.4 carries a schema.toolName tag. Its wire value equals the original label, and a description is attached. This was verified from the source and compared one by one with the original input. An unknown tag, a missing value, a label/description/header that does not match, ambiguous options, multiple choice, a prefilled answer, or a preview is refused. The deadline is 120 seconds by default and 240 seconds at most. The runtime preferences set `askUserQuestionAutoResolutionEnabled` to false, and the desktop settings are not changed. A resend uses a different transport id, but the same business requestId keeps one decision. Conflicting content, an old turn, an unconfirmed child session, a background reporting turn, a secret, or an unknown question type falls back to the conservative response. Only a Bash request that was explicitly approved, was shown in full, and has a safe input is accepted. Plan approvals and non-read-only MCP tools are still refused. `--permission-config`, a policy, yolo, and trust changes may not be combined with it. It is not a system sandbox.

`submitted` of `answer` means that the local owner accepted the decision. It does not mean that the agent has received it. No answer is allowed after an expiry or after the end. Interactive input passes through memory only. The wire record holds metadata only. The model's token-by-token output and the agent's stderr reach no record. When the original task was not answered and has ended, only non-secret metadata is kept, with `continuation.available: false`. There is no verified latest durable turn anchor and no expected-turn send, so a turn cannot be continued automatically. An interactive run fixes the account credential (login by default) and does not resend because of a limit. The original unattended automatic switch is unchanged. One real non-empty answer to an ordinary single-choice question in the original main turn has verified it on ZCode 4.2.1 / CLI 0.18.4. The approval, permission, race, and timeout paths still have only the version-matched fake app-server and the formal check. That does not widen the coverage on a real ZCode.

## Give the plan as the final answer at plan approval

In `--mode plan`, the agent asks for approval to start implementing after it finishes the plan. The bridge answers "nobody is present, do not start implementing, give the plan as the final answer". So the `response` of `plan` mode is the plan itself, and the working directory is not changed.

In plan mode there is one place that does not follow `--permission-policy`. ZCode asks about a non-read-only MCP tool and deliberately offers no "always allow". It wants a person's approval each time. There is nobody to ask here, so even when the policy is `allow`, this kind of request is refused and `decidedBy` is `"plan"`. If you provide an `onPermission` that forwards to a person (see [development.en.md](development.en.md)), a person still decides.

## The mode when a session continues

A new session defaults to `guarded`, not to the `yolo` that `zcode --prompt` defaults to. The two can do the same things. The difference is that `guarded` records the commands that ZCode identifies as dangerous. When a session continues, the bridge keeps that session's own permission mode, unless you pass `--mode` explicitly. The reason is that ZCode's "switch mode" also writes that mode as the project's default. The bridge should not change your desktop app's default while nobody is present.

plan is the exception. It does not survive across processes. ZCode turns plan on only when a session is created or the mode is switched. When a session continues, what is restored is the permission mode. So:

```bash
zcode-bridge run "给出方案" (give a plan) --cwd ~/code/my-repo --mode plan            # read-only, response is the plan
zcode-bridge run "按你的计划实施" (implement your plan) --cwd ~/code/my-repo --session <id>   # no --mode, so build mode, and files get changed
zcode-bridge run "计划再细化一点" (make the plan a little more detailed) --cwd ~/code/my-repo --session <id> --mode plan   # still read-only
```

To continue a plan session without `--mode` is to approve the implementation. If that is not what you meant, the bridge puts a note in `warnings`, but only when the earlier plan run was also started by the bridge.

`planMode` is `true` on the basis that `--mode plan` was passed in this run, not on the state ZCode reports. The protocol does not let plan be read. In a plan session `permissionMode` shows `build`. Use `effectiveMode` when you decide.

## Models and reasoning levels

ZCode gives a model without a specified level its highest level. For GLM-5.4 that is `max` (measured on ZCode 0.18.4). The bridge lowers GLM-5.4 to `high` for you. This is the bridge's choice, and ZCode's default is not this. To use `max`, say so with `--thought-level max`, or use `--model 'bigmodel-api/GLM-5.4$max'`. Other models use ZCode's own default level when no level is given.

| What you write | Result |
|---|---|
| `--model bigmodel-api/GLM-5.4` | GLM-5.4, `high` |
| `--model bigmodel-api/GLM-5.3` | GLM-5.3, ZCode's default level `max` |
| `--model 'bigmodel-api/GLM-5.4$low'` | The level you give |
| `--model 'account:bigmodel-individual-coding-plan/GLM-5.4'` | The plan id of the same model (see "Accounts and models" below), `high` |
| `--model 'bigmodel-api/GLM-5.4$low' --thought-level max` | When both give a level, `$level` wins. Here it is `low` |

- When a session continues without `--model` and `--thought-level`, it keeps the model and level it had.
- A model or level that ZCode does not recognize is a usage error, exit code 2, and the task does not start. One with `$level` is left for ZCode to judge, and its own words are in `error.message`. When it has no level and is not in the session's model list, `error.message` lists the models ZCode provides directly.
- An id with a level needs quotes, because `$` has a special meaning in the shell.
- The model the bridge picks is not written as the project's "last used model". Measured: `provider_config.json` and `setting.json` were both unchanged.

## Accounts and models

In `.zcode/agents/*.md`, the `model` of a role agent is usually written as `account:<plan>/<model>`. An agent started by `zcode app-server` has no account of its own, and these ids do not exist. When a role like that starts, it reports `Account connection unavailable`.

The desktop app hands the account to the agent in two steps, and the bridge does the same two steps:

1. Tell the agent that "the individual coding plan exists and is the current plan" (`provider/updateAccountConfig`, which contains no secret).
2. When the agent asks for a credential for a model request (`interaction/requestProviderRuntimeHeaders`), hand it the credential. What the desktop app hands the agent in this step is the personal account's short-lived token (from the source). The bridge does the same by default. When the personal account cannot be used, it hands over the coding plan's API key instead.

Two credentials, and two quotas that have nothing to do with each other:

| Name in the result | What it is | Where the bridge gets it |
|---|---|---|
| `login` | The personal account signed in to the desktop app. Requests sent through the bridge are charged to this account's plan quota, and a session in the desktop app that picks an `account:` model uses the same one | The login token that ZCode stores in `~/.zcode/v2/credentials.json`. The file is encrypted, and the key is in the macOS Keychain |
| `api-key` | The coding plan's API key, a quota of its own | The `bigmodel-api` entry in `~/.zcode/v2/provider_config.json` |

`--credential` decides how these two quotas are used:

| `--credential` | Behavior |
|---|---|
| `auto` (default) | Spends the personal account's quota first. When the account cannot be used or is out of quota, it switches to the API key at once and sends the prompt again in the same session |
| `login` | Uses only the personal account |
| `api-key` | Uses only the API key |

`credentialSources` in the result says which ones the run used, and `warnings` says why it switched. The task fails only when every usable credential has reached its limit. The exit code is then 1, and `error.message` is ZCode's own words. The bridge does not wait in line for a quota to recover. A run that starts before the reset time starts on the other credential. Pass `--credential api-key` to keep away from the Keychain entirely.

When the machine has only one of them, the default uses that one. When it has neither, the `account:` models cannot be handed to the session, and `provider.accountModels.enabled` of `doctor` is `false`.

### Where the personal account's token comes from

On every run the bridge does the same thing the desktop app does. The steps below were ported item by item from ZCode's source (`zai-org/ZCode@82a618d`, which is the one for 0.18.4; the references are in [protocol notes (Chinese)](protocol.md)), and no step was invented:

1. Ask the macOS Keychain for the sealing key with `/usr/bin/security`.
2. Use it to decrypt the login token in the credential store. Read only. The bridge does not write this file, and it does not write the Keychain.
3. Exchange the login token with BigModel for a short-lived token, and hand it to the agent. When no key named `zcode-api-key` is found under the account, the bridge reports that as it is and switches to the API key. It does not create one for you. Creating a key is a change to your account, and a program with nobody watching should not make it.

The Keychain asks once. macOS shows a dialog the first time it sees `/usr/bin/security` read this item, and it waits for a person to click "Allow" or "Always Allow". The reason it asks is this (from the source, not measured on a fresh machine). ZCode's own process creates and reads this item through the native module `@napi-rs/keyring`. The bridge reads it through `/usr/bin/security`, which to macOS is a different program, so the first time needs a person's consent. Someone who clones the repository and uses it for the first time meets this one question, as long as the desktop app has been signed in to on that machine. With nobody there, the bridge waits up to 120 seconds (from the code; this limit was never reached on a real dialog), then goes on with the API key. Measured (2026-12-10): the first run took 6 seconds from creating the session to getting the Keychain's answer. Later runs took 2 seconds or less, with no further wait. In one run on the same day at 18:20, while the personal account still had quota, the answer came 1.4 seconds after the agent asked for a credential, and the whole run took 7.5 seconds. `credentialSources` held only `login`, and there was no warning.

What macOS remembers is the program `/usr/bin/security`, not zcode-bridge. After you click "Always Allow", no code on this machine that reads the item through this program is asked again (by how Keychain access control works, not measured item by item). To let only zcode-bridge use it, and to review it each time, click "Allow".

### The automatic switch when the personal account's quota runs out

When the personal account's quota runs out, ZCode refuses the model request with error 1308 (measured, in its own words: `[1308][已达到 5 小时的使用上限。您的限额将在 2026-12-10 18:00:31 重置。][…]`, that is, "the five-hour usage cap has been reached, and your limit resets at the time stated"). The bridge does four things:

- The running task switches to the next credential and sends the prompt again in the same session. When the previous turn did nothing, it is sent again as it was. When it did something (there was a tool call or a reply), the bridge tells the agent "the previous turn stopped because the quota ran out, the credential has been switched, continue from where it broke off, and do not redo what is done".
- It remembers the reset time and writes it into `quota.json` in the root of the run records. After that, a run that starts before the time comes starts on the API key directly, with no failed attempt first. After the time comes, it goes back to the personal account automatically.
- When a subagent's request is refused, it switches the same way. It switches as soon as 1308 appears in the telemetry, without waiting for that turn to end. This point was tested with a fake agent. A subagent on a real ZCode has not been refused yet.
- Each credential is tried only once. The task fails only when all of them have reached their limit. The exit code is then 1, `error.message` is ZCode's own words, and `warnings` lists the recovery time of each.

Measured on 2026-12-10, one real run: the personal account reported 1308 (reset at 18:00:31), the bridge switched to the API key, sent the prompt again as it was, and the task completed. The whole run took 3.7 seconds. The result held:

```json
"credentialSources": ["login", "api-key"],
"warnings": ["ZCode refused a model request with error 1308: the personal account's quota is exhausted until 2026-12-10 18:00. The run went on with the coding plan API key."]
```

Two other runs on the same day filled in both ends of this chain. Both ran in the same place (sharing that `quota.json`):

- Before the reset time (17:38): it started on the API key directly, ran one turn only, and was not refused first. `warnings` held `This run did not start on the personal account: an earlier run found its quota exhausted until 2026-12-10 18:00, so it used the coding plan API key instead.`
- After the reset time (18:19): back on the personal account, one turn, no warning.

### No secret reaches any record

The sealing key, the login token, the short-lived token exchanged for it, and the API key appear only in the answer given to the agent. They are in none of the result document, the events, the logs, `quota.json`, and `plan-key-location.json`, which records where the key is. In the frames recorded by `--record-wire`, that one place is written as `<redacted>`. A unit test guards this. On 2026-12-10 the 10 files left by one real run were also compared one by one with the real keys, and none appeared.

### What turning it on does

It is on by default. `--no-account-models` turns it off. When it is on:

- The session's model list gains the three ids under `account:bigmodel-individual-coding-plan/`. A role agent whose `model` is written this way can start and finish (measured: `poteto-worker`, with the model `account:bigmodel-individual-coding-plan/GLM-5.3-Flash`).
- When a new session has no `--model`, the default model becomes `account:bigmodel-individual-coding-plan/GLM-5.4`, because ZCode puts this series first. It is the same model and the same interface as `bigmodel-api/GLM-5.4`. Which quota a request on an `account:` id uses is decided by `--credential`.

When it did not take effect, the bridge does not stay silent. The bridge checks the session's model list, and when the `account:` models are not in it, it writes the reason in `warnings`. When a credential cannot be used, it is not silent either, and `warnings` has the reason. The place to start looking is `provider.accountModels` in the output of `doctor`. It says where each credential comes from and holds no credential itself (the user name in the path is replaced with a placeholder):

```json
"accountModels": {
  "enabled": true,
  "provider": "account:bigmodel-individual-coding-plan",
  "credentials": {
    "login": { "store": "/Users/<you>/.zcode/v2/credentials.json", "keychainItem": true },
    "api-key": { "from": "bigmodel-api in the personal provider config" }
  }
}
```

`login` or `api-key` being `null` means that the machine does not have that one. `keychainItem` only tells whether the Keychain has this item (`true` or `false`). It does not read the key, so `doctor` shows no dialog (measured).

Not covered: the off-peak plan, the speed card, team plans, and z.ai accounts. They are on other interfaces, and whether these two credentials work there was not tried. When the agent asks for a credential for another plan, the bridge answers "no credential" as the protocol says, and that model call fails by ZCode's own logic. The personal account path recognizes a login of the BigModel family: signed in with BigModel directly, or signed in with Z.ai and linked to a BigModel account (the same check as ZCode, ported from the source; the one measured is the former).

## MCP

The MCP servers of a session come from four places:

| Source | Default | Notes |
|---|---|---|
| Bundled with plugins | Loaded automatically, not affected by options | The servers that installed plugins bring (image-generation and documents, for example) |
| User level | Passed in automatically | `mcp.servers` of `~/.zcode/cli/config.json` (or `~/.agents/mcp.json` when that file is absent). `--no-user-mcp` leaves it out |
| Workspace level | Not connected when not trusted | `<cwd>/.zcode/config.json` (or `<cwd>/.agents/mcp.json` when that file is absent). `--no-workspace-mcp` leaves it out |
| `--mcp-config <file>` | Passed in | Given explicitly by the caller, treated as user level, and it overrides the two kinds above when the name is the same |

Workspace trust. An MCP declaration in the workspace config is a command to execute. So ZCode connects it only after the user has trusted "this very declaration", and the desktop app works the same way. The bridge makes no such decision for you:

- By default, a server that is not trusted is not connected, and the agent does not see its tools. `mcpUntrusted` and `warnings` in the result say which one, and the exit code is still 0.
- With `--trust-workspace-mcp`, this run trusts every server that `<cwd>` declares and that is not trusted yet. ZCode records the trust itself (`~/.zcode/security/workspace-mcp-trust-v1.json`, bound to the digest of the declaration, and it expires as soon as the config changes). After that the desktop app and the bridge both keep trusting it until it is withdrawn. Use it only on a repository you trust.
- For precise control, `zcode-bridge mcp status --cwd <dir>` shows the state, and `zcode-bridge mcp trust <name> --cwd <dir>` and `zcode-bridge mcp untrust <name> --cwd <dir>` add and withdraw trust for a single server.

```bash
zcode-bridge mcp status --cwd ~/code/my-repo                 # which servers, and whether each one is trusted
zcode-bridge run "..." --cwd ~/code/my-repo                 # warnings: server "x" is not trusted and was not connected
zcode-bridge run "..." --cwd ~/code/my-repo --trust-workspace-mcp
zcode-bridge mcp untrust x --cwd ~/code/my-repo             # changed your mind
```

Trust given in the desktop app to the same local directory is recognized by the bridge as it is, and the other way round.

MCP tools connect late. A server starts connecting only after the session starts. The agent's first tool list does not have its tools, so it has to wait a little (it has the built-in `WaitForMcpServers`). When a task depends on an MCP tool, say in the prompt "if the tool has not appeared, wait for it to connect". Otherwise the agent can answer "the tool does not exist". That happened in a measurement, and the exit code was 0 then.

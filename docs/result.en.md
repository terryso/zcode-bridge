# The result document

`run` and `wait` print the run result. The stored `result.json` also includes the full `transcript`, which you can read with `show`. For exit codes and the difference between a command timing out and a task ending, see [Exit codes](cli.en.md#exit-codes).

## The complete example

This is real output with long strings and paths shortened. The mark `(…)` indicates omitted text.

```json
{
  "schema": "zcode-bridge/run-result/1",
  "runId": "20261210-122120-fdef18",
  "state": "completed",
  "ok": true,
  "exitCode": 0,
  "resultType": "success",
  "stopReason": null,
  "response": "已在当前目录创建 `hello.py`，内容为：\n\n```python\nprint(\"hello\")\n```\n\n运行后的输出原样如下：\n\n```\nhello\n```",
  "error": null,
  "sessionId": "sess_db3e59f4-2133-45f3-856b-a44253763dd6",
  "inputId": "bridge-2474b6c9-e322-47f7-a28e-40975e3816cf",
  "turnId": "turn_67ab91a7-bde4-4592-bf51-462d4d1bbefa",
  "title": "在当前目录创建文件 hello.py，内容为一行打印 hello 的 Python 代码，然后运行它并把输出原样告诉我。",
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
    },
    {
      "toolCallId": "call_43ee202bb86d48e3ac1e5bb2",
      "tool": "Bash",
      "title": "python3 /tmp/zcode-bridge-e2e/ws-doc/hello.py",
      "input": { "command": "python3 /tmp/zcode-bridge-e2e/ws-doc/hello.py", "description": "Run the hello.py script" },
      "output": "hello",
      "status": "completed",
      "durationMs": 2668,
      "agentType": null
    }
  ],
  "fileChanges": [ { "path": "/tmp/zcode-bridge-e2e/ws-doc/hello.py", "additions": 1, "deletions": 0, "toolNames": [ "Write" ] } ],
  "continuedSession": false,
  "cwd": "/tmp/zcode-bridge-e2e/ws-doc",
  "mode": "guarded",
  "permissionMode": "guarded",
  "planMode": false,
  "effectiveMode": "guarded",
  "model": { "providerId": "account:bigmodel-individual-coding-plan", "modelId": "GLM-5.4", "options": { "reasoningLevel": "high" } },
  "permissions": [],
  "questions": [],
  "warnings": [ "ZCode retried 2 model requests that were rate-limited (HTTP 429): main session 2. The run took longer because of it." ],
  "mcpServers": [],
  "mcpUntrusted": [],
  "mcpTrusted": [],
  "hostRequestsNotServed": [
    "interaction/requestCredentialCipher",
    "interaction/requestOfficialMcpAuthHeaders"
  ],
  "agent": { "source": "app-bundle", "cli": "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs", "app": "/Applications/ZCode.app" },
  "files": {
    "dir": "…/runs/20261210-122120-fdef18",
    "request": "…/runs/20261210-122120-fdef18/request.json",
    "status": "…/runs/20261210-122120-fdef18/status.json",
    "events": "…/runs/20261210-122120-fdef18/events.ndjson",
    "result": "…/runs/20261210-122120-fdef18/result.json",
    "log": "…/runs/20261210-122120-fdef18/worker.log"
  }
}
```

This sample predates the `credentialSources` field. The task was in Chinese, so `response` is in Chinese too. The default run directory is `~/.zcode-bridge/runs/`.

The `warnings` entry records a rate limit hit during the run. See [Subagents and background tasks](subagents.en.md). The task required no permission requests and started no subagents, so `permissions` is empty and `subagentUsage` is `null`.

## Fields

| Field | Description |
|---|---|
| `schema` | The version of the result document, currently `zcode-bridge/run-result/1`. Adding a field does not change this value, and a reader can ignore a field it does not know. A removed or renamed field, or a changed meaning, gets a new value |
| `state`, `ok`, `exitCode` | `completed` with `ok: true` means the agent reached the end of the task. Read `warnings`, `toolCalls`, and `fileChanges` to verify the requested work. For `failed`, `stopped`, and `timeout`, `ok` is `false` |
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
| `permissions[]` | When permission is needed, the operations that were asked about and the bridge's answers. `decidedBy` is `policy:allow`, `policy:deny`, `plan`, `hook`, `config`, or `interactive:<resolution>`. See `warnings` for summaries of policy decisions |
| `questions[]` | The agent's questions and plan approvals, and how each one ended |
| `warnings` | Notes that did not stop the task but change how you should read the run. Read them first when the task did not get done. They record the operations ZCode asked to confirm, with one line for what the policy approved automatically and one for what it refused. They also say why a tool could not be used, for example a server the bridge could not pass in, or a workspace server that ZCode does not trust. When the `account:` models could not be handed to the session, the note is here. Model requests that ZCode retried are recorded here too, for example when several subagents start at once and reach the plan's rate limit. Credential events are here as well, for example a switch to the API key because the personal account could not be used, a quota that ran out, or every credential at its limit. Hooks of the workspace that did not run are named here too, each with its event and the file that declares it |
| `mcpServers` | The MCP servers passed into the session, written as `scope:name`. Servers bundled with plugins are not listed. They always load with the session |
| `mcpUntrusted`, `mcpTrusted` | `mcpUntrusted` holds the workspace servers that were not connected because nobody trusted them. `mcpTrusted` holds the servers this run trusted. Each entry has `name`, `sourcePaths`, and `display`, where `display` is the declaration summary ZCode shows to people |
| `usage`, `durationMs` | Token use and duration of the main session, summed over the turns. A subagent's own use is not in `usage`. It is in `subagentUsage` |
| `subagentUsage` | What the subagents' own model requests used. The fields are the same as in `usage`, and the data comes from ZCode's telemetry. It counts only the requests that finished before the run ended. It is `null` when there was no subagent, or when ZCode reported no telemetry. A request in the main session that belongs to no turn (generating the title, for example) is in neither field |
| `hostRequestsNotServed` | Requests the agent sent to the host that the bridge does not implement. See [Known limits](troubleshooting.en.md#known-limits) |
| `agent` | Which ZCode was started: its source, the path of `zcode.cjs`, and the path of the app |
| `files` | The record files of this run: the paths of `request`, `status`, `events`, `log`, and `result`, and the directory `dir`. With `--record-wire` there is also `wire` |

## Errors before the task starts

Usage errors, environment problems, and a missing run all happen before a task starts. They are JSON as well, for example `{ "state": "failed", "ok": false, "exitCode": 3, "error": { "kind": "environment", "message": "…" }, "hint": "…" }`. Common `error.kind` values are `usage`, `environment`, `resume-failed` (the `--session` ID does not exist), `run-not-found`, `worker-lost` (the background process exited unexpectedly), `timeout`, and `mcp-trust` (ZCode rejected the trust change).

## The document of `show`

The document that `show <runId>` prints has one more field, `transcript`. It lists every user message, assistant reply, and tool call in order, with the full input and output.

## The file format of `--record-wire`

With `--record-wire`, the bridge writes raw protocol frames to `wire.ndjson` for debugging. Each line holds one frame in the form `{"t": …, "dir": "in" | "out", …frame fields}`. Secrets in credential replies are replaced with `<redacted>`. The first line is a note with `dir` set to `"note"`. Subsequent lines hold the frames.

The file omits `stream.chunk` telemetry. The agent sends one such notification for each streamed chunk. They account for over 90% of all frames. A measured playbook run on 2026-12-10 took 2 hours and 14 minutes. The full recording was 284 MiB, and the recording without these frames was 41 MiB.

## The state of an interactive turn

In a new session with `--interactive`, `status.pending[]` comes from the owner of the original connection. Each entry includes `id, kind, sessionId, turnId, expiresAt` and the full filtered choices or approval input. Persistent state stores only active IDs. Once the turn ends, expires, stops, or loses its owner, callers can no longer submit an answer. For `answer`, `staged` means the answer is held until the batch is complete. `submitted` means the local owner accepted the complete decision. It does not confirm that the agent consumed it. Rejected commands return a nonzero exit code. Unanswered safe questions appear in `deferredQuestions[]` with `disposition: continuation_unavailable` and `continuation.available: false`. The bridge closes the pending route without starting another turn. The result's `state` still describes the task itself. Interactive wire records carry only frame IDs, methods, and directions. The bridge omits streamed text and agent stderr and redacts submitted choices echoed in the remaining structured records. Question choices must be ordinary, non-secret text. These protections apply to the bridge's own records.

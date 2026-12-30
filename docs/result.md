# 结果文档

`run` 和 `wait` 打印运行结果。`result.json` 还保存完整的 `transcript`，用 `show` 查看。退出码以及命令超时与任务结束的区别，见 [退出码](cli.md#退出码)。

## 完整示例

下面是一份真实输出，只把长字符串和路径截短了，截短处写作 `(…)`：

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

这份示例是在 `credentialSources` 加进结果文档之前取的。任务文本是中文，所以 `response` 也是中文。记录目录默认在 `~/.zcode-bridge/runs/` 下。

示例里 `warnings` 的那一条来自当时的套餐限流，见 [subagents.md](subagents.md)。这次任务没有用到需要授权的操作，也没有子代理，所以 `permissions` 为空，`subagentUsage` 为 `null`。

## 字段

| 字段 | 说明 |
|---|---|
| `schema` | 结果文档的版本，现在是 `zcode-bridge/run-result/1`。新增字段时这个值不变，读的一方忽略不认识的字段即可。删改字段或改语义时才换新值 |
| `state`、`ok`、`exitCode` | `completed` 且 `ok: true` 表示 agent 跑到了任务结束。用 `warnings`、`toolCalls` 和 `fileChanges` 核对任务要求。`failed`、`stopped`、`timeout` 时 `ok` 为 `false` |
| `response` | agent 最终回复的文本。有后台任务时，它是等它们回报之后 agent 最后的回答。被中止时它可能为空或不完整 |
| `resultType` | ZCode 自己的结论，例如 `success`、`cancelled`、`failed`、`error_max_turns` |
| `error` | 失败原因。任务内的失败是 `{message, code, turnPhase}`。任务没有开始时是 `{kind, message, code, data}` |
| `sessionId` | ZCode 会话的 id，续接时传给 `--session` |
| `runId`、`cwd`、`continuedSession`、`title`、`inputId`、`turnId`、`stopReason` | 运行的 id、工作目录、本次是否续接了已有会话、ZCode 给这次任务或会话的标题、提示词那一轮的输入 id 和轮次 id，以及桥接自己记下的中止原因（`stopped` 或 `timeout`，没有中止时为 `null`） |
| `mode` | 你请求的模式。续接会话且没传 `--mode` 时为 `null` |
| `model` | 这一轮实际使用的模型和思考档位。不带 `--model` 的新会话用你在 ZCode 里的默认模型。续接的会话保留它原来的模型，除非你传了 `--model` 或 `--thought-level` |
| `credentialSources` | 这次任务的模型请求用了哪几份额度，按用到的先后排列。`login` 是桌面 app 里登录的个人账号，`api-key` 是编程套餐的 API 密钥。只有 `login` 是默认的情形，机器上只有 API 密钥时则只有 `api-key`。两个都有说明中途换过，原因在 `warnings` 里。不消耗这两份额度的运行是空数组 |
| `permissionMode`、`planMode`、`effectiveMode` | 依次是 ZCode 报告的权限模式、本次是否请求了 plan、实际生效的模式。判断时用 `effectiveMode`。plan 是加在权限模式上的一层。plan 会话的 `permissionMode` 是 `build`，`planMode` 是 `true`，`effectiveMode` 是 `"plan"` |
| `toolCalls[]` | 这次任务里的每一次工具调用，各轮合计：工具名、可读的标题、输入、输出、状态、耗时。输出超过 4000 字符时会截断，完整内容用 `show` 看。调用失败时 `status` 为 `error`，`output` 是错误信息，例如子代理起不来时的 `Cannot start subagent: …`。子代理自己的调用也在其中，`agentType` 是它的角色名，例如 `poteto-worker`。主 agent 自己的调用 `agentType` 为 `null` |
| `turnCount` | 这次任务跑了几轮。agent 派了后台任务时，每份回报会让它再开一轮。桥接等到最后一轮结束才返回，所以 `response` 是 agent 最后的回答。中途换过凭据时，这里是各次尝试的轮数之和 |
| `fileChanges[]` | 这次任务里主 agent 改动过的文件及增删行数，各轮合计 |
| `permissions[]` | 需要授权时，被问到的操作和桥接给出的答复。`decidedBy` 是 `policy:allow`、`policy:deny`、`plan`、`hook`、`config` 或 `interactive:<resolution>`。策略决定的汇总见 `warnings` |
| `questions[]` | agent 的提问或计划审批，以及它们是怎么结束的 |
| `warnings` | 没有中止任务、但会影响你怎么读这一轮的提示。任务没做成时先看这里。它记录 ZCode 请求过确认的操作，有被策略自动批准的一条和被拒绝的一条。它也说明某个工具用不了的原因，例如桥接没能带入的 server，或者 ZCode 未授信的工作区 server。`account:` 模型没能交给会话时，这里有说明。ZCode 重试过的模型请求也记在这里，例如几个子代理同时启动时达到了套餐限流。凭据的情况同样在这里，例如个人账号用不了而换到了 API 密钥、某份额度用完、所有凭据都到了上限。工作区里没运行的项目 hook 也记在这里，写明事件和声明它的文件 |
| `mcpServers` | 带入会话的 MCP server，写作 `作用域:名称`。插件自带的 server 不在此列，它们总是随会话加载 |
| `mcpUntrusted`、`mcpTrusted` | `mcpUntrusted` 是因未被授信而没有连接的工作区 server，`mcpTrusted` 是本次运行授信的 server。各项含 `name`、`sourcePaths`、`display`，其中 `display` 是 ZCode 给人看的声明摘要 |
| `usage`、`durationMs` | 主会话的 token 用量与耗时，各轮合计。子代理自己的用量不在 `usage` 里，在 `subagentUsage` 里 |
| `subagentUsage` | 子代理自己的模型请求用了多少。字段与 `usage` 相同，数据来自 ZCode 的遥测。它只算到运行结束为止已经完成的请求。没有子代理，或者 ZCode 没有报遥测时，它为 `null`。主会话里不属于任何轮次的请求（例如生成标题）不在任何一项里 |
| `hostRequestsNotServed` | agent 向 host 发出、但桥接没有实现的请求，见 [已知限制](troubleshooting.md#已知限制) |
| `agent` | 实际启动的是哪个 ZCode：来源、`zcode.cjs` 的路径、app 的路径 |
| `files` | 本次运行的记录文件，即 `request`、`status`、`events`、`log`、`result` 各自的路径和目录 `dir`。带 `--record-wire` 时还有 `wire` |

## 任务开始前的错误

用法错误、环境问题和找不到 run 都发生在任务开始之前。它们同样是 JSON，例如 `{ "state": "failed", "ok": false, "exitCode": 3, "error": { "kind": "environment", "message": "…" }, "hint": "…" }`。`error.kind` 的常见值有 `usage`、`environment`、`resume-failed`（`--session` 的 id 不存在）、`run-not-found`、`worker-lost`（后台进程异常退出）、`timeout` 和 `mcp-trust`（ZCode 没有接受授信变更）。

## `show` 的文档

`show <runId>` 输出的文档多一个 `transcript` 字段，它按顺序列出每条用户消息、助手回复和工具调用，含完整的输入输出。

## `--record-wire` 的文件格式

带 `--record-wire` 时，桥接把原始协议报文写到 `wire.ndjson`，供调试。文件一行一帧，形如 `{"t": …, "dir": "in" | "out", …报文本身}`，凭据应答里的密钥写成 `<redacted>`。第一行是 `dir` 为 `"note"` 的说明，不是帧。其余帧原样记录。

文件不含 `stream.chunk` 遥测帧。agent 每个流式分片发一条 `stream.chunk` 遥测通知，它们占条数的 90% 以上。2026-12-10 实测一次 2 小时 14 分的剧本运行，全量记录是 284 MiB，去掉这些帧之后是 41 MiB。


## 原轮交互的状态

新会话使用 `--interactive` 时，`status.pending[]` 来自持有原连接的 owner，含 `id, kind, sessionId, turnId, expiresAt` 和经过筛选的完整选项或审批输入。持久状态只记录活跃 id，不保存回复正文。当前轮退出、过期、停止、进程失联后不能再提交。`answer` 的 `staged` 表示合并前暂存，`submitted` 表示本机已接受完整决定，不表示 agent 消费。拒绝命令保持非零退出码。未答安全问题在结果中另有 `deferredQuestions[]`，`disposition: continuation_unavailable`，以及 `continuation.available: false`；这是明确的失败关闭，不自动开始新轮。原结果 `state` 仍指实际任务执行结果。交互 wire 省略所有帧 payload（仅 id/method/方向），流式文本与 agent stderr 省略；提交的选项回显在剩余结构化记录中脱敏。问题选项仅允许普通非秘密文本，ZCode 自己的历史不受此保护。

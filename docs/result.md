# 结果文档

`run` 和 `wait` 打印的文档，与 `result.json` 里保存的是同一个。这一页有完整的一份示例、任务开始前的错误文档、`show` 的文档和 `--record-wire` 的文件格式。字段表在 [README](../README.md) 的"结果文档"一节。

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

## 任务开始前的错误

用法错误、环境问题和找不到 run 都发生在任务开始之前。它们同样是 JSON，例如 `{ "state": "failed", "ok": false, "exitCode": 3, "error": { "kind": "environment", "message": "…" }, "hint": "…" }`。`error.kind` 的常见值有 `usage`、`environment`、`resume-failed`（`--session` 的 id 不存在）、`run-not-found`、`worker-lost`（后台进程异常退出）、`timeout` 和 `mcp-trust`（ZCode 没有接受授信变更）。

## `show` 的文档

`show <runId>` 输出的文档多一个 `transcript` 字段，它按顺序列出每条用户消息、助手回复和工具调用，含完整的输入输出。

## `--record-wire` 的文件格式

带 `--record-wire` 时，桥接把原始协议报文写到 `wire.ndjson`，供调试。文件一行一帧，形如 `{"t": …, "dir": "in" | "out", …报文本身}`，凭据应答里的密钥写成 `<redacted>`。第一行是 `dir` 为 `"note"` 的说明，不是帧。其余帧原样记录。

文件不含 `stream.chunk` 遥测帧。agent 每个流式分片发一条 `stream.chunk` 遥测通知，它们占条数的九成以上。2026-12-10 实测一次 2 小时 14 分的剧本运行，全量记录是 284 MiB，去掉这些帧之后是 41 MiB。


## 原轮交互的状态

新会话使用 `--interactive` 时，`status.pending[]` 来自持有原连接的 owner，含 `id, kind, sessionId, turnId, expiresAt` 和经过筛选的完整选项或审批输入。持久状态只记录活跃 id，不保存回复正文。当前轮退出、过期、停止、进程失联后不能再提交。`answer` 的 `staged` 表示合并前暂存，`submitted` 表示本机已接受完整决定，不表示 agent 消费。拒绝命令保持非零退出码。未答安全问题在结果中另有 `deferredQuestions[]`，`disposition: continuation_unavailable`，以及 `continuation.available: false`；这是明确的失败关闭，不自动开始新轮。原结果 `state` 仍指实际任务执行结果。交互 wire 省略所有帧 payload（仅 id/method/方向），流式文本与 agent stderr 省略；提交的选项回显在剩余结构化记录中脱敏。问题选项仅允许普通非秘密文本，ZCode 自己的历史不受此保护。

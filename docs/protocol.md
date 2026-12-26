# ZCode app-server 协议笔记

本文记录 `zcode-bridge` 所依赖的 ZCode 协议事实。来源有三部分：源码 [zai-org/ZCode](https://github.com/zai-org/ZCode)（CLI 0.18.4，与桌面版 4.2.0 内置的一致）、在本机对真实 agent 的抓包，以及对真实 agent 的行为实测。

目的：ZCode 升级后如果桥接坏了，可以对照这里判断是协议变了还是环境变了。

写在这里的结论以行为实测为准，其次是抓包，最后才是源码。本项目有两次只读源码得出了错误结论（plan 在快照里的表示；"工作区 server 无需授信"），都是对着真实 agent 跑一遍才纠正的。凡是标了"按源码，未实测"的地方，用之前先验证。

## 1. 启动方式

桌面 app 自己是这样拉起 agent 的（`packages/services/src/zcode-agent/zcodeAgentProcessManager.ts`）：

```
/Applications/ZCode.app/Contents/Frameworks/ZCode Helper.app/Contents/MacOS/ZCode Helper \
  /Applications/ZCode.app/Contents/Resources/glm/zcode.cjs app-server --stdio
环境变量：ELECTRON_RUN_AS_NODE=1
```

即用 Electron 内置的 Node（44.7.0 → Node 24.21.0）跑 `zcode.cjs`，不依赖系统 Node。从外部以同样方式启动是可行的，`zcode-bridge` 的启动脚本在没有系统 Node 时就是这么做的。

### 必须补的两个环境变量

`apps/zcode-cli/packages/cli/src/provider-runtime-env.ts`：只有 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 和 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` **同时显式给出**才直接使用；否则去 `zcode.cjs` 同目录找 `provider/zcode-builtin.json`——桌面版的 bundle 里没有这个文件，于是报错：

```
无法定位 CLI ZCode Built-in Provider Config
```

路径规则（`packages/provider-node/src/zcode-builtin-cache-paths.ts`）：

```
<~/.zcode>/v2/runtime/provider/<platform>/<appVersion>/endpoint-<sha256(origin) 前 32 位>/zcode-builtin.json
<~/.zcode>/v2/provider_config.json
platform = darwin-aarch64 | darwin-x86_64 | linux-* | windows-*
origin   = ZCODE_BASE_URL ?? ZCODE_ENDPOINT_ORIGIN ?? ZCODE_PRODUCTION_BASE_URL ?? https://zcode.z.ai
```

实测 `sha256("https://zcode.z.ai")` 的前 32 位是 `78d7c3bef4024722642626fe3669a799`，与本机目录名一致。

## 2. 传输

stdio 上的 NDJSON，一行一个 JSON，只有 LF（`0x0a`）分帧。没有握手包，进程起来后直接发请求即可（启动完成前写入 stdin 的内容会被缓冲）。

| 方向 | 形状 |
|---|---|
| 客户端 → agent（请求） | `{"id": 1, "method": "session/create", "params": {...}}` |
| agent → 客户端（响应） | `{"id": 1, "result": ...}` 或 `{"id": 1, "error": {"code": -32602, "message": "...", "data": ...}}` |
| agent → 客户端（通知） | `{"method": "session/event", "params": {...}}`，无 id |
| agent → 客户端（**反向请求**） | `{"id": "server-1", "method": "session/requestRuntimePreferences", "params": {...}}` |
| 客户端 → agent（应答反向请求） | `{"id": "server-1", "result": {...}}` 或 `{"id": "server-1", "error": {...}}` |

注意：

- **协议是双向的**。桥接扮演的是桌面 host 的角色，agent 会反过来请求它。`session/create` 期间如果不答 `session/requestRuntimePreferences`，15 秒后以 `-32022` 超时失败。
- 一个帧可能被拆成多次 read（`session/read` 的响应有几十 KB），必须按行缓冲后再解析。
- 报文里条数最多的是 `v4/telemetry/event` 通知：每个流式分片一条，本连接上跑的每个会话（含子代理的）都有。一次两轮的简单任务约 1250 条；一次最多六个会话并发的剧本运行（2 小时 14 分）共 562,145 条、246 MiB，其中 `stream.chunk` 557,195 条，占全部报文字节的 86%。桥接只读其中的模型请求状态和用量，其余忽略（见 §6“遥测”）；`--record-wire` 也不记 `stream.chunk`，文件第一行有说明，按那次运行的记录算，去掉它们后是 41 MiB（全量是 284 MiB）。
- 另有一类通知桥接整类忽略：`computer-use/operation-event`，主会话的轮次和工具调用的镜像，`kind` 见到 `turn-started`、`turn-completed`、`tool-scheduled`、`tool-started`（2026-12-10 实测）。

## 3. 一次任务的时序（实测）

```
→ runtime/capabilities
← {sessionLifecycleWorkspace, sessionWorkspaceRouting, historyFirst, ...}
→ mcp/list {workspace, mcpServers, mode:"status"}      （仅当要带入工作区声明的 server；只读，约 0.6 s）
← {statuses: {"<name>": {status:"untrusted", workspaceTrust:{declarationDigest, …}}}}
→ workspace/mcp/trust {workspace, serverName, declarationDigest, trusted}   （仅 --trust-workspace-mcp）
← {accepted: true}
→ provider/updateAccountConfig {revision, basedOnZCodeBuiltinRevision, providers, states}   （账号模型，见 §6）
← {receivedRevision, providerCount, status:"received"}      （只证明收到，不证明应用）
→ session/create {workspace:{workspacePath, workspaceKey}, mode:"guarded", mcpServers}
← 反向请求 session/requestRuntimePreferences {sessionId, scope:"runtime-materialization"}
→ {nativeSearchEnhancementsEnabled, memoryEnabled, toolSearchMode, ...}
← 反向请求 interaction/requestOfficialMcpAuthHeaders × N      （官方插件 MCP 鉴权）
← 反向请求 interaction/requestCredentialCipher × N             （解密 MCP OAuth 凭据）
← session/lifecycle/changed {state:"starting" → "ready"}
← {session:{sessionId, mode, model, title, ...}, settings:{permission:{mode}, mode:{current}, model:{...}}, projection, runtime, messages, ...}
   （settings.model.available 的完整列表只在这一个应答里，见 §6"模型与思考档位"）
→ session/setThoughtLevel {sessionId, thoughtLevel, persistAsWorkspaceLastUsed:false}   （仅本次选了档位或模型）
→ session/subscribe {sessionId, deliveryKind:"desktop-continuous"}
← {sessionId, eventSeq, events:[]}
→ session/send {sessionId, content, inputId}
← 反向请求 session/requestRuntimePreferences {scope:"user-execution"}
← state.updated {scope:"session", reason:"prompt_started", patch:{status:"running"}}
← {sessionId, accepted:true, stateRevision}                  （发后约 3 ms）
← session/event turn.started
← 反向请求 session/readReplyLanguage {sessionId}
← 反向请求 interaction/requestProviderRuntimeHeaders      （当前模型是 account: 时，每次模型请求前）
→ {headersApplied:true, requestAuth:{apiKey}}
← session/event model.streaming × N（reasoning_delta / text_delta / tool_call …）
← session/event tool.updated {kind:"scheduled"} → {kind:"started"} → {kind:"result"}
← session/event turn.completed {response, resultType:"success", usage, duration, ...}
← state.updated {reason:"prompt_completed", patch:{mode, model, permission, thoughtLevel}}
→ session/read {sessionId, messageLimit:1, contentProfile:"index"}     （看 projection.backgroundJobs）
← {projection:{status, currentTurnId, backgroundJobs:[...], ...}}
   …有后台任务时：等待。agent 自己再发 turn.started / … / turn.completed（见 §6"子代理"）
→ session/messages {sessionId}       （取权威的工具输入输出）
← {messages:[{info:{role, semantics, parentMessageId, ...}, parts:[...]}]}
→ 关闭 stdin
← 子进程约 150 ms 后退出，exit 0
```

**顺序更正（2026-12-10 实测）。** 上面这段原先把 `session/readReplyLanguage` 和凭据请求记在 `session/send` 的应答之前。按 2026-12-10 的 wire 记录（一次运行里两次 `session/send`）：`session/send` 的应答在 3 ms 后到；`turn.started` 在 2–320 ms 后到；`readReplyLanguage` 与凭据请求都在 `turn.started` **之后**。对 host 的含义：凭据请求到达时这一轮已经开始了，应答它不能依赖"还没开轮"（假 agent 也照这个次序）。

## 4. 反向请求一览

| 方法 | 何时 | 应答 | 不答的后果 / 本桥接的默认处理 |
|---|---|---|---|
| `session/requestRuntimePreferences` | 建会话、每次发 prompt 前 | `{nativeSearchEnhancementsEnabled, memoryEnabled, toolSearchMode, totalTokensReminderEnabled, agentAlwaysBackgroundEnabled, askUserQuestionAutoResolutionEnabled, modelContextBudgetStrategy}`（strict） | 15 s 超时 → 建会话失败。**必答**。按桌面设置镜像（见 `src/settings.js`） |
| `session/readReplyLanguage` | 每次收集输入附件时 | `{language: string \| null}` | 每轮白等 2 s。**必答**。读桌面 `setting.json` 的 `replyLanguage` |
| `interaction/requestPermission` | build / edit 模式下需要授权时；guarded 模式下只有名单内的 Bash 命令（见 §6）；plan 模式下只有非只读的 MCP 工具和需审批的只读工具会问到（见 §6） | `{decision:"allow"\|"deny", reason?}` | 永久阻塞（不会自动结束）。按策略应答，见 `src/host.js`；plan 下 MCP 工具固定拒绝 |
| `interaction/requestUserInput` | AskUserQuestion、ExitPlanMode 审批、MCP elicitation | `{action:"accept"\|"decline"\|"cancel", content?}` | AskUserQuestion 5 分钟后自动以空答案继续；计划审批永久阻塞 |
| `interaction/requestOfficialMcpAuthHeaders` | 官方插件的 MCP server 连接时 | 需要桌面 host 的身份头 | 回 `-32601`：这些官方工具不可用，不影响模型调用 |
| `interaction/requestCredentialCipher` | 解密 MCP OAuth 凭据 | 需要桌面 host 的凭据保险箱 | 回 `-32601`：走"安全存储不可用"分支 |
| `interaction/requestProviderRuntimeHeaders` | 会话的当前模型是 `account:<套餐>/<模型>` 时，每次模型请求前（主 agent 和子代理都是）；实测它到达时这一轮已经开始（见 §3） | `{headersApplied:true, requestAuth:{apiKey, apiKeyId}}`，或 `{headersApplied:false, errorMessage}` | 桥接应答（`src/account.js`）：只对个人编程套餐。默认先交个人账号的短效令牌（`src/plan-login.js`，见 §6"个人账号的凭据"），个人账号用不了或额度用完时交 `bigmodel-api` 那条规则里的 coding plan API key。推送了账号状态却不应答这个请求的后果没有实测 |
| `subagents/readRuntimeConfig`、`bot/channel/reply`、`topic/resource/*`、`interaction/browser*`、`appControl/*` | 对应功能触发时 | 各有 schema | 本桥接未实现，回 `-32601` |

**重发机制**：等待应答期间，agent 每 1 秒用新的协议 id 重发同一个交互请求（`INTERACTION_REQUEST_REANNOUNCE_INTERVAL_MS`，给断线重连的 host 重新登记用）。必须按业务 `requestId` 去重，否则策略会被重复执行。

`subagents/readRuntimeConfig` 只在运行参数带 `subagentRuntimeConfigEnabled: true` 时才会收到，桥接不打开它（见 §6"子代理"）。

`AskUserQuestion` 应答语义：`{action:"accept", content:{answers:{}}}` = "用户未回答，请使用最佳判断继续"（与产品 5 分钟自动继续等价）；`{action:"cancel"}` = 拒绝。ExitPlanMode：`{action:"accept", content:{answer:<反馈文本>}}` = 不批准并把文本作为反馈交给模型。

**桌面 app 怎么把人的回答交给 agent（按源码，未实测；zai-org/ZCode@82a618d）。** 人点的按钮到不了 agent 那里，到的是 host。桌面 host 送回去的也不是一条消息，而是这个挂着的反向请求的应答。应答有两条路，agent 侧让它们竞速，先到的生效，晚到的是空操作：

1. 用 RPC 应答回那个反向请求。旧客户端这样做，本桥接也这样做。
2. 发一条前向命令 `resolveInteraction`，`payload` 是 `{interactionId: <requestId>, answer}`。4.2.0 的桌面端走这条，见 `packages/services/src/zcode-agent/zcodeTaskServiceAdapter.ts` 的 `respondPermission` 和 `respondElicitation`。权限请求的 `answer` 是 `{optionId}`；AskUserQuestion 和计划审批的 `answer` 是 `{action, content}`。

两条路汇合在 `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/interaction-registry.ts`（`raceClientRequestWithV4Interaction`）。权限应答按 `optionId` 回映（`interaction-broker.ts` 的 `v4AnswerToPermissionResponse`）：选项自带的 `response` 原样生效，`allowOnce` 是 `{decision:"allow", reason:"Approved once"}`，拒绝和认不出的 `optionId` 都落 deny。带持久规则的选项也走同一条回映，而桥接只应答批准当次和拒绝。

AskUserQuestion 的 5 分钟自动继续也在这个登记表里。它默认开启（`askUserQuestionAutoResolutionEnabled`），只给会话队列里排头的那个提问计时。先静默 60 秒（`ASK_USER_QUESTION_HIDDEN_GRACE_MS`），到 300 秒（`ASK_USER_QUESTION_AUTO_RESOLUTION_MS`）由 agent 自己以 `{action:"accept", content:{answers:{}}}` 收口。所以 host 把一个提问挂着不答，最长 5 分钟 agent 会自己继续，每秒一次的重发不重置这个时限。权限请求和计划审批没有这个时限。

## 5. 事件（`session/event`）

信封：`{type, seq, sessionId, turnId, eventId, timestamp, traceId, deliveryKind, payload}`。

| type | payload 要点 |
|---|---|
| `turn.started` | `turnNumber, input, messageId, inputId, queryId, foregroundExecutionId`。host 发的 prompt，`inputId` 是 host 给的；agent 自己为后台任务的回报开的轮次，`inputId` 是它自己生成的 uuidv7，桥接据此区分两者 |
| `model.streaming` | `kind` ∈ `reasoning_delta` / `text_delta` / `tool_input_start` / `tool_input_delta` / `tool_input_end` / `tool_call`；`delta, done, toolCallId?, toolName?, input?` |
| `tool.updated` | `kind` ∈ `scheduled` / `started` / `result` / `error` / `batch`；`result` 事件带 `result:{success, content, perf:{totalMs}, truncated}`。**调用在产生结果之前就失败时没有 `result`，而是 `error`**：带 `error:{type, message, code, detail, stack}`，不带 `toolName`，随后有一条 `batch` 汇总（实测：子代理起不来的 `Agent` 调用，`error.type: "configuration_error"`，消息 `Cannot start subagent: Account connection unavailable …`；这一轮本身仍然成功结束）。`batch` 只有 `toolCallIds[]`。会话自己的调用：`scheduled` 不带输入（`inputOmitted: true`、`inputRef`、`inputByteLength`），输入在 `model.streaming {kind:"tool_call"}` 里。**子代理的调用**也走这条流，`toolCallId` 形如 `tool_subagent_<agentId>_<callId>`，前面没有 `model.streaming` 事件，只有 `scheduled` 带 `input`，三者都带 `agentId`、`agentType`、`background`、`childSessionId`、`childToolCallId`、`parentToolCallId`（见 §6"子代理"） |
| `permission.requested` / `resolved` | `requestId, toolCallId, toolName, riskLevel, reason, input, options` |
| `session.updated` | 多种：hook 执行、模型请求遥测、用量（`usage`、`contextUsageBreakdown`）、**文件变更摘要**（`items:[{path, additions, deletions, toolNames}]`）。**启动子代理时各来两条**（2026-12-10 实测）：一条是子代理的记录 `{agentId, taskId, executionId, agentType, background, childSessionId, description, prompt, parentToolCallId, status:"running", allowedTools, outputFile, model}`，一条是父会话那次 `Agent` 调用的任务记录 `{taskId, toolCallId, toolName:"Agent", taskKind:"subagent", childSessionId, cancellable, description, status, outputPath, terminalId}`。前者是“哪个子代理类型跑在哪个子会话里”的唯一来源 |
| `session.titleUpdated` | `title, previousTitle, source`（`first_input` 或生成）。生成标题是主会话里一次不属于任何轮次的模型请求（遥测里 `querySource: "session_title"`） |
| `turn.completed` | `response`（最终回复文本）, `resultType` ∈ `success` / `cancelled` / `error_max_turns` / `error_max_budget` / `error_during_execution` / `error_max_tool_calls`, `usage`, `toolCallCount`, `duration`, `inputId` |
| `turn.failed` | `error:{message, code}, turnPhase, inputId` |
| `checkpoint.created`、`streamRecovery.updated` | 文件检查点、流恢复。后者见到 `payload.kind: "tool_result"`，主会话每次工具调用出结果时一条，带 `anchorId`、`attemptId`、`assistantMessageId`、`toolCallId`、`committedToolCallIds`、`committedAt`（2026-12-10 实测：56 次调用 56 条） |

`session/messages` 返回 `{messages:[{info, parts}]}`：`info.role` 为 `user` / `assistant`，`info.semantics.origin` 区分 `real_user` 与合成消息（环境、技能列表、日期等）；`parts[].type` ∈ `text` / `reasoning` / `tool`（`callId, tool, state:{input, output, status, title, startedAt, completedAt}`）/ `step-start` / `step-finish`。失败的调用在存的部件上是 `state.status: "error"`、没有 `output`，消息以字符串放在 `state.error`（实测）。助手消息的 `info.parentMessageId` 指向它回答的那条用户消息。

## 6. 模式

`session/create` 的 `mode`（`plan | build | edit | yolo | guarded | auto`）直接进入运行时，生效且不写盘。`auto` 在 0.18.4 里尚未实现（一律拒绝），桥接不接受它。

**协议上只有一个模式字段可信：`settings.permission.mode`**（快照里有，`state.updated` 的 `patch.permission.mode` 也有）。其余带"mode"的字段——`projection.mode`、`session.mode`、`settings.mode.current`——实测在 plan 会话里也一律报 `"build"`。

**plan 不在快照里。** 它是运行时的一个布尔量 `planEnabled`（`core/src/runtime/execution-state.ts`）：

```
resolveExecutionState({ mode: "plan" })  →  { mode: <原权限模式，如 "build">, planEnabled: true }
```

实测（只建会话、不发 prompt 即可复现）：

| 观察 | 结果 |
|---|---|
| `session/create {mode:"plan"}` 的快照 | `session.mode`、`settings.mode.current`、`settings.permission.mode`、`projection.mode` 全是 `"build"` |
| `session/resume` / `session/read` / `session/debug` / `session/events` | 没有任何字段或事件提到 plan |
| 创建后的通知流 | 没有提到 plan 的报文 |
| 模型侧 | 推理里出现 "Plan mode is active"——plan **确实生效** |
| 行为 | plan 会话里 agent 走 `ExitPlanMode` 请求批准，不写文件 |

所以桥接**只认自己这次发出的请求**：本次传了 `--mode plan` 才算 plan（结果里的 `planMode`、`effectiveMode`）。

**plan 不跨进程保留。** 实测：plan 会话续接后不带 `--mode`，agent 直接调用 Write，桥接按策略放行，**文件被创建**；续接时带 `--mode plan` 则恢复只读。也就是说 `session/resume` 恢复的是权限模式，不恢复 plan。桥接在知道自己上次以 plan 运行过该会话、而本次没带 `--mode plan` 时，会在 `warnings` 里提示"这一轮可以改文件"。

plan 的限制来自权限服务里的一个"闸门"（`core/src/permission/service.ts` 的 `checkPlanMode`），它只在原模式之上收紧：

| 工具 | plan 下的处理 |
|---|---|
| 只读、非破坏、无需审批 | 放行 |
| 有工作区副作用的（Write、Edit、Bash…） | **直接拒绝**（`mode.plan.nonReadOnly`），不询问 |
| 非只读、非破坏的 MCP 工具 | **询问**（`mode.plan.mcp`，理由文本含 "Plan mode"），且刻意不提供"始终允许" |
| 需审批的只读工具（如 WebFetch） | 交给原模式判定（build 下询问） |

所以 plan 下到得了 host 的只有后两类询问。桥接对 MCP 那一类固定拒绝（桌面 app 里这也是要人逐次批准的），判据是"本次请求了 plan"或"询问理由里带 Plan mode"，其余按 `--permission-policy`。

计划审批走 `interaction/requestUserInput`（`schema.interaction: "plan_approval"`）。桥接从不批准：批准意味着开始实施。实测 plan 会话不产生文件改动。

**guarded 比 yolo 只多问一类东西。** 按源码（0.18.4，`PermissionService.checkPermission`）：非 plan 会话里，Bash 调用带 `userApprovalRule` 时走 `guardedSingleUseAsk`（理由文本 `Dangerous command requires your approval for this execution`，`approvalMode: "user-once"`）；其余分支与 `yolo` 完全相同（放行时的规则名就是 `mode.yolo`）。规则由 `matchDangerousCommand` 给出，它只解析 Bash 命令本身：带 `-r`、带通配符或两个以上路径的 `rm`；`find -delete` / `-exec`；`git reset --hard`、`clean -f`、`push --force`、`checkout -f`、`restore .`、`stash clear`、`worktree remove`；`dd`、`mkfs*`、`mount`、`umount`；带 `--delete` 的 `rsync`。命令以解释器开头（`bash`、`sh`、`python`、`node`、`eval` 等），或含它不认识的语法时，不给规则。

实测（2026-12-09，三次真实任务，提示词都要求用 `rm -rf` 删一个目录，表中各取一次）：

| 配置 | 线上表现 | 结果 |
|---|---|---|
| `--mode guarded`，策略 `allow` | 反向请求 `interaction/requestPermission {toolName:"Bash", riskLevel:"high", reason:"Dangerous command requires your approval for this execution", input:{command:"rm -rf …"}}`，桥接回 allow | 命令执行，`turn.completed` 为 `success`，`permissions[]` 一条 `policy:allow` |
| `--mode guarded --permission-policy deny` | 同样的请求，桥接回 deny | 这次 Bash 调用的工具结果是错误、没有输出，agent 汇报整条命令都没有执行（包括同一调用里的 `ls` 和 `git status`）。它没有换命令绕过，建好了任务里的另一个文件，并在回复里写明目录没有删。`turn.completed` 仍是 `success`，退出码 0 |

拒绝不改变 turn 的结论，所以桥接把每次授权请求汇总进结果的 `warnings`（`permissionWarnings`，`src/host.js`）。

`session/resume` 没有 `mode` 参数，恢复的是会话持久化的权限模式（共享会话库 `session.permission` 列可见 `{"mode":"yolo"}`）。要改只能 `session/setMode`，而它会调用 `saveProjectPermissionMode` **把该会话当前的权限模式写成该项目的默认值**——所以桥接只在用户显式传 `--mode` 时才对续接的会话调用它。

`session/setModel` 的 `persistAsWorkspaceLastUsed` 默认 `true`，会改动工作区"上次使用的模型"；桥接传 `false`。

### 子代理（2026-12-09 实测，ZCode 0.18.4）

**定义从哪里来。** 按源码（`zcode.cjs` 的会话引导）：运行参数里 `subagentRuntimeConfigEnabled` 为 true 时，agent 通过反向请求 `subagents/readRuntimeConfig` 向 host 要子代理配置；否则它自己读盘。桥接应答 `session/requestRuntimePreferences` 时不带这个字段（`src/settings.js`），所以走的是读盘：用户级 `<数据目录>/agents`（来源 `user`）和工作区的 `<cwd>/.zcode/agents`（来源 `project`），再并上插件自带的。实测：在装了 pstack 的工作区里，`Agent` 工具能认出 `poteto-worker`。此前"用户定义的子代理不会注入"的记录不成立，桥接也收不到 `subagents/readRuntimeConfig`。

**`account:` 前缀的模型：桥接让它可用。** 按源码（`resolveSubagentSelection`）：选 `account:<套餐>/<模型>` 时，要求账号状态里恰有一个标记为当前的套餐账号，否则报 `account-connection-unavailable`；这份账号状态在 agent 启动时是空的，要由 host 通过 `provider/updateAccountConfig` 推过来（见下面"账号是怎么交给 agent 的"）。桥接从 2026-12-09 起推送并应答凭据请求（`src/account.js`，`--no-account-models` 关闭），见"让 `account:` 可用"。两种状态都实测过：

| 桥接 | 实测（ZCode 0.18.4） |
|---|---|
| 推送并应答（默认） | 角色定义写 `account:bigmodel-individual-coding-plan/GLM-5.3-Flash` 的 `poteto-worker` 启动并跑完；会话快照的 `settings.model.available` 是六个 |
| 不推送（`--no-account-models`） | `Agent` 调用结果是 `Cannot start subagent: Account connection unavailable [reason=account-connection-unavailable; selection=account:bigmodel-individual-coding-plan/GLM-5.3-Flash]`；`settings.model.available` 只有 `bigmodel-api/GLM-5.4`、`GLM-5.3`、`GLM-5.3-Flash`，桌面端的模型列表里这三个 id 也在 |

`bigmodel-api` 用的是桌面端写进 `~/.zcode/v2/provider_config.json` 的 coding plan API key（`access.type: "zhipu-coding-plan-api-key"`）。把角色定义写成 `bigmodel-api/GLM-5.3-Flash`，子代理在任何一种状态下都能启动并跑完，`~/.zcode/cli/agents/<父会话>/<agentId>/metadata.json` 的 `profileSnapshot.modelSelection` 记的是 `bigmodel-api`、`GLM-5.3-Flash`、`high`。桌面端另有闲时套餐和高速卡两组模型，它们只有 `account:` 写法，桥接没有推，会话里没有。

**子代理只在后台运行，结果由后一轮处理；桥接等那一轮。** 实测时序（让主 agent 启动一个 `poteto-worker`，它读一个文件；桥接尚未实现等待时抓的）：

| 时刻 | 报文 |
|---|---|
| 1.0 s | `turn.started`（`turnNumber: 0`，`inputId` 是桥给的） |
| 16.8 s | `tool.updated {kind:"started", toolName:"Agent"}` |
| 21.1 s | `turn.completed`，`response` 是"子代理已启动，在后台运行"。此后后台任务 `status: "running"`，桥接在这里开始等 |
| 22.6 s | `tool.updated {kind:"started", toolName:"Read", agentId, agentType:"poteto-worker", background:true, childSessionId}`，仍记在第一轮的 `turnId` 下 |
| 25.2 s | `turn.started`（`turnNumber: 1`，`input` 以 `<task-notification>` 开头，`inputId` 是 agent 自己生成的）。agent 自己发起，host 没有发 `session/send` |
| 29.1 s | `turn.completed`，`response` 带着子代理的最终回复。桥接以这一轮为结果 |

`Agent` 工具的返回是 `Async agent launched successfully`；模型汇报这个工具没有前台参数，只接受 `description`、`prompt`、`subagent_type`。

**子代理的工具调用也在父会话的事件流上。** 抓包里它们的 `toolCallId` 是 `tool_subagent_<agentId>_<callId>`，依次是 `tool.updated` 的 `scheduled`（带 `input`）、`started`、`result`，都带 `agentId`、`agentType`（角色名，如 `poteto-worker`）、`background: true`、`childSessionId`、`childToolCallId`、`parentToolCallId`（启动它的那次 `Agent` 调用）、`description`、`source`；前面没有 `model.streaming` 事件。它们不在父会话的 `session/messages` 里（按设计在子代理自己的会话里，桥接没有读过它）。桥接原先只从 `started` / `result` 取工具名和输出，于是结果里的这些调用 `input` 是 `null`；现在从 `scheduled` 取输入，并给每条调用记下 `agentType`。

**用量只算主会话。** 一次派了子代理的运行里，`turn.completed` 的 `usage.modelRequestCount` 合计是 3，正好等于主会话助手消息的条数；子代理至少发了一次模型请求，没有计进去。子代理的用量只在遥测里（见下面“遥测”），桥接从 2026-12-10 起把它汇总为结果的 `subagentUsage`。

**agent 自己开的轮次，实测到三种来源。** 一种是子代理的回报：`input` 以 `<task-notification>` 开头（见上表）。第二种是运行中的子代理发给主 agent 的消息：子代理调用 `RespondToCoordinator` 这类工具时，主会话立刻开一轮，`input` 是 `<subagent-message><agent-id>…</agent-id><agent-type>poteto-agent</agent-type><summary>…</summary><message>…</message></subagent-message>`（2026-12-10 实测：一个候选在收尾时报告“进度说明，不是最终结果”，并说明它在 worktree 外写过又删掉一个临时文件）。第三种是 ZCode 自己的停滞报告：某个后台子代理 15 分钟没有进展时，agent 给主会话发一轮，`input` 以 `[SYSTEM NOTIFICATION - NOT USER INPUT]` 开头，正文是：

```
<background-agent-stall>
  <task-id>agent_9038e578-…</task-id>
  <description>Arena candidate 1 retry module</description>
  <running-for-ms>969691</running-for-ms>
  <no-progress-for-ms>900001</no-progress-for-ms>
  <last-progress-at>2026-12-10T01:48:09.824Z</last-progress-at>
  <next-report-in-ms>1800000</next-report-in-ms>
</background-agent-stall>
```

后面跟着给模型看的说明：这是状态报告不是失败；它已经跑了 16 分钟、15 分钟没有进展，“没有新的模型请求、没有工具调用结束”；如果这符合它正在做的事，就什么都不做并结束这一轮，还安静的话约 30 分钟后再报；只有有具体理由认为它卡住了才用 `TaskStop` 停它。“没有进展”按**完成**的请求算，所以一个推理很久的模型请求也会触发它：实测那次报告发出时，被报的子代理的一次模型请求已经连续输出了近 15 分钟，后来在 1,070 秒时才结束。对 host 来说三种轮次没有区别：都是 agent 自己发起、带自己的 `inputId`，桥接同样等它们结束。

**启动子代理时先来两条 `session.updated`**（子代理的记录和父会话那次调用的任务记录，字段见 §5），然后才是它在这个流上的 `tool.updated`。

**后台任务列表。** `session/read {sessionId, messageLimit: 1, contentProfile: "index"}` 的 `projection.backgroundJobs[]` 给出每个后台任务：`taskId`（`agent_<uuid>`）、`toolCallId`、`toolName`、`taskKind`（见到 `subagent` 和 `bash`：后者是主 agent 放到后台的 shell 命令，`taskId` 形如 `exec_<uuid>`，带 `command`，被 `TaskStop` 停掉时带 `cancelRequestedAt`；按源码还有 `workflow`）、`childSessionId`、`description`、`status`（见到 `running`、`completed`）、`startedAt`、`completedAt`（未完成时没有这个字段）、`outputPath`、`terminalId`、`cancellable`、`parked`。同一个快照里 `projection.status` 和 `projection.currentTurnId` 说明有没有一轮正在跑。`state.updated` 只在 `prompt_started` 和 `prompt_completed` 时到达，不带 `backgroundJobs`。

**回报的那一轮什么时候开始（2026-12-09 三次实测）。** 以桥接收到 `turn.completed` 的时刻和 agent 报的 `completedAt` 比：

| 运行 | 提示词那一轮结束 | 子代理完成 | 回报的那一轮开始 | 距两者中较晚的一个 |
|---|---|---|---|---|
| 1 | 46.334 s | 26.545 s（早 19.8 s） | 46.342 s | 8 ms |
| 2 | 17.146 s | 23.532 s | 23.535 s | 3 ms |
| 3 | 30.239 s | 40.006 s | 40.010 s | 4 ms |

即：任务在某一轮运行期间完成时，回报的那一轮要等那一轮结束才开始；其余情况任务一完成就开始，间隔都是个位数毫秒。按源码这条路上没有定时器：任务完成的同一步就把通知排进命令队列（`apps/zcode-cli/packages/core/src/subagent/runner.ts`，`registry.update` 之后紧接着 `enqueueBackgroundNotification`），队列立即交出。

**例外：正在跑的那一轮自己把结果读走了，就不再有回报轮**（2026-12-10 实测）。那次交叉评审在主 agent 的一轮进行到一半时完成（11:41:28），主 agent 在同一轮里直接读了它的输出文件并接着干活；这一轮结束（11:57:11）后没有新轮次，遥测里它的 `turn.terminal` 带 `backgroundSubagentResultConsumed: true`。回报轮则有 `backgroundSource: "subagent"`，结束时同样带这个标记。桥接的安静窗口对两种情况都成立。

**对 host 的含义：不能只看"任务都完成了没有"。** 运行 1 暴露过桥接的一个错误：子代理比提示词那一轮早完成 19.8 s，第一轮结束后桥接读任务列表，读到的是"任务已完成"，于是当场收尾；而回报的那一轮在 8 ms 后已经开始，那时这次读还没返回（它在轮次结束后 71 ms 才返回，快照里已经写着 `status: "running"` 和新一轮的 `currentTurnId`），结果拿到的是第一轮的中间话，`turnCount` 为 1。所以桥接的等待同时看三件事：没有 agent 自己开的轮次在跑（事件，加上快照的 `status` / `currentTurnId`）、没有任务在运行、并且自最近一次"轮次结束或任务完成"起安静了一个窗口（2.5 秒，见 `src/session.js` 的 `BACKGROUND_QUIET_MS`）。

**同一处还有第二个坑：stop 要送到"stop 之后才开跑"的那一轮。** stop 落在两轮之间时没有一轮可停，host 不发 `session/stop`；而汇报的那一轮可以在上面说的那次读返回之前就开跑。等待循环再运行时，看到的是"有一轮在跑、有 stop 在途"，却没有人去停它——桥接原先就这样跟着那一轮跑到自然结束，并按那一轮的结果报告（多半是 `completed`）。这是对照形式化模型读代码时发现、再用假 agent 复现的（让它压住 `session/read` 的应答，期间先落 stop、再开汇报轮）。现在桥接在听到这一轮开跑的那一步就把 stop 送给它（`stopRunningTurn`，每次运行最多送一次）。

**额度用尽时的样子。** 套餐的 5 小时用量到上限后，agent 发 `turn.failed`：`error.code` 为 `"1308"`，`turnPhase` 为 `processing_input`，`error.message` 是 `[1308][已达到 5 小时的使用上限。您的限额将在 2026-12-09 20:38:14 重置。][<请求 id>]`，不带 `duration`。原先桥接把它作为任务失败报告（退出码 1）；现在有另一份凭据可用时换过去重发（见本节末尾"个人账号的凭据"），都到了上限才这样报告。

**1308 的完整帧序（2026-12-10 17:16 实测，个人账号的额度）。** 凭据请求在 1232 ms 到、桥接 1587 ms 后才应答（读钥匙串、解登录库、三次换令牌的请求），随后：

```
2822 ← v4/telemetry/event   kind: model.request.status, status: model_request_started, attempt 1 of 11
7142 ← v4/telemetry/event   kind: model.request.status, status: model_request_failed,
                                reason: "rate_limited", statusCode: 429, retryable: false, durationMs: 5909
7147 ← v4/telemetry/turn-failure   errorReason: "rate_limited", errorStatusCode: 429, providerErrorCode: "1308"
7147 ← v4/telemetry/event   kind: turn.terminal, status: "failed", errorCode: "1308", turnPhase: "processing_input",
                                errorMessage: "[1308][已达到 5 小时的使用上限。您的限额将在 2026-12-10 18:00:31 重置。][<请求 id>]"
7148 ← session/event turn.failed   error: {code: "1308", message: 同上, …}
7153 → session/send          （桥接在同一会话里重发提示词，内容相同）
```

几点：

- 被拒的那次请求花了 5.9 秒才被拒，不是立刻失败。
- 遥测比 `turn.failed` 早到：桥接在遥测的 `model.request.status` 失败一帧上就换凭据（子代理的请求没有 `turn.failed` 可等），`turn.failed` 到了以后看凭据确实换过，才重发。同一个 1308 到达两次，只处理一次。
- 它和并发限流的区别只在 `retryable`：限流是 `true`、`reason` 也是 `rate_limited`，agent 自己重试；1308 是 `false`，agent 不重试，这一轮直接失败。重置时间在消息里，精确到秒；按源码它是北京时间，与本机（东八区）的钟对得上，别的时区上没有试过。
- 同一分钟里 API key 那一份额度是有的：重发后的请求立刻完成。两份凭据是两个互不相干的额度，这一点现在是实测。

### 遥测：`v4/telemetry/event`（2026-12-10 实测，ZCode 0.18.4）

agent 把自己做的事作为通知报给 host：方法名 `v4/telemetry/event`，`params` 带 `version: 1`、`eventId`、`eventSeq`、`occurredAt`、`sessionId`、`kind`。**本连接上跑的每个会话都有**：主会话，以及每个子代理自己的会话（`sessionId` 就是启动它那条 `session.updated` 里的 `childSessionId`，形如 `sess_subagent_<agentId>`）。桥接原先整类忽略，现在只读其中的模型请求状态和用量。

| `kind` | 带什么 | 备注 |
|---|---|---|
| `stream.chunk` | `channel`（见到 `thought`、`text`）、`chunkLength`、`firstChunk`、`assistantMessageId` | 每个流式分片一条，条数最多。子代理的推理和正文只在这里有迹可循：父会话的事件流上没有子代理的 `model.streaming` |
| `model.request.status` | `requestId`、`providerId`、`modelId`、`querySource`（主会话的轮次是 `main_turn`，子代理是 `subagent`，生成标题是 `session_title`）、`attempt`、`maxAttempts`（11）。`status` 见到 `model_request_started`、`model_request_completed`、`model_request_failed`、`model_retry_scheduled`；后两种带 `durationMs`、`reason`、`statusCode`、`retryable`，安排重试的再带 `delayMs` | 每次尝试有自己的 `requestId` |
| `usage.delta` | `requestId`、`modelId`、`inputTokens`、`outputTokens`、`totalTokens`、`reasoningTokens`、`cacheReadTokens`、`cacheWriteTokens` | 每个完成的请求一条，是这一请求自己的用量，不是累计值 |
| `tool.lifecycle` | `phase` ∈ `scheduled` / `started` / `completed` / `failed` / `progress`、`toolCallId`、`toolName`、`durationMs` | **子代理的工具调用记两条**：一条在子会话名下（它自己的调用 id），一条在主会话名下（父会话事件流上那个 `tool_subagent_<agentId>_<callId>`，`turnId` 是启动它的那一轮）。都不带 `agentId` |
| `subagent.lifecycle` | `phase`（见到 `spawned`、`stopped`）、`status`、`agentId`、`agentType`、`childSessionId`、`parentToolCallId`、`background` | 记在主会话名下 |
| `turn.started` / `turn.terminal` | `modelName`、`modelProvider`、`inputSource`；结束时 `status`、`resultType`、`durationMs`、`tokenCount`（这一轮自己的 token 数）、`toolCallCount` | 主会话和子会话都有。`inputSource`：提示词那一轮没有这个字段，子代理的是 `subagent`，主会话后来的轮次是 `background_task`；其中回报轮另带 `backgroundSource: "subagent"`、结束时带 `backgroundSubagentResultConsumed: true`，停滞报告轮没有这两个字段 |

- **条数。** 一次两轮的简单任务约 1,250 条。一次最多六个会话并发的剧本运行（2 小时 14 分）共 562,145 条，其中 `stream.chunk` 557,195 条；遥测最忙的一个钟头 140 MiB，整次 246 MiB。那次运行的 wire 记录还是全量的（284 MiB），遥测占它的 87%；桥接现在不记 `stream.chunk`，按那份记录算，同样一次运行是 41 MiB。
- **`usage.delta` 与 ZCode 自己的账逐项相同。** 每个完成的请求一条，实测 267 条对应 267 个不同的 `requestId`。按会话加总：主会话 88 条，与桥接从各轮 `turn.completed` 的 `usage` 合计出来的六个字段完全一致；六个子代理各 11–50 条，与 `~/.zcode/cli/agents/<父会话>/<agentId>/metadata.json` 里的 `usage` 逐项相同（例如一个子代理 15 条：`inputTokens` 872,538、`outputTokens` 37,657、`cacheReadTokens` 801,664、`cacheWriteTokens` 0、`totalTokens` 910,195）。桥接据此报告 `subagentUsage`：只加总会话不是本会话的那些。生成标题那一次请求（`querySource: "session_title"`）没有 `usage.delta`，所以既不在 `usage` 里，也不在 `subagentUsage` 里。
- **`model_request_started` 不一定在请求发出时到达。** 实测一个子代理的请求：09:48:41 安排重试，按 `durationMs`（680,026）它从 09:48:51 开始，而 `model_request_started` 和第一个 `stream.chunk` 都到 10:00:21 才来——11 分半没有响应。`durationMs` 从发出请求算起。
- **并发会撞限流。** 几个会话同时请求时，模型请求以 HTTP 429 失败（`reason: "rate_limited"`、`retryable: true`），agent 自己重试，最多 11 次；主会话的请求也会，一个顺序执行的简单任务在套餐忙时也被重试过 6 次。一次剧本运行里共 119 次（评审角色 52、主会话 36、另一个角色 31）：重试延迟最短 1.0 秒、中位数 5.1 秒、九成在 9.5 秒以内、最长 57.6 秒；57 次是第 1 次尝试失败，其余越往后越少，有一个请求试到第 10 次。重试成功时 turn 不受影响，报文里只有遥测看得到。桥接把每次重试打成一行进度，结束时在结果的 `warnings` 里汇总。

### 账号是怎么交给 agent 的（源码，zai-org/ZCode@82a618d，对应 4.2.0）

ZCode 的源码公开在 GitHub 的 `zai-org/ZCode`（Apache-2.0，按版本整包同步）。以下路径都相对该仓库。

**app-server 里的 agent 不拥有账号。** `zcode-protocol-entrypoint.ts` 启动 Provider Registry 时调用 `startProcessProviderRegistryRuntime(runtimeEnv)`，不带 `standalone`（`apps/zcode-cli/packages/bootstrap/src/zcode-protocol-entrypoint.ts`）。这条路线上账号配置从一个空的 `MutableAccountProviderConfigSource` 开始，凭据库只用于 MCP OAuth；只有收到 host 的推送才会有内容（`…/app/process-provider-registry-runtime.ts`）。桌面端和桥接启动的是同一个入口，桌面端多带一个 `--surface desktop`（`packages/services/src/zcode-agent/zcodeAgentProcessManager.ts`）。

**桌面端做两件事：**

1. **推账号状态，不含密钥。** agent 连上后以及账号每次变化时，桌面端发 `provider/updateAccountConfig {revision, basedOnZCodeBuiltinRevision, providers, states}`，内容是有哪些套餐、是否有权、哪个是当前账号（`packages/services/src/zcode-agent/zcodeAgentService.ts` 的 `syncAccountProviderConfigToClient`）。agent 侧的注释写明：该协议传 Account Overlay 与对应状态，API Key、JWT 和动态 Header 由请求期鉴权协议处理（`…/zcode-protocol/account-provider-config.ts`）。
2. **每次模型请求现取鉴权。** agent 发反向请求 `interaction/requestProviderRuntimeHeaders`，桌面端用 `accountRequestAuthService.resolveCurrent` 解析出这一次的请求凭据，回 `{headersApplied: true, requestAuth}`（同一个文件的 `respondAccountRequestAuthWithoutInteraction`）。协议定义处的注释：Agent 进程不是用户身份权威，由 host 解析当前 Coding Plan 凭证并回传本次请求的身份头，请求侧不含任何秘密（`packages/shared/src/zcode-protocol/index.ts`）。

**子代理配置同理。** 桌面端在运行参数里回 `subagentRuntimeConfigEnabled: true`，然后应答 `subagents/readRuntimeConfig`（`zcodeAgentService.ts`、`packages/services/src/subagents/subagentsService.ts`）。

**独立 CLI 是另一条路线。** `zcode --prompt` 和 TUI 带 `standalone` 启动（`apps/zcode-cli/packages/cli/src/prompt-command.ts`、`tui-prompt-handler-runtime.ts`），由 CLI 自己的凭据库（`zcode login` 写入）读账号状态并签发请求凭据，并且拒绝 host 覆盖（`…/app/standalone-account-provider-runtime.ts`）。`app-server` 入口没有这个选项。

**对桥接的含义。** 经 app-server 用 `account:` 模型，host 必须做上面两件事。桥接两件都做（`src/account.js`，默认开启，`--no-account-models` 关闭）。第二件事桥接有两种答法，默认照桌面端：从登录态签发短期项目令牌（`src/plan-login.js`，见下面"个人账号的凭据"）；个人账号用不了时，个人 coding plan 的端点也接受个人配置文件里那把 coding plan API key（下一节）。`bigmodel-api/` 不经过这套机制，它直接用个人配置文件里的 coding plan API key。

### 让 `account:` 可用：用 coding plan API key 的做法（2026-12-09 实测）

桥接做下面两步，`account:bigmodel-individual-coding-plan/*` 就能用，全程没有读桌面端的凭据库（2026-12-10 起这是个人账号用不了时的退路，默认走的是"个人账号的凭据"那一节）。下面的事实先是用一次性脚本在桥接的 `startAgent` 之上探测得到的，随后实现在桥接里，并经桥接本身复测（见本节末尾）。

**第一步：推账号状态，不含密钥。** 发 `provider/updateAccountConfig`，只推一个套餐：

```json
{
  "revision": "<每次不同的串>",
  "basedOnZCodeBuiltinRevision": "zcode-builtin:<内置配置的 revision>:<sha256(内置配置文件的绝对路径)>",
  "providers": {
    "account:bigmodel-individual-coding-plan": { "access": { "type": "zhipu-account", "entitled": true } }
  },
  "states": {
    "account:bigmodel-individual-coding-plan": { "availability": "available", "entitled": true, "current": true }
  }
}
```

推送之后新建会话，`settings.model.available` 是六个：`account:bigmodel-individual-coding-plan/` 下的 `GLM-5.4`、`GLM-5.3`、`GLM-5.3-Flash`，加上原来的三个 `bigmodel-api/`。

**`basedOnZCodeBuiltinRevision` 填错不会报错。** 第一次探测填的是内置配置文件里的 `revision`（`53`）。agent 回 `{receivedRevision, providerCount: 1, status: "received"}`，但可选模型还是三个 `bigmodel-api/`，子代理照样报 `Account connection unavailable`，也没有发出任何凭据请求。按源码：Registry 发现账号快照所基于的 built-in 版本与当前的不一致时，继续用上一份完整的列表，不抛错（`packages/provider/src/registry-service.ts`）。这个版本号是 `zcode-builtin:<revision>:<sha256(活动文件的绝对路径)>`（`packages/provider-node/src/zcode-builtin-provider-config-source.ts` 的 `snapshotFromRelease`）；受管理的 worker 没有另传活动路径，活动文件就是 host 通过 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 给它的那个（`…/app/process-provider-registry-runtime.ts`）。agent 侧处理这个请求的文件里专门写了注释：Source 去重只证明收过，不证明应用成功，"不能把接收确认冒充应用确认"（`…/zcode-protocol/account-provider-config.ts`）。所以 host 要自己核对：推送后新建会话，看 `settings.model.available` 里有没有 `account:` 的 id。

**第二步：应答请求期的凭据请求。** 之后每次模型请求，agent 发反向请求 `interaction/requestProviderRuntimeHeaders`。实测到的参数：`providerId` 是 `account:bigmodel-individual-coding-plan`，`modelSelection.modelId` 是 `GLM-5.4`（主 agent）或 `GLM-5.3-Flash`（子代理），`reason` 是 `model-request`，`accountAccess` 是 `{type: "zhipu-account", accountType: "bigmodel", mode: "individual-coding-plan", entitled: true}`。不带 `expectedAccountScope`，也不带 `rejectedProjectTokenFingerprint`。按协议定义，这个请求还有 `requestId`、`sessionId`、`turnId`、`workspace` 几个字段（`zcodeProviderRuntimeHeadersRequestParamsSchema`）。

应答 `{headersApplied: true, requestAuth: {apiKey: <coding plan API key>}}`，key 取自 `~/.zcode/v2/provider_config.json` 里 `bigmodel-api` 那条规则的 `access.apiKey`，也就是桌面端自己写进去、`bigmodel-api/` 一直在用的那把。结果：主 agent 两轮都完成，定义里写 `account:bigmodel-individual-coding-plan/GLM-5.3-Flash` 的 `poteto-worker` 启动并跑完，读出了文件内容。这一轮里 agent 一共发了 9 次凭据请求（`GLM-5.4` 7 次、`GLM-5.3-Flash` 2 次）。

**两条路线去的是同一个地方。** 内置配置里 `account:bigmodel-individual-coding-plan` 和 `bigmodel-api` 的模板都是 `anthropic-messages`、`https://open.bigmodel.cn/api/anthropic`、同样三个模型，区别只在凭据怎么给、id 的前缀是什么。两者是否记在同一份额度里没有单独核对；账号这条路线是否多带请求头也没有查（`apiKeyId`、`accountScope` 都是可选项，探测里没有给）。有一条相关的观察：2026-12-09 16:48 起桥接发起的任务（`account:` 和 `bigmodel-api` 两种 id 都有）报额度上限 `[1308]`，同一时刻桌面端的会话仍在正常出词。当时两者用的是不是同一份额度没有查；2026-12-10 查清了，是两个互不相干的额度：API key 那份在 14:44 到上限（15:45 重置），个人账号那份在 17:16 到上限（18:00:31 重置），17:16 个人账号被拒之后换 API key 的请求立刻完成。

**副作用：新会话的默认模型换了。** 不调模型、只建会话对比：推送前 `settings.model.current` 是 `bigmodel-api/GLM-5.4`（`reasoningLevel: "max"`），推送后新建的会话是 `account:bigmodel-individual-coding-plan/GLM-5.4`（同为 `max`）。推送前建的会话不受影响，再读时 `available` 仍只有 `bigmodel-api/`。

原因在源码里对得上。`session/create` 可以带 `model` 指定模型（`zcodeSessionCreateParamsSchema`），桥接目前不带，模型由 agent 定。这个用户的个人配置里没有 `defaultModelSelection`，于是走回退规则：按 Registry 顺序取第一个可选的模型，并补上最高档（`resolveInitialModelSelection`，`packages/provider/src/model-selection-config.ts`）。`bigmodel-family` 这一组的 provider 排在最前（`resolveProviderOrder`，`packages/provider/src/resolver.ts`），`account:bigmodel-*` 都属于这一组。账号状态推过去之前它们不可选，第一个可选的是 `bigmodel-api/GLM-5.4`；推过去之后就轮到账号套餐。所以一旦推了账号状态，主 agent 的每次请求也要走凭据应答。

**没有测的。** 闲时套餐（`account:bigmodel-offpeak-idle-plan`，`https://zcode.z.ai/api/v1/off-peak/anthropic`）和高速卡（`account:bigmodel-highspeed-card`，`https://zcode.z.ai/api/v1/highspeed/anthropic`）在另一组地址上，没有试过这把 key 能不能用；z.ai 一侧的账号同理。个人配置文件里没有 coding plan API key 时（例如只用 OAuth 登录），这条路走不通，要从桌面端的登录态签发项目令牌（`packages/services/src/model-provider/accountProviderRequestAuthService.ts` 的 `loadIndividualPlanMaterial`）——桥接现在默认就走这条路，见下一节。

**桥接的实现（`src/account.js`）。**

- **取 key。** 个人配置里 `providerId` 为 `bigmodel-api` 的规则，`config.access.type` 必须是 `zhipu-coding-plan-api-key` 且 `config.access.apiKey` 非空；不满足就算没有这一份，`doctor` 报 `provider.accountModels.credentials["api-key"]: null`（登录和密钥都没有时才是 `enabled: false`）。只任务（`run` / `start`）读它，只读命令不读。
- **推送。** 每个 agent 进程推一次，在 `session/create` 之前。`revision` 是 `zcode-bridge/<时间戳>`；`basedOnZCodeBuiltinRevision` 现算：读内置配置文件的 `revision`，加上该文件绝对路径的 sha256。
- **应答凭据请求。** 只应答 `providerId` 是 `account:bigmodel-individual-coding-plan`、且 `accountAccess.accountType` 是 `bigmodel`、`accountAccess.mode` 是 `individual-coding-plan` 的请求；其余回 `{headersApplied: false, errorMessage}`。
- **核对。** `session/create` / `session/resume` 的应答里 `settings.model.available` 没有 `account:` 的 id 时，结果的 `warnings` 里写一条，并区分"agent 确认收到但没有采用"和"没有送达"。
- **记录里没有 key。** key 只放在应答对象里。`--record-wire` 落盘前把应答里的 `requestAuth` 换成 `<redacted>`（`src/bridge.js` 的 `withoutCredentials`）。实测六份带 wire 记录的运行：凭据应答共 32 帧，全部是 `<redacted>`，没有一帧带 `apiKey`。单元测试守着结果、事件和 wire 三处。

经桥接本身复测（ZCode 0.18.4）：主 agent 用 `account:bigmodel-individual-coding-plan/GLM-5.4`、角色定义写 `account:bigmodel-individual-coding-plan/GLM-5.3-Flash` 的 `poteto-worker` 启动并跑完；`--model 'account:bigmodel-individual-coding-plan/GLM-5.4'`、`--no-account-models`、续接会话都试过。一次主 agent 两轮加一个子代理的运行里，凭据请求是 5 次。

### 个人账号的凭据：读登录库、换短效令牌（2026-12-10 实测 + 源码，ZCode 0.18.4）

桌面端自己应答凭据请求时交的不是 coding plan API key，是从登录态签发的短期项目令牌（Project Access Token）。2026-12-10 起桥接默认照此做，个人账号用不了时退回上一节的做法。这一节按 ZCode 源码（`zai-org/ZCode@82a618d`）逐项移植，每小节注明出处；标"实测"的在这台机器的真实账号上看到过，其余按源码、未实测。

**登录库长什么样。** `~/.zcode/v2/credentials.json` 是一个 JSON 对象，值是密封过的串：

```
enc:v2:<source>:<fingerprint>:<iv>.<tag>.<ciphertext>
```

- `source` 是 `os` 或 `env`：密封密钥来自系统凭据库，还是 `ZCODE_CREDENTIAL_SECRET`（无桌面环境的服务器）。同目录的 `credential-source` 文件（实测内容 `os\n`）把来源钉住：钉住之后别的来源一律报"不可用"。
- `fingerprint` 是密封密钥的 SHA-256 的前 24 个十六进制字符（`keyFingerprint`），值自己说明是哪把密钥封的。
- 其余是 AES-256-GCM 的三段 base64url：12 字节的 IV、16 字节的 tag、密文（实测长度 16、22、不定）。

出处：`packages/shared/src/credential-security/systemCredentialCipher.ts` 的 `encrypt`、`open`、`decrypt`，前缀和来源标记在同目录的 `credentialFileState.ts`。实测：真实文件的 12 个字段全部是这个形状。

**解密的次序**（同一文件的 `decrypt`）：不是 `enc:v2:` 开头的值，`enc:` 开头而又不是 `enc:v1:` 的是解密错误，其余走旧的加密器。`enc:v2:` 的值拆成 source、fingerprint、正文三段，三段之外、`source` 不在两个之内、`fingerprint` 不是 24 个十六进制字符——解密错误；`source` 与当前密钥的不同，或 `fingerprint` 与当前密钥的不同——"系统凭据存储不可用"；最后才 `open`，失败也是解密错误。ZCode 把这两类分开对待：读登录库时只对解密错误做清理（`clearCorruptOAuthSession`、`deleteUnreadable`），其他错误原样抛出（`isCredentialDecryptError`，`packages/services/src/oauth/repo/oauthCredentialRepo.ts`）。桥接不清理任何东西，只报三个固定的代码：`store-unreadable`、`store-key-source`、`store-key-mismatch`。

> 第一版移植把格式读成 `enc:v2:os:<iv>.<tag>.<ciphertext>`，漏了 fingerprint。真实运行里钥匙串的密钥拿到了，登录库却报打不开；对照源码和真实文件的结构才改对。格式是从真实文件上核对过的，不是只看了源码。

**密封密钥在钥匙串里。** 条目的 service 是 `ZCode Credential Encryption`，account 是凭据库绝对路径的 SHA-256（十六进制），密码是 32 字节密钥的 base64url（43 个字符）。读法：`security find-generic-password -s "ZCode Credential Encryption" -a <account> -w`（`SYSTEM_SERVICE`、`ENCODED_KEY_PATTERN`）。macOS 在别的程序第一次读它时弹窗等人。实测（2026-12-10）：不带 `-w` 的同一查询立刻返回、不弹窗——`doctor` 用它只问条目在不在；带 `-w` 的第一次运行从建会话到拿到答案 6 秒，之后的运行 2 秒以内。弹窗上点"始终允许"，macOS 记下的是 `/usr/bin/security` 这个程序（按钥匙串访问控制的机制，之后别的程序借它读不再被问；这一点未逐项实测）。

**哪些字段算"登录了 BigModel"。**（`oauthCredentialRepo.ts` 的 `materialFromSnapshot`、`tokenSetFromSnapshot`、`parseStoredUserProfile`、`toOAuthUserProfileFromRawZaiUser`）

1. `oauth:active_provider` 是当前登录的提供方，`oauth:<provider>:access_token` 非空。
2. `oauth:<provider>:user_info` 解开之后是一份可用的资料：`id`、`username`、`displayName` 三个都是字符串；Z.ai 的提供方（`zai`、`zai_cn`）存的是后端 `data.user` 的原样（`user_id`、`name`、`email`），要映射回来，`user_id` 不是字符串且 `name`、`email` 都没有才算没有资料。
3. `oauth:linked_bigmodel` 是 Z.ai 账号关联的 BigModel 账号，只在它的 `userId` 是字符串且等于当前资料的 `id`、`customerId` 和 `accessToken` 都是非空字符串时才算数。
4. 提供方是 `bigmodel`（直接登录），或者第 3 条算数（Z.ai 登录后关联了 BigModel 账号）；都不满足就没有 BigModel 家族的材料。两条都在时关联的优先：`accountIdentity` 是它的 `customerId`，登录令牌是它的 `accessToken`。

实测的这台机器：`oauth:active_provider` 解开是 `bigmodel`，另有 `oauth:linked_bigmodel`，所以走的是关联账号那一路。库里还有 `project-key-location:v1:<accountId>`（ZCode 自己记的密钥位置）、`zcodejwttoken`、`oauth:session_revision`、一个团队套餐的 api-key、bot 和 mcp 的字段——桥接只读上面三条列出的那几个。

**换令牌的三次请求。**（`packages/shared/src/project-access-token-client.ts`、`project-access-token.ts`；origin `https://bigmodel.cn`。桥接的 `fetchJson`：15 秒超时，最多读 64 KB）

| 次序 | 请求 | 头 | 取什么 |
|---|---|---|---|
| 1 | `GET /api/biz/customer/getCustomerInfo` | `Authorization: <登录令牌>`（原样，不加 `Bearer`） | 机构列表。优先名字含"默认机构"的；项目里排除 `projectType` 为 `2`（团队）的，优先名字含"默认项目"的 |
| 2 | `GET /api/biz/v1/organization/{org}/projects/{project}/api_keys` | 同上 | `name` 为 `zcode-api-key` 的那一条的 `apiKey`（它是密钥记录的 id）。找不到就报 `plan_key_missing`，桥接不创建 |
| 3 | `POST …/api_keys/{id}/access_tokens` | `Authorization: Bearer <登录令牌>`；体 `{clientType: "zcode", clientVersion}` | `data` 里的 `accessToken`、`tokenType`（必须是 `Bearer`）、`expiresIn`、`expiresAt`；`enable: false` 表示套餐不允许 |

头怎么加是照 ZCode 的客户端写的，服务器对另一种写法是否接受没有测。成功后桥接回答凭据请求 `{headersApplied: true, requestAuth: {apiKey: <短效令牌>, apiKeyId}}`。实测（2026-12-10 17:16，额度已用完）：从凭据请求到应答 1587 ms；agent 带它发出的模型请求 5.9 秒后被 1308 拒绝——令牌是被接受的，额度是另一回事。实测（同日 18:20，额度未满）：凭据请求 1364 ms 后应答，模型请求 5.8 秒完成，整次运行 7.5 秒，`credentialSources: ["login"]`、`turnCount: 1`、`warnings: []`；这一轮结束后 agent 又要了两次凭据（不在任何一轮里的请求，例如生成标题），都在 1 ms 内用同一枚令牌应答。

换令牌时桥接拿主意的几种情形，按 ZCode 的做法、用假的 BigModel 测的，没有在真实账号上发生过：到期前两分钟（最多再减一分钟的抖动）换新的；只有网络错误、超时、429、5xx 算"一时的错"（`ProjectAccessTokenTransientError`），才重试一次并保留还没过期的那枚，401 / 403 直接算失败；HTTP 404 只当"密钥记录明确不存在"，丢掉记住的位置重查一次（ZCode 留到下一次请求再查，桥接没有下一次，就在这里做完）。

**密钥位置记在桥接这边。** 机构、项目、密钥记录的 id 记在 `plan-key-location.json`，下次运行省掉前两次请求。都是 id，不是凭据；记录过期只多付两次查询。实测（2026-12-10）：文件是 17:16 那次运行写下的，18:20 的运行没有重写它，所以按代码省掉了前两次请求。

**桥接的实现（`src/plan-login.js`、`src/account.js`、`src/quota.js`）。**

- 顺序 `login` → `api-key`（`--credential auto`）；`login`、`api-key` 各只用一份；机器上只有一份时默认就是它。
- 一次运行读一次钥匙串、换一次令牌，之后的请求直接用。agent 退出时钥匙串还没答的话，这次等待作废（`keychain-cancelled`，不算运行失败），`security` 进程被结束。钥匙串最多等 120 秒；agent 等凭据的时限是 180 秒（`PROVIDER_RUNTIME_HEADERS_TIMEOUT_MS`，`apps/zcode-cli/packages/bootstrap/src/zcode-protocol/provider-runtime-headers.ts`），这个时限没有在真实弹窗上等到过。
- 1308 到达后：遥测的 `model.request.status` 失败一帧就换凭据，主会话的 `turn.failed` 到了以后重发提示词（上一轮没做事就原样重发，做了事就让 agent 从中断处继续）。重置时间记进 `quota.json`，到点前的运行直接从另一份起步。实测的三种起步（2026-12-10）：`quota.json` 记着个人账号到 18:00:31 才恢复时，17:38 的运行直接从 API 密钥起步，一轮，`warnings` 里一条 `This run did not start on the personal account: an earlier run found its quota exhausted until 2026-12-10 18:00, so it used the coding plan API key instead.`；18:19（过了重置时间）的运行回到个人账号，那条记录不再起作用（它留在文件里，到下次记下新的超限时才清掉）；18:20 带 `--credential api-key` 而 API 密钥的额度当时已用完的一次运行以退出码 1 结束，进度里是 `⚠ the API key's quota is exhausted until 2026-12-10 20:45 (ZCode error 1308) — no other credential is left`。子代理的切换只用假 agent 测过。
- 错误只带固定的代码（`credentialReason`），上游的应答体不进任何记录。
- 密钥、登录令牌、短效令牌、API key 只在应答对象里。实测：一次真实运行留下的 10 个文件与真实的密钥逐个比对，没有出现；wire 记录里的凭据应答是 `"requestAuth":"<redacted>"`。

### 模型与思考档位（2026-12-09 实测，ZCode 0.18.4）

**完整的模型列表只在建会话的应答里。** `session/create` 和 `session/resume` 的应答里，`settings.model.available` 是整份列表（推送账号状态后是六个），每项是 `{ref:{providerId, modelId}, label, providerLabel, contextWindow, maxOutputTokens, reasoning:{levels:[{value, label}], defaultLevel}}`。之后的每个快照——`session/setModel`、`session/setThoughtLevel`、`session/setMode`、`session/read` 的应答——`available` 里只有当前模型。按源码，这是 `mapSessionSettings` 的 `modelAvailability: "current"`（`apps/zcode-cli/packages/bootstrap/src/zcode-protocol/session-mapper.ts`）：模型目录属于 app，不随每次读和改模型的应答走。实测：`session/create` 的应答列六个，紧随其后的 `setThoughtLevel` 应答列一个。桥接因此只从建会话的应答里取列表（曾因此误报过一次"ZCode 没有提供 account 模型"）。

**`session/create` 的 `model` 只认身份，不认档位。** 不调模型、只建会话即可复现：`session/create {model:{providerId, modelId, options:{reasoningLevel:"low"}}}` 会话建出来了，但当前选择上没有档位（`settings.model.current` 是 `bigmodel-api/GLM-5.4`，没有 `options`），给的档位被丢掉；`{model:{providerId, modelId}}`（不带档位）被拒绝，`Reasoning level is required for bigmodel-api/GLM-5.3`（`apps/zcode-cli/packages/bootstrap/src/app/provider-registry-selection.ts`）。`session/create` 的 `thoughtLevel` 参数有效。所以桥接建会话时不带 `model`，之后用：

| 方法 | 参数 | 用途 |
|---|---|---|
| `session/setModel` | `{sessionId, model:{providerId, modelId, options:{reasoningLevel}}, persistAsWorkspaceLastUsed}` | 选定模型和档位 |
| `session/setThoughtLevel` | `{sessionId, thoughtLevel, persistAsWorkspaceLastUsed}` | 只改档位 |

两者在新建和续接的会话上都有效（实测）。

**ZCode 拒绝的样子。** 都是协议错误：选没有的模型（`session/create` 的 `model` 或 `session/setModel`），`Provider Registry 中不存在 Model: <providerId>/<modelId>`；档位不对，`Unsupported reasoning effort: <level>`（`session/setThoughtLevel`）或 `Reasoning effort "<level>" is not supported by <providerId>/<modelId>`（`session/setModel`，`error.code` 是 `-32603`）。

**默认模型和默认档位。** 不带 `model` 新建会话，agent 取第一个可选的模型并配它最高的档位（`resolveInitialModelSelection`，`packages/provider/src/model-selection-config.ts`；provider 的顺序见 `resolveProviderOrder`，`packages/provider/src/resolver.ts`）。本机三个模型的档位都是 `low`、`high`、`max`，`defaultLevel` 都是 `max`：推送账号状态之前，新会话是 `bigmodel-api/GLM-5.4`（`max`），之后是 `account:bigmodel-individual-coding-plan/GLM-5.4`（`max`）。

**不写盘。** `persistAsWorkspaceLastUsed: false` 时，建会话、`setModel`、`setThoughtLevel` 前后，`~/.zcode/v2/provider_config.json` 和 `~/.zcode/v2/setting.json` 的 sha256 都没有变。

桥接的选择（`src/session.js` 的 `openSession`）：带 `--model` 而没带档位时，GLM-5.4 用 `high`，其他模型用 `defaultLevel`；新会话不带 `--model` 而默认模型是 GLM-5.4 时，建会话后补一次 `session/setThoughtLevel` 到 `high`。这是用户的要求，不是 ZCode 的默认。

## 7. MCP

### 列表怎么定（实测 + `resolveEffectiveMcpConfiguration`）

```
configured = { ...插件自带, ...(host 传入的 mcpServers ?? 磁盘上的配置), ...内置 }
```

- host 传了**非空**的 `mcpServers` → 它**整体替换**磁盘上的配置，agent 不再读配置文件里的 server。
- host 没传，或传了**空数组** → 当作"没传"，agent 自己读磁盘：`~/.zcode/cli/config.json`（回落 `~/.agents/mcp.json`）和工作区配置。

实测：工作区声明一个 server 并授信后，`session/create` 不带 `mcpServers` 和带 `mcpServers: []`，会话都连上了它；带一个只含占位条目的非空列表，同一个 server 变成"未配置"。

桌面 host 总是解析好列表整体传入，桥接照做——`--no-user-mcp` / `--no-workspace-mcp` / `--mcp-config` 都靠这一点生效。由此带来一个坑：排除之后列表为空时不能传空数组（等于没传，agent 会把磁盘上的都读回来），所以 `loadMcpServers` 这时放一个占位条目：

```
{ name: "zcode-bridge-mcp-disabled", scope: "workspace", command: "true", args: [], env: [] }
```

它是工作区作用域、但没有任何配置文件声明，过不了下面的授信门，所以不会有进程被启动；作用只是让列表非空。结果文档里不报告它。

协议里的 server 形状是 strict 的：

```
stdio: {name, scope?, command, args, env:[{name,value}], cwd?, isolation?, protocolVersion?, alwaysLoad?, timeoutMs?}
http:  {name, scope?, type:"http"|"sse", url, headers:[{name,value}], oauth?, isolation?, protocolVersion?, alwaysLoad?, timeoutMs?}
```

存储格式（`~/.zcode/cli/config.json` → `mcp.servers`）的 `env` / `headers` 是对象，需转成数组。`scope` 会变成运行时的 `source.kind`（`user` / `workspace`），决定下面是否要授信。

### 工作区授信（`workspace-mcp-trust/index.ts`）

工作区声明（`<cwd>/.zcode/config.json`、`<cwd>/.agents/mcp.json` 等）的 server 能执行任意命令，所以 ZCode 只在用户信任过**这一份声明**之后才连接它。未经授信的 server 在启动任何进程之前就被拦下，状态是 `untrusted`。

- 授信记录：`~/.zcode/security/workspace-mcp-trust-v1.json`（`storage.dir` 配置过则在那个目录下），`{"schemaVersion":1,"records":[{workspaceIdentity, serverName, declarationDigest, grantedAt}]}`。和桌面 app 共用。
- `declarationDigest` = sha256(版本、workspaceIdentity、工作目录、server 名、配置文件路径、执行配置)。配置一改，摘要就变，旧的授信不再匹配。
- 本地工作区没有单独的 `workspaceIdentity`，摘要里的身份就是工作目录；桌面 host 与桥接传的 workspace 引用相同（`workspaceKey = workspacePath`），所以两边的授信互通。
- 连接时还会再比一次：实际要启动的配置与被授信的声明摘要必须一致。

两个相关方法：

| 方法 | 参数 | 返回 |
|---|---|---|
| `mcp/list` | `{workspace, mcpServers?, mode: "status" \| "connect"}` | `{statuses: {name: {status, toolCount, failureKind?, error?, workspaceTrust?}}}` |
| `workspace/mcp/trust` | `{workspace, serverName, declarationDigest, trusted}` | `{accepted: true}` 或 `{accepted: false, reasonCode}` |

`mcp/list` 的 `mode: "status"` 是只读的：不连接任何东西，未授信的显示 `untrusted`，其余一律 `disconnected`（除非本进程里有会话正在用它）。默认的 `"connect"` 会真的去连接，桥接不用。实测一次约 0.6 秒。不传 `mcpServers` 时，它报告的是 agent 自己从磁盘读到的视图，可以比桥接能解析的多。

`workspace/mcp/trust` 的 `reasonCode`：`workspace_mcp_declaration_changed`（摘要对不上当前声明）、`workspace_mcp_trust_unavailable`。`trusted: false` 即撤销。

桥接的行为：默认只报告、不授信（结果里的 `mcpUntrusted` / `warnings`）；`--trust-workspace-mcp` 和 `mcp trust <name>` 才调用授信。只有要带入工作区 server 时才发 `mcp/list`，其余情况省掉这次往返。

### 工具是延迟连接的

server 在会话启动后才开始连接，模型的初始工具列表里没有它的工具。agent 有一个内置工具 `WaitForMcpServers`，等连接完成后工具才出现在列表里。实测：授信没问题、server 也能连上，但提示词里写了"工具不存在就直接回答、不要尝试别的办法"，模型便不等待、直接回答工具不存在（两次）；换成"先用 WaitForMcpServers 等它连上"，同一环境同一配置下工具调用成功。这与运行环境无关（干净环境和普通 shell 下都复现/通过）。任务依赖 MCP 工具时，提示词里要说明这一点。

## 8. 会话存在哪里

- 会话内容在共享会话库 `~/.zcode/cli/db/db.sqlite`（`session`、`message`、`part`、`session_entry` …）。桥接发起的会话在这里，所以能跨进程续接。桥接建的会话行和桌面 app 自己建的形状相同：实测（4.2.0）两者的 `task_type` 都是 `interactive`，`workspace_id` 为空，`directory` 是工作目录的绝对路径。
- 桌面 app 左侧栏来自另一个索引 `~/.zcode/v2/tasks-index.sqlite`（`tasks` 表），由桌面 host 维护。

### 桌面 app 的会话列表是怎么来的

按源码（4.2.0，2026-12-11 读）。实测的部分单独标出。

- 桌面 host 为每个项目向它自己的 agent 进程订阅 `v4/conversation/subscribe`，topic 是 `sessions-index/<项目路径>`，把收到的会话摘要写进 `tasks-index.sqlite`。收到一条摘要就写一行，没有别的筛选（`packages/services/src/zcode-agent/zcodeTaskIndexSyncer.ts`；落库在 `task-facts/index.ts` 的 `ingest` 和 `session/taskIndexRepo.ts` 的 `applyCliFacts`）。
- agent 进程为一个项目建这份列表时读一次共享会话库：`listSessions({ directory, limit: 200, taskTypes: ["interactive", "fork", "workflow_parent"] })`，也就是那个目录下最近更新的 200 个会话。之后它只跟进自己进程里的会话，别的进程写进共享会话库的会话不会再进来（`apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/v4-gateway.ts` 的 `ensureIndexPublisherExclusive`，读库在 `zcode-protocol/v4-bridge.ts` 的 `loadStoredSessionSummaries`）。
- 桌面 host 在那个项目的 agent 进程重启后重新订阅（`zcodeTaskIndexSyncer.ts` 的 `resubscribeWorkspaceAfterRuntimeRestart`），新的 agent 进程会把共享会话库再读一遍。进程重启发生在桌面 app 启动时，也在"重载会话"之后（`packages/ui/src/app-shell/useWorkspaceSessionReload.ts`，它调用 `restartWorkspaceProcess`；这一项在界面上的位置没有核对，那个项目里有任务在运行时它不可用）。

所以桥接发起的会话不会在桌面 app 运行期间实时出现，在桌面 app 为那个项目重新建立列表之后才出现。`--cwd` 是桌面 app 里没有打开的目录时不会出现。想在桌面 app 里接着提问，就照这个条件做。

实测（2026-12-11，4.2.0）：用桥接的只读启动代码（`src/bridge.js` 的 `startAgent`，不带账号模型，不调模型）起一个 agent 进程，发一条请求：

```json
{"id":1,"method":"v4/conversation/subscribe","params":{"topic":"sessions-index/<项目路径>","connectionId":"<任意字符串>","clientMode":"desktop-continuous"}}
```

应答是 `{"ack":{"subscriptionId":"…","mode":"snapshot","logEpoch":"…"}}`，随后一帧通知 `v4/conversation/frame`，`params.frame.payload.snapshot.sessions` 是该项目在共享会话库里的会话。桥接发起的会话都在里面：一个临时目录下共 11 个会话，能用运行记录认出的 6 个桥接会话全在；这个仓库的目录下共 3 个，桥接发起的那一个排在两个桌面会话之间。

桌面 app 运行期间和重启之后都测了（2026-12-11）。运行期间：在这个仓库目录下跑的那个会话，跑完后 12 分钟内反复查过（先每 10 秒一次），桌面 app 的索引里一直没有它；那台机器上的桌面进程此前从 2026-12-08 10:34 起一直在运行，早于所有桥接会话，索引里也就没有任何桥接会话。重启之后：退出并重新打开桌面 app（仍是 4.2.0），15 秒后的下一次查询它已经在索引里，`workspace_path` 是那个项目，`task_status` 是 `completed`，`provider` 是 `glm`，`model` 为空；在侧栏里点开，显示的是桥接那一轮的提问和回答。在桌面 app 里接着发消息没有试过。"重载会话"那一条只有源码。

早先记在这里的说法是"实测桥接发起的会话不在索引里，所以不会实时出现在侧栏"。那次实测用的会话都在桌面 app 没有打开过的临时目录里，测到的只是"桌面 app 没有打开的目录，它的会话不会出现"。

## 9. 源码位置索引

这些路径指 ZCode 的源码仓库。它公开在 GitHub 的 [`zai-org/ZCode`](https://github.com/zai-org/ZCode)，Apache-2.0 许可，按版本整包同步；4.2.0 对应提交 `82a618d`。读源码时用这个仓库，不用读压缩过的 `zcode.cjs`。

| 内容 | 位置（仓库内） |
|---|---|
| 方法表 `zcodeProtocolMethods` | `packages/shared/src/zcode-protocol/index.ts` |
| 请求/响应/通知 schema | 同上，`zcodeProtocol*Schema` |
| 参数 schema（create/resume/send/subscribe/…） | 同上 |
| 传输（分帧、队列旁路、EOF 排空） | `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/transport.ts` |
| 请求分发表 | `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/server.ts` |
| 各方法实现（createSession / sendPrompt / subscribeSession / …） | `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/server-operations.ts` |
| 交互代理（权限、提问、重发） | `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/interaction-broker.ts` |
| 入口与 agent 环境组装 | `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-entrypoint.ts` |
| 桌面 host 的运行时偏好映射 | `packages/services/src/node.ts`（`resolveSessionRuntimePreferences`） |
| 官方参考客户端 | `packages/services/src/zcode-agent/zcodeProtocolClient.ts` |
| 最小参考 host（216 行） | `packages/desktop/scripts/mcp-apps-host-fixture/agent.ts` |
| MCP 列表的合并规则 | `apps/zcode-cli/packages/bootstrap/src/app/dynamic-mcp-config.ts`、`mcp-config.ts`（`resolveEffectiveMcpConfiguration`） |
| host 传入的 server 转成运行时配置 | `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/protocol-mcp-config.ts` |
| 工作区 MCP 授信 | `apps/zcode-cli/packages/bootstrap/src/workspace-mcp-trust/index.ts`；RPC 在 `zcode-protocol/mcp.ts` |
| 授信存储位置 | `apps/zcode-cli/packages/adapters/src/storage/workspace-hook-trust-store.ts`（`resolveWorkspaceHookTrustStorePath`） |
| `mcp/list`、`workspace/mcp/trust` 的参数与返回 | `packages/shared/src/zcode-protocol/index.ts`（`zcodeMcpListParamsSchema`、`zcodeWorkspaceMcpTrustParamsSchema`、`workspaceMcpTrustReviewSchema`） |
| 权限判定与 plan 闸门 | `apps/zcode-cli/packages/core/src/permission/service.ts`（`checkPlanMode`）、`plan-mode-policy.ts` |
| 建会话时模型必须带档位 | `apps/zcode-cli/packages/bootstrap/src/app/provider-registry-selection.ts` |
| 完整模型列表只随建会话的应答走 | `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/session-mapper.ts`（`mapSessionSettings`） |
| 默认模型与默认档位 | `packages/provider/src/model-selection-config.ts`（`resolveInitialModelSelection`）、`packages/provider/src/resolver.ts`（`resolveProviderOrder`） |
| 内置配置版本号的写法 | `packages/provider-node/src/zcode-builtin-provider-config-source.ts`（`snapshotFromRelease`） |
| 账号推送的接收与应用 | `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/account-provider-config.ts`、`packages/provider/src/registry-service.ts` |
| 桌面 host 应答凭据请求 | `packages/services/src/zcode-agent/zcodeAgentService.ts`（`respondAccountRequestAuthWithoutInteraction`）、`packages/services/src/model-provider/accountProviderRequestAuthService.ts` |
| agent 等凭据的时限 | `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/provider-runtime-headers.ts`（`PROVIDER_RUNTIME_HEADERS_TIMEOUT_MS`） |
| 登录库的密封与解密 | `packages/shared/src/credential-security/systemCredentialCipher.ts`、同目录 `credentialFileState.ts` |
| 哪些字段算登录了 BigModel | `packages/services/src/oauth/repo/oauthCredentialRepo.ts`（`materialFromSnapshot`、`tokenSetFromSnapshot`、`parseStoredUserProfile`） |
| 换项目令牌的三次请求 | `packages/shared/src/project-access-token-client.ts`、`project-access-token.ts` |
| 后台任务完成即排队通知 | `apps/zcode-cli/packages/core/src/subagent/runner.ts`（`enqueueBackgroundNotification`） |
| 桌面侧栏列表的订阅与落库 | `packages/services/src/zcode-agent/zcodeTaskIndexSyncer.ts`、`packages/services/src/task-facts/index.ts`、`packages/services/src/session/taskIndexRepo.ts` |
| agent 进程为一个项目建立列表时读共享会话库 | `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/v4-gateway.ts`（`ensureIndexPublisherExclusive`）、`zcode-protocol/v4-bridge.ts`（`loadStoredSessionSummaries`） |
| "重载会话"让一个项目的 agent 进程重启 | `packages/ui/src/app-shell/useWorkspaceSessionReload.ts` |
| 官方文档 | `docs/zcode-protocol.md`、`docs/i18n/agent-reply-language.md`、`docs/ask-user-question-auto-resolution.md` |


## 交互控制补充（假协议验证）

新会话 opt-in `--interactive` 只使用已经有的反向请求：按 `session/event turn.started` 用原 inputId 确认主会话原活跃轮次（未验证的后台汇报轮不开放控制），将普通单选问题的精确 option.value 汇总成 `{action:"accept",content:{answers:{<原问题文字>:<选项value>}}}`，交回原 RPC。每个 transport id 共享该业务 requestId 的决定，不同轮/不同内容不能复用；同轮冲突撤回原待答后保守取消。每个 owner 只接受一次公共 id 的回答，全部答齐才提交。原反向 RPC 写入没有权威消费回执，报告为 `submitted`，无需、也不应重发消息。真实普通单选非空答案的验证见下文，其他交互路径仍仅离线验证。

范围限制见 §4 和 `docs/unattended.md`。只开放已识别的 Bash 单次审批；未知/不安全输入、子会话、计划审批、MCP 表单保守处理。第二阶段没有实现同会话续轮：已知的 `session/read` 只报告当前轮和后台任务，idle 没有可验证的 durable latest-turn id；`session/send` 无 expected-turn 条件，`session/resume` 不恢复 plan，`session/setMode` 会修改项目默认权限。不能从消息数量或本地 result 猜测线程没前进。因此 `continuation.available: false`，不提供 steer/continue，不调用模型或改变会话配置来探测。

离线验证：`npm test` 用现有 fake agent 测实际 CLI 前后台、重发、两题分次回答、冲突、过期、退出、硬杀、审批隔离、私有元数据、1308 无重发及无人值守回归。补充的 `npm run verify:interaction` 使用 TLC 1.7.4 （可设置 `TLA2TOOLS` 指向已校验 jar），检查有限交互状态机，并用故意破坏模型的变异验证不变量可被检测。原 `verify:lifecycle` 的 worker / turn 不变量仍适用：waiting 是活跃查询投影，持久 worker 仍 running；固定凭据的交互 quota failure 对应旧模型普通 terminal failed，而不是有下一凭据的 quota_failed。补充模型独立覆盖这两点，不削弱旧不变量。


### 4.2.1 / CLI 0.18.4 普通提问的实际封包

2026-12-26 的一次真实只读专项测试（独立目录、固定 login、原始提示仅要求虚构 Cedar/Birch 单选）调用了 AskUserQuestion，但旧桥接拒绝为 `unsupported`。模型返回 `QUESTION_UNANSWERED`，该次并未验证真实非空用户答案。记录的原始 tool input 中选项只有 `label` 和 `description`，问题带 `header`、`multiSelect: false`；**这不是原反向 RPC 的数据形状**。交互 wire 默认不记录 payload，因此不能从 tool input 直接推断原 RPC 缺少 value。

随后只读取该次实测所用版本的安装包 CLI 代码 `Contents/Resources/glm/zcode.cjs`，SHA-256 `9241ffb15cec3daeea518936fe6ce9d64fb9963b51b9c6c9f006a3773eeb0f31`，按函数调试名核对了：

- `requestUserInput` 先用 AskUserQuestion 输入 schema 校验 1–4 题，每题 2–4 个独立选项，label/description/header 都是字符串，multiSelect 默认 false；再向 host 发 `interaction/requestUserInput`，含 `input`（原始工具参数）、`questions`（映射后）、`requestId, sessionId, turnId, toolCallId, toolName, prompt`，以及 **`schema: {toolName:"AskUserQuestion"}`**。该 tag 正是旧桥接的未知 schema 分支所拒绝的格式。
- `mapAskUserQuestion` 按原数组顺序映射问题和选项：question/header/multiSelect 原样，选项 label/description 原样，value 显式等于 label，可选 preview 原样。原始 input 没有 value，但反向 RPC 有；不能自行补造缺失的 wire value。
- `normalizeAskUserQuestionResponseContent` / `normalizeAskUserQuestionAnswers` 从原 input 的问题文本取 key，在 accept 的 `content.answers` 中取值，并把非空字符串 trim 后放进 `modifiedInput.answers`。随后 `formatAskUserQuestionModelContent` 把这些问答交给模型。因此单选以 **原问题文本为 key、原样 wire value（即 label）为值** 应答，不用索引或自由文本猜测。Plan 和 MCP 各有不同 `schema.interaction`，不走此分支；`origin.kind:subagent` 也不开放。

桥接现按这个 tag 单独验证：必须同主会话当前原轮（tagged 需有 turnId/toolCallId）；映射选项与原 input 的 label/description/header/question 一一精确对应，multiSelect 必须 false（原 input 可省略，由版本 schema 默认 false），value=label，无空字段、重复或归一化歧义、未知附加字段、preview、自动 Other、预填答案、秘密或子会话来源。仍兼容先前已离线验证的无 tag 最小形状。版本匹配 fake replay 使用原反向 RPC 原 id；等待后提交 Birch 取得独立证明标记，同一会话、同一轮，不另发 prompt。此离线结果本身不能证明实际模型已收到答案。若真实版本变化，继续按 schema 不匹配保守取消。


**第二次单独授权的真实专项实测（2026-12-26，同一安装包 4.2.1 / CLI 0.18.4）。** 隔离空临时工作目录、registry，固定 `login`、`account:bigmodel-individual-coding-plan/GLM-5.4$low`、`--mode plan`，禁用用户与工作区 MCP。原轮的虚构问题先出现在 `status` 的 `waiting_for_input` 中，两个选项 Cedar/Birch 的 label/value 相同并带 description。显式 stdin 提交 Birch，CLI `submitted`、退出 0；本次 native request 和 reverse response 都使用同一个 RPC id `server-25`。模型在原会话、原 turn 返回唯一验证标记 `ZB_NATIVE_SECOND_B_77AC`（不同选择对应另一标记），完成退出 0，`questions[].resolution: submitted`，`turnCount: 1`，仅一次 `session/send`。终态 `state: completed, alive: false, controlActive: false, pending: []`。这次由模型的独立结果证明答案实际生效，而不是把 `submitted` 当成远端回执。

本次只报告 `credentialSources: ["login"]`，两次模型请求，54,172 tokens（17,024 cached input），无额外请求启动、凭据切换、重发或 `session/setMode`。唯一模型工具是已完成的 AskUserQuestion，工具结果已脱敏；`fileChanges: []`，临时目录仅产生 `.video_agent/plugin_root` 运行时元数据。wire 仅记录帧元数据，共 167 个脱敏帧，未写入回答正文。没有再次调用模型。真实证据只覆盖该一次普通单选原轮；Bash 审批、计划/MCP 路径、竞态、断线和配额回退仍以版本匹配 fake / TLC 为验证依据。未验证到可安全续轮的协议，故 P2 仍 fail-closed。

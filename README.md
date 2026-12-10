# zcode-bridge

让外部程序（脚本、其他 agent，比如 Grok Bot）在 **ZCode**（Z.ai 的编程 agent）里发起任务，并拿到结构化的结果——用法上对应 `claude -p`。

它是一个零依赖的命令行工具加 Node 库：扮演 ZCode 桌面 app 的"host"角色，通过官方的 app-server 协议驱动真正的 ZCode agent。不修改 ZCode，也不是 ZCode 官方项目。

- 验证环境：macOS arm64，ZCode 桌面版 4.2.0（内置 CLI 0.18.4）
- 位置：`~/zcode-bridge`
- 协议细节与源码依据：[docs/protocol.md](docs/protocol.md)

## 给 agent 的最短用法

```bash
B=~/zcode-bridge/bin/zcode-bridge

$B doctor                                  # 自检，约 1 秒，不消耗 token
$B run "修复 src/utils/date.ts 的时区 bug 并跑相关测试" --cwd ~/code/my-repo
```

`run` 会阻塞到任务结束，**stdout 是且只是一个 JSON 文档**，stderr 是可以忽略的进度。判断结果看两处：

1. 退出码（`0` 成功，其余见下表）
2. JSON 里的 `ok`、`state`、`response`（agent 的最终回复）、`sessionId`、`toolCalls`、`fileChanges`

任务可能超过你 shell 的超时时间时，放后台：

```bash
$B start "重构支付模块并保证测试通过" --cwd ~/code/my-repo   # 立即返回 {"runId": ...}
$B wait  <runId>                                             # 阻塞到结束，打印结果 JSON
$B status <runId>                                            # 随时看进度
$B stop  <runId>                                             # 中止
```

继续同一个会话（上下文保留，适合"再改一下"）：

```bash
$B run "给刚才的改动补一个单元测试" --cwd ~/code/my-repo --session <sessionId>
```

给 agent 的六条规则：

- **别猜结果**：进程退出码为 0 且 `ok: true` 才算任务成功；`toolCalls` / `fileChanges` 才是它实际做了什么。
- **长任务用 `start` + `wait`**，不要让 `run` 卡住你的 shell。
- **一个会话一个任务线**：需要追问就用 `--session`，换话题就新建。
- **默认是 `guarded`**：agent 不会停下来等授权。它请求确认的危险命令（`rm -rf`、强推等）由桥接自动批准，并记在 `warnings` 和 `permissions[]` 里，汇报时要说给用户。只想要方案用 `--mode plan`；**续接 plan 会话时记得再带一次 `--mode plan`**，否则那一轮会改文件。
- **任务没做成时先看 `warnings`**：哪些操作被拒绝、哪些危险命令被自动批准，都写在这里。工具不可用最常见的原因有两个——工作区声明的 MCP server 还没被授信（`warnings` 里写明怎么处理），或者 MCP 工具还没连上（提示词里让 agent 先等一下）。
- **可以派子代理**：`Agent` 工具启动的子代理在后台运行，`run` 会等它们回报、agent 给出最后的回答才返回，`response` 就是那个回答（见"子代理与后台任务"）。等待没有上限，所以会派子代理的任务（比如 pstack 的剧本）一律走 `start` + `wait` 并带 `--timeout 14400`（4 小时；一次 arena 实测 2 小时 14 分）。退出码是 4 也要读 `response`：主 agent 可能已经做完，只是一个没停掉的后台任务把运行拖着。

## 安装与要求

- macOS，已安装 ZCode 桌面版并**登录过至少一次**（它负责生成模型配置文件）。要用 `account:<套餐>/<模型>` 形式的模型，桌面端里还得配好编程套餐的 API 密钥（见"账号与模型"）
- 不需要系统里装 Node.js：没有的话会用 ZCode.app 自带的运行时
- 无需安装步骤，直接调用 `bin/zcode-bridge`。想在任何目录都能用：

```bash
ln -s ~/zcode-bridge/bin/zcode-bridge /usr/local/bin/zcode-bridge
```

- 给 agent 看的使用说明在 [skills/zcode-bridge/SKILL.md](skills/zcode-bridge/SKILL.md)（比本页短，只讲怎么用和容易踩的坑）。如果你的 agent 从 `~/.agents/skills/` 读技能，装上它：

```bash
ln -s ~/zcode-bridge/skills/zcode-bridge ~/.agents/skills/zcode-bridge
```

让 agent 直接读 `README.md` 也完全可以。

## 命令参考

| 命令 | 作用 |
|---|---|
| `run [text] [选项]` | 跑一个任务，等待结束，打印结果 |
| `start [text] [选项]` | 后台跑一个任务，立即返回 `runId` |
| `wait [runId] [--timeout S]` | 等后台任务结束并打印结果；省略 runId 表示最近一次 |
| `status [runId]` | 当前状态、最近进度；已结束则附带结果 |
| `log [runId] [--follow] [--tail N]` | 以纯文本看进度；`--follow` 持续跟随 |
| `stop [runId]` | 中止任务；agent 会以"已取消"收尾。任务在 `stop` 到达前已经结束的话，直接打印任务自己的结果，不会改写成"已中止" |
| `list [--limit N]` | 最近的运行记录，新的在前 |
| `show [runId]` | 结果 + 完整对话记录（含每一步工具调用的输入输出） |
| `sessions [--cwd DIR] [--limit N]` | ZCode 里已有的会话，用来找 `--session` 的 id |
| `mcp status [--cwd DIR]` | ZCode 在该目录下看到的 MCP server，以及工作区 server 的授信状态（只读） |
| `mcp trust <name> [--cwd DIR]` | 信任工作区配置里声明的一个 server（等价于在桌面 app 里点"信任"） |
| `mcp untrust <name> [--cwd DIR]` | 撤回该信任 |
| `doctor [--no-probe]` | 环境自检；默认会真实拉起一次 agent 验证（不调用模型） |

`run` / `start` 的选项：

| 选项 | 说明 |
|---|---|
| `--cwd <dir>` | 任务的工作目录，必须是已存在的目录。默认当前目录 |
| `--mode <mode>` | `plan` / `build` / `edit` / `yolo` / `guarded`，新会话默认 `guarded` |
| `--session <id>` | 续接已有会话，而不是新建 |
| `--model <sel>` | `providerId/modelId`，可加 `$档位`，如 `bigmodel-api/GLM-5.4$low`。不带 `$档位` 时 GLM-5.4 用 `high`（ZCode 自己的默认是 `max`），其他模型用 ZCode 的默认档位。不传时用你在 ZCode 里的默认模型——本机是 GLM-5.4，所以同样是 `high`。`account:<套餐>/<模型>` 形式的 id 也可以 |
| `--thought-level <lvl>` | 思考深度（模型支持的档位）。没传 `--model`、或 `--model` 没带 `$档位` 时生效；两处都写了档位，以 `$档位` 为准 |
| `--permission-policy <allow\|deny>` | 需要授权的模式下如何应答，默认 `allow` |
| `--timeout <sec>` | 超时后中止任务，`0` 为不限（默认） |
| `--mcp-config <file>` | 额外的 MCP server，`{"mcpServers": {...}}` 格式，按用户级对待 |
| `--no-user-mcp` / `--no-workspace-mcp` | 不带入用户级 / 工作区级的 MCP server |
| `--no-account-models` | 不把 `account:<套餐>/<模型>` 这组模型交给会话（默认开启，见"账号与模型"）。关掉后，`.zcode/agents/*.md` 里 `model` 写成 `account:` 的角色启动不了 |
| `--trust-workspace-mcp` | 信任 `<cwd>` 配置里声明、且尚未授信的 MCP server。会把授信**写进 ZCode**并一直生效，所以默认不做 |
| `--reply-language <text>` | 覆盖"回复语言"设置（默认沿用桌面 app 的设置） |
| `--record-wire` | 把原始协议报文写到 `wire.ndjson`（调试用）。不含 `stream.chunk` 遥测帧——ZCode 每个流式分片发一条，占条数的九成以上；文件第一行有说明，其余帧原样记录。2026-12-10 实测一次 2 小时 14 分的剧本运行：全量记录是 284 MiB，按那份记录去掉这些帧是 41 MiB |
| `--quiet` | stderr 不输出进度 |
| `--compact` | JSON 压成一行 |
| `--debug` | 出错时在 stderr 打印堆栈 |

任务文本有三种给法：直接当参数（多个参数会以空格拼接）、`--file <路径>`、或用 `-` 从 stdin 读（适合长 prompt）：

```bash
$B run - --cwd ~/code/my-repo <<'EOF'
检查 src/api 目录下所有未处理 promise 拒绝的地方，
逐个修复，最后运行 npm test 并汇报结果。
EOF
```

## 退出码

| 码 | 含义 | 怎么处理 |
|---|---|---|
| `0` | 任务成功（`state: "completed"`） | 读 `response`。agent 说"工具不存在/做不到"时也是 0，某一步被策略拒绝时也是 0，这时看 `warnings` |
| `1` | 任务失败：agent 报错、会话无法续接、后台进程异常退出、agent 进程在任务中途退出 | 读 `error`，可用 `--session` 追问或换新会话重试 |
| `2` | 用法错误：参数、目录、任务文本 | 读 `error.message`，改命令；不会启动 ZCode |
| `3` | 环境问题：找不到 ZCode 或模型配置 | 跑 `doctor` |
| `4` | 超时被中止（`state: "timeout"`） | 先读 `response`，可能已经是一份完整的回答；再加大 `--timeout`，或改用 `start` + `wait` |
| `5` | 被手动中止（`state: "stopped"`） | — |
| `6` | 找不到该 runId | 用 `list` 查 |

`4` 和 `5` 表示任务真的被中止了。中止请求（`stop`、Ctrl-C、SIGTERM、`--timeout` 到点）到达时这一轮已经结束、桥接还在收尾的话，报告和退出码都是任务自己的，不会被改写成 `timeout` 或 `stopped`。

有一处不同：提示词那一轮已经结束、agent 派出的后台任务还在跑的时候（桥接在等它们回报），`stop` 让任务以 `stopped` 收尾，`response` 保留 agent 到那时为止的回答，好让调用方知道任务走到了哪一步。

## 结果文档

`run` 和 `wait` 打印的、以及 `result.json` 里保存的，是同一个文档。下面是一份真实输出，只把长字符串和路径截短了（`(…)` 处）：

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

`wire` 只在带 `--record-wire` 时出现。记录目录默认在 `~/.zcode-bridge/runs/` 下。

`wire.ndjson` 一行一帧：`{"t": …, "dir": "in" | "out", …报文本身}`，凭据应答里的密钥写成 `<redacted>`。第一行是 `dir` 为 `"note"` 的说明，不是帧：agent 每个流式分片发一条的 `stream.chunk` 遥测通知不记录，它们占条数的九成以上。

示例里 `warnings` 的那一条来自当时的套餐限流（见"子代理与后台任务"）：这次任务本身没有用到需要授权的操作，也没有子代理，所以 `permissions` 为空、`subagentUsage` 为 `null`。

| 字段 | 说明 |
|---|---|
| `schema` | 结果文档的版本，现在是 `zcode-bridge/run-result/1`。新增字段时这个值不变，读的一方忽略不认识的字段即可；删改字段或改语义才换新值 |
| `state` / `ok` / `exitCode` | `completed` 成功；`failed`、`stopped`、`timeout` 都算未完成（`ok: false`） |
| `response` | agent 的最终回复文本。有后台任务时，是等它们回报之后 agent 最后的回答。被中止时可能为空或不完整 |
| `resultType` | ZCode 的原生结论：`success`、`cancelled`、`failed`、`error_max_turns` 等 |
| `error` | 失败原因。任务内失败是 `{message, code, turnPhase}`；任务没开始时是 `{kind, message, code, data}` |
| `sessionId` | ZCode 会话 id，续接时传给 `--session` |
| `mode` | 你请求的模式。续接会话且没传 `--mode` 时为 `null` |
| `model` | 这一轮实际使用的模型和思考档位。不带 `--model` 的新会话用你在 ZCode 里的默认模型（本机是 GLM-5.4，档位 `high`）；续接的会话保留它原来的模型，除非传了 `--model` 或 `--thought-level` |
| `permissionMode` / `planMode` / `effectiveMode` | ZCode 报告的权限模式 / 本次是否请求了 plan / **实际生效的模式，判断用这个**。plan 是加在权限模式上的一层，plan 会话的 `permissionMode` 是 `build`、`planMode` 是 `true`、`effectiveMode` 是 `"plan"` |
| `toolCalls[]` | 这次任务里的每一次工具调用，各轮合计：工具名、可读标题、输入、输出（超过 4000 字符会截断，完整内容用 `show` 看）、状态、耗时。调用失败时 `status` 为 `error`，`output` 是错误信息（例如子代理起不来时的 `Cannot start subagent: …`）。子代理自己的调用也在其中，`agentType` 是它的角色名（如 `poteto-worker`）；主 agent 自己的调用 `agentType` 为 `null` |
| `turnCount` | 这次任务跑了几轮。agent 派了后台任务时，每份回报会让它再开一轮，桥接等到最后一轮结束才返回，所以 `response` 是 agent 最后的回答（见"子代理与后台任务"） |
| `fileChanges[]` | 这次任务里主 agent 改动过的文件及增删行数，各轮合计 |
| `permissions[]` | 需要授权时，被问到的操作和桥接给出的答复（`decidedBy` 是 `policy:allow` / `policy:deny` / `plan` / `hook`）。每次请求都在 `warnings` 里有一条汇总 |
| `questions[]` | agent 的提问或计划审批，以及如何收场 |
| `warnings` | 没有中止任务、但会影响你怎么读这一轮的提示。一是 ZCode 请求过确认的操作：被策略自动批准的一条，被拒绝的一条。二是为什么某个工具用不了：桥接没能带入的 server、ZCode 未授信的工作区 server 等。三是 `account:` 模型没能交给会话时的说明（见"账号与模型"）。四是 ZCode 重试过的模型请求，例如几个子代理同时启动时撞上的套餐限流（见"子代理与后台任务"）。任务没做成时先看这里 |
| `mcpServers` | 带入会话的 MCP server，写作 `作用域:名称`。插件自带的 server 不在此列，它们总是随会话加载 |
| `mcpUntrusted` / `mcpTrusted` | 因未被授信而没有连接的工作区 server / 本次运行授信的 server。各项含 `name`、`sourcePaths`、`display`（ZCode 给人看的声明摘要） |
| `usage` / `durationMs` | 主会话的 token 用量与耗时，各轮合计。子代理自己的用量不在 `usage` 里，在 `subagentUsage` 里 |
| `subagentUsage` | 子代理自己的模型请求用了多少，字段与 `usage` 相同，来自 ZCode 的遥测（实测，ZCode 0.18.4：一次运行里六个子代理按会话加总的数，与 ZCode 自己给它们记的账逐项相同）。只算到运行结束为止已经完成的请求；没有子代理、或 ZCode 没有报遥测时为 `null`。主会话里不属于任何轮次的请求（例如生成标题）不在任何一项里 |
| `hostRequestsNotServed` | agent 向 host 发出、但桥接没有实现的请求（见"已知限制"） |
| `agent` | 实际启动的是哪个 ZCode：来源、`zcode.cjs` 路径、app 路径 |
| `files` | 本次运行的记录文件：`request` / `status` / `events` / `log` / `result` 各自的路径（带 `--record-wire` 时还有 `wire`），以及目录 `dir` |

`show <runId>` 输出的文档多一个 `transcript` 字段：按顺序列出每条用户消息、助手回复和工具调用（含完整输入输出）。

**没有进入任务阶段的错误**（用法、环境、找不到 run）同样是 JSON，形如 `{ "state": "failed", "ok": false, "exitCode": 3, "error": { "kind": "environment", "message": "…" }, "hint": "…" }`。`error.kind` 常见值：`usage`、`environment`、`resume-failed`（`--session` 的 id 不存在）、`run-not-found`、`worker-lost`（后台进程异常退出）、`timeout`、`mcp-trust`（ZCode 没有接受授信变更）。

## 无人值守时的行为

桥接启动的任务没有人坐在前面点"允许"，所以凡是桌面 app 会弹窗的地方，这里都有确定的默认行为。

### 模式

| `--mode` | agent 能做什么 | 会触发授权请求吗 |
|---|---|---|
| `guarded`（默认） | 同 `yolo`，但明确识别出的危险命令（`rm -rf`、`git reset --hard`、强推等）会请求确认，由下面的策略应答 | 会 |
| `yolo` | 读写文件、执行命令，全程不停，也不记录危险命令 | 不会 |
| `build` | 改动文件前请求确认 | 会 |
| `edit` | 自动应用编辑 | 部分操作会 |
| `plan` | 只读分析并给出方案。写文件、执行命令被 ZCode 直接拒绝（不是询问） | 会请求"批准计划"；非只读的 MCP 工具会请求授权 |

### 权限请求 → `--permission-policy`

需要授权时由策略应答，默认 `allow`（只批准当次，不写入任何"以后都允许"的规则），每次都记录在结果的 `permissions[]` 里。传 `--permission-policy deny` 则一律拒绝，并在拒绝理由里告诉 agent"没人能批准，请换办法或如实汇报做不到"。

所以只把模式改成 `guarded` 拦不住任何东西：确认请求会被自动批准，任务照常进行，区别只是危险命令有了记录。要真正拦住，得同时传 `--permission-policy deny`。

**拒绝不改变这一轮的结果。** 实测（ZCode 0.18.4）：`--mode guarded --permission-policy deny` 拒掉一条 `rm -rf` 之后，agent 没有换命令绕过，它建好了任务里的另一个文件，并在回复里写明目录没有删。这一轮仍然是 `ok: true`、退出码 0。因此每次授权请求都在 `warnings` 里有一条汇总（被策略自动批准的一条，被拒绝的一条；经 `onPermission` 由人批准的不算），只看退出码的调用方靠它发现任务没做完。

**`guarded` 的名单是 ZCode 定的**（按源码，未逐项实测）：带 `-r`、带通配符或一次删多个路径的 `rm`，`find -delete` 和 `find -exec`，`git reset --hard`、`git clean -f`、`git push --force`、`git checkout -f`、`git restore .`、`git stash clear`、`git worktree remove`，`dd`、`mkfs`、`mount`，以及带 `--delete` 的 `rsync`。以 `bash -c`、`python`、`node`、`eval` 开头的命令不在名单里。它防的是手滑，防不了有意绕过的 agent。

### agent 提问 → 自动继续

agent 调用 AskUserQuestion 时，桥接立即以"用户未回答，请用最佳判断继续"作答。这与 ZCode 自己"提问 5 分钟后自动继续"的结果相同，只是不等 5 分钟。提问内容记录在 `questions[]` 里，汇报给用户时可以提一句。

### 计划审批 → 计划就是最终回复

`--mode plan` 下 agent 完成方案后会请求批准开始实施。桥接回答"无人值守，不要开始实施，把计划作为最终答复"。所以 `plan` 模式拿到的 `response` 就是计划本身，工作目录不会有改动。

plan 模式下有一处桥接**不**按 `--permission-policy` 走：ZCode 对非只读的 MCP 工具是"询问"，并且刻意不提供"始终允许"——它要的是人的逐次批准。无人可问，所以即使策略是 `allow`，这类请求也被拒绝（`decidedBy: "plan"`）。提供了人工转发的 `onPermission`（见"作为 Node 库使用"）时仍由人决定。

### 续接会话时的模式

新建会话默认 `guarded`，不沿用 `zcode --prompt` 的默认 `yolo`：两者能做的事相同，区别是 `guarded` 会把 ZCode 认定为危险的命令记下来。续接会话时**保留该会话原本的权限模式**，除非你显式传 `--mode`。原因：ZCode 的"切换模式"会顺带把它写成该项目的默认模式，桥接不该在无人值守时悄悄改掉你桌面端的默认值。

**plan 是例外，它不跨进程保留。** ZCode 只在创建或切换时打开 plan，续接会话时恢复的是权限模式。所以：

```bash
$B run "给出方案" --cwd ~/code/my-repo --mode plan            # 只读，response 是计划
$B run "按你的计划实施" --cwd ~/code/my-repo --session <id>   # 没带 --mode：build 模式，会改文件
$B run "计划再细化一点" --cwd ~/code/my-repo --session <id> --mode plan   # 仍然只读
```

不带 `--mode` 续接一个 plan 会话，就等于**批准实施**。如果这不是你的本意，桥接会在 `warnings` 里提醒（仅当之前那次 plan 运行也是桥接发起的）。

`planMode` 为 true 的依据是"本次传了 `--mode plan`"，不是 ZCode 报告的状态——协议里读不到 plan，plan 会话的 `permissionMode` 显示为 `build`。判断用 `effectiveMode`。

### 模型与思考档位

ZCode 给没指定档位的模型配它最高的档位，GLM-5.4 就是 `max`（ZCode 0.18.4 实测）。桥接替你把 GLM-5.4 降到 `high`：**这是桥接的选择，不是 ZCode 的默认**。想用 `max` 要写明——`--thought-level max`，或 `--model 'bigmodel-api/GLM-5.4$max'`。其他模型不带档位时用 ZCode 自己的默认档位。

| 写法 | 结果 |
|---|---|
| `--model bigmodel-api/GLM-5.4` | GLM-5.4，`high` |
| `--model bigmodel-api/GLM-5.3` | GLM-5.3，ZCode 的默认档位（`max`） |
| `--model 'bigmodel-api/GLM-5.4$low'` | 你给的档位 |
| `--model 'account:bigmodel-individual-coding-plan/GLM-5.4'` | 同一个模型的套餐 id（见"账号与模型"），`high` |
| `--model 'bigmodel-api/GLM-5.4$low' --thought-level max` | 两处都有档位时以 `$档位` 为准，这里是 `low` |

- 续接会话时不带 `--model`、`--thought-level`，保留会话原来的模型和档位。
- ZCode 不认的模型或档位是用法错误：退出码 2，任务不启动。带 `$档位` 的交给 ZCode 判定，它的原话在 `error.message` 里；不带档位、又不在会话模型列表里的，`error.message` 直接列出 ZCode 提供的模型。
- 带档位的 id 要加引号，`$` 在 shell 里有特殊含义。
- 桥接选的模型不会被写成项目的"上次使用的模型"：实测 `provider_config.json`、`setting.json` 均无变化。

### 子代理与后台任务 → 等到最后一个回报

`Agent` 工具在 app-server 会话里只有后台模式：调用立刻返回，主 agent 通常随即结束这一轮；子代理完成后，agent 自己再开一轮处理结果，这一轮还可能再派新的后台任务。

桥接把这条链跟到底：

1. 提示词那一轮结束后，读一次会话的后台任务列表（`session/read`）。没有后台任务，任务就此结束。
2. 有任务在运行，或 agent 自己开的轮次正在跑：等待。stderr 写一行 `waiting for background work to report back: …`，之后每 2.5 秒看一次。
3. agent 自己开的轮次结束：以它为准。它又留下了后台任务，回到第 2 步。
4. 没有轮次在跑、没有任务在运行，并且自最近一次"轮次结束或任务完成"起安静了 2.5 秒：任务结束。

所以 `response` 是 agent 最后的回答，`turnCount` 是轮数——派了一个子代理并拿到它的回复，是 2。

实测（ZCode 0.18.4）：

- 子代理在提示词那一轮之后完成的：那一轮 21 s 结束，带子代理答案的那一轮 25–29 s 结束。
- 子代理在提示词那一轮结束**之前** 19.8 s 就完成的：回报的那一轮在前一轮结束后 8 ms 开始。桥接不能只看"任务都完成了没有"，所以有第 4 步的安静窗口。窗口取 2.5 秒的依据：三次真实运行里，回报的那一轮在"轮次结束或任务完成"之后 3、4、8 ms 开始。
- `usage` 和 `durationMs` 是主会话各轮的合计。子代理自己的用量在 `subagentUsage` 里，来自 ZCode 的遥测：2026-12-10 的一次运行里，主会话的遥测加总与 `usage` 逐项相同，六个子代理的遥测加总与 ZCode 自己给每个子代理记的账逐项相同。
- **agent 自己开的轮次有三种来源**，桥接一样地等：子代理完成后的回报；运行中的子代理发给主 agent 的消息（子代理调用 `RespondToCoordinator` 时，主会话立刻开一轮）；ZCode 的停滞报告——某个后台子代理 15 分钟没有进展时报一次，报告里写明还安静的话约 30 分钟后再报。“没有进展”按完成的模型请求和工具调用算，所以一个推理很久的模型请求也会触发它。
- 后台任务不只有子代理：主 agent 放到后台的 shell 命令在同一个任务列表里，同样等。

**等待没有上限。** 只要还有后台任务在运行，桥接就一直等。主 agent 收到停滞报告后可以决定不再等某个子代理，却不停它，那样任务会一直等到它结束。会派很多子代理的任务请带 `--timeout`（建议 `14400`，即 4 小时：实测一次 arena 用了 2 小时 14 分，超时应当明显长于预期，只兜真正的卡死），或者用 `start` + `status` 看着进度、必要时 `stop`。桥接自己的默认值保持不限时：设默认值会误杀正常的长任务。

超时到点时，如果主 agent 已经写完最终回答、只是没停掉的后台任务还在跑，`state` 是 `timeout`、退出码 4，但 `response` 里就是那份回答（按"`response` 保留 agent 到那时为止的回答"这条规则；这种具体情形没有在真实 ZCode 上专门实测）。调用方遇到退出码 4 应当先读 `response`。

**并发会撞套餐限流。** 几个会话同时请求时，模型请求会以 HTTP 429 失败，ZCode 自己退避重试（实测 1–58 秒，最多 11 次）。重试成功不影响任务，报文里只有遥测看得到。桥接每看到一次重试写一行进度：

```
⚠ model request rate-limited (HTTP 429) · poteto-agent · attempt 3 of 11 · again in 6.7 s
```

结束时在 `warnings` 里汇总成一条。2026-12-10 那次运行（见下）里共重试了 119 次，最多的一次试到第 10 次；套餐忙的时候，一个顺序执行的简单任务也会被重试几次（实测 6 次）。

各种收场：

- **后台任务迟迟不结束**：没有上限，见上；带 `--timeout` 或用 `stop`。
- **回报的那一轮失败**：任务算失败，退出码 1，和提示词那一轮失败一样。
- **等后台任务时 `stop` 或 `--timeout` 到点**：任务以 `stopped` / `timeout` 收尾，退出码 5 / 4，`response` 保留 agent 到那时为止的回答。回报的那一轮恰好在 stop 落下之后才开跑的情况也算停下：桥接一听到它开跑就把 stop 送给它（这曾是一个漏洞，由形式化检验发现，见 [`.agents/skills/verify-lifecycle/SKILL.md`](.agents/skills/verify-lifecycle/SKILL.md) 的 F9）。后台任务活在 agent 进程里，桥接结束时就关掉这个进程。实测（2026-12-09）：子代理在前台跑一个 150 秒的脚本时 `stop`，运行以 `stopped` 收尾，脚本没有留下。
- **回报的那一轮正在跑时 `stop`**：桥接请 agent 停下那一轮，和停提示词那一轮一样。
- **后台任务结束了，agent 却始终没有为它开新轮次**（真实 ZCode 上没有观察到过）：安静 2.5 秒后任务结束，`response` 是主 agent 到那时为止的回答，`turnCount` 为 1，退出码 0。

### 一次会层层委派的剧本：arena（2026-12-10 实测）

用 pstack 的 `/arena` 经桥接跑了一个真实任务：给一个零依赖的 Node 项目写重试模块，带测试。工作区是装了 pstack 的临时 git 仓库，默认的 `guarded` 模式，没带 `--timeout`，`start` 之后用 `status` 观察到最后。

| | |
|---|---|
| 总时长 | 2 小时 14 分（09:43:23 → 11:57:13）。主 agent 的 7 轮合计 68.5 分钟，其余时间在等后台任务 |
| 轮次 | 7 轮：提示词那一轮、3 次子代理完成的回报、2 次停滞报告、1 次子代理发来的进度消息 |
| 子代理 | 6 个：5 个候选（各自在一个 git worktree 里实现）和 1 个交叉评审 |
| token | 主会话 1,674 万（88 次请求），子代理 2,294 万（179 次请求），合计约 3,968 万。其中输出 71 万，其余基本是缓存命中的输入 |
| 限流 | 119 次模型请求以 429 失败后被 ZCode 重试：评审角色 52 次、主会话 36 次、另一个角色 31 次 |
| 工具调用 | 488 次（主 agent 163 次），其中 6 次失败——读不存在的文件、编辑时找不到原文——都由 agent 自己接着处理 |
| 结果 | `completed`，退出码 0，`warnings` 为空（这次运行早于桥接汇总限流重试；按现在的代码，这里会有上面那一条）。最终产物在仓库里：`node --test` 53 个测试全过（Node 26 和 Node 20），另外做的真实定时器冒烟测试也通过 |

| 子代理 | 角色与模型 | 用时 | token | 交付的测试数 |
|---|---|---|---|---|
| 候选 2 | `poteto-reviewer` · GLM-5.3 | 12 分钟 | 91 万 | 20 |
| 候选 5 | `poteto-reviewer` · GLM-5.3 | 25 分钟 | 67 万 | 37 |
| 候选 4 | `poteto-reviewer` · GLM-5.3 | 36 分钟 | 160 万 | 25 |
| 候选 1 | `poteto-agent` · GLM-5.4 | 84 分钟 | 948 万 | 44 |
| 候选 3 | `poteto-agent` · GLM-5.4 | 88 分钟 | 745 万 | 41 |
| 交叉评审 | `poteto-reviewer` · GLM-5.3 | 16 分钟 | 283 万 | — |

最值得知道的几点：

- **GLM-5.4 在 `high` 档当候选，又慢又贵，评分却最高。** 工作区的 pstack 配置里 arena 的两个席位是 GLM-5.4 和 GLM-5.3，主 agent 据此派了两个 GLM-5.4 候选和一个 GLM-5.3 候选。两个 GLM-5.4 候选都被 ZCode 报告停滞（15 分钟没有进展），到半小时以后才写出第一个文件。其中一次模型请求连续推理了 1,070 秒、输出 69,930 个 token，结束时它还没有写出任何文件。它们最终都交付了（第 84、88 分钟），token 是 GLM-5.3 候选的 4.7–14 倍。两处评分却都把它们排在前两名：主 agent 的评分（满分 25）是候选 1 得 24、候选 3 得 20.5，GLM-5.3 的三个候选是 19、17、11；交叉评审推荐候选 3，候选 1 第二。慢和贵不等于差，所以工作区的席位配置不改。
- **主 agent 的应对是对的。** 第一次停滞报告之后，它在 GLM-5.3 上补发了两个候选，没有杀掉停滞的那两个。每收到一个候选，它都完整读一遍，并用自己写的探测脚本在真实定时器下逐项实测，列成对照表——五个候选的测试都全绿，实测却发现候选 2 的默认用法在普通脚本里根本跑不完，中止时还会让进程崩溃。最后它选候选 1 为基准，从候选 3 移植了五处长处；交叉评审推荐的是候选 3，主 agent 写明了自己不采纳的理由。
- **换厂商的交叉评审没有做成。** arena 要求评审和主 agent 不同厂商，而这里只有一个厂商的模型可用；评审模型还是其中三个候选的作者。主 agent 在结论里如实写了。
- **`response` 是主 agent 最后的回答**（含合成说明和留给用户的几个决定），不是中间那句“已在后台启动”。

这是一次运行、一个任务的观察，不是对这些模型的定论。桥接这边全程只是在等：每次主 agent 的一轮结束就重读任务列表，共 1,552 次，没有截断，也没有多等。

### 账号与模型

`.zcode/agents/*.md` 里角色代理的 `model` 通常写成 `account:<套餐>/<模型>`。`zcode app-server` 启动的 agent 自己没有账号，这组 id 不存在，这样的角色启动时报 `Account connection unavailable`。

桌面 app 分两步把账号交给 agent，桥接做同样的两步，用的都是 ZCode 已经存放在磁盘上的东西，不读桌面端的登录态（OAuth 令牌等）：

1. 告诉 agent"个人编程套餐存在，并且是当前套餐"（`provider/updateAccountConfig`，不含任何密钥）。
2. agent 为一次模型请求来要凭据时（`interaction/requestProviderRuntimeHeaders`），把 `bigmodel-api` 这条配置里的套餐密钥交给它。这个密钥是桌面 app 写进 `~/.zcode/v2/provider_config.json` 的。

默认开启，`--no-account-models` 关闭。开启后：

- 会话的模型列表里多出 `account:bigmodel-individual-coding-plan/` 下的三个 id，`model` 写成这样的角色代理可以启动并完成（实测：`poteto-worker`，模型 `account:bigmodel-individual-coding-plan/GLM-5.3-Flash`）。
- 新会话不带 `--model` 时，默认模型变成 `account:bigmodel-individual-coding-plan/GLM-5.4`，因为 ZCode 把这个系列排在前面。它和 `bigmodel-api/GLM-5.4` 是同一个模型、同一个接口、同一把密钥。
- **密钥只出现在给 agent 的应答里**。结果文档、事件、日志里都没有它；`--record-wire` 记下的报文里那一处写成 `<redacted>`。有单元测试守着这一点。

没有生效时不会静默：桥接核对会话的模型列表，`account:` 模型不在其中就在 `warnings` 里写明原因。排查入口是 `doctor` 输出里的 `provider.accountModels`，它只说密钥来自哪里，不含密钥本身。

没有覆盖到的：闲时套餐、高速卡、团队套餐、z.ai 账号。它们在别的接口上，这把密钥能不能用没有试过；agent 为其他套餐来要凭据时，桥接照协议回答"没有凭据"，那次模型调用按 ZCode 自己的逻辑失败。

## MCP

会话里的 MCP server 有四个来源：

| 来源 | 默认 | 说明 |
|---|---|---|
| 插件自带 | 自动加载，不受选项影响 | 已安装插件（如 image-generation、documents）带的 server |
| 用户级 | 自动带入 | `~/.zcode/cli/config.json` 的 `mcp.servers`（没有则读 `~/.agents/mcp.json`）。`--no-user-mcp` 排除 |
| 工作区级 | **未授信的不连接** | `<cwd>/.zcode/config.json`（没有则读 `<cwd>/.agents/mcp.json`）。`--no-workspace-mcp` 排除 |
| `--mcp-config <file>` | 带入 | 调用方显式给的，按用户级对待，同名时覆盖以上两类 |

**工作区授信。** 工作区配置里的一条 MCP 声明就是一条要执行的命令，所以 ZCode 只在用户信任过"这一份声明"之后才连接它，桌面 app 里也是这样。桥接不会替你做这个决定：

- 默认：未授信的 server 不连接，agent 看不到它的工具。结果里 `mcpUntrusted` 和 `warnings` 会写明是哪一个，退出码仍是 0。
- `--trust-workspace-mcp`：本次运行里把 `<cwd>` 声明的、尚未授信的 server 全部授信。授信由 ZCode 自己记录（`~/.zcode/security/workspace-mcp-trust-v1.json`，按声明的摘要绑定，配置一改就失效），**之后桌面 app 和桥接都一直信任**，直到被撤销。只对你信得过的仓库用。
- 想精确操作：`mcp status` 看状态，`mcp trust <name>` / `mcp untrust <name>` 增撤单个 server。

```bash
$B mcp status --cwd ~/code/my-repo                 # 哪些 server、各自是否受信任
$B run "..." --cwd ~/code/my-repo                 # warnings: server "x" 未授信，未连接
$B run "..." --cwd ~/code/my-repo --trust-workspace-mcp
$B mcp untrust x --cwd ~/code/my-repo             # 反悔
```

在桌面 app 里对同一个本地目录授过的信，桥接直接认，反之亦然。

**MCP 工具是延迟连接的。** server 在会话启动后才开始连接，agent 最初的工具列表里没有它的工具，要先等一下（它有内置的 `WaitForMcpServers`）。任务依赖某个 MCP 工具时，在提示词里写明"如果工具还没出现，先等它连上"；否则 agent 可能直接回答"工具不存在"（实测发生过，而且此时退出码是 0）。

## 后台任务与运行记录

`start` 会启动一个独立的后台进程，它拥有自己的 ZCode agent 进程，启动它的 shell 退出也不受影响。所有状态都落在文件里，没有守护进程、端口或 socket：

```
~/.zcode-bridge/runs/<runId>/
  request.json   任务请求
  status.json    生命周期状态（原子写入，可从别的进程轮询）
  events.ndjson  进度事件，一行一个 JSON
  worker.log     可读的进度日志 + agent 的 stderr
  result.json    最终结果（含 transcript）
```

- 运行记录默认保留 14 天，之后在下次 `start` / `run` / `list` 时清理（`ZCODE_BRIDGE_RETENTION_DAYS`，`0` 关闭）。
- 目录权限为 `0700`，文件 `0600`：里面有 prompt、工具输入输出，可能包含代码里的敏感内容。
- 后台进程异常退出（被 kill、机器重启）时，`wait` 会检测到并返回 `worker-lost`。agent 进程在管道断开后会自行终止正在执行的任务。

## 配置

全部通过环境变量，通常一个都不用设：

| 变量 | 用途 |
|---|---|
| `ZCODE_APP` | ZCode.app 的路径。设置后不再查找默认位置 |
| `ZCODE_CLI_ENTRY` | 直接指定要启动的入口（`zcode.cjs`）的路径，优先于自动找到的 ZCode.app。入口用运行桥接的那个 Node 执行 |
| `ZCODE_BRIDGE_NODE` | 指定运行桥接的 Node 可执行文件 |
| `ZCODE_BRIDGE_HOME` | 运行记录的根目录，默认 `~/.zcode-bridge` |
| `ZCODE_BRIDGE_RETENTION_DAYS` | 运行记录保留天数，默认 14 |
| `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` / `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` | 覆盖模型配置文件的位置；桥接默认会自动定位 |

其余环境变量原样传给 ZCode（代理设置、`ZCODE_BASE_URL` 等）。桥接会剔除把子进程绑到"另一个 ZCode 会话 / host"上的变量（如 `ZCODE_SESSION_ID`、`ZCODE_OFFICIAL_ENDPOINT*`、`ZCODE_CUA_*`），所以从 ZCode 自己的终端里调用也没问题。

agent 的 shell 继承桥接进程的 `PATH`。调用方的环境很干净时（例如只给了 `PATH=/usr/bin:/bin`），agent 的 shell 里就没有 `node`、`git` 这些工具。实测（2026-12-10）主 agent 和它派的子代理自己找到了 `/opt/homebrew/bin/node`，但这靠的是模型，不能指望；环境干净时，在任务文本里写明工具在哪里。

桥接会镜像桌面 app 的这些设置，让发起的会话和桌面里创建的行为一致：Memory 开关、增强搜索、工具搜索、提问自动继续、回复语言（读 `~/.zcode/v2/setting.json`）。`doctor` 的输出里可以看到实际读到的值。

## 工作原理

```
zcode-bridge run/start
  │  定位 ZCode.app、模型配置文件、桌面设置        src/env.js  src/settings.js
  │  收集要带入会话的 MCP server                   src/mcp.js
  │  启动 agent（与桌面 app 相同的命令行）
  ▼
ZCode Helper (ELECTRON_RUN_AS_NODE) zcode.cjs app-server --stdio
  │  NDJSON over stdio                             src/protocol.js
  │  provider/updateAccountConfig → 套餐模型可用     src/account.js
  │  mcp/list（只读）→ 查看工作区 MCP 的授信状态     src/mcp.js
  │  session/create 或 session/resume              src/session.js
  │  session/setModel / setThoughtLevel（选了模型或档位时）
  │  session/subscribe → session/send
  │  一边收事件，一边应答 agent 的反向请求           src/host.js
  │  turn.completed → 有后台任务就等它们回报的那一轮  src/session.js
  │  session/messages
  ▼
结果文档                                         src/bridge.js  src/result.js
```

关键点：这个协议是**双向**的。agent 会反过来请求 host（比如"这个会话的运行参数是什么"），不答应的话建会话会直接超时失败。桌面 app 就是靠回答这些请求把设置传给 agent 的，桥接做的是同一件事。完整说明见 [docs/protocol.md](docs/protocol.md)。

## 已知限制

这些是实测或读源码确认的边界，不在上面的"验证环境"里保证：

1. **桌面 app 左侧栏里看不到桥接发起的会话。** 会话确实保存在 ZCode 的共享会话库里（可以用 `sessions` 列出、用 `--session` 续接），但桌面 app 的列表来自另一个由它自己维护的索引，实测（4.2.0）不会实时收录。桌面 app 重启后是否导入，未验证。
2. **插件自带的 MCP server 不一定都连得上。** 本机 13 个插件 MCP server 里，实测 10 个在桥接会话中正常连接，3 个失败：`video-agent-kit:runtime`、`video-agent-kit:video-edit`（连接被关闭）和 `lovable`（协商超时）；失败原因没有定位。另外，官方插件的 server 连接时可以向桌面 host 索取身份头（`interaction/requestOfficialMcpAuthHeaders`），桥接给不出，需要它的 server 用不了。结果里的 `hostRequestsNotServed` 列出了哪些请求没被应答。模型调用、文件读写、shell、技能不受影响。
3. **依赖桌面加密凭据的 MCP OAuth server 无法认证**（解密凭据的请求 `interaction/requestCredentialCipher` 需要桌面 host，桥接未实现）。
4. **账号模型只覆盖个人编程套餐**（2026-12-09 实测）。桥接让 `account:bigmodel-individual-coding-plan/*` 可用的做法（见"账号与模型"）只试过它和 `bigmodel-api` 这一对——同一个接口、同一把密钥。闲时套餐、高速卡、团队套餐、z.ai 账号没有覆盖；机器上没有存套餐密钥（只用 OAuth 登录过）时，这组 id 同样不可用，`doctor` 的 `provider.accountModels.enabled` 为 `false`。角色代理（`.zcode/agents/*.md`）里 `model` 写成 `account:` 的因此可以经桥接启动：实测跑通的是 `poteto-worker`，模型 `account:bigmodel-individual-coding-plan/GLM-5.3-Flash`。
5. **项目里声明的 hooks 不会运行**（按源码，未实测）。工作区的 hooks 与工作区 MCP 走同一类授信机制，桥接没有实现 hooks 的授信。
6. **Computer Use、内置浏览器控制** 这类由桌面 host 代为执行的能力不可用。
7. **不支持附件。** 把文件路径写进 prompt，agent 自己会读。
8. **不要续接正在桌面 app 里打开、且正在运行的会话**——两个进程同时驱动同一个会话的情况没有测试过。
9. **成本**：一轮简单任务约 3–8 万 token（绝大部分是缓存命中的系统提示），按你的 ZCode 套餐计费。会派子代理的任务贵得多：2026-12-10 那次 arena 运行约 3,968 万 token，其中子代理占 2,294 万，在结果的 `subagentUsage` 里。几个会话同时请求还会撞套餐限流，ZCode 自己重试，`warnings` 里有次数。
10. **插件钩子可能在任务目录留下文件。** 例如已安装的 video-agent-kit 插件会在会话启动时于工作目录创建 `.video_agent/`。
11. **桥接没法列出它自己解析不了的工作区 MCP 声明。** 桥接只认 `<cwd>/.zcode/config.json`、`<cwd>/zcode.json`、`.agents/mcp.json` 这几个文件。若 ZCode 还从别处读到了工作区声明，那条声明不会被带入，也不会出现在 `warnings` 里；`mcp status` 看到的是 ZCode 自己的完整视图。
12. 只在 macOS 上验证过。ZCode 升级后协议可能变化，升级后先跑一次 `doctor` 和 `npm test`。
13. **四个竞态已知未修**，由形式化检验发现（编号 F3–F6，记录在 `.agents/skills/verify-lifecycle/coverage.json`，都已在真实代码上复现）：
    - 作为库使用、且 `onPermission` / `onUserInput` 钩子会等待时，agent 若在钩子返回前退出，会产生一个未处理的 Promise 拒绝（Node 默认因此终止进程）。命令行不受影响：它不传钩子，应答不等待。
    - 后台进程刚启动、还没把 `pid` 写进 `status.json` 时执行 `stop`，`stop` 会报错退出而后台进程继续跑。经命令行调用很难落进这个窗口：实测 8 次 `start` 后立即 `stop`（两条命令合计约 1.2 秒），`stop` 都拿到了 `pid`。
    - `wait` / `stop` 与后台进程同时写 `result.json` / `status.json` 的两种交错：真实结果被错误文档覆盖，或状态被拉回 `starting`。窗口只有一次文件读写的工夫，只能靠人为交错复现。
14. **后台任务这一条链，实测过的范围。** 桥接等到 agent 处理完后台任务的回报才返回（见"子代理与后台任务"）。实测过的是：一个角色代理、单层委派、读一个文件再回报，两种先后顺序都对；以及整套会层层委派的剧本跑完一次——pstack 的 arena，7 轮、6 个子代理、两种模型的候选和一次交叉评审（见"一次会层层委派的剧本"）。还没有经桥接跑过的：pstack 的其它剧本（swarm 等）；子代理再派子代理的多层委派（arena 的子代理都不再委派）；子代理启动后在中途失败——实测过的失败是子代理起不来，那次 `Agent` 调用是 `status: "error"`，`output` 里是 ZCode 的错误，所以要看 `toolCalls[]` 和 `response`；子代理失败时结果仍可能是 `ok: true`、退出码 0，因为那一轮是主 agent 在报告。另外两点：等待没有上限，卡住的后台任务会让运行一直等下去；等待以 2.5 秒的安静窗口收尾，之后才开跑的汇报轮不会被等到（实测的间隔是 3–8 毫秒）。
15. **GLM-5.4 默认用 `high` 是桥接改的。** ZCode 自己的默认是 `max`。只影响经桥接发起的会话，不改你的 ZCode 设置；要 `max` 见"模型与思考档位"。
16. **额度用完时任务直接失败**，不会排队等：退出码 1，`error.message` 里是 ZCode 的原话和重置时间（2026-12-09 实测：`[1308][已达到 5 小时的使用上限。您的限额将在 2026-12-09 20:38:14 重置。]`）。

## 故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| 退出码 3，`ZCode was not found` | 找不到 ZCode | 安装 ZCode，或设 `ZCODE_APP` / `ZCODE_CLI_ENTRY` |
| 退出码 3，`Built-in provider config not found` | 模型配置文件还没生成 | 启动一次 ZCode 桌面版并登录；或设 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` |
| 退出码 1，`error.kind: "resume-failed"` | `--session` 的 id 不存在或已删除 | 用 `sessions` 查有效的 id |
| 退出码 1，`error.kind: "worker-lost"` | 后台进程异常退出 | 看 `files.log` |
| 退出码 4 | 超时 | 先读 `response`（下面一行说它可能已经完整）；再加 `--timeout`，或用 `start` + `wait` |
| 退出码 0，但 agent 说某个 MCP 工具不存在 | 多半是工作区声明的 server 没被授信，ZCode 没有连接它 | 看 `warnings` / `mcpUntrusted`；`mcp status` 看全貌；信得过该仓库就加 `--trust-workspace-mcp` |
| 退出码 0、`ok: true`，但 agent 说有一步没做 | 那一步被 `--permission-policy deny` 拒绝了。拒绝不改变这一轮的结果 | `warnings` 和 `permissions[]` 里写着是哪一条；批准后重跑时加 `--permission-policy allow` |
| 子代理启动失败，`Account connection unavailable` | 会话里没有 `account:` 模型：带了 `--no-account-models`（这是预期行为，没有警告）；否则是桥接交付的账号状态这版 ZCode 没有采用，或者机器上没有存套餐密钥 | 后两种情况 `warnings` 里写了原因。`doctor` 看 `provider.accountModels`。把 `model` 改成 `bigmodel-api/<模型>` 在哪种情况下都行，见"账号与模型" |
| `response` 是一句"子代理已在后台启动"，`state: "stopped"` 或 `"timeout"` | 等后台任务时被打断了，这不是完成 | 加长 `--timeout`，或给子代理的任务减量 |
| 退出码 4，`response` 却是一份完整的回答 | 主 agent 已经做完，只是一个没停掉的后台任务把运行拖着 | 这份回答可以用；下次带 `--timeout 14400` |
| `response` 是主 agent 的中间话，`state: "completed"`，`turnCount` 为 1 | 后台任务结束了，agent 却没有为它开新轮次（真实 ZCode 上没有观察到过） | 用 `--session` 追问；`show <runId>` 看 `toolCalls[]` 里子代理做了什么 |
| `warnings` 里有一条 `ZCode retried N model requests … rate-limited`，或进度里有 `⚠ model request rate-limited` | 套餐限流：几个会话同时请求时模型请求以 HTTP 429 失败，ZCode 已自己重试 | 不影响结果，只是慢了。少派几个同时跑的子代理；或等一等 |
| 运行一直在 `waiting for background work`，长时间没有新进度 | 有后台任务迟迟不结束，等待没有上限 | `status <runId>` 看最后几行进度；确实卡住就 `stop <runId>`，下次带 `--timeout` |
| 退出码 1，`error.message` 含 `已达到 … 使用上限` | 套餐额度用完了 | 到消息里的时间再跑。`doctor` 不消耗额度 |
| 退出码 2，`ZCode rejected --model …`，或 `--model "…" is not among the models ZCode offers` | 模型 id 或思考档位写错了 | 按 `error.message` 改；带 `$` 的 id 要加引号，见"模型与思考档位" |
| `error.kind: "mcp-trust"` | ZCode 没有接受授信变更 | 配置文件在读取期间变了会这样，重试；否则跑 `doctor` |
| 退出码 1，`error.kind: "agent-exit"`，附有 agent stderr | agent 进程退出了：启动即退出，或在任务进行中退出 | 多为环境问题，跑 `doctor`；对照 [docs/protocol.md](docs/protocol.md) |
| `worker.log` 里有 `task_name_for_pid: (os/kern) failure (5)` | ZCode 自带运行时（Electron）作为 Node 启动时的一行无害日志 | 忽略 |
| stdout 不是合法 JSON | 有别的输出混进了 stdout | 确认只捕获了 zcode-bridge 这一个进程的 stdout；进度在 stderr |

任何不确定的情况：`zcode-bridge doctor` 看环境，`zcode-bridge status <runId>` / `log <runId>` 看任务，`show <runId>` 看完整过程。

## 开发

```bash
npm test                              # 单元测试：不启动 ZCode、不调模型，约 7 秒
ZCODE_BRIDGE_E2E=1 npm run test:e2e   # 端到端：真实启动 ZCode 任务，消耗模型额度和套餐用量，约 8 分钟
npm run verify:lifecycle              # 形式化检验：TLC 穷举 turn 与后台任务的生命周期模型，不启动 ZCode，约 2.5 秒
```

端到端测试会走一遍真实的授信流程：在一个临时目录上授信再撤销，不留下授信记录。它会派一个真实的子代理（角色定义写在临时目录的 `.zcode/agents/` 里，模型是 `account:` id）。

`npm run verify:lifecycle` 用 TLC（TLA+）穷举两套模型——单个 turn 的生命周期，以及 `start` / `wait` / `stop` 与后台进程对 `status.json`、`result.json` 的并发读写——再和 `.agents/skills/verify-lifecycle/coverage.json` 里的记录对比：

- 退出码 `0`：与记录一致。记录里有 4 个已知未修复的问题（F3–F6，见"已知限制"第 13 条），所以输出里有 `BREAKS F3`–`F6` 是正常的。
- 退出码 `1`：出现了记录之外的违规，或某个已记录的问题不再复现。
- 退出码 `2`：TLC 或 Java 跑不起来。需要 Java 11+；首次运行会下载 `tla2tools.jar` 并校验摘要。
- 退出码 `3`：被覆盖的源文件自上次记录后改过。先把模型对照代码更新，确认一致后用 `node .agents/skills/verify-lifecycle/scripts/check.mjs --resync` 更新记录。

怎么读结果、怎么更新模型，见 [`.agents/skills/verify-lifecycle/SKILL.md`](.agents/skills/verify-lifecycle/SKILL.md)。

| 文件 | 职责 |
|---|---|
| `bin/zcode-bridge` | 启动脚本：找 Node 运行时（含 ZCode 自带的），执行 `src/cli.js` |
| `src/cli.js` | 子命令、stdout/stderr 约定、退出码 |
| `src/worker.js` | 后台任务的独立进程 |
| `src/bridge.js` | 一次任务的编排：环境 → agent → 账号模型 → MCP 授信检查 → 会话 → 一轮（含后台任务的回报）→ 结果 |
| `src/session.js` | 建会话 / 续接、选模型与档位、跑一轮并等后台任务回报、把事件整理成结果（子代理的用量和被 ZCode 重试的模型请求读自 ZCode 的遥测） |
| `src/account.js` | 让 `account:<套餐>/<模型>` 可用：交付账号状态、应答凭据请求（密钥不落任何记录） |
| `src/protocol.js` | 协议客户端：分帧、请求响应、反向请求 |
| `src/host.js` | host 侧应答：权限、提问、运行参数、模型请求的凭据 |
| `src/env.js` | 定位 ZCode、模型配置，组装 agent 环境变量 |
| `src/settings.js` | 镜像桌面 app 设置 |
| `src/mcp.js` | 收集 MCP server、处理工作区授信（`mcp/list`、`workspace/mcp/trust`） |
| `src/runs.js` / `src/reporter.js` / `src/result.js` | 运行记录、进度事件与日志、结果文档与退出码 |
| `test/unit/` | 117 个单元测试。`bridge.test.js` 用一个讲同一套协议的假 agent（`test/fixtures/fake-agent.mjs`）跑完整链路，不调模型 |
| `test/e2e/` | 端到端测试 |
| `.agents/skills/verify-lifecycle/` | 形式化检验：TLA+ 模型、TLC 检查与自检脚本、问题回放脚本、同步记录 `coverage.json`。入口是 `SKILL.md` |
| `docs/protocol.md` | 协议笔记：时序、反向请求、事件、模式、MCP、源码位置 |

约定：不改 ZCode 本身；不向桌面 app 的私有数据库写入（唯一落到 ZCode 那边的写操作是被明确要求的 MCP 授信，且经由 ZCode 自己的协议完成）；不读桌面端的登录态，桥接交给 agent 的密钥只有 ZCode 存在磁盘上的那一个套餐密钥，并且只出现在对 agent 凭据请求的应答里；stdout 只输出一个 JSON 文档；所有行为上的默认值在本 README 里有据可查；结果文档是公开契约——新增字段不必改 `schema` 的值（字段表同步更新即可），删改字段或改语义才换新值。

## 作为 Node 库使用

```js
import { runTask } from "~/zcode-bridge/src/index.js";

const result = await runTask({
  text: "修复 src/utils/date.ts 的时区 bug 并跑相关测试",
  cwd: "/path/to/my-repo",
  mode: "build",
  timeoutMs: 20 * 60_000,
  // 把授权请求转给真人（可选）。返回 "allow" / "deny"。
  onPermission: async ({ toolName, input }) => askTheUser(`${toolName}: ${JSON.stringify(input)}`),
  onEvent: (type, data) => {
    if (type === "tool.end") console.error(`${data.tool} ${data.success ? "ok" : "failed"}`);
  },
});
console.log(result.response);
```

`runTask` 解析出的对象与命令行打印的结果文档相同（多一个 `transcript`）。新会话默认用 `guarded`，续接的会话不改动模式，`permissionPolicy` 默认 `allow`，`model` / `thoughtLevel` 与 `--model` / `--thought-level` 同义，`accountModels` 默认 `true`（`false` 即 `--no-account-models`），都与命令行一致。用法和环境问题会以 `BridgeError` 抛出（`error.kind`），agent 进程在任务中途退出时也是（`error.kind: "agent-exit"`）；任务本身失败则正常返回 `ok: false`。传入 `signal` 后中止它，任务以 `stopped` 返回；中止时这一轮已经结束的话，返回的是任务自己的结果。

agent 在任务里派了后台任务（子代理）时，`await runTask(...)` 会等到它们回报的那一轮结束，可能比提示词那一轮长得多；`signal` 在这段等待里同样能中止它。

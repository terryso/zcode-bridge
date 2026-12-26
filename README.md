# zcode-bridge

[English](README.en.md)

zcode-bridge 让外部程序（脚本、其他 agent）在 ZCode（Z.ai 的编程 agent）里发起任务，并拿到结构化的结果。用法上它对应 `claude -p`。它是零依赖的命令行工具，也是 Node 库。它不是 ZCode 官方项目。

验证环境是 macOS arm64，ZCode 桌面版 4.2.0（内置 CLI 0.18.4）。

## 目标

让一段脚本或者另一个 agent 能把一件事交给 ZCode 做，再用程序判断做得怎么样。任务结束时 stdout 只有一个 JSON 文档，里面有 agent 的最终回复、退出状态、每一次工具调用、改动的文件和 token 用量。进度都走 stderr。调用方读退出码和这个文档就够。

## 原理

ZCode 桌面 app 启动一个 agent 进程，用 app-server 协议和它说话。agent 在运行中会反过来请求 host，比如问这个会话的运行参数是什么、请求确认一条命令、为一次模型请求要凭据。zcode-bridge 做的是 host 这一半。它用和桌面 app 相同的命令行启动同一个 agent，所以跑的是真正的 ZCode，用的是你本机的模型配置和设置。

```
zcode-bridge run / start
  │  定位 ZCode.app、模型配置和桌面设置，收集要带入的 MCP server
  ▼
ZCode agent（zcode.cjs app-server --stdio，NDJSON over stdio）
  │  建会话或续接会话，发送任务
  │  一边收事件，一边应答 agent 的反向请求（运行参数、权限、凭据）
  │  有后台任务时，等它们回报的那一轮结束
  ▼
结果文档（stdout 里的一个 JSON）
```

这个协议是双向的。host 不应答这些请求，建会话会超时失败。桌面 app 就是靠回答这些请求把设置传给 agent 的，桥接做的是同一件事。

它不做这几件事：

- 不替用户做信任决定。桌面 app 会弹窗让用户确认的事（权限、计划审批、工作区 MCP 授信），这里要么有本页写明的保守默认值，要么需要显式参数。
- 不修改 ZCode，不写桌面 app 的私有数据库。唯一会写进 ZCode 的操作是被明确要求的 MCP 授信，并且经由 ZCode 自己的协议完成。
- 桌面端的登录态只读。桥接不写 ZCode 的任何文件，也不替用户在账号上创建密钥。
- 交给 agent 的密钥不出现在任何记录里。结果文档、事件、日志和调试用的报文记录里都没有。

协议的逐帧记录、实测时序和源码出处见 [docs/protocol.md](docs/protocol.md)。

## 安装

要求 macOS，装了 ZCode 桌面版，并且登录过至少一次，因为模型配置文件由它生成。系统里不需要 Node.js，没有的话桥接用 ZCode.app 自带的运行时。

```bash
git clone https://github.com/terryso/zcode-bridge.git
cd zcode-bridge
ln -s "$PWD/bin/zcode-bridge" /usr/local/bin/zcode-bridge   # 或者 PATH 里的任何目录
zcode-bridge doctor          # 环境自检，不消耗 token
```

之后的示例都直接写 `zcode-bridge`。没有建软链接时，把它换成仓库里的 `bin/zcode-bridge`。agent 的 shell 里 `PATH` 可能没有这个目录，这时在每一条命令里写全路径，不要指望上一次设置的变量还在：

```bash
/path/to/zcode-bridge/bin/zcode-bridge run "…" --cwd ~/code/my-repo
```

给 agent 看的使用说明在 [skills/zcode-bridge/SKILL.md](skills/zcode-bridge/SKILL.md)。它是英文的，比本页短，只讲怎么用和容易出错的地方。agent 从 `~/.agents/skills/` 读技能的话，装上它：

```bash
ln -s "$PWD/skills/zcode-bridge" ~/.agents/skills/zcode-bridge
```

## 用法

### 给 agent 的最短用法

```bash
zcode-bridge doctor                                  # 环境自检，约 1 秒，不消耗 token
zcode-bridge run "修复 src/utils/date.ts 的时区 bug 并跑相关测试" --cwd ~/code/my-repo
```

`run` 一直阻塞到任务结束。stdout 只输出一个 JSON 文档。stderr 输出进度，可以忽略。判断结果看两处：

1. 退出码。`0` 表示成功，其余见"退出码"。
2. JSON 里的 `ok`、`state`、`response`（agent 的最终回复）、`sessionId`、`toolCalls`、`fileChanges`。

任务的时长可能超过你 shell 的超时时间，这时放到后台：

```bash
zcode-bridge start "重构支付模块并让测试通过" --cwd ~/code/my-repo   # 立即返回 {"runId": ...}
zcode-bridge wait  <runId>                        # 阻塞到结束，打印结果 JSON
zcode-bridge status <runId>                       # 随时看进度
zcode-bridge stop  <runId>                        # 中止任务
```

要继续同一个会话（上下文保留，适合追加修改）：

```bash
zcode-bridge run "给刚才的改动补一个单元测试" --cwd ~/code/my-repo --session <sessionId>
```

给 agent 的七条规则：

- 进程退出码为 0 且 `ok: true` 才算任务成功。`toolCalls` 和 `fileChanges` 记录 agent 实际做了什么，不要只凭 `response` 的措辞下结论。
- 可能超过 shell 超时时间的任务用 `start` + `wait`，不要让 `run` 阻塞你的 shell。
- 一个会话只处理一条任务线。需要追问就用 `--session`，换了话题就新建会话。
- 默认模式是 `guarded`，agent 不会停下来等授权。它请求确认的危险命令（`rm -rf`、强推等）由桥接自动批准，并记在 `warnings` 和 `permissions[]` 里，汇报时要告诉用户。只想要方案就用 `--mode plan`。续接 plan 会话时要再带一次 `--mode plan`，否则那一轮会改文件。
- 任务没做成时先看 `warnings`。哪些操作被拒绝、哪些危险命令被自动批准，都写在这里。工具用不了最常见的原因有两个：工作区声明的 MCP server 还没有被授信（`warnings` 里写明怎么处理），或者 MCP 工具还没连上（在提示词里让 agent 先等一下）。某份凭据的额度用完时，桥接会自动换到下一份，任务照常完成，这里会有一条说明。用了哪几份额度看 `credentialSources`。
- ZCode 中途问过的问题记在 `questions[]` 里，问完它会按自己的判断继续。你知道答案，就带 `--session` 再跑一轮，把答案写进提示词。
- 可以用 `Agent` 工具派子代理。子代理在后台运行，`run` 要等它们回报、agent 给出最后的回答之后才返回，`response` 就是那个回答。等待没有上限，所以会派子代理的任务（例如 pstack 的剧本）一律用 `start` + `wait`，并带 `--timeout 14400`，也就是 4 小时。一次 arena 实测用了 2 小时 14 分。退出码是 4 时也要读 `response`，因为主 agent 可能已经做完，只是一个没停掉的后台任务让运行迟迟不结束。

### 命令

| 命令 | 作用 |
|---|---|
| `run [text] [选项]` | 跑一个任务，等它结束，打印结果 |
| `start [text] [选项]` | 在后台跑一个任务，立即返回 `runId` |
| `wait [runId] [--timeout S]` | 等后台任务结束并打印结果。省略 runId 表示最近一次 |
| `status [runId]` | 当前状态和最近的进度。已结束的运行附带结果 |
| `answer <runId> <questionId> [-]` | 从 stdin 提交当前待答问题的精确选项 value（当前 0.18.4 原生单选等于 label） |
| `approve <runId> <approvalId>` | 显式批准当前展示的单次 Bash 请求 |
| `deny <runId> <approvalId>` | 拒绝当前展示的请求 |
| `log [runId] [--follow] [--tail N]` | 以纯文本看进度。`--follow` 持续跟随 |
| `stop [runId]` | 中止任务，agent 以"已取消"收尾。任务在 `stop` 到达前已经结束的话，`stop` 直接打印任务自己的结果，不会把结果改成"已中止"。跑这次任务的进程已经不在时，`stop` 不向任何进程发信号，即使它的 pid 已被别的进程占用 |
| `list [--limit N]` | 最近的运行记录，新的在前 |
| `show [runId]` | 结果和完整的对话记录，含每一步工具调用的输入输出 |
| `sessions [--cwd DIR] [--limit N]` | ZCode 里已有的会话，用来找 `--session` 的 id |
| `mcp status [--cwd DIR]` | ZCode 在该目录下看到的 MCP server，以及工作区 server 的授信状态。只读 |
| `mcp trust <name> [--cwd DIR]` | 信任工作区配置里声明的一个 server，等同于在桌面 app 里点"信任" |
| `mcp untrust <name> [--cwd DIR]` | 撤回该信任 |
| `doctor [--no-probe]` | 环境自检。默认会真实启动一次 agent 做验证，不调用模型 |

`run` 和 `start` 的选项：

| 选项 | 说明 |
|---|---|
| `--cwd <dir>` | 任务的工作目录，必须是已存在的目录。默认是当前目录 |
| `--mode <mode>` | `plan`、`build`、`edit`、`yolo` 或 `guarded`。新会话默认 `guarded` |
| `--session <id>` | 续接已有的会话，不新建 |
| `--model <sel>` | `providerId/modelId`，可以加 `$档位`，例如 `bigmodel-api/GLM-5.4$low`。不带 `$档位` 时，GLM-5.4 用 `high`，其他模型用 ZCode 的默认档位。ZCode 自己给 GLM-5.4 的默认是 `max`。不传时用你在 ZCode 里的默认模型。`account:<套餐>/<模型>` 形式的 id 也可以 |
| `--thought-level <lvl>` | 思考深度，取模型支持的档位。没传 `--model`，或者 `--model` 没带 `$档位` 时生效。两处都写了档位时以 `$档位` 为准 |
| `--interactive` | 新会话内等待本机调用方答复普通问题和安全展示的 Bash 审批；不自动批准 |
| `--interaction-timeout <sec>` | 活跃请求的本地截止时间，默认 120 秒，最大 240 秒 |
| `--permission-policy <allow\|deny>` | 需要授权的模式下如何应答。默认 `allow` |
| `--permission-config <file>` | 任务级 JSON 精确授权名单；不匹配则拒绝 |
| `--timeout <sec>` | 超时后中止任务。`0` 表示不限，这是默认值 |
| `--mcp-config <file>` | 额外的 MCP server，格式是 `{"mcpServers": {...}}`，按用户级对待。相对路径按执行命令时所在的目录算 |
| `--no-user-mcp`、`--no-workspace-mcp` | 不带入用户级的 MCP server，或者不带入工作区级的 MCP server |
| `--no-account-models` | 不把 `account:<套餐>/<模型>` 这组模型交给会话。默认开启。关掉后，`.zcode/agents/*.md` 里 `model` 写成 `account:` 的角色启动不了 |
| `--credential <which>` | `account:` 模型的请求消耗哪份额度。`auto` 是默认值，先用个人账号，用不了或额度用完就换 API 密钥。`login` 只用个人账号，`api-key` 只用 API 密钥 |
| `--trust-workspace-mcp` | 信任 `<cwd>` 配置里声明、还没有授信的 MCP server。这条命令把授信写进 ZCode，并且一直生效，所以默认不做 |
| `--reply-language <text>` | 覆盖"回复语言"设置。默认沿用桌面 app 的设置 |
| `--record-wire` | 把原始协议报文写到 `wire.ndjson`，供调试。不含 `stream.chunk` 遥测帧，见 [docs/result.md](docs/result.md) |
| `--quiet` | stderr 不输出进度 |
| `--compact` | JSON 压成一行 |
| `--debug` | 出错时在 stderr 打印堆栈 |

任务文本有三种给法：直接当参数（多个参数会以空格拼接）、`--file <路径>`，或者用 `-` 从 stdin 读（适合长 prompt）：

```bash
zcode-bridge run - --cwd ~/code/my-repo <<'EOF'
检查 src/api 里没有处理的 promise 拒绝，
逐个修好，然后跑 npm test 并报告结果。
EOF
```

任务文本不加引号、中间夹着选项时，结果取决于选项带不带值。带值的选项把它后面那个词当成自己的值：实测 `run fix the --reply-language handling` 跑的任务是"fix the"，回复语言是"handling"，退出码 0。不带值的选项后面还有词时（`run fix the --quiet flag`），命令拒绝执行，因为分不清那些词是文本还是选项，悄悄删短又会跑出另一个任务。文本里有 `--` 开头的词时，把它作为一个带引号的参数，用 `--file`，或者把选项放在文本前面。

使用原轮交互（版本匹配假 app-server 已验证；安装版 ZCode 4.2.1 / CLI 0.18.4 的一次普通单选真实问答已通过；其他审批及竞态路径仍仅离线验证）：

```bash
zcode-bridge start --interactive --mode plan --timeout 300 "先问我要分析什么，再给方案"
zcode-bridge status "$runId"
printf '%s\n' '<精确 option.value>' | zcode-bridge answer "$runId" "$questionId"
zcode-bridge wait "$runId"
```

`status.pending` 给出当前会话和轮次的本地 id、截止时间与可选值；有普通问题时为 `waiting_for_input`，有 Bash 审批时为 `waiting_for_approval`。一组问题逐题答，全部答齐才以原反向 RPC 一次提交；`staged` 只表示暂存，`submitted` 只表示 owner 已接受决定，不是服务端或模型确认。审批需要显式取得用户许可，使用 `approve`/ `deny`。不完整或未知请求、计划审批、MCP 表单、未确认的子会话和后台汇报轮均不批准/不猜答。Plan 返回方案，不开始实施。

交互模式只用于新会话，与权限策略、授权配置、`yolo`、工作区授信修改互斥；仅处理显式到达 host 的请求，不是沙盒。交互运行内关闭 ZCode 提问自动继续（不写桌面设置），本机到期采取保守取消/拒绝。对 `account:` 模型固定凭据，默认 `login`，也可明示 `api-key`；隐式模型不是 account 或指定来源不可用时，发送前拒绝；直接选其他 provider 的模型须明确指定，不允许 `auto`，不因 1308 重发提示词。只通过 stdin 发送普通非秘密选项；交互 wire 仅记帧元数据，不记内容，实时文本/agent stderr 不入记录。

原轮结束、过期或失联后没有待答控制连接；未完成的安全问题记录为 `deferredQuestions`（`disposition: continuation_unavailable`），`continuation.available: false`。ZCode 尚无经验证的最新持久轮锚点和带预期轮次的发送接口，所以没有 `steer` / `continue`，不另开新轮，也不自动重发。普通 `--session` 是明确发起另外一轮的原有命令，不是交互恢复。

### 退出码

| 码 | 含义 | 怎么处理 |
|---|---|---|
| `0` | 任务成功，`state: "completed"` | 读 `response`。agent 说"工具不存在"或"做不到"时退出码也是 0，某一步被策略拒绝时也是 0，这时看 `warnings` |
| `1` | 任务失败，原因是 agent 报错、会话无法续接、后台进程异常退出，或者 agent 进程在任务中途退出 | 读 `error`。可以用 `--session` 追问，或者换新会话重试 |
| `2` | 用法错误，出在参数、目录或任务文本上 | 读 `error.message`，改命令。`run` 和 `start` 都在启动前检查：不会启动 ZCode，也不留下运行记录 |
| `3` | 环境问题，找不到 ZCode 或模型配置 | 跑 `doctor` |
| `4` | 超时后被中止，`state: "timeout"` | 先读 `response`，它可能已经是一份完整的回答。再加大 `--timeout`，或者改用 `start` + `wait` |
| `5` | 被手动中止，`state: "stopped"` | 无 |
| `6` | 找不到该 runId | 用 `list` 查 |

任务结果里的 `4` 和 `5` 表示任务被中止了；但 `wait --timeout` 或 `stop` 自身等待超时的退出码 4 不代表任务结束。若 `stop` 提示未确认，重试 `stop` 或 `wait`，不要把该命令超时当成已停止。中止请求（`stop`、Ctrl-C、SIGTERM、`--timeout` 到点）到达时，如果这一轮已经结束、桥接还在收尾，报告和退出码都是任务自己的，不会被改成 `timeout` 或 `stopped`。

有一个例外。提示词那一轮已经结束、agent 派出的后台任务还在跑时（桥接在等它们回报），`stop` 让任务以 `stopped` 收尾。`response` 保留 agent 到那时为止的回答，调用方由此知道任务进行到了哪一步。

### 结果文档

`run` 和 `wait` 打印的文档，与 `result.json` 里保存的是同一个。下面是一份真实输出的节选，省略了部分字段。完整的一份、各字段的细节和 `--record-wire` 的文件格式见 [docs/result.md](docs/result.md)：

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

这份示例是在 `credentialSources` 加进结果文档之前取的。任务文本是中文，所以 `response` 也是中文。

| 字段 | 说明 |
|---|---|
| `schema` | 结果文档的版本，现在是 `zcode-bridge/run-result/1`。新增字段时这个值不变，读的一方忽略不认识的字段即可。删改字段或改语义时才换新值 |
| `state`、`ok`、`exitCode` | `completed` 表示成功。`failed`、`stopped`、`timeout` 都算未完成，此时 `ok` 为 `false` |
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
| `permissions[]` | 需要授权时，被问到的操作和桥接给出的答复。`decidedBy` 是 `policy:allow`、`policy:deny`、`plan` 或 `hook`。每次请求在 `warnings` 里都有一条汇总 |
| `questions[]` | agent 的提问或计划审批，以及它们是怎么结束的 |
| `warnings` | 没有中止任务、但会影响你怎么读这一轮的提示。任务没做成时先看这里。它记录 ZCode 请求过确认的操作，有被策略自动批准的一条和被拒绝的一条。它也说明某个工具用不了的原因，例如桥接没能带入的 server，或者 ZCode 未授信的工作区 server。`account:` 模型没能交给会话时，这里有说明。ZCode 重试过的模型请求也记在这里，例如几个子代理同时启动时达到了套餐限流。凭据的情况同样在这里，例如个人账号用不了而换到了 API 密钥、某份额度用完、所有凭据都到了上限。工作区里没运行的项目 hook 也记在这里，写明事件和声明它的文件 |
| `mcpServers` | 带入会话的 MCP server，写作 `作用域:名称`。插件自带的 server 不在此列，它们总是随会话加载 |
| `mcpUntrusted`、`mcpTrusted` | `mcpUntrusted` 是因未被授信而没有连接的工作区 server，`mcpTrusted` 是本次运行授信的 server。各项含 `name`、`sourcePaths`、`display`，其中 `display` 是 ZCode 给人看的声明摘要 |
| `usage`、`durationMs` | 主会话的 token 用量与耗时，各轮合计。子代理自己的用量不在 `usage` 里，在 `subagentUsage` 里 |
| `subagentUsage` | 子代理自己的模型请求用了多少。字段与 `usage` 相同，数据来自 ZCode 的遥测。它只算到运行结束为止已经完成的请求。没有子代理，或者 ZCode 没有报遥测时，它为 `null`。主会话里不属于任何轮次的请求（例如生成标题）不在任何一项里 |
| `hostRequestsNotServed` | agent 向 host 发出、但桥接没有实现的请求，见 [docs/troubleshooting.md](docs/troubleshooting.md) 的"已知限制" |
| `agent` | 实际启动的是哪个 ZCode：来源、`zcode.cjs` 的路径、app 的路径 |
| `files` | 本次运行的记录文件，即 `request`、`status`、`events`、`log`、`result` 各自的路径和目录 `dir`。带 `--record-wire` 时还有 `wire` |

`show <runId>` 输出的文档多一个 `transcript` 字段，它按顺序列出每条用户消息、助手回复和工具调用，含完整的输入输出。

用法错误、环境问题和找不到 run 都发生在任务开始之前，它们同样是 JSON，例如 `{ "state": "failed", "ok": false, "exitCode": 3, "error": { "kind": "environment", "message": "…" }, "hint": "…" }`。

### 无人值守时的默认行为

桥接启动的任务没有人坐在前面点"允许"。凡是桌面 app 会弹窗的地方，这里都有一个确定的默认值。

| `--mode` | agent 能做什么 | 会触发授权请求吗 |
|---|---|---|
| `guarded`（默认） | 与 `yolo` 相同，但明确识别出的危险命令（`rm -rf`、`git reset --hard`、强推等）会请求确认，由下面的策略应答 | 会 |
| `yolo` | 读写文件、执行命令，全程不停，也不记录危险命令 | 不会 |
| `build` | 改动文件前请求确认 | 会 |
| `edit` | 自动应用编辑 | 部分操作会 |
| `plan` | 只读分析并给出方案。写文件和执行命令被 ZCode 直接拒绝，不经过询问 | 会请求"批准计划"。非只读的 MCP 工具会请求授权 |

需要授权时由 `--permission-policy` 应答。默认的 `allow` 只批准当次，不写入"以后都允许"的规则。传 `deny` 则一律拒绝，拒绝理由会告诉 agent 没有人能批准，请换办法或者如实汇报做不到。所以只把模式改成 `guarded` 拦不住任何操作，确认请求照样被批准，区别只是危险命令有了记录。要真正拦住，还要同时传 `--permission-policy deny`。每次授权请求在结果的 `permissions[]` 和 `warnings` 里各有一条记录。

若只想批准这项任务需要的指定命令，传 `--permission-config <file>`。它与 `--permission-policy` 互斥。新会话默认 `guarded`，不支持 `yolo`；续接时必须显式传非 `yolo` 模式。示例配置（用你审核过的完整命令替换）：

```json
{"version":1,"allow":[{"toolName":"Bash","input":{"command":"/usr/bin/true"}}]}
```

```bash
zcode-bridge start "Run the approved check" --cwd ~/code/my-repo --permission-config ./policy.json
```

只匹配 `Bash` 的完整输入，比较时忽略请求的顶层 `description`（规则中不允许写该字段）。其他字段、值必须完全相等，不支持前缀、通配符或正则。未匹配的一律拒绝；空名单拒绝全部权限请求。配置在启动前校验并保存快照，后台不重新读文件。自动决定在 `permissions[]` 中标为 `config`，并汇总到 `warnings`。这只处理 ZCode 发给 host 的授权请求，不是操作系统沙盒，也不能约束已被 ZCode 自动允许的操作或命令及脚本的实际副作用。配置不要含密钥，因为会留在本地运行记录里。上述行为通过 mock 协议单测验证，未实测真实 ZCode。


另外三条默认值：

- agent 调用 AskUserQuestion 时，桥接立即回答"用户未回答，请用最佳判断继续"。提问记在 `questions[]` 里。
- `--mode plan` 下，agent 完成方案后会请求批准开始实施。桥接回答"无人值守，不要开始实施，把计划作为最终答复"，所以 `response` 就是计划本身。续接 plan 会话时要再带一次 `--mode plan`，否则那一轮会改文件。
- 续接会话时保留它原来的权限模式。新会话默认 `guarded`，不沿用 `zcode --prompt` 的默认 `yolo`。GLM-5.4 默认用 `high` 档，这是桥接的选择，ZCode 自己的默认是 `max`。

每种默认值的实测、`guarded` 名单的内容和模型档位的写法见 [docs/unattended.md](docs/unattended.md)。

### 账号与额度

桥接能用两份互不相干的凭据，各有一份额度。`login` 是桌面 app 里登录的个人账号，`api-key` 是编程套餐的 API 密钥。

| `--credential` | 行为 |
|---|---|
| `auto`（默认） | 先用个人账号的额度。个人账号用不了或者额度用完时，当场换到 API 密钥，并在同一个会话里重发提示词 |
| `login` | 只用个人账号 |
| `api-key` | 只用 API 密钥 |

结果里的 `credentialSources` 写明这次用了哪几份，`warnings` 里写换过的原因。两份都到了上限时任务才失败，退出码 1，`error.message` 是 ZCode 的原话。桥接不排队等额度恢复，到重置时间之前开始的运行直接从另一份起步。

读个人账号的凭据要过 macOS 钥匙串，第一次可能弹窗让人点"允许"。没人在的时候桥接最多等 120 秒（按代码，没有在真实弹窗上等到过这个时限），然后换 API 密钥继续。想完全不碰钥匙串就带 `--credential api-key`。

令牌怎么换、额度用完时具体发生什么、哪些套餐没有覆盖，见 [docs/unattended.md](docs/unattended.md)。

### 子代理与后台任务

agent 可以用 `Agent` 工具派子代理，子代理在后台运行。`run` 要等它们回报、agent 给出最后的回答之后才返回，`response` 就是那个回答。等待没有上限，所以会派子代理的任务一律带 `--timeout`，建议 `14400`，也就是 4 小时。实测一次 arena 用了 2 小时 14 分。退出码是 4 时也要读 `response`，因为主 agent 可能已经做完，只是一个没停掉的后台任务让运行迟迟不结束。

几个会话同时请求会达到套餐限流。ZCode 自己退避重试，不影响结果，只是慢了，次数记在 `warnings` 里。

等待的步骤、实测的时间、运行怎么结束和一次 arena 运行的完整记录见 [docs/subagents.md](docs/subagents.md)。

### MCP

会话里的 MCP server 来自四处：插件自带的，用户级的（`~/.zcode/cli/config.json`），工作区级的（`<cwd>/.zcode/config.json`），以及 `--mcp-config <file>` 显式给的。

工作区配置里的一条 MCP 声明就是一条要执行的命令，所以 ZCode 只在用户信任过这一份声明之后才连接它，桌面 app 里也是这样。桥接不替你做这个决定。未授信的 server 不连接，agent 看不到它的工具，`mcpUntrusted` 和 `warnings` 里写明是哪一个，退出码仍是 0。

| 想要什么 | 做法 |
|---|---|
| 看状态 | `zcode-bridge mcp status --cwd <dir>` |
| 信任或撤回一个 server | `zcode-bridge mcp trust <name> --cwd <dir>`，或者 `mcp untrust` |
| 这次运行把 `<cwd>` 里尚未授信的 server 全部授信 | 加 `--trust-workspace-mcp`。授信由 ZCode 记录，之后桌面 app 和桥接都一直信任，直到被撤销。只对你信得过的仓库用 |

MCP 工具是延迟连接的。任务依赖某个 MCP 工具时，在提示词里写明"如果工具还没出现，先等它连上"，否则 agent 可能直接回答"工具不存在"（实测发生过，此时退出码是 0）。

四个来源的细节见 [docs/unattended.md](docs/unattended.md)。

## 配置

全部通过环境变量，通常一个都不用设：

| 变量 | 用途 |
|---|---|
| `ZCODE_APP` | ZCode.app 的路径。设置后不再查找默认位置 |
| `ZCODE_CLI_ENTRY` | 直接指定要启动的入口（`zcode.cjs`）的路径，优先于自动找到的 ZCode.app。入口用运行桥接的那个 Node 执行 |
| `ZCODE_BRIDGE_NODE` | 指定运行桥接的 Node 可执行文件 |
| `ZCODE_BRIDGE_HOME` | 桥接自己的文件的根目录，默认 `~/.zcode-bridge`。运行记录在它下面的 `runs/`，保留 14 天（`ZCODE_BRIDGE_RETENTION_DAYS`，`0` 关闭） |
| `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` / `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` | 覆盖模型配置文件的位置。桥接默认会自动定位 |

其余环境变量原样传给 ZCode（代理设置、`ZCODE_BASE_URL` 等）。桥接会剔除把子进程绑到"另一个 ZCode 会话 / host"上的变量（如 `ZCODE_SESSION_ID`、`ZCODE_OFFICIAL_ENDPOINT*`、`ZCODE_CUA_*`），所以从 ZCode 自己的终端里调用也没问题。

agent 的 shell 继承桥接进程的 `PATH`。调用方的环境很干净时（例如只给了 `PATH=/usr/bin:/bin`），agent 的 shell 里就没有 `node`、`git` 这些工具。这时在任务文本里写明工具在哪里，不要指望模型自己去找。

桥接会镜像桌面 app 的这些设置，让发起的会话和桌面里创建的行为一致：Memory 开关、增强搜索、工具搜索、提问自动继续、回复语言。`doctor` 的输出里可以看到实际读到的值。

## 已知限制

完整的 17 条和每条的实测范围见 [docs/troubleshooting.md](docs/troubleshooting.md)。最常碰到的几条：

- 桥接发起的会话不会在桌面 app 运行期间出现在侧栏里。任务跑完后重启桌面 app，它出现在 `--cwd` 那个项目的列表里（实测重启后 15 秒内在），可以在桌面 app 里接着提问（在桌面 app 里发下一条消息这一步没有试过）。在那之前 `sessions` 能列出，`--session` 能续接。
- 插件自带的 MCP server 不一定都连得上。官方插件向桌面 host 索取身份头的 server 用不了，依赖桌面加密凭据的 MCP OAuth server 无法认证。没被应答的请求列在 `hostRequestsNotServed` 里。
- 账号模型只覆盖个人编程套餐。闲时套餐、高速卡、团队套餐、z.ai 账号没有覆盖。
- 项目里声明的 hooks 要先授信才运行，桥接没有 hooks 的授信命令。没运行的 hook 写在 `warnings` 里（实测）。Computer Use、内置浏览器控制这类由桌面 host 代为执行的能力不可用。不支持附件，把文件路径写进 prompt，agent 自己会读。
- 不要续接正在桌面 app 里打开、且正在运行的会话。
- 一轮简单任务约 3 万到 8 万 token，绝大部分是缓存命中的系统提示。会派子代理的任务贵得多。
- 后台任务的等待没有上限，以 2.5 秒的安静窗口收尾。实测过的范围是单层委派和一次完整的 arena 运行。pstack 的其它剧本和多层委派没有经桥接跑过。
- 只在 macOS 上验证过。ZCode 升级后协议可能变化，升级后先跑一次 `doctor` 和 `npm test`。
- F5/F6 两个启动竞态已修：启动方单独记录 PID，早到的 stop 保留取消意图并等待确认。若启动进程和 worker 均未能登记 PID，stop 等待 30 秒后返回未确认超时，不覆盖运行结果。见 [docs/troubleshooting.md](docs/troubleshooting.md)。

## 故障排查

| 现象 | 处理 |
|---|---|
| `command not found: zcode-bridge` | 没建软链接，或者这个 shell 的 `PATH` 里没有它。按"安装"建软链接，或者在命令里写仓库的全路径 |
| 退出码 3，`ZCode was not found` 或 `Built-in provider config not found` | 安装 ZCode 并启动一次桌面版、登录。或者设 `ZCODE_APP` / `ZCODE_CLI_ENTRY` / `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` |
| 退出码 0，但 agent 说某个 MCP 工具不存在 | 多半是工作区声明的 server 没被授信。看 `warnings` 和 `mcpUntrusted`，`mcp status` 看全貌，信得过该仓库就加 `--trust-workspace-mcp` |
| 退出码 0、`ok: true`，但 agent 说有一步没做 | 那一步被 `--permission-policy deny` 拒绝了。`warnings` 和 `permissions[]` 里写着是哪一条 |
| 子代理启动失败，`Account connection unavailable` | 会话里没有 `account:` 模型。`doctor` 看 `provider.accountModels`，原因在 `warnings` 里 |
| 退出码 4，`response` 却是一份完整的回答 | 主 agent 已经做完，只是一个没停掉的后台任务让运行迟迟不结束。这份回答可以用，下次带 `--timeout 14400` |
| 退出码 2，`has words on both sides of the option` | 任务文本不加引号，一个不带值的选项后面还有词，命令拒绝执行。把文本作为一个带引号的参数，用 `--file`，或者把选项放在文本前面 |
| `warnings` 里说个人账号用不了，改用了 API 密钥 | 原因在括号里，常见的是没人在钥匙串弹窗上点"允许"。任务已在 API 密钥上完成 |
| `warnings` 里有一条 `rate-limited` | 套餐限流，ZCode 已自己重试。不影响结果，只是慢了 |

完整的现象对照表和运行记录的读法见 [docs/troubleshooting.md](docs/troubleshooting.md)。任何不确定的情况，`zcode-bridge doctor` 看环境，`zcode-bridge status <runId>` 和 `log <runId>` 看任务，`show <runId>` 看完整过程。

## 开发

```bash
npm test                              # 单元测试：不启动 ZCode、不调模型，约 15 秒
ZCODE_BRIDGE_E2E=1 npm run test:e2e   # 端到端：真实启动 ZCode 任务，消耗模型额度和套餐用量，约 8 分钟
ZCODE_BRIDGE_PERMISSION_E2E=1 node --test test/e2e/permission-config.e2e.test.js  # 权限与启停回归：仅个人登录套餐，消耗额度
npm run verify:lifecycle              # 形式化检验，不启动 ZCode，约 2.5 秒
```

`npm run verify:lifecycle` 的脚本和模型在 `.agents/skills/verify-lifecycle/` 下。这个目录不随仓库发布。克隆下来的仓库里这条命令会说明原因，并以退出码 2 结束。

测试的内容、检验的读法、文件职责和这个仓库的约定见 [docs/development.md](docs/development.md)。

## 作为 Node 库使用

```js
import { runTask } from "./zcode-bridge/src/index.js";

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

路径按你克隆的位置写。`runTask` 返回的对象与命令行打印的结果文档相同，多一个 `transcript`。选项与命令行同名同义。参数和错误的细节见 [docs/development.md](docs/development.md)。

## 文档

| 文件 | 内容 |
|---|---|
| [docs/result.md](docs/result.md) | 结果文档的完整示例、每个字段的细节、`--record-wire` 的文件格式 |
| [docs/unattended.md](docs/unattended.md) | 无人值守时的行为：权限、模式、计划、模型档位、账号与凭据、MCP 授信 |
| [docs/subagents.md](docs/subagents.md) | 子代理与后台任务：等待的步骤、限流、运行怎么结束、一次 arena 运行的记录 |
| [docs/troubleshooting.md](docs/troubleshooting.md) | 运行记录的读法、故障排查全表、已知限制全表 |
| [docs/development.md](docs/development.md) | 开发：测试、形式化检验、文件职责、约定、Node 库的参数 |
| [docs/protocol.md](docs/protocol.md) | ZCode app-server 协议笔记：时序、反向请求、事件、模式、MCP、源码位置 |

`docs/` 下都是中文。

## 许可证

Apache-2.0，全文见 [LICENSE](LICENSE)。`src/plan-login.js` 等四个文件按 ZCode 的源码移植或对照写成，出处记在 [NOTICE](NOTICE)。本项目不是 ZCode 官方项目。
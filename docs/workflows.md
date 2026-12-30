# 用法流程

这一页把常用的事按步骤写：先跑通一个任务，把它放到后台，续接同一个会话，再用交互模式等问题当场得到回答。命令和选项的查阅表在 [cli.md](cli.md)，每个默认值的依据在 [unattended.md](unattended.md)。

## 给 agent 的最短用法

```bash
zcode-bridge doctor                                  # 环境自检，约 1 秒，不消耗 token
zcode-bridge run "修复 src/utils/date.ts 的时区 bug 并跑相关测试" --cwd ~/code/my-repo
```

`run` 一直阻塞到任务结束。stdout 只输出一个 JSON 文档。stderr 输出进度，可以忽略。判断结果看两处：

1. 退出码。`0` 表示任务正常跑完，其余见 [退出码](cli.md#退出码)。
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

## 给 agent 的规则

给 agent 的七条规则：

- 进程退出码为 0 且 `ok: true` 说明任务正常跑完，不代表任务做成了。`toolCalls` 和 `fileChanges` 记录 agent 实际做了什么，不要只凭 `response` 的措辞下结论。
- 可能超过 shell 超时时间的任务用 `start` + `wait`，不要让 `run` 阻塞你的 shell。
- 一个会话只处理一条任务线。需要追问就用 `--session`，换了话题就新建会话。
- 默认模式是 `guarded`，agent 不会停下来等授权。它请求确认的危险命令（`rm -rf`、强推等）由桥接自动批准，并记在 `warnings` 和 `permissions[]` 里，汇报时要告诉用户。只想要方案就用 `--mode plan`。续接 plan 会话时要再带一次 `--mode plan`，否则那一轮会改文件。
- 任务没做成时先看 `warnings`。哪些操作被拒绝、哪些危险命令被自动批准，都写在这里。工具用不了最常见的原因有两个：工作区声明的 MCP server 还没有被授信（`warnings` 里写明怎么处理），或者 MCP 工具还没连上（在提示词里让 agent 先等一下）。某份凭据的额度用完时，桥接会自动换到下一份，任务照常完成，这里会有一条说明。用了哪几份额度看 `credentialSources`。
- ZCode 中途问过的问题记在 `questions[]` 里，问完它会按自己的判断继续。你知道答案，就带 `--session` 再跑一轮，把答案写进提示词。
- 可以用 `Agent` 工具派子代理。子代理在后台运行，`run` 要等它们回报、agent 给出最后的回答之后才返回，`response` 就是那个回答。等待没有上限，所以会派子代理的任务（例如 pstack 的剧本）一律用 `start` + `wait`，并带 `--timeout 14400`，也就是 4 小时。一次 arena 实测用了 2 小时 14 分。退出码是 4 时也要读 `response`，因为主 agent 可能已经做完，只是一个没停掉的后台任务让运行迟迟不结束。

## 交互模式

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

交互模式的依据、范围和没有覆盖到的情形见 [显式等待本机调用方](unattended.md#显式等待本机调用方)。

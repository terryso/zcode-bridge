# 故障排查与已知限制

[README](../README.md) 的"故障排查"只有最常见的一种现象。这一页写运行记录里有什么、完整的现象对照表和已知限制的全表。

## 运行记录

`start` 会启动一个独立的后台进程，它拥有自己的 ZCode agent 进程，启动它的 shell 退出也不受影响。所有状态都在文件里，没有守护进程、端口或 socket：

```
~/.zcode-bridge/runs/<runId>/
  request.json   任务请求
  status.json    生命周期状态（worker 原子写入）
  launch.json    独立的启动 PID 记录（start 写入）
  stop.json      PID 尚未登记时的中止意图（stop 写入）
  events.ndjson  进度事件，一行一个 JSON
  worker.log     可读的进度日志 + agent 的 stderr
  result.json    最终结果（含 transcript）
```

运行记录的根目录下另有两个文件，同样只有名字、id 和时间。`quota.json` 是哪份额度用完了、几点恢复。`plan-key-location.json` 是个人账号的密钥在 BigModel 的位置，见 [账号与模型](unattended.md#账号与模型)。

- 运行记录默认保留 14 天，之后在下一条读写运行记录的命令（`run`、`start`、`wait`、`status`、`log`、`stop`、`list`、`show`）运行时清理（`ZCODE_BRIDGE_RETENTION_DAYS`，`0` 关闭）。
- 目录权限为 `0700`，文件 `0600`。里面有 prompt、工具输入输出，可能包含代码里的敏感内容。
- 后台进程异常退出（被 kill、机器重启）时，`wait` 会检测到并返回 `worker-lost`。agent 进程在管道断开后会自行终止正在执行的任务。认跑这次任务的进程，看的是它在 `ps` 里的命令行：`start` 启动的 worker，命令行以 worker 文件和这次运行的 id 结尾，不比对文件所在的目录，所以机器上另一份安装里的命令也认得这次运行（实测：把代码复制一份，用复制出来的那份的 `wait`、`status` 和 `stop` 看这份启动的任务）；用 `run` 启动的任务，进程拿到 id 后给自己改名，名字里有 id。pid 被别的进程占用时不会认错，`stop` 也不向那个进程发信号。
- 记录损坏时命令如实报错，退出码 1。`status.json` 读不出一个 JSON 对象时（内容是 `null` 或是一个数组也算），`status`、`show`、`stop`、`wait` 和 `log --follow` 报错并指出这个文件。状态已是结束而 `result.json` 不在或读不出来时，`wait` 报错返回，`log --follow` 打印原因后以退出码 1 结束，都不会一直等。

看一次运行：`status <runId>` 看状态和最近的进度，`log <runId>` 看纯文本进度，`show <runId>` 看结果和完整的对话记录。

## 故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| 退出码 3，`ZCode was not found` | 找不到 ZCode | 安装 ZCode，打开桌面版并登录，或设 `ZCODE_APP` / `ZCODE_CLI_ENTRY` |
| 退出码 3，`Built-in provider config not found` | 模型配置文件还没生成 | 启动一次 ZCode 桌面版并登录；或设 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` |
| 退出码 1，`error.kind: "resume-failed"` | `--session` 的 id 不存在或已删除 | 用 `sessions` 查有效的 id |
| 退出码 1，`error.kind: "worker-lost"` | 后台进程异常退出 | 看 `files.log` |
| 退出码 4 | 超时 | 先读 `response`（下面一行说它可能已经完整）；再加 `--timeout`，或用 `start` + `wait` |
| 退出码 0，但 agent 说某个 MCP 工具不存在 | 多半是工作区声明的 server 没被授信，ZCode 没有连接它 | 看 `warnings` / `mcpUntrusted`；`mcp status` 看全貌；信得过该仓库就加 `--trust-workspace-mcp` |
| 退出码 0、`ok: true`，但 agent 说有一步没做 | 那一步被 `--permission-policy deny` 拒绝了。拒绝不改变这一轮的结果 | `warnings` 和 `permissions[]` 里写着是哪一条；批准后重跑时加 `--permission-policy allow` |
| 子代理启动失败，`Account connection unavailable` | 会话里没有 `account:` 模型：带了 `--no-account-models`（这是预期行为，没有警告）；否则是桥接交付的账号状态这版 ZCode 没有采用，或者机器上既没有 ZCode 的登录、也没有存套餐密钥 | 后两种情况 `warnings` 里写了原因。`doctor` 看 `provider.accountModels`。机器上存了套餐密钥的话，把 `model` 改成 `bigmodel-api/<模型>` 也可以，见 [账号与模型](unattended.md#账号与模型) |
| `response` 是一句"子代理已在后台启动"，`state: "stopped"` 或 `"timeout"` | 等后台任务时被打断了，这不是完成 | 加长 `--timeout`，或给子代理的任务减量 |
| 退出码 4，`response` 却是一份完整的回答 | 主 agent 已经做完，只是一个没停掉的后台任务让运行迟迟不结束 | 这份回答可以用；下次带 `--timeout 14400` |
| `response` 是主 agent 的中间话，`state: "completed"`，`turnCount` 为 1 | 后台任务结束了，agent 却没有为它开新轮次（真实 ZCode 上没有观察到过） | 用 `--session` 追问；`show <runId>` 看 `toolCalls[]` 里子代理做了什么 |
| `warnings` 里有一条 `ZCode retried N model requests … rate-limited`，或进度里有 `⚠ model request rate-limited` | 套餐限流：几个会话同时请求时模型请求以 HTTP 429 失败，ZCode 已自己重试 | 不影响结果，只是慢了。少派几个同时跑的子代理；或等一等 |
| `warnings` 里有 `The personal account could not be used (…), so the run went on with the coding plan API key` | 个人账号这一份用不了，原因在括号里。常见的几种：没人在钥匙串弹窗上点"允许"（`the Keychain question was not answered in time`）；点了"拒绝"（`macOS did not let zcode-bridge read the key that seals ZCode's credential store`）；桌面 app 里没登录（`ZCode has no signed-in account for BigModel`）；登录过期（`BigModel refused the login token (HTTP 401)`）；登录库打不开（`ZCode's credential store could not be opened`、`… is sealed in a way zcode-bridge does not open`、`the key in the macOS Keychain is not the one that sealed ZCode's credential store`） | 任务已在 API 密钥上完成。想回到个人账号：无人值守的机器在弹窗上点一次"始终允许"；在桌面 app 里登录；ZCode 升级后打不开见 [已知限制第 17 条](#已知限制) |
| 运行开头停了 2 分钟左右，然后出现上面那一条 | 没人回答钥匙串的弹窗，桥接等满了 120 秒 | 同上。不想让它等就加 `--credential api-key` |
| `warnings` 里有 `ZCode refused a model request with error 1308: … is exhausted until …. The run went on with …` | 某份额度用完，桥接已换到另一份 | 任务照常完成。到点之前开始的运行直接从另一份起步，到点后自动回到个人账号 |
| 退出码 1，`warnings` 里有 `Every credential is out of quota` | 这次运行可用的凭据有两份以上，都到了上限 | 到 `warnings` 里最早的恢复时间再跑。`doctor` 不消耗额度 |
| 运行一直在 `waiting for background work`，长时间没有新进度 | 有后台任务迟迟不结束，等待没有上限 | `status <runId>` 看最后几行进度；确实不结束就 `stop <runId>`，下次带 `--timeout` |
| 退出码 1，`warnings` 里有 `… is exhausted until …, and this run was asked for no other credential` | 这次运行可用的凭据只有一份：`--credential` 只许了一份，或者机器上只有一份。它的额度用完了 | 机器上还有另一份的话，去掉 `--credential login` / `--credential api-key`；否则到消息里的时间再跑 |
| 退出码 2，`ZCode rejected --model …`，或 `--model "…" is not among the models ZCode offers` | 模型 id 或思考档位写错了 | 按 `error.message` 改；带 `$` 的 id 要加引号，见 [模型与思考档位](unattended.md#模型与思考档位) |
| 退出码 2，`has words on both sides of the option` | 任务文本不加引号，一个不带值的选项后面还有词。命令拒绝执行，因为分不清那些词是文本还是选项，悄悄删短又会跑出另一个任务 | 把文本作为一个带引号的参数，用 `--file`，或者把选项放在文本前面 |
| 退出码 127，stderr 是 `zcode-bridge: no Node.js runtime found`，stdout 为空 | 启动脚本找不到 Node 运行时，命令没有跑起来（`bin/zcode-bridge`，按源码，未实测） | 装 Node.js 20 以上，设 `ZCODE_BRIDGE_NODE`，或者装 ZCode.app |
| `error.kind: "mcp-trust"` | ZCode 没有接受授信变更 | 配置文件在读取期间变了会这样，重试；否则跑 `doctor` |
| 退出码 1，`error.kind: "agent-exit"`，附有 agent stderr | agent 进程退出了：启动即退出，或在任务进行中退出 | 多为环境问题，跑 `doctor`；对照 [协议笔记（中文）](protocol.md) |
| `worker.log` 里有 `task_name_for_pid: (os/kern) failure (5)` | ZCode 自带运行时（Electron）作为 Node 启动时的一行无害日志 | 忽略 |
| `command not found: zcode-bridge`，或者只剩下一个子命令名（`command not found: show`）。退出码 127 是 shell 的 | 没有建软链接，或者这个 shell 的 `PATH` 里没有它。用了变量的话，变量只在定义它的那个终端窗口里有效，换了窗口或者让别的 agent 代跑，它就展开成空 | 按 [安装](../README.md#安装)建一次软链接，之后直接写 `zcode-bridge show …`。或者在命令里写仓库的全路径 |
| stdout 不是合法 JSON | 有别的输出混进了 stdout | 确认只捕获了 zcode-bridge 这一个进程的 stdout；进度在 stderr |

任何不确定的情况：`zcode-bridge doctor` 看环境，`zcode-bridge status <runId>` 和 `log <runId>` 看任务，`show <runId>` 看完整过程。

## 已知限制

这些是实测或读源码确认的边界，不在"验证环境"里保证的范围。

1. 桥接发起的会话不会在桌面 app 运行期间出现在左侧栏里，要等桌面 app 重新建立那个项目的列表。想在桌面 app 里接着提问：`--cwd` 指向桌面 app 里打开的一个项目目录，路径和桌面 app 里显示的一致；任务跑完后重启桌面 app。原因：会话保存在 ZCode 的共享会话库里（可以用 `sessions` 列出、用 `--session` 续接），桌面 app 的列表来自它自己维护的索引 `~/.zcode/v2/tasks-index.sqlite`。桌面 app 的 agent 进程只在为一个项目第一次建立列表时从共享会话库读入（每个项目最近 200 个会话），之后只跟进它自己进程里的会话，所以桥接的会话不会实时出现。实测（4.2.0，2026-12-11）：新起一个 agent 进程去订阅一个项目的列表，桥接发起的会话在里面，包括在一个桌面 app 已打开的项目目录下跑的那一个；桌面 app 运行期间它们不进桌面 app 的索引：那个会话跑完后 12 分钟内反复查过，一直没有。退出并重新打开桌面 app 后，下一次查询（15 秒后）它已经在索引里，在侧栏里点开，看到的是桥接那一轮的提问和回答；索引行里 `provider` 是 `glm`，`model` 为空。在桌面 app 里接着发消息，没有试过。`--cwd` 是桌面 app 里没有打开的目录时，会话不会出现。不重启 app 的办法（按源码，未实测）：名为"重载会话"的操作会让那个项目的 agent 进程重启并重建列表（这一项在界面上的位置没有核对），那个项目里有任务在运行时它不可用。会话正在桌面 app 里运行时，不要从桥接续接它。
2. 插件自带的 MCP server 不一定都连得上。一台装了 13 个插件 MCP server 的机器上，实测 10 个在桥接会话中正常连接，3 个失败：`video-agent-kit:runtime`、`video-agent-kit:video-edit`（连接被关闭）和 `lovable`（协商超时）。失败原因没有定位。另外，官方插件的 server 连接时可以向桌面 host 索取身份头（`interaction/requestOfficialMcpAuthHeaders`），桥接给不出，需要它的 server 用不了。结果里的 `hostRequestsNotServed` 列出了哪些请求没被应答。模型调用、文件读写、shell、技能不受影响。
3. 依赖桌面加密凭据的 MCP OAuth server 无法认证。解密凭据的请求 `interaction/requestCredentialCipher` 需要桌面 host，桥接未实现。
4. 账号模型只覆盖个人编程套餐。桥接让 `account:bigmodel-individual-coding-plan/*` 可用的做法（见 [unattended.md](unattended.md)）只试过这一种套餐，凭据是个人账号的登录或 `bigmodel-api` 的密钥。闲时套餐、高速卡、团队套餐、z.ai 账号没有覆盖。机器上既没有 ZCode 的登录、也没有存套餐密钥时，这组 id 不可用，`doctor` 的 `provider.accountModels.enabled` 为 `false`。个人账号这条路径在真实账号上走过的两段（2026-12-10）：额度未满时读开登录库、换到短效令牌、请求完成；额度用完时被 1308 拒绝、换到 API 密钥、原样重发后完成，再下一次运行读到了记下的重置时间。按源码移植、还没有在真实账号上发生的：用 Z.ai 登录并关联 BigModel 账号；登录令牌被拒（401）；账号下没有 `zcode-api-key`；重发时上一轮已经做过事（"从中断处继续"那条提示）；子代理被拒后的切换。角色代理（`.zcode/agents/*.md`）里 `model` 写成 `account:` 的因此可以经桥接启动，实测跑通的是 `poteto-worker`，模型 `account:bigmodel-individual-coding-plan/GLM-5.3-Flash`。
5. 项目里声明的 hooks 要先授信才运行，桥接没有 hooks 的授信命令。ZCode 只在有人授信之后才运行项目 hooks，和它对工作区 MCP server 的做法一样。实测（4.2.0，2026-12-11）：在工作区的 `.zcode/config.json` 里声明 `SessionStart` 和 `PreToolUse`（匹配 Bash）两个 hook，跑一个带一条 Bash 命令的短任务。两个 hook 都没有执行，退出码 0，`warnings` 里有一条 `ZCode did not run 2 hooks declared in this project …`，写明每个 hook 的事件、声明它的文件和原因码 `workspace_hooks_pending_trust`；`log` 里每个 hook 另有一条。同一个会话里插件自带的 hooks 照常运行。授信用 ZCode 自己的命令 `zcode hooks trust review`、`grant`、`status`、`revoke`；被跳过的 `SessionStart` 不会在当前任务里补跑，要新建会话（这两点读自 ZCode 的源码和使用文档，没有实跑）。
6. Computer Use、内置浏览器控制这类由桌面 host 代为执行的能力不可用。
7. 不支持附件。把文件路径写进 prompt，agent 自己会读。
8. 不要续接正在桌面 app 里打开、且正在运行的会话。两个进程同时驱动同一个会话的情况没有测试过。
9. 成本：一轮简单任务约 30,000 到 80,000 token（绝大部分是缓存命中的系统提示），按你的 ZCode 套餐计费。会派子代理的任务贵得多：2026-12-10 那次 arena 运行约 3,968 万 token，其中子代理占 2,294 万，在结果的 `subagentUsage` 里。几个会话同时请求还会达到套餐限流，ZCode 自己重试，`warnings` 里有次数。
10. 插件钩子可能在任务目录留下文件。例如已安装的 video-agent-kit 插件会在会话启动时于工作目录创建 `.video_agent/`。
11. 桥接没法列出它自己解析不了的工作区 MCP 声明。桥接只认 `<cwd>/.zcode/config.json`、`<cwd>/zcode.json`、`.agents/mcp.json` 这几个文件。若 ZCode 还从别处读到了工作区声明，那条声明不会被带入，也不会出现在 `warnings` 里。`mcp status` 看到的是 ZCode 自己的完整视图。
12. 只在 macOS 上验证过。ZCode 升级后协议可能变化，升级后先跑一次 `doctor` 和 `npm test`。认进程靠 `/bin/ps`：这个文件不存在的系统上，运行还在进行时 `status`、`wait`、`stop`、`show` 和 `log --follow` 会报错（按源码，未实测）。
13. F5、F6 两个启动竞态于 2026-12-24 修复（确定性交错测试和 TLC 回放）：
    - F5：尚未登记 PID 时 `stop` 不能断言任务未运行。现在先原子写入 `stop.json`，再重读结果及状态，等待 PID 或已有结果。worker 登记 PID 后、执行任务前检查中止意图；若仍无法确认，最多等待 30 秒，退出码 4，不写入 `result.json` 或终态。用户可再次调用 `stop` 或 `wait --timeout`。若启动方和 worker 均在写 PID 前崩溃，该记录可能仍为 starting，不能把超时误认为已停止。
    - F6：`start` 不再对 `status.json` 做读改写，独立写入 `launch.json`。worker 自己登记 PID 和生命周期状态；读状态时只在 starting 且自身 PID 尚缺失时用启动 PID。后到的启动记录不会把 running 或 completed 拉回 starting，也不会丢失 sessionId、finishedAt。通过 CLI 查看合并后的状态。若多份安装共用同一运行记录目录，先结束在跑的任务并把每份 CLI 更新到本版；旧版不读独立的启动 PID 和中止意图。

    原来的两条（F4）2026-12-11 已修：`wait` 或 `stop` 刚读到"还没有结果"，后台进程恰好写出结果并退出，命令按先前那次读下结论，把错误文档盖在真实结果上。现在 `wait`、`stop` 和 `log --follow` 在探到进程已经不在之后先再读一次结果。这个窗口原先只有一次 `kill(pid, 0)` 的工夫。同一天为了让 `stop` 不向占了 pid 的别的进程发信号，探进程改成读 `ps` 的输出，一次约 10 毫秒，窗口随之变宽：实测后台任务 80 次里 4 次 `wait` 把已完成的结果答成 `worker-lost`，用 `run` 启动的任务 `stop` 12 次，12 次真实结果被盖掉。

    原来的第四个（F3）已修：agent 退出后才返回的应答不再写向它，而是丢弃。它曾只在作为库使用、且 `onPermission` 或 `onUserInput` 钩子会等待时出现，会产生一个未处理的 Promise 拒绝。现在读钥匙串要等人点弹窗，命令行的运行也进得去那个窗口，所以一并修了。
14. 后台任务这一条链，实测过的范围。桥接等到 agent 处理完后台任务的回报才返回，见 [subagents.md](subagents.md)。实测过的是：一个角色代理、单层委派、读一个文件再回报，两种先后顺序都对；以及整套会层层委派的剧本跑完一次，pstack 的 arena，7 轮、6 个子代理、两种模型的候选和一次交叉评审。还没有经桥接跑过的：pstack 的其它剧本（swarm 等）；子代理再派子代理的多层委派（arena 的子代理都不再委派）；子代理启动后在中途失败。实测过的失败是子代理起不来，那次 `Agent` 调用是 `status: "error"`，`output` 里是 ZCode 的错误，所以要看 `toolCalls[]` 和 `response`。子代理失败时结果仍可能是 `ok: true`、退出码 0，因为那一轮是主 agent 在报告。另外两点：等待没有上限，不结束的后台任务会让运行一直等下去；等待以 2.5 秒的安静窗口收尾，之后才开跑的汇报轮不会被等到（实测的间隔是 3 到 8 毫秒）。
15. GLM-5.4 默认用 `high` 是桥接改的。ZCode 自己的默认是 `max`。只影响经桥接发起的会话，不改你的 ZCode 设置。要 `max` 见 [模型与思考档位](unattended.md#模型与思考档位)。
16. 额度用完时不会排队等。有另一份凭据可用时，桥接当场换过去并重发提示词，任务照常完成，见 [账号与模型](unattended.md)。可用的凭据都到了上限，任务才失败：退出码 1，`error.message` 里是 ZCode 的原话和重置时间（2026-12-09 实测：`[1308][已达到 5 小时的使用上限。您的限额将在 2026-12-09 20:38:14 重置。]`）。
17. 读个人账号的登录库要过钥匙串，而"始终允许"记住的是 `/usr/bin/security`，不是 zcode-bridge。点了它，本机上别的程序借 `/usr/bin/security` 读这个条目也不会再被问，见 [unattended.md](unattended.md)。另外，登录库的密封格式是从 ZCode 0.18.4 的源码移植并在真实文件上核对过的，ZCode 升级后可能变。变了的话个人账号那一份用不了（`warnings` 里写明），桥接改用 API 密钥，`npm test` 会失败。

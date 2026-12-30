# zcode-bridge

[English](README.en.md)

<a id="目标"></a>

zcode-bridge 让外部程序（脚本、其他 agent）在 ZCode（Z.ai 的编程 agent）里发起任务，并拿到结构化的结果，用法上对应 `claude -p`。它是零依赖的命令行工具，也是 Node 库。任务结束时 stdout 只有一个 JSON 文档，里面有 agent 的最终回复、退出状态、每一次工具调用、改动的文件和 token 用量，进度都走 stderr。本项目不是 ZCode 官方项目，也不修改 ZCode。任务消耗你 ZCode 套餐的额度。

## 安装

要求 macOS，装了 ZCode 桌面版，并且登录过至少一次，因为模型配置文件由它生成。验证环境是 macOS arm64，ZCode 桌面版 4.2.0（内置 CLI 0.18.4）。系统里不需要 Node.js，没有的话桥接用 ZCode.app 自带的运行时。

```bash
git clone https://github.com/terryso/zcode-bridge.git && cd zcode-bridge
ln -s "$PWD/bin/zcode-bridge" /usr/local/bin/zcode-bridge   # 或者 PATH 里的任何目录
zcode-bridge doctor          # 环境自检，约 1 秒，不消耗 token
```

## 用法

> **默认会自动批准。** 新会话默认是 `guarded` 模式，agent 直接改文件、执行命令，不停下来等授权。它请求确认的危险命令（`rm -rf`、强推等）由桥接自动批准，并记在结果的 `warnings` 和 `permissions[]` 里。要拦住这些命令，加 `--permission-policy deny`。只想要方案，加 `--mode plan`。五种模式见 [docs/unattended.md](docs/unattended.md)。

```bash
zcode-bridge run "分析 src/utils/date.ts 的时区问题，只给修改方案，不要改文件" --cwd ~/code/my-repo --mode plan --permission-policy deny
```

`run` 一直阻塞到任务结束。判断结果看两处：退出码，以及 JSON 里的 `ok`、`state`、`response`（agent 的最终回复）、`toolCalls`、`fileChanges` 和 `warnings`。退出码 0 且 `ok: true` 只说明任务正常跑完，不说明任务做成了。agent 说"工具不存在"或"做不到"时退出码也是 0，某一步被策略拒绝时也是 0。这时看 `warnings`，并拿 `toolCalls` 和 `fileChanges` 对照任务要求，不要只凭 `response` 的措辞下结论。字段的说明见 [docs/result.md](docs/result.md)。

任务可能超过 shell 的超时时间，这时放到后台。要继续同一个会话（上下文保留，适合追加修改），带上一份结果里的 `sessionId`：

```bash
zcode-bridge start "重构支付模块并让测试通过" --cwd ~/code/my-repo   # 立即返回 {"runId": ...}
zcode-bridge wait   <runId>     # 阻塞到结束，打印结果 JSON
zcode-bridge status <runId>     # 随时看进度；log <runId> 看纯文本，stop <runId> 中止
zcode-bridge run "给刚才的改动补一个单元测试" --cwd ~/code/my-repo --session <sessionId>
```

三条语义容易弄错：

- **凭据与额度。** `--credential` 决定 `account:` 模型的请求消耗哪份额度。默认 `auto`：先花桌面 app 里登录的个人账号（`login`）的额度，个人账号用不了或额度用完时，当场换到编程套餐的 API 密钥（`api-key`），并在同一个会话里重发提示词，任务照常完成。结果里 `credentialSources` 列出用了哪几份，`warnings` 写换过的原因。可用的凭据都到了上限，任务才失败，退出码 1。`--credential login` 或 `api-key` 只用其中一份。`--interactive` 的运行不同：凭据是固定的，默认 `login`，可以明示 `api-key`，不自动切换，也不重发。
- **续接 plan 会话。** plan 不跨进程保留。续接时不带 `--mode`，那一轮是 `build` 模式，会改文件，这就是批准实施。要仍然只读，再带一次 `--mode plan`。之前那次 plan 运行也是桥接发起的话，`warnings` 里会提醒。
- **子代理与后台任务。** agent 用 `Agent` 工具派的子代理在后台运行，`run` 要等它们回报、agent 给出最后的回答之后才返回，等待没有上限。会派子代理的任务一律用 `start` + `wait`，并带 `--timeout 14400`，也就是 4 小时。退出码是 4 时也要读 `response`，因为主 agent 可能已经做完，只是一个没停掉的后台任务让运行迟迟不结束。

没有建软链接时，把示例里的 `zcode-bridge` 换成仓库里的 `bin/zcode-bridge`。agent 的 shell 里 `PATH` 可能没有这个目录，这时在每一条命令里写全路径，不要指望上一次设置的变量还在。给 agent 看的使用说明在 [skills/zcode-bridge/SKILL.md](skills/zcode-bridge/SKILL.md)，它比本页短，只讲怎么用和容易出错的地方。agent 从 `~/.agents/skills/` 读技能的话，装上它：`ln -s "$PWD/skills/zcode-bridge" ~/.agents/skills/zcode-bridge`。

## 配置

全部通过环境变量，通常一个都不用设。变量表在 [docs/cli.md](docs/cli.md)。

## 故障排查

最常见的一种是退出码 0、`ok: true`，agent 却说某个 MCP 工具不存在。多半是工作区声明的 MCP server 还没有被授信，看 `warnings` 和 `mcpUntrusted`。完整的现象对照表和 17 条已知限制在 [docs/troubleshooting.md](docs/troubleshooting.md)。不确定时，`zcode-bridge doctor` 看环境，`status <runId>` 和 `log <runId>` 看任务，`show <runId>` 看完整过程。

## 开发

```bash
npm test                              # 单元测试：不启动 ZCode、不调模型，约 15 秒
```

测试、形式化检验、文件职责和约定在 [docs/development.md](docs/development.md)，作为 Node 库使用（`runTask`）的参数也在那里。

## 文档

| 文件 | 内容 |
|---|---|
| <a id="命令"></a><a id="退出码"></a>[docs/cli.md](docs/cli.md) | 命令、`run` 和 `start` 的全部选项、任务文本的给法、退出码、环境变量 |
| <a id="给-agent-的最短用法"></a>[docs/workflows.md](docs/workflows.md) | 常用流程：后台任务、续接会话、给 agent 的规则、交互模式的原轮问答与审批 |
| <a id="结果文档"></a>[docs/result.md](docs/result.md) | 结果文档：完整示例、每个字段的说明、`--record-wire` 的文件格式 |
| <a id="无人值守时的默认行为"></a><a id="账号与额度"></a><a id="mcp"></a>[docs/unattended.md](docs/unattended.md) | 无人值守时的行为：权限、模式、计划、模型档位、账号与凭据、MCP 授信 |
| <a id="子代理与后台任务"></a>[docs/subagents.md](docs/subagents.md) | 子代理与后台任务：等待的步骤、限流、运行怎么结束、一次 arena 运行的记录 |
| <a id="已知限制"></a>[docs/troubleshooting.md](docs/troubleshooting.md) | 运行记录的读法、故障排查全表、已知限制全表 |
| <a id="原理"></a><a id="作为-node-库使用"></a>[docs/development.md](docs/development.md) | 开发：原理、测试、形式化检验、文件职责、约定、Node 库的参数 |
| [docs/protocol.md（中文）](docs/protocol.md) | ZCode app-server 协议笔记：时序、反向请求、事件、模式、MCP、源码位置 |

操作文档有中英文版（`.md` 和 `.en.md`）。历史协议笔记保留中文。

## 许可证

Apache-2.0，全文见 [LICENSE](LICENSE)。`src/plan-login.js` 等四个文件按 ZCode 的源码移植或对照写成，出处记在 [NOTICE](NOTICE)。本项目不是 ZCode 官方项目。

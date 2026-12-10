# zcode-bridge

让外部程序（脚本、其他 agent）在 ZCode 里发起任务并拿到结构化结果的命令行工具 + Node 库。零依赖，不修改 ZCode：它扮演 ZCode 桌面 app 的"host"，通过 app-server 协议驱动真正的 agent。

- **用法定整说明**：[README.md](README.md)。先读它的"给 agent 的最短用法"。
- **协议依据与实测记录**：[docs/protocol.md](docs/protocol.md)。ZCode 升级后桥接出问题时，先对照它判断是协议变了还是环境变了。

## 这里怎么做事情

```bash
npm test                              # 单元测试，不启动 ZCode、不调模型，约 7 秒。改完代码必须跑
ZCODE_BRIDGE_E2E=1 npm run test:e2e   # 端到端：真实启动 ZCode 任务，消耗模型额度（占套餐用量），约 8 分钟
node --test --test-name-pattern='MCP:' test/e2e/   # 只跑某几个端到端用例
npm run verify:lifecycle              # 形式化检验：TLC 穷举 turn 与后台任务的生命周期模型，不启动 ZCode，约 2.5 秒
```

- 单元测试里需要一个会说话的 agent 时，用 `test/fixtures/fake-agent.mjs`（讲同一套 NDJSON 协议，不调模型）。给它加方法，而不是另写一个夹具。
- 端到端测试在干净环境（`PATH=/usr/bin:/bin`、没有桌面端注入的变量）里调用真实的 `bin/zcode-bridge`，这是外部调用方的真实条件，别改成本机 shell 环境。
- **改了 turn 的启动、中止、超时、退出处理，或 `start` / `wait` / `stop` 与后台进程对 `status.json`、`result.json` 的读写之后，跑 `npm run verify:lifecycle`。** 退出码 `3` 表示被覆盖的源文件自同步记录后改过：先把 `models/*.tla` 对照代码更新（跨 `await`、跨进程的读写不能合并成一步，也不要为了让检验通过而削弱不变量），再跑 `node .agents/skills/verify-lifecycle/scripts/check.mjs --resync`。做法见 [.agents/skills/verify-lifecycle/SKILL.md](.agents/skills/verify-lifecycle/SKILL.md)。

## 约定

- **stdout 只输出一个 JSON 文档**，进度一律走 stderr。这是给调用方的契约，别往 stdout 打日志。
- **协议是双向的**：agent 会反过来请求 host（运行参数、权限、提问、模型请求的凭据）。新的反向请求要在 `src/host.js` 里显式处理，或在结果里如实列进 `hostRequestsNotServed`。
- **不替用户做信任决定**。凡是桌面 app 会弹窗让用户确认的事（权限、计划审批、工作区 MCP 授信），无人值守时要么有文档里写明的保守默认值，要么需要显式参数。
- **不改 ZCode 本身，不写桌面 app 的私有数据库，不读桌面端的登录态。** 唯一允许落到 ZCode 那边的写操作是被明确要求的 MCP 授信，且必须经由 ZCode 自己的协议完成。
- **密钥不落任何记录。** 桥接交给 agent 的套餐密钥（`src/account.js`）只能出现在对 agent 凭据请求的应答里：结果文档、事件、日志、`error` 里都不能有，`--record-wire` 记报文前要把它抹掉（`withoutCredentials`）。新增会经过密钥的路径时，补一条"密钥不出现在任何记录里"的单元测试。
- **文档里的每条行为陈述都要有依据**：实测过，或标明"按源码，未实测"。实测和源码不一致时以实测为准，并把差异记进 `docs/protocol.md`。
- 结果文档（`src/result.js` 的 `RESULT_SCHEMA`）是公开契约，改字段要同步改 README 的字段表。
- 代码注释解释"为什么"，尤其是那些反直觉的地方（它们通常对应一次实测）。

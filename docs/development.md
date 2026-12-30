# 开发

## 测试与检验

```bash
npm test                              # 单元测试：不启动 ZCode、不调模型，约 15 秒
ZCODE_BRIDGE_E2E=1 npm run test:e2e   # 端到端：真实启动 ZCode 任务，消耗模型额度和套餐用量，约 8 分钟
ZCODE_BRIDGE_PERMISSION_E2E=1 node --test test/e2e/permission-config.e2e.test.js  # 独立权限回归，仅个人登录套餐，不回退 API Key
npm run verify:lifecycle              # 形式化检验：TLC 穷举 turn 与后台任务的生命周期模型，不启动 ZCode，约 2.5 秒
```

单元测试不启动 ZCode、不调模型。`bridge.test.js` 用一个讲同一套协议的假 agent（`test/fixtures/fake-agent.mjs`）跑一遍从启动到结果的整个过程。ZCode 的登录库和 BigModel 的应答来自 `test/fixtures/login-store.mjs`，里面没有一样是真的凭据。给夹具加方法，不要另写一个夹具。

端到端测试在干净环境里调用真实的 `bin/zcode-bridge`（`PATH=/usr/bin:/bin`，没有桌面端注入的变量），这是外部调用方的真实条件。它会走一遍真实的授信流程：在一个临时目录上授信再撤销，不留下授信记录。它会派一个真实的子代理，角色定义写在临时目录的 `.zcode/agents/` 里，模型是 `account:` id。任务默认用个人账号的额度，但端到端里的任务在机器上存了套餐密钥时都带 `--credential api-key`，不占桌面端在用的那份额度。只有一个用例按默认方式跑，个人账号有没有额度它都成立。在没人点过钥匙串弹窗的机器上，它先等最多 2 分钟。所以整套测试需要套餐密钥那份额度。2026-12-10 带着新用例跑过其中三项（`doctor`、默认凭据、建文件的一次任务），三项都通过。第三项是在 API 密钥的额度恢复之后补跑的。2026-12-10 晚上带着新用例把整套从头到尾跑过一遍，20 个全过，7 分 53 秒。

独立权限回归使用另一个显式开关 `ZCODE_BRIDGE_PERMISSION_E2E=1`，所有任务固定 `--credential login`，不回退 API Key，不加载用户/工作区 MCP；只在测试创建的隔离目录执行无害命令。覆盖后台启动时的配置快照、精确 Bash 允许与未列出请求的拒绝、旧策略显式拒绝与默认允许，以及带配置的 Plan 只读执行。2026-12-24 在 ZCode 桌面版 4.2.1（内置 CLI 0.18.4）上三项通过，约 81 秒；修复 F5/F6 后再增加真实入口的立即 start/stop（确认 worker 已退出、wait 返回相同终态），复跑 4/4 通过，约 108 秒；没有重跑上述完整端到端套件。

## 原理

ZCode 桌面 app 启动一个 agent 进程，用 app-server 协议和它说话。agent 在运行中会反过来请求 host，比如问这个会话的运行参数是什么、请求确认一条命令、为一次模型请求要凭据。zcode-bridge 做的是 host 这一半。它用和桌面 app 相同的命令行启动同一个 agent，所以跑的是真正的 ZCode，用的是你本机的模型配置和设置。

这个协议是双向的。host 不应答这些请求，建会话会超时失败。桌面 app 就是靠回答这些请求把设置传给 agent 的，桥接做的是同一件事。

逐帧的记录、实测时序和源码出处见 [协议笔记（中文）](protocol.md)。

## 一次任务的流程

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
  │    凭据请求 → 个人账号的短效令牌（钥匙串 → 登录库 → BigModel），用不了则套餐密钥
  │                                                 src/account.js  src/plan-login.js
  │    遥测或 turn.failed 报 1308 → 记下重置时间、换凭据、重发提示词
  │                                                 src/bridge.js  src/quota.js
  │  turn.completed → 有后台任务就等它们回报的那一轮  src/session.js
  │  session/messages
  ▼
结果文档                                         src/bridge.js  src/result.js
```

## 形式化检验

`npm run verify:lifecycle` 用 TLC（TLA+）穷举两套模型，一是单个 turn 的生命周期，二是 `start`、`wait`、`stop` 与后台进程对 `status.json`、`result.json`、`launch.json`、`stop.json` 的并发读写。穷举结果再和 `.agents/skills/verify-lifecycle/coverage.json` 里的记录对比：

- 退出码 `0`：与记录一致。F5/F6 于 2026-12-24 修复并保留回归回放；当前已知违规记录为空。
- 退出码 `1`：出现了记录之外的违规，或者某个已记录的问题不再复现。
- 退出码 `2`：检验跑不起来。这个检出里没有检验的脚本（克隆下来的仓库就是这样），或者 TLC 或 Java 不可用。检验需要 Java 11 以上，首次运行会下载 `tla2tools.jar` 并校验摘要。
- 退出码 `3`：被覆盖的源文件自上次记录后改过。先把模型对照代码更新，确认一致后用 `node .agents/skills/verify-lifecycle/scripts/check.mjs --resync` 更新记录。

怎么读结果、怎么更新模型，见 `.agents/skills/verify-lifecycle/SKILL.md`。脚本、模型和记录都在 `.agents/skills/verify-lifecycle/` 下，这个目录不随仓库发布。`package.json` 里的命令先经过 `scripts/verify-lifecycle.mjs`。它在目录存在时把参数、输出和退出码原样转给检验，不存在时打印一句原因，以退出码 2 结束。

改了 turn 的启动、中止、超时、退出处理，或者 `start`、`wait`、`stop` 与后台进程对 `status.json`、`result.json` 的读写之后，跑一次这个检验。跨 `await`、跨进程的读写不能在模型里合并成一步，也不要为了让检验通过而削弱不变量。

## 文件职责

| 文件 | 职责 |
|---|---|
| `bin/zcode-bridge` | 启动脚本：找 Node 运行时（含 ZCode 自带的），执行 `src/cli.js` |
| `src/cli.js` | 子命令、stdout/stderr 约定、退出码 |
| `src/worker.js` | 后台任务的独立进程 |
| `src/bridge.js` | 一次任务的编排，依次是环境、agent、账号模型、MCP 授信检查、会话、一轮（含后台任务的回报）、结果。某份额度用完时换凭据、重发提示词 |
| `src/session.js` | 建会话 / 续接、选模型与档位、跑一轮并等后台任务回报、把事件整理成结果（子代理的用量、被 ZCode 重试的模型请求、被额度拒绝的请求读自 ZCode 的遥测） |
| `src/account.js` | 让 `account:<套餐>/<模型>` 可用：交付账号状态、应答凭据请求，先用个人账号、再用套餐密钥，哪份额度用完了就换（凭据不落任何记录） |
| `src/plan-login.js` | 个人账号的凭据：读钥匙串里的密封密钥、解开 ZCode 的登录库、向 BigModel 换短效令牌。按 ZCode 的源码移植，只读 |
| `src/quota.js` | `quota.json`：哪份额度用完了、几点恢复 |
| `src/protocol.js` | 协议客户端：分帧、请求响应、反向请求 |
| `src/host.js` | host 侧应答：权限、提问、运行参数、模型请求的凭据 |
| `src/env.js` | 定位 ZCode、模型配置，组装 agent 环境变量 |
| `src/settings.js` | 镜像桌面 app 设置 |
| `src/mcp.js` | 收集 MCP server、处理工作区授信（`mcp/list`、`workspace/mcp/trust`） |
| `src/runs.js` / `src/reporter.js` / `src/result.js` | 运行记录、进度事件与日志、结果文档与退出码 |
| `test/unit/` | 单元测试，不启动 ZCode、不调模型。`bridge.test.js` 用一个讲同一套协议的假 agent（`test/fixtures/fake-agent.mjs`）跑一遍从启动到结果的整个过程；ZCode 的登录库和 BigModel 的应答来自 `test/fixtures/login-store.mjs`，里面没有一样是真的凭据 |
| `test/e2e/` | 端到端测试 |
| `.agents/skills/verify-lifecycle/` | 形式化检验（不随仓库发布）：TLA+ 模型、TLC 检查与自检脚本、问题回放脚本、同步记录 `coverage.json`。入口是 `SKILL.md` |
| `scripts/verify-lifecycle.mjs` | `verify:lifecycle` 的入口。有检验脚本就转过去，没有就说明原因 |
| [`docs/protocol.md`（中文）](protocol.md) | 协议笔记：时序、反向请求、事件、模式、MCP、源码位置 |
| `docs/` 下其余文件 | 命令行参考（`cli.md`）、用法流程（`workflows.md`）、结果文档、无人值守时的行为、子代理与后台任务、故障排查与已知限制、本页。每页有英文版（`.en.md`） |

## 约定

- 不修改 ZCode 本身，不写桌面 app 的私有数据库。唯一会写进 ZCode 的操作是被明确要求的 MCP 授信，并且经由 ZCode 自己的协议完成。
- 不替用户做信任决定。桌面 app 会弹窗让用户确认的事（权限、计划审批、工作区 MCP 授信），无人值守时要么有文档里写明的保守默认值，要么需要显式参数。
- 桌面端的登录态只读，限定在 `src/plan-login.js`。只读 ZCode 的凭据库和钥匙串里的密封密钥。步骤逐项对应 ZCode 的源码并注明出处，不自己发明。不写 ZCode 的任何文件。不在用户的账号上创建密钥，桌面 app 登录时会创建，桥接不做。
- 密钥不落任何记录。桥接交给 agent 的凭据（`src/account.js` 的套餐密钥，`src/plan-login.js` 里用登录令牌换来的短效令牌）和路上经过的密封密钥、登录令牌，只能出现在对 agent 凭据请求的应答里。结果文档、事件、日志、`error`、`quota.json` 里都不能有。`--record-wire` 记报文前用 `withoutCredentials` 抹掉。报错只带固定的代码。诊断输出只写字段名和形状，不写值。新增会经过密钥的路径时，补一条"密钥不落任何记录"的单元测试。
- stdout 只输出一个 JSON 文档，进度一律走 stderr。
- 协议是双向的。agent 会反过来请求 host。新的反向请求要在 `src/host.js` 里显式处理，或者在结果里如实列进 `hostRequestsNotServed`。
- 文档里的每条行为陈述都要有依据：实测过，或者标明"按源码，未实测"。实测和源码不一致时以实测为准，并把差异记进 [`docs/protocol.md`（中文）](protocol.md)。
- 结果文档（`src/result.js` 的 `RESULT_SCHEMA`）是公开契约。新增字段不必改 `schema` 的值，删改字段或改语义才换新值。改字段要同步改 [`docs/result.md`](result.md) 和 [`docs/result.en.md`](result.en.md) 的字段表，`test/unit/readme.test.js` 会核对。
- 许可证是 Apache-2.0。新增按 ZCode 源码移植或对照写成的文件时，文件头写明出处，并在 `NOTICE` 里记一行。
- `README.md`（中文）和 `README.en.md`（英文）是简短的快速开始，结构相同、事实相同。查阅表、容易出错的细节和开发细节写在 `docs/` 下，操作文档都有中文和英文两份（`X.md` 和 `X.en.md`），结构相同、事实相同。改一份就改另一份，`test/unit/readme.test.js` 会核对。README 的"文档"一节有索引。

## 作为 Node 库使用

```js
import { runTask } from "./zcode-bridge/src/index.js";

const result = await runTask({
  text: "Fix the timezone bug in src/utils/date.ts and run the related tests",
  cwd: "/path/to/my-repo",
  mode: "build",
  timeoutMs: 20 * 60_000,
  // Forward permission requests to a person (optional). Return "allow" / "deny".
  onPermission: async ({ toolName, input }) => askTheUser(`${toolName}: ${JSON.stringify(input)}`),
  onEvent: (type, data) => {
    if (type === "tool.end") console.error(`${data.tool} ${data.success ? "ok" : "failed"}`);
  },
});
console.log(result.response);
```

路径按你克隆的位置写。选项与命令行同名同义。

`runTask` 解析出的对象与命令行打印的结果文档相同，多一个 `transcript`。新会话默认用 `guarded`，续接的会话不改动模式。`permissionPolicy` 默认 `allow`。也可传入 `permissionConfig`，为与 CLI 文件同样结构的 JSON 对象（不是文件路径），与 `permissionPolicy` 和 `onPermission` 互斥。`model` 和 `thoughtLevel` 与 `--model` 和 `--thought-level` 同义。`accountModels` 默认 `true`，`false` 即 `--no-account-models`。`credential` 与 `--credential` 同义（`"auto"`、`"login"`、`"api-key"`）。

用法问题和环境问题会以 `BridgeError` 抛出（`error.kind`），agent 进程在任务中途退出时也是（`error.kind: "agent-exit"`）。任务本身失败则正常返回 `ok: false`。传入 `signal` 后中止它，任务以 `stopped` 返回。中止时这一轮已经结束的话，返回的是任务自己的结果。

agent 在任务里派了后台任务（子代理）时，`await runTask(...)` 会等到它们回报的那一轮结束，可能比提示词那一轮长得多。`signal` 在这段等待里同样能中止它。

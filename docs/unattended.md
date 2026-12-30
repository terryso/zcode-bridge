# 无人值守时的行为

[README](../README.md) 只写了默认会自动批准。这一页写每种默认值的依据、实测和没有覆盖到的情形，再写账号与凭据、MCP 授信。验证环境见 README。

桥接启动的任务没有人坐在前面点"允许"。凡是桌面 app 会弹窗的地方，这里都有一个确定的默认行为。

## 模式

| `--mode` | agent 能做什么 | 会触发授权请求吗 |
|---|---|---|
| `guarded`（默认） | 与 `yolo` 相同，但明确识别出的危险命令（`rm -rf`、`git reset --hard`、强推等）会请求确认，由下面的策略应答 | 会 |
| `yolo` | 读写文件、执行命令，全程不停，也不记录危险命令 | 不会 |
| `build` | 改动文件前请求确认 | 会 |
| `edit` | 自动应用编辑 | 部分操作会 |
| `plan` | 只读分析并给出方案。写文件和执行命令被 ZCode 直接拒绝，不经过询问 | 会请求"批准计划"。非只读的 MCP 工具会请求授权 |

## 权限请求和 `--permission-policy`

需要授权时由策略应答。默认的 `allow` 只批准当次，不写入任何"以后都允许"的规则。每次应答都记录在结果的 `permissions[]` 里。传 `--permission-policy deny` 则一律拒绝。拒绝理由会告诉 agent 没有人能批准，请换办法，或者如实汇报做不到。

若只想批准这项任务需要的指定命令，传 `--permission-config <file>`。它与 `--permission-policy` 互斥，与 Node 库里转发给人的 `onPermission`（见 [development.md](development.md)）也互斥。新会话默认 `guarded`，不支持 `yolo`；续接时必须显式传非 `yolo` 模式。示例配置（用你审核过的完整命令替换）：

```json
{"version":1,"allow":[{"toolName":"Bash","input":{"command":"/usr/bin/true"}}]}
```

```bash
zcode-bridge start "Run the approved check" --cwd ~/code/my-repo --permission-config ./policy.json
```

它只批准规则中完整匹配的 `Bash` 请求。只匹配 `Bash` 的完整输入，比较时忽略请求的顶层 `description`（规则中不允许写该字段），其余 JSON 键和值必须完全相等，不支持前缀、通配符或正则。未匹配的一律拒绝；空名单拒绝全部权限请求。plan 模式下对非只读 MCP 工具的拒绝仍优先。配置在启动前校验，并复制一份到本次的 `request.json`，后台不再重新读文件。自动决定在 `permissions[]` 中标为 `config`，并汇总到 `warnings`。这只处理 ZCode 发给 host 的授权请求，不是操作系统沙盒，也不能约束已被 ZCode 自动允许的操作或命令及脚本的实际副作用。配置会留在本地运行记录里，不要含密钥。上述行为通过 mock 协议单测验证，未实测真实 ZCode。

所以只把模式改成 `guarded` 拦不住任何操作。确认请求会被自动批准，任务照常进行，区别只是危险命令有了记录。要真正拦住，还要同时传 `--permission-policy deny`。

拒绝不改变这一轮的结果。实测（ZCode 0.18.4）：用 `--mode guarded --permission-policy deny` 拒掉一条 `rm -rf` 之后，agent 没有换命令绕过。它建好了任务里的另一个文件，并在回复里写明目录没有删。这一轮仍然是 `ok: true`、退出码 0。因此每次授权请求在 `warnings` 里都有一条汇总，包括被策略自动批准的一条和被拒绝的一条。经 `onPermission` 由人批准的不算。只看退出码的调用方靠这条汇总发现任务没做完。

`guarded` 的名单由 ZCode 决定（按源码，未逐项实测）。名单里有带 `-r`、带通配符或一次删多个路径的 `rm`，`find -delete` 和 `find -exec`，`git reset --hard`、`git clean -f`、`git push --force`、`git checkout -f`、`git restore .`、`git stash clear`、`git worktree remove`，`dd`、`mkfs`、`mount`，以及带 `--delete` 的 `rsync`。以 `bash -c`、`python`、`node`、`eval` 开头的命令不在名单里。这份名单防的是误操作，防不了有意绕过的 agent。

## agent 提问时自动继续

agent 调用 AskUserQuestion 时，桥接立即回答"用户未回答，请用最佳判断继续"。结果与 ZCode 自己在 5 分钟后自动继续相同，只是不等 5 分钟。提问内容记录在 `questions[]` 里，汇报给用户时可以提一句。

实测（2026-12-10，`plan` 模式）：在一个 7 行的本地命令行 todo 工具上，任务只有一句"帮我给这个项目加个登录"。ZCode 一口气问了三个问题：要的是哪一种登录、账号怎么创建、登录状态保持多久。桥接按上面的规则应答，它接着按最常规的做法出了方案，并在回答开头写明"刚才的三个问题没有收到回答，所以下面是按最常规做法定的方案"。这一轮 428.6 秒，主会话 27.3 万 token。`plan` 模式的工作流提醒本来就要求它澄清需求（按源码）。`guarded` 模式下没有这样的要求；实测的 11 次都是写得具体的任务，一次也没有问。调用方知道答案的话，带 `--session` 再跑一轮把答案告诉它。

## 显式等待本机调用方

`--interactive` 只允许新会话。普通 AskUserQuestion 的已知单选结构用原反向 RPC 等待本机调用方；按 `status.pending` 的精确 option.value 逐项回答。安装版 4.2.1 / CLI 0.18.4 的普通提问带 schema.toolName tag，wire value 等于原始 label，并附 description；已按源码校对且与原 input 一一比较。未知 tag、缺 value 或不匹配的 label/description/header、歧义选项、多选、预填答案、preview 都拒绝。截止时间默认 120 秒、最多 240 秒；运行偏好将 `askUserQuestionAutoResolutionEnabled` 置 false，不修改桌面配置。重发用不同传输 id，但同一业务 requestId 保持一个决定。冲突内容、旧轮、未确认子会话、后台汇报轮、秘密/未知题型退出到保守响应。只接受明确审批过且展示完整、安全输入的 Bash 请求；计划审批及 MCP 非只读工具仍拒绝。禁止 `--permission-config`、策略、yolo 和授信修改组合；不代表系统沙盒。

`answer` 的 `submitted` 指本机 owner 接受决定，不代表 agent 已收到；过期和结束后不再允许回答。交互输入只在内存传递，wire 仅含元数据，模型逐 token 输出与 agent stderr 不落记录。原任务未答且已结束时只保留非秘密元数据、`continuation.available: false`；没有已验证的最新持久 turn 锚点与 expected-turn 发送，不能自动续轮。交互运行固定 account 凭据（默认 login），不因超限重发；原无人值守自动切换不变。在 ZCode 4.2.1 / CLI 0.18.4 上已通过一次原主轮普通单选的真实非空答复验证；审批、权限、竞态及超时路径仍只有版本匹配假 app-server 和形式化验证，不扩大真实覆盖范围。

## 计划审批时把计划作为最终回复

在 `--mode plan` 下，agent 完成方案后会请求批准开始实施。桥接回答"无人值守，不要开始实施，把计划作为最终答复"。所以 `plan` 模式拿到的 `response` 就是计划本身，工作目录不会有改动。

plan 模式下有一处不按 `--permission-policy` 走。ZCode 对非只读的 MCP 工具会询问，并且刻意不提供"始终允许"，它要的是人的逐次批准。这里没有人可问，所以即使策略是 `allow`，这类请求也被拒绝，`decidedBy` 为 `"plan"`。如果你提供了转发给人的 `onPermission`（见 [development.md](development.md)），仍然由人决定。

## 续接会话时的模式

新建会话默认用 `guarded`，不沿用 `zcode --prompt` 的默认 `yolo`。两者能做的事相同，区别是 `guarded` 会把 ZCode 认定为危险的命令记下来。续接会话时，桥接保留该会话原本的权限模式，除非你显式传 `--mode`。原因是 ZCode 的"切换模式"会顺带把它写成该项目的默认模式，桥接不该在无人值守时改掉你桌面端的默认值。

plan 是例外，它不跨进程保留。ZCode 只在创建或切换时打开 plan，续接会话时恢复的是权限模式。所以：

```bash
zcode-bridge run "给出方案" --cwd ~/code/my-repo --mode plan            # 只读，response 是计划
zcode-bridge run "按你的计划实施" --cwd ~/code/my-repo --session <id>   # 没带 --mode：build 模式，会改文件
zcode-bridge run "计划再细化一点" --cwd ~/code/my-repo --session <id> --mode plan   # 仍然只读
```

不带 `--mode` 续接一个 plan 会话，等于批准实施。如果这不是你的本意，桥接会在 `warnings` 里提醒，但仅当之前那次 plan 运行也是桥接发起的。

`planMode` 为 `true` 的依据是本次传了 `--mode plan`，不是 ZCode 报告的状态。协议里读不到 plan，plan 会话的 `permissionMode` 显示为 `build`。判断时用 `effectiveMode`。

## 模型与思考档位

ZCode 给没指定档位的模型配它最高的档位，GLM-5.4 就是 `max`（ZCode 0.18.4 实测）。桥接替你把 GLM-5.4 降到 `high`。这是桥接的选择，ZCode 的默认不是这样。想用 `max` 要写明，用 `--thought-level max`，或者用 `--model 'bigmodel-api/GLM-5.4$max'`。其他模型不带档位时用 ZCode 自己的默认档位。

| 写法 | 结果 |
|---|---|
| `--model bigmodel-api/GLM-5.4` | GLM-5.4，`high` |
| `--model bigmodel-api/GLM-5.3` | GLM-5.3，ZCode 的默认档位 `max` |
| `--model 'bigmodel-api/GLM-5.4$low'` | 你给的档位 |
| `--model 'account:bigmodel-individual-coding-plan/GLM-5.4'` | 同一个模型的套餐 id（见下面的"账号与模型"），`high` |
| `--model 'bigmodel-api/GLM-5.4$low' --thought-level max` | 两处都有档位时以 `$档位` 为准，这里是 `low` |

- 续接会话时不带 `--model` 和 `--thought-level`，就保留会话原来的模型和档位。
- ZCode 不认的模型或档位是用法错误，退出码 2，任务不启动。带 `$档位` 的交给 ZCode 判定，它的原话在 `error.message` 里。不带档位、又不在会话模型列表里的，`error.message` 直接列出 ZCode 提供的模型。
- 带档位的 id 要加引号，因为 `$` 在 shell 里有特殊含义。
- 桥接选的模型不会被写成项目的"上次使用的模型"。实测 `provider_config.json` 和 `setting.json` 均无变化。

## 账号与模型

`.zcode/agents/*.md` 里角色代理的 `model` 通常写成 `account:<套餐>/<模型>`。`zcode app-server` 启动的 agent 自己没有账号，这组 id 不存在，这样的角色启动时报 `Account connection unavailable`。

桌面 app 分两步把账号交给 agent，桥接做同样的两步：

1. 告诉 agent"个人编程套餐存在，并且是当前套餐"（`provider/updateAccountConfig`，不含任何密钥）。
2. agent 为一次模型请求来要凭据时（`interaction/requestProviderRuntimeHeaders`），把凭据交给它。桌面 app 在这一步交给 agent 的是个人账号的短效令牌（按源码）。桥接默认也一样，个人账号用不了时改交编程套餐的 API 密钥。

两份凭据，两个互不相干的额度：

| 结果里的名字 | 是什么 | 桥接从哪里拿 |
|---|---|---|
| `login` | 桌面 app 里登录的个人账号。经桥接发出的请求记在这个账号的套餐额度上，桌面 app 里选 `account:` 模型的会话用的也是这一份 | ZCode 存在 `~/.zcode/v2/credentials.json` 里的登录令牌。文件是加密的，密钥在 macOS 钥匙串里 |
| `api-key` | 编程套餐的 API 密钥，独立的一份额度 | `~/.zcode/v2/provider_config.json` 里 `bigmodel-api` 这条配置 |

`--credential` 决定这两份额度怎么用：

| `--credential` | 行为 |
|---|---|
| `auto`（默认） | 先用个人账号的额度。个人账号用不了或者额度用完时，当场换到 API 密钥，并在同一个会话里重发提示词 |
| `login` | 只用个人账号 |
| `api-key` | 只用 API 密钥 |

结果里的 `credentialSources` 写明这次用了哪几份，`warnings` 里写换过的原因。可用的凭据都到了上限时任务才失败，退出码 1，`error.message` 是 ZCode 的原话。桥接不排队等额度恢复，到重置时间之前开始的运行直接从另一份起步。想完全不碰钥匙串就带 `--credential api-key`。

机器上只有其中一份时，默认就用那一份。两份都没有时，`account:` 模型交给不了会话，`doctor` 的 `provider.accountModels.enabled` 为 `false`。

### 个人账号的令牌是怎么来的

桥接每次运行做桌面 app 做的同一件事。下面的步骤按 ZCode 的源码逐项移植（0.18.4 对应的 `zai-org/ZCode@82a618d`，出处在 [protocol.md](protocol.md)），没有自己发明的步骤：

1. 用 `/usr/bin/security` 向钥匙串要密封密钥。
2. 用它解开登录库里的登录令牌。只读，桥接不写这个文件，也不写钥匙串。
3. 拿登录令牌向 BigModel 换一枚短效令牌，交给 agent。账号下找不到名为 `zcode-api-key` 的密钥时，桥接如实报告、改用 API 密钥，不会替你创建。创建密钥是对你账号的改动，不该由一个没人看着的程序来做。

钥匙串会问一次。macOS 第一次见到 `/usr/bin/security` 读取这个条目时弹窗，等人点"允许"或"始终允许"。会问的原因（按源码，没有在全新机器上实测）：这个条目是 ZCode 自己的进程通过原生模块 `@napi-rs/keyring` 创建和读取的，桥接通过 `/usr/bin/security` 去读，对 macOS 来说是另一个程序，所以第一次要人同意。别人克隆仓库后第一次用，只要那台机器登录过桌面 app，就会遇到这一次询问。没人在的时候桥接最多等 120 秒（按代码，没有在真实弹窗上等到过这个时限），然后换 API 密钥继续。实测（2026-12-10）：第一次运行从建会话到拿到钥匙串的答案是 6 秒，之后的运行在 2 秒以内，没有再等。同一天 18:20 个人账号额度未满时的一次运行：agent 来要凭据后 1.4 秒得到应答，整次运行 7.5 秒，`credentialSources` 只有 `login`，没有警告。

macOS 记下的是 `/usr/bin/security` 这个程序，不是 zcode-bridge。点了"始终允许"，之后本机上任何借这个程序读该条目的代码都不会再被问（按钥匙串访问控制的机制，未逐项实测）。只想让 zcode-bridge 用、每次都过目的话点"允许"。

### 个人账号额度用完时自动切换

个人账号的额度用完时，ZCode 以错误 1308 拒绝模型请求（实测原话：`[1308][已达到 5 小时的使用上限。您的限额将在 2026-12-10 18:00:31 重置。][…]`）。桥接做四件事：

- 正在跑的任务换到下一份凭据，把提示词在同一个会话里重发。上一轮什么都没做就原样重发。已经做了（有过工具调用或回复），就告诉 agent"上一轮因为额度用完停了，凭据已换，从中断处继续，做完的事别重做"。
- 记住重置时间，写进运行记录根目录的 `quota.json`。之后到点之前开始的运行直接从 API 密钥起步，不再先失败一次。到点后自动回到个人账号。
- 子代理的请求被拒也一样换。遥测里一出现 1308 就换，不等那一轮结束。这一点用假 agent 测的，真实 ZCode 上的子代理还没有被拒过。
- 每份凭据只试一次。都到了上限，任务才失败：退出码 1，`error.message` 是 ZCode 的原话，`warnings` 里列出各自的恢复时间。

2026-12-10 实测，一次真实运行：个人账号报 1308（18:00:31 重置），桥接换到 API 密钥，原样重发提示词，任务完成，全程 3.7 秒。结果里是：

```json
"credentialSources": ["login", "api-key"],
"warnings": ["ZCode refused a model request with error 1308: the personal account's quota is exhausted until 2026-12-10 18:00. The run went on with the coding plan API key."]
```

同一天另外两次运行补上了这条链的两头，都在同一处（共用那份 `quota.json`）跑：

- 重置时间之前（17:38）：直接从 API 密钥起步，只跑一轮，没有先被拒一次。`warnings` 里是 `This run did not start on the personal account: an earlier run found its quota exhausted until 2026-12-10 18:00, so it used the coding plan API key instead.`。
- 重置时间之后（18:19）：回到个人账号，一轮，没有警告。

### 密钥不落任何记录

密封密钥、登录令牌、换来的短效令牌、API 密钥，只出现在给 agent 的应答里。结果文档、事件、日志、`quota.json`、记下密钥位置的 `plan-key-location.json` 里都没有。`--record-wire` 记下的报文里那一处写成 `<redacted>`。有单元测试守着这一点。2026-12-10 还把一次真实运行留下的 10 个文件与真实的密钥逐个比对过，没有出现。

### 开启后的效果

默认开启，`--no-account-models` 关闭。开启后：

- 会话的模型列表里多出 `account:bigmodel-individual-coding-plan/` 下的三个 id。`model` 写成这样的角色代理可以启动并完成（实测：`poteto-worker`，模型 `account:bigmodel-individual-coding-plan/GLM-5.3-Flash`）。
- 新会话不带 `--model` 时，默认模型变成 `account:bigmodel-individual-coding-plan/GLM-5.4`，因为 ZCode 把这个系列排在前面。它和 `bigmodel-api/GLM-5.4` 是同一个模型、同一个接口。`account:` 这个 id 的请求用哪份额度由 `--credential` 决定。

没有生效时不会静默。桥接核对会话的模型列表，`account:` 模型不在其中就在 `warnings` 里写明原因。某份凭据用不了时也不静默，`warnings` 里有原因。排查入口是 `doctor` 输出里的 `provider.accountModels`，它说每份凭据来自哪里，不含凭据本身（路径里的用户名换成了占位符）：

```json
"accountModels": {
  "enabled": true,
  "provider": "account:bigmodel-individual-coding-plan",
  "credentials": {
    "login": { "store": "/Users/<you>/.zcode/v2/credentials.json", "keychainItem": true },
    "api-key": { "from": "bigmodel-api in the personal provider config" }
  }
}
```

`login` 或 `api-key` 为 `null` 表示机器上没有那一份。`keychainItem` 只回答钥匙串里有没有这个条目（`true` 或 `false`），不读密钥，所以 `doctor` 不弹窗（实测）。

没有覆盖到的：闲时套餐、高速卡、团队套餐、z.ai 账号。它们在别的接口上，这两份凭据能不能用没有试过。agent 为其他套餐来要凭据时，桥接照协议回答"没有凭据"，那次模型调用按 ZCode 自己的逻辑失败。个人账号这条路径认的是 BigModel 家族的登录：直接用 BigModel 登录，或者用 Z.ai 登录并关联了 BigModel 账号（与 ZCode 相同的判定，按源码移植；实测过的是前一种）。

## MCP

会话里的 MCP server 有四个来源：

| 来源 | 默认 | 说明 |
|---|---|---|
| 插件自带 | 自动加载，不受选项影响 | 已安装插件（如 image-generation、documents）带的 server |
| 用户级 | 自动带入 | `~/.zcode/cli/config.json` 的 `mcp.servers`（没有则读 `~/.agents/mcp.json`）。`--no-user-mcp` 排除 |
| 工作区级 | 未授信的不连接 | `<cwd>/.zcode/config.json`（没有则读 `<cwd>/.agents/mcp.json`）。`--no-workspace-mcp` 排除 |
| `--mcp-config <file>` | 带入 | 调用方显式给的，按用户级对待，同名时覆盖以上两类 |

工作区授信。工作区配置里的一条 MCP 声明就是一条要执行的命令，所以 ZCode 只在用户信任过"这一份声明"之后才连接它，桌面 app 里也是这样。桥接不会替你做这个决定：

- 默认：未授信的 server 不连接，agent 看不到它的工具。结果里 `mcpUntrusted` 和 `warnings` 会写明是哪一个，退出码仍是 0。
- `--trust-workspace-mcp`：本次运行里把 `<cwd>` 声明的、尚未授信的 server 全部授信。授信由 ZCode 自己记录（`~/.zcode/security/workspace-mcp-trust-v1.json`，按声明的摘要绑定，配置一改就失效），之后桌面 app 和桥接都一直信任，直到被撤销。只对你信得过的仓库用。
- 想精确操作：`zcode-bridge mcp status --cwd <dir>` 看状态，`zcode-bridge mcp trust <name> --cwd <dir>` 和 `zcode-bridge mcp untrust <name> --cwd <dir>` 增撤单个 server。

```bash
zcode-bridge mcp status --cwd ~/code/my-repo                 # 哪些 server、各自是否受信任
zcode-bridge run "..." --cwd ~/code/my-repo                 # warnings: server "x" 未授信，未连接
zcode-bridge run "..." --cwd ~/code/my-repo --trust-workspace-mcp
zcode-bridge mcp untrust x --cwd ~/code/my-repo             # 反悔
```

在桌面 app 里对同一个本地目录授过的信，桥接直接认，反之亦然。

MCP 工具是延迟连接的。server 在会话启动后才开始连接，agent 最初的工具列表里没有它的工具，要先等一下（它有内置的 `WaitForMcpServers`）。任务依赖某个 MCP 工具时，在提示词里写明"如果工具还没出现，先等它连上"。否则 agent 可能直接回答"工具不存在"，实测发生过，而且此时退出码是 0。

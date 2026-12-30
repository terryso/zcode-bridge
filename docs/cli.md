# 命令行参考

这一页是命令、选项、任务文本、退出码和环境变量的查阅表。第一次用先看 [README](../README.md)。后台任务、续接会话和交互模式的步骤在 [workflows.md](workflows.md)。

可选：在仓库目录中执行下方命令，把启动器链接到 PATH 上已有且可写的目录。

```bash
ln -s "$PWD/bin/zcode-bridge" /usr/local/bin/zcode-bridge
```

之后的示例都直接写 `zcode-bridge`。没有建软链接时，把它换成仓库里的 `bin/zcode-bridge`。agent 的 shell 里 `PATH` 可能没有这个目录，这时在每一条命令里写全路径，不要指望上一次设置的变量还在：

```bash
/path/to/zcode-bridge/bin/zcode-bridge run "…" --cwd ~/code/my-repo
```

## 命令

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

## 选项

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
| `--record-wire` | 把原始协议报文写到 `wire.ndjson`，供调试。不含 `stream.chunk` 遥测帧，见 [docs/result.md](result.md) |
| `--quiet` | stderr 不输出进度 |
| `--compact` | JSON 压成一行 |
| `--debug` | 出错时在 stderr 打印堆栈 |

## 任务文本

任务文本有三种给法：直接当参数（多个参数会以空格拼接）、`--file <路径>`，或者用 `-` 从 stdin 读（适合长 prompt）：

```bash
zcode-bridge run - --cwd ~/code/my-repo <<'EOF'
检查 src/api 里没有处理的 promise 拒绝，
逐个修好，然后跑 npm test 并报告结果。
EOF
```

任务文本不加引号、中间夹着选项时，结果取决于选项带不带值。带值的选项把它后面那个词当成自己的值：实测 `run fix the --reply-language handling` 跑的任务是"fix the"，回复语言是"handling"，退出码 0。不带值的选项后面还有词时（`run fix the --quiet flag`），命令拒绝执行，因为分不清那些词是文本还是选项，悄悄删短又会跑出另一个任务。文本里有 `--` 开头的词时，把它作为一个带引号的参数，用 `--file`，或者把选项放在文本前面。

## 退出码

| 码 | 含义 | 怎么处理 |
|---|---|---|
| `0` | 任务成功，`state: "completed"` | 读 `response`。agent 说"工具不存在"或"做不到"时退出码也是 0，某一步被策略拒绝时也是 0，这时看 `warnings` |
| `1` | 任务失败，原因是 agent 报错、会话无法续接、后台进程异常退出，或者 agent 进程在任务中途退出 | 读 `error`。可以用 `--session` 追问，或者换新会话重试 |
| `2` | 用法错误，出在参数、目录或任务文本上 | 读 `error.message`，改命令。`run` 和 `start` 都在启动前检查：不会启动 ZCode，也不留下运行记录 |
| `3` | 环境问题，找不到 ZCode 或模型配置 | 跑 `doctor` |
| `4` | 超时后被中止，`state: "timeout"` | 先读 `response`，它可能已经是一份完整的回答。再加大 `--timeout`，或者改用 `start` + `wait` |
| `5` | 被手动中止，`state: "stopped"` | 无 |
| `6` | 找不到该 runId | 用 `list` 查 |
| `127` | 启动脚本没有找到 Node 运行时，任务没有启动（`bin/zcode-bridge`，按源码，未实测） | stderr 是一行说明，stdout 为空。装 Node.js 20 以上，设 `ZCODE_BRIDGE_NODE`，或者装 ZCode.app |

任务结果里的 `4` 和 `5` 表示任务被中止了；但 `wait --timeout` 或 `stop` 自身等待超时的退出码 4 不代表任务结束。若 `stop` 提示未确认，重试 `stop` 或 `wait`，不要把该命令超时当成已停止。中止请求（`stop`、Ctrl-C、SIGTERM、`--timeout` 到点）到达时，如果这一轮已经结束、桥接还在收尾，报告和退出码都是任务自己的，不会被改成 `timeout` 或 `stopped`。

有一个例外。提示词那一轮已经结束、agent 派出的后台任务还在跑时（桥接在等它们回报），`stop` 让任务以 `stopped` 收尾。`response` 保留 agent 到那时为止的回答，调用方由此知道任务进行到了哪一步。

shell 报 `command not found` 时的 127 是 shell 自己的退出码，不是桥接的，处理办法见 [troubleshooting.md](troubleshooting.md)。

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

`zcode-bridge --help`、`-h`、`help` 和不带参数时，都会在 stdout 打印纯文本用法，退出码为 0。`--version` 和 `-V` 打印版本号。这两类命令都输出纯文本。

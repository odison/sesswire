# Sesswire Windows 安装与启用

在 Mac 上请使用 [macOS 前台运行指南（待实机验证）](../operations/macos.md)。下面的安装脚本和后台启停命令仅适用于 Windows。

在同一台 Windows 电脑上，用 Codex CLI 向 Claude Code、GitHub Copilot CLI、Qoder CLI SDK 或 OpenCode CLI 会话发送一条测试消息，再收到对方的回复。第一次只需要两个会话的短码，不需要配置角色或组。

## 1. 安装并启动

准备好 Windows PowerShell、Git、Node.js 24 或更高版本及 npm。确认要接入的 CLI 在 PATH 中，可以用原有账号或中转服务正常对话。安装和升级都从 **Sesswire 的 Git 仓库根目录**执行。如果这里已经运行过路由器，请先阅读[升级与回退](#upgrade)。

首次运行 `.\install.ps1`，按提示选择检测到的产品。新产品默认不接入。选中后，支持自动加入的产品默认开启该选项。OpenCode 只支持手动加入。以下示例接入五个产品，并同意开启 Copilot 实验功能。只安装其中几项时请删去无关的产品名和选项。

```powershell
.\install.ps1 -Products codex,claude,copilot,qoder,opencode -AcceptExperimental
```

- 只安装路由器用 `.\install.ps1 -NonInteractive`。重复安装保留已有选择，省略某个产品不会将它卸载。自动加入还需要相应适配器支持，见[第 3 节](#connect)。
- `-Startup` 可选。在当前用户的 Windows 启动文件夹创建 `Sesswire.lnk`，登录时通过 `bin\start.ps1` 启动守护进程。省略该选项时，安装器只会把匹配的旧版 `app\current` 快捷方式更新到固定入口，不会新建启动项。
- 需要定制端口和命名空间时加 `-Port 43130 -Namespace local`。安装器把这两个值保存在数据目录的 `router.json`。启动脚本优先使用当前进程的 `SESSWIRE_URL` 或 `SESSWIRE_PORT`，命名空间由 `SESSWIRE_NAMESPACE` 单独覆盖。未设置的项从文件读取，缺失时使用默认值。地址固定为 `127.0.0.1`，配置无效时会报错。安装或回退前会核对当前进程和 Windows 用户级的这三个变量。与目标不一致时，按提示更正或[移除旧变量](#legacy-env)，重开终端和产品后再试。下文以默认端口 `43129` 和命名空间 `local` 为例。
- PowerShell 若禁止运行脚本，可用 `powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1`。有未提交改动时脚本会拒绝安装。仅限开发调试时可加 `-AllowDirty`，此时版本目录带 `-dirty` 后缀。

安装程序在独立目录运行 `npm ci` 和 `npm test`，通过后才切换版本并启动后台守护进程。它不写用户环境变量，也不把路由器令牌写进产品配置。`%LOCALAPPDATA%\Sesswire` 中各项用途如下。

| 路径 | 用途 |
| --- | --- |
| `app\versions\<版本>-<提交>` | 每个版本各自的程序和依赖，切换仓库分支不影响已安装版本 |
| `app\current` | 指向当前版本的目录联接，产品配置使用这个路径 |
| `bin\start.ps1`、`bin\stop.ps1` | 固定的后台启停入口，按联接指向的真实目录识别当前版本 |
| `router.json` | 本机端口 `port` 和命名空间 `namespace` |
| `integrations.json`、`backups\` | 产品选择、自动加入开关、配置改动记录及备份 |
| `router.sqlite`、`node.id`、`*.token` | 数据库、节点身份及本机凭据，沿用原位置 |

脚本会备份要修改的配置。Codex、Claude Code 和 Copilot 会在隔离目录验证候选配置，OpenCode 会在隔离目录用 `opencode plugin list --standalone` 检查能否发现插件。明确选择的产品若有不属于本次安装的同名项，安装器会停止并提示冲突。先核对已有配置来源，再决定是否手动移除旧项。请妥善保管备份，原配置可能包含其他服务的凭据。

## 2. 确认路由器在线

在 PowerShell 中进入安装目录。后面的 `npm run` 和 `node .\src\cli\index.js` 命令都在这里运行。

```powershell
Set-Location -LiteralPath "$env:LOCALAPPDATA\Sesswire\app\current"
```

```powershell
npm run status
npm run open-console
```

默认控制台是 `http://127.0.0.1:43129/console/`。浏览器直接打开 `http://127.0.0.1:43129/` 也会跳转到这里。如果旧版服务在根路径返回 `{"error":"unauthorized"}`，请直接打开带 `/console/` 的完整地址。

打开控制台时，浏览器会自动取得 30 分钟的只读会话。若浏览器限制 Cookie，可在页面提示时输入 `%LOCALAPPDATA%\Sesswire\console.token`。请保留 `127.0.0.1` 和实际端口，改用 `localhost` 或其他主机名可能收到 `403 local-origin-required`。

首次启动时会话列表为空是正常的。查看控制台和 CLI 不会让任何会话加入 Sesswire。

<a id="connect"></a>

## 3. 接入两个会话

安装后新开两个产品会话，分别启动 Codex 和一个接收方。已打开的会话继续使用原来加载的版本。如果产品提示信任工作区、加载本地插件或允许工具调用，请先核对路径和工具。

适配器会自行读取本机凭据和 `router.json`，无需设置环境变量。Codex 交互窗口、Claude Code、Copilot 和 Qoder 启动命令按安装时的选择自动加入。OpenCode 的新会话需调用 `sesswire_join`。

### Codex CLI

请使用支持 `queue` 和状态栏扩展的 `codex.exe`。如需自定义程序，可将 `$env:CODEX_COMMAND` 设为可执行文件绝对路径。安装和运行时使用同一个 `CODEX_HOME`，安装器通过 MCP 的 `env_vars` 传递该变量，不写入路由器令牌。启动前可用 `codex mcp list` 检查是否列出 `sesswire`。

安装器先用隔离的 Codex 配置目录验证 `config.toml`，再添加 `mcp_servers.sesswire`。预检通过后，它在 `[features]` 启用 `tui_extensions_statusline = true`，在 `[tui]` 设置 `status_line_provider = { server = "sesswire", tool = "sesswire_statusline" }`。升级时也会为仅安装了 MCP 的旧版本补上这两项。回退到没有状态栏资源的版本时，安装器撤销未被用户改过的状态栏设置，保留已有 MCP 接入。

若已指定其他 provider、显式设置 `tui_extensions_statusline = false`，或状态栏含 `task-progress` 等无法还原的条目，安装器会提示原因并保留原状态栏。只要 Codex 能验证仅添加 MCP 的配置，接入仍会完成。若原配置本身无法解析，首次接入会停止并提示出错位置，升级时会保留 Codex 原配置和登记，继续处理其他产品。修复后重跑安装器即可。回退时若需要撤销状态栏设置而无法验证候选配置，请先修复 Codex CLI 或配置，再重试回退。

```powershell
codex -a on-request
```

Windows 上的 Codex CLI 0.177.4 使用默认后台服务时，新交互窗口可在首次输入前自动加入并收信。原有状态栏下方显示 `● SW 青禾 @ABCDE`，未命名时只显示短码。窗口过窄、过低或使用 `--no-alt-screen` 时，这一行可能被隐藏。使用 `--no-daemon` 或无法确认后台服务时，可能要等首次对话后才上线。

**未接管状态栏、关闭自动加入或使用 `codex exec` 时，新会话仍需手动加入。** 如需关闭自动加入，运行 `.\install.ps1 -Products codex -NoAutoJoin codex`。主动退出的会话也需明确重新加入。已有成员可先调用 `sesswire_identity` 查询身份并恢复收信。需要加入时，在 Codex 中输入以下提示。

```text
调用 sesswire_join，报告本会话的短码和 joined 状态。
```

确认 `joined` 为 `true`。如需发现其他会话，可调用 `sesswire_directory`；已知短码时可直接发送。

如果 `/mcp verbose` 列出了 Sesswire 工具，模型却找不到它们，可先用 `codex features list` 确认当前版本提供 `mcp_lazy_stdio_startup`。用上面的命令重新启动时，在 `-a on-request` 后面加上 `--disable mcp_lazy_stdio_startup`。本机使用 Codex CLI 0.177.4 这样启动后，模型成功调用了工具。该参数只影响本次启动。

### 选择 A：Claude Code

```powershell
claude
```

在 Claude Code 中输入：

```text
先调用 mcp__sesswire__identity 查询当前身份。若 joined 为 false，再调用 mcp__sesswire__join 加入。报告短码和 joined 状态。收到下一条带 SW-TEST 标记的测试消息后，用 mcp__sesswire__reply 回复一次，replyTo 填原消息 ID，body 按消息要求填写。
```

配套新版 Claude Code 适配器提供九个工具。

| 用途 | 工具 |
| --- | --- |
| 只读查询身份和连接状态 | `mcp__sesswire__identity` |
| 加入或退出 | `mcp__sesswire__join`、`mcp__sesswire__leave` |
| 设置、清除或转让昵称 | `mcp__sesswire__rename(nickname)`、`mcp__sesswire__transfer_nickname(recipient)` |
| 列出已加入的会话 | `mcp__sesswire__sessions` |
| 发送或关联回复 | `mcp__sesswire__send(target, body)`、`mcp__sesswire__reply(replyTo, body)` |
| 查询投递状态 | `mcp__sesswire__status(messageId)` |

`identity` 不会触发加入。它返回短码 `shortcode`、昵称 `nickname`、加入状态 `joined`、是否主动退出 `left` 和在线状态 `online`。旧路由器无法判断是否主动退出时，`left` 为 `null`。`join` 也会返回短码、昵称和加入状态。

### 选择 B：Qoder CLI SDK（实验性）

如果还没有安装和登录 Qoder CLI，先运行：

```powershell
npm install -g @qoder-ai/qodercli
qodercli login
```

安装时选中 `qoder` 后，用以下命令启动独立的 SDK 会话。启动可能消耗一次模型调用。它不会附着到已打开的 Qoder 桌面窗口，也不会接管直接启动的 Qoder CLI。

SDK 会话没有交互式工具审批界面。要测试回信，请在当前终端仅预先允许回复工具。

```powershell
$env:SESSWIRE_QODER_ALLOWED_TOOLS = 'mcp__sesswire__sesswire_reply'
node "$env:LOCALAPPDATA\Sesswire\bin\sesswire-qoder.mjs"
```

启动命令按 Qoder 的自动加入设置执行，关闭时会提示并退出。要明确加入，可在命令末尾加 `--join`，旧版路由器也支持。它只对本次启动生效，不会更改安装设置。每次启动都会新建 SDK 会话，无法恢复原会话。启动后请核对终端输出的短码。只收消息时可省略第一行。还需主动发信时，在允许列表末尾追加 `,mcp__sesswire__sesswire_send`。

<a id="copilot"></a>

### 选择 C：GitHub Copilot CLI（实验性）

安装器通过本地 marketplace 为 Claude Code 和 Copilot 安装插件，路径指向 `app\current`。Copilot 如需开启实验功能，请在安装时确认或显式传入 `-AcceptExperimental`。首次启动扩展仍需在产品内批准。

```powershell
copilot
```

按提示确认工作区和扩展启动权限。在 Copilot 中输入“调用 `sesswire_join`，报告本会话的短码和 joined 状态。”保持这个会话打开，继续第 4 步。投递状态 `accepted` 表示 Copilot 已收下消息并返回消息 ID，模型是否处理需要另行核对。Copilot 正忙时，消息会在当前步骤结束后加入正在进行的任务，正在等待的命令可能转到后台继续运行。

安装器接入 Copilot 状态栏时，会把现有的 `statusLine.command` 保存在本机数据目录，并把它包装为 `app\current` 下的 Sesswire 状态栏命令。原命令仍会执行，输出会保留在 Sesswire 信息之前。若原配置没有 `refreshInterval`，安装器会写入 `1` 秒，因此原命令也会每秒执行一次。已有刷新周期会保持不变。

状态栏格式无法识别、用户隐藏了自定义底栏，或发现来源不明的同名包装文件时，安装器只跳过状态栏接入并给出警告，Copilot 的收发接入仍会完成。请先处理冲突，再运行 `-Uninstall copilot` 后重新安装。卸载、回退和中断恢复会逐项撤销仍与 Sesswire 写入值一致的设置，用户后来修改的字段会保留。回退时，如果用户改过命令但它仍指向 Sesswire 包装器，安装器会拒绝回退，以免留下失效命令。

原命令可能含有密钥。安装器只把它保存到 `%LOCALAPPDATA%\Sesswire\copilot-statusline.json` 和受保护的事务备份中，不写入日志、`integrations.json` 或警告，不在输出中回显命令内容。

在 Copilot 终端里输入 `/model` 可以切换本会话的模型。若要换到另一个终端，先用 `/session id` 记下 Copilot 会话 ID，再用 `/exit` 退出。将下面的 `<session-id>` 换成该原生 ID，保留引号。Sesswire 短码仅用于路由。

```powershell
copilot --resume='<session-id>'
```

按提示确认扩展启动，再调用 `sesswire_identity`。已加入的会话会沿用原短码，离线期间排队的消息会继续投递。

使用 `-p` 单次运行时，先在当前 PowerShell 设置 `$env:GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS = 'true'`，并预先批准扩展启动和所需工具。以下两项测试从仓库根目录运行。离线测试脚本会在子进程中设置该变量，只预先允许 `extension-launch(plugin:sesswire:sesswire)`、`custom-tool(sesswire_identity)`、`custom-tool(sesswire_join)` 和 `custom-tool(sesswire_reply)`。

```powershell
node .\tools\probes\native\copilot-smoke.mjs
```

该脚本检查忙碌时的 PING 入队和关联 PONG。退出后，它向同一短码发送一条离线消息，立即用 `--resume` 恢复会话，检查原生 ID、地址、短码和加入状态是否保留，并确认离线消息只投递一次。

如需验证交互式空闲收信，在 Windows 上使用已安装 `pywinpty` 的 Python 和英文界面的 Copilot CLI，运行以下命令。

```powershell
node .\tools\probes\native\copilot-idle.mjs
```

两项测试都使用临时配置、独立路由器和本地模拟模型，已在 Copilot CLI 1.0.129 上通过。扩展通过本地长连接通知路由器释放绑定。若连接未能建立，异常退出后可能需要等待默认的 30 秒租约到期才能恢复。

<a id="opencode"></a>

### 选择 D · OpenCode CLI（实验性）

在仓库根目录运行 `.\install.ps1 -Products opencode`。安装器在 OpenCode 配置目录的 `plugins\sesswire` 下添加 `server.ts` 和 `tui.ts`，两个入口都指向 `app\current`。已有的 `opencode.json`、`opencode.jsonc` 和其他插件保持原样。遇到同名冲突时，先核对现有插件的来源，安装器不会接管它。

配置目录依次取 `OPENCODE_CONFIG_DIR`、`%XDG_CONFIG_HOME%\opencode` 或默认的 `%USERPROFILE%\.config\opencode`。自定义目录请用绝对路径，安装、运行和卸载时使用同一目录。项目内的 `.opencode` 也可能加载插件，请避免在项目中重复注册 Sesswire。回退到尚无 OpenCode 适配器的旧版本时，安装器会移除通过检查的整套插件入口。重新升级后需再次指定 `-Products opencode`。

明确选择 OpenCode（包括重复安装）时，如果入口文件被改动或删除、插件目录变成链接、配置无法解析、存在同名注册或 CLI 验证失败，安装器会中止。只安装其他产品、升级、回退或中断恢复时，自动刷新遇到这些问题会发出警告，保留 OpenCode 的现有文件和登记，继续处理其他操作。此时 OpenCode 可能暂时无法使用。

如需恢复接入，先备份自行修改的插件并核对配置目录，确保插件目录没有指向其他位置的链接。运行 `.\install.ps1 -Uninstall opencode`，然后检查保留下来的自定义文件、处理同名冲突并确认 `opencode` 命令可用，再运行 `.\install.ps1 -Products opencode`。

运行 `opencode` 打开本机交互窗口。在新建的主会话中输入“调用 `sesswire_join`，报告本会话的短码和 joined 状态。”确认 `joined` 为 `true` 后保持窗口打开，继续第 4 步。子会话和一次性 `opencode run` 无法独立加入。关闭窗口会保留加入状态，主动退出请调用 `sesswire_leave`。

使用时注意以下三点。

- 同一目录的窗口共享标签列表。在另一个窗口关闭标签，可能让本窗口的后台会话离线。
- OpenCode 服务重启后，已经入队的消息可能要等下一条消息到达才会处理。仅重开窗口可能无法唤醒它。
- 跨机共享 OpenCode 名片前，先升级所有接收或转发该目录的节点。旧节点可能拒绝整批目录更新，影响其他产品的名片。

## 4. 用短码验证第一次往返

把下面的 `@ABCDE` 替换为接收方的短码。每次复测换一个标记，例如 `SW-TEST-7C42`。在 Codex 中输入：

```text
只调用一次 sesswire_send，target 为 @ABCDE，body 为“PING SW-TEST-7C42。请用 Sesswire 的回复工具关联这条消息，正文只写 PONG SW-TEST-7C42，只回复一次。”报告发送消息 ID。收到回复后报告回复正文和消息 ID，不要再次回信。
```

Claude 使用 `mcp__sesswire__reply`，参数为 `replyTo` 和 `body`。Qoder、Copilot、Codex 和 OpenCode 使用 `sesswire_reply`，参数为 `message_id` 和 `body`。回复都应引用收到的原消息 ID。

在控制台或另一个终端核对：

```powershell
node .\src\cli\index.js sessions
node .\src\cli\index.js messages --limit 20
```

检查原消息的收件人、回复与原消息的关联，以及 Codex 是否实际报告了 `PONG SW-TEST-7C42`。投递状态 `accepted` 只说明原生入口已受理，不能单凭它判断模型已读或完成。

## 5. 可选昵称与角色名

让接收方调用 `sesswire_rename`（Claude Code 使用 `mcp__sesswire__rename`），参数为 `{"nickname":"小舟"}`。将返回的实际昵称填入 `target` 就能在本机发信。重名时会追加四位数字。清除和转让方式见[本机会话昵称](../operations/windows.md#nicknames)。

如果需要让不同会话轮流担任同一角色，可以配置作用域和角色名。

先用上面的 `sessions` 命令确认两个会话已加入。以下示例假设 Codex 是 `@9M955`，另一会话是 `@VX7C4`；替换为本机实际短码后，在首次创建 `project` 和这两个名称时运行：

```powershell
node .\src\cli\index.js scope set project 0 '@9M955,@VX7C4' '@9M955'
node .\src\cli\index.js name set project 总负责人 0 unicast '@VX7C4'
node .\src\cli\index.js name set project 开发组 0 group '@9M955,@VX7C4'
node .\src\cli\index.js scope show project
```

第一条命令将两个会话加入 `project`，最后一个参数把 `project` 设为 `@9M955` 的默认作用域。第二条才把 `总负责人` 指向 `@VX7C4`。此后 Codex 可以直接发送到 `总负责人` 或 `开发组`。发送方只有一个作用域时可省略前缀；有多个且没有默认值时写 `project/总负责人`。

名称表由本机 CLI 使用 `admin.token` 管理。修改角色、版本冲突和组内部分失败的处理见 [Windows 运维指南](../operations/windows.md)。

<a id="upgrade"></a>

## 6. 停止、升级和故障排查

在任意 PowerShell 窗口按需运行下面的命令。升级和回退后仍用这两个固定入口。早期版本自带的脚本通过目录联接运行时，可能无法启动或识别守护进程。

```powershell
# 停止后台服务
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\Sesswire\bin\stop.ps1"

# 启动后台服务并等待健康检查通过
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\Sesswire\bin\start.ps1" -Wait
```

安装时 `npm ci` 或 `npm test` 失败，已安装的版本保持不变。报错会给出完整输出的位置，即 `%LOCALAPPDATA%\Sesswire\app` 下的 `npm-ci.log` 或 `npm-test.log`。排除原因后重新运行安装命令，成功后日志会自动删除。

日志位于 `%LOCALAPPDATA%\Sesswire\supervisor.log` 和 `supervisor.error.log`。前台调试前先停止后台服务，再进入 `%LOCALAPPDATA%\Sesswire\app\current` 运行 `npm start`，在原窗口按 Ctrl+C 结束。

**升级。** 先保存工作并安排短暂停机。已有数据或正在运行旧实例时，只有在同意切换并升级本机数据库后才加 `-ConfirmUpgrade`。从原仓库启动的旧实例首次迁到独立目录时，还必须用 `-PreviousCommit` 指定当时运行的完整提交号。请先核实旧版本来源，安装程序不会根据时间猜测提交。回到要安装的 Git 仓库根目录，保留原端口和命名空间。原来从这个仓库设置过登录自启时，加 `-Startup` 可将匹配的仓库版快捷方式更新到固定入口。

```powershell
.\install.ps1 -NonInteractive -ConfirmUpgrade
```

上面的命令适用于已有独立安装。首次迁移运行中的仓库版时，用下面的命令替代它。将占位符替换为已经确认的完整提交号，不能填分支、标签或短哈希。

```powershell
.\install.ps1 -NonInteractive -ConfirmUpgrade -PreviousCommit <完整提交号>
```

安装器单独导出该提交并按其锁文件安装依赖，在随机端口上用数据库副本试启动。旧版不兼容、会迁移副本或无法通过健康检查时，原路由器会继续运行。首次迁移后回退使用已验证的独立旧版本，并逐项撤销首次迁移写入的产品配置。用户后来改动的项目会保留。

若安装、升级或卸载意外中断，请使用原来的产品配置目录重跑安装器。安装器会核对备份，逐项撤销本次未完成的配置修改，并保留用户后来改动的设置。若切换版本时产品备份校验失败，路由器会保持停止，固定入口也会拒绝启停。按提示核对 `app\restore.json` 和 `backups` 下的备份，修复后重跑安装器。请保留恢复记录，避免直接启动路由器。切换版本时若有候选进程正在运行，恢复前会核验它的编号、启动时间和真实目录。身份不符时保留进程并报错。若恢复会丢失消息，请先保存需要的内容，确定接受损失后才在原命令上加 `-ConfirmMessageLoss <数量>`。恢复后如已安装旧版本，无需再次指定 `-PreviousCommit`。

升级先备份数据库和本机凭据，用数据库副本试迁移，再切换版本并核对健康状态、会话、短码和消息数。安装器保留当前版、上一版以及仍在使用的旧版本。更新或移动源码仓库不会改变产品配置中的安装路径。新开会话才会加载新版本。

**回退。** 在仓库根目录执行 `.\install.ps1 -Rollback`。回到旧程序可能需要还原升级前的数据库。若出现消息损失提示，请先核对数量并另行保留需要的内容。确认接受损失后才再次执行 `.\install.ps1 -Rollback -ConfirmMessageLoss <数量>`，将占位符替换为本次提示的确切数字。还原后，新增的消息和其他备份之后的数据库改动可能丢失。请勿直接用旧版打开新版数据库。关于节点身份和备份，见[节点身份与数据库升级](../operations/windows.md#node-identity-upgrades)。

| 现象 | 排查步骤 |
| --- | --- |
| `stop.ps1 refused to stop` | 核对保存的守护进程 PID 和脚本路径。若旧实例由另一份仓库启动，回到原仓库目录运行 `npm run stop`，确认停机后再回到目标仓库重试安装。 |
| 找不到工具、`session-not-observed` 或 `SESSWIRE_TOKEN must contain at least 32 characters` | 核对第 3 节的配套适配器版本、插件配置和本机凭据，重新打开产品会话。 |
| `router-config-invalid` | 修复 `%LOCALAPPDATA%\Sesswire\router.json`，再重开会话或重启适配器。路由器暂时离线无需重开，适配器会自动重试。 |
| `session-not-joined` | 在 Codex、Copilot、Qoder 或 OpenCode 中调用 `sesswire_join`，在 Claude 中调用 `mcp__sesswire__join`。 |
| `target-not-found` | 先用短码测试，再检查作用域、默认值和名称拼写。 |
| `recipient-left` | 让接收方重新加入，或由管理员更新名称映射。 |
| `version-conflict` | 用 `node .\src\cli\index.js scope show project` 查当前版本再修改。 |
| 页面没有本次消息 | 确认浏览器、CLI 和适配器都连接本次路由器的地址和端口。 |

<a id="uninstall"></a>

## 7. 卸载

先退出相关会话，再从仓库根目录选择一项操作。

| 目的 | PowerShell 命令 |
| --- | --- |
| 仅撤销 Codex 接入，保留其他产品和路由器 | `.\install.ps1 -Uninstall codex` |
| 仅撤销 OpenCode 接入，保留其他产品和路由器 | `.\install.ps1 -Uninstall opencode` |
| 撤销全部接入并停止路由器 | `.\install.ps1 -Uninstall all` |

卸载时逐项核对当前配置。仍与安装器写入值一致的条目会还原，用户后来改过的条目会保留并提示。手动配置的 MCP 或插件请自行核对。全部卸载还会检查当前用户的 `Sesswire.lnk`。只有描述、PowerShell 程序、工作目录和完整参数均与本次安装的 `bin\start.ps1` 或旧版 `app\current\scripts\start.ps1` 匹配时才会删除。旧仓库版或手动修改过的快捷方式会保留并提示，请在 Windows 启动文件夹中自行核对。

卸载命令保留程序和数据，没有删除它们的参数。若只想清除程序，先完成全部卸载并确认相关进程已退出，再手动删除 `%LOCALAPPDATA%\Sesswire\app`，并核对 `%LOCALAPPDATA%\Sesswire\bin`，移除安装器留下的启停脚本、`resolve-install.ps1` 和 `src` 子目录。请保留自行修改的文件。若要连同数据库、节点身份、短码、消息、备份和凭据一起清除，先另存需要的内容，再手动删除整个 `%LOCALAPPDATA%\Sesswire`。这会永久丢失未备份的数据。各产品的 CLI 仍保留。

<a id="legacy-env"></a>

### 清理旧环境变量

旧版可能写过用户级 `SESSWIRE_URL`、`SESSWIRE_NAMESPACE` 和 `SESSWIRE_TOKEN`。新版安装和卸载都不会自动清理。确认这些设置已废弃后，在 Windows 中搜索“编辑帐户的环境变量”，按名称删除对应的用户变量。如曾手动设置 `SESSWIRE_PORT`，也请核对。无需查看或复制令牌值。

关闭并重新打开终端及相关产品，让它们读取新设置。如需在当前 PowerShell 窗口先清除旧值，可运行下面的命令。它只影响当前进程和之后启动的子进程。

```powershell
Remove-Item -LiteralPath Env:SESSWIRE_URL,Env:SESSWIRE_NAMESPACE,Env:SESSWIRE_PORT,Env:SESSWIRE_TOKEN -ErrorAction SilentlyContinue
```

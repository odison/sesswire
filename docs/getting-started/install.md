# Sesswire Windows 安装与启用

在 Mac 上请看[macOS 安装、后台运行与登录自启指南](../operations/macos.md)，安装、自启和 Claude Code 接入已在 Mac 实机验证。两台电脑互发消息时请看[局域网双机联调指南](../operations/network.md)。下面以 Windows PowerShell 为例。

[首次安装](#install) · [启动与查看控制台](#console) · [接入产品](#connect) · [启停服务](#upgrade) · [常规升级](#update) · [仓库版迁移](#checkout-migration) · [回退与恢复](#rollback) · [卸载](#uninstall)

<a id="install"></a>

## 1. 安装并启动

准备好 Windows PowerShell、Git、Node.js 24 或更高版本及 npm。确认要接入的 CLI 在 PATH 中，可以用原有账号或中转服务正常对话。如果这台电脑已经运行过路由器，请先看[常规升级](#update)或[仓库版迁移](#checkout-migration)。

### 取得源码

首次安装用 Git 克隆仓库。以下示例放在当前用户主目录下，可以改成其他位置。安装器会调用 Git 检查工作区、读取提交号并列出文件，GitHub 的 Download ZIP 缺少这些信息。只复制 `install.ps1` 也无法安装。

```powershell
git clone https://github.com/odison/sesswire.git "$HOME\sesswire"
Set-Location -LiteralPath "$HOME\sesswire"
```

已有仓库直接进入其根目录即可。这里应该能看到 `install.ps1`、`package.json` 和 `src`。不必预先运行 `npm ci`，安装器会在独立目录安装依赖。请确保 npm 可以取得锁文件中的依赖，系统盘和临时目录有空间存放程序、依赖和备份。

### 选择产品

首次运行 `.\install.ps1`，按提示选择检测到的产品。新产品默认不接入。选中后，支持自动加入的产品默认开启该选项。OpenCode 只支持手动加入。以下示例接入五个产品，并同意开启 Copilot 实验功能。只安装其中几项时请删去无关的产品名和选项。

```powershell
.\install.ps1 -Products codex,claude,copilot,qoder,opencode -AcceptExperimental
```

- 只安装路由器用 `.\install.ps1 -NonInteractive`。重复安装保留已有选择，省略某个产品不会将它卸载。自动加入还需要相应适配器支持，见[第 3 节](#connect)。
- 需要定制端口和命名空间时加 `-Port 43131 -Namespace local`。安装器把这两个值保存在数据目录的 `router.json`。启动脚本优先使用当前进程的 `SESSWIRE_URL` 或 `SESSWIRE_PORT`，命名空间由 `SESSWIRE_NAMESPACE` 单独覆盖。未设置的项从文件读取，缺失时使用默认值。地址固定为 `127.0.0.1`，配置无效时会报错。安装或回退前会核对当前进程和 Windows 用户级的这三个变量。与目标不一致时，按提示更正或[移除旧变量](#legacy-env)，重开终端和产品后再试。下文以默认端口 `43129` 和命名空间 `local` 为例。
- PowerShell 若禁止运行脚本，可用 `powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1`。有未提交改动时脚本会拒绝安装。仅限开发调试时可加 `-AllowDirty`，此时版本目录带 `-dirty` 后缀。

### Windows 登录时自动启动

在交互式 PowerShell 中运行 `.\install.ps1`，选完产品后还会看到下面的问题。即使没有选中任何产品，也可设置路由器自启。

```text
Start Sesswire automatically when you sign in to Windows? [Y/n]
```

按 **回车** 或输入 `y`，安装成功后会在当前用户的 Windows 启动文件夹创建或更新 `Sesswire.lnk`。下次登录时，它通过 `bin\start.ps1` 启动路由器。输入 `n` 会移除与本次安装匹配的快捷方式。两种选择都会在安装成功后启动本次路由器，产品会话是否自动加入另行设置。

| 安装方式 | 登录自启行为 |
| --- | --- |
| `-Startup` 或 `-NoStartup` | 明确开启或关闭，跳过自启提问。两个参数不能同时使用。 |
| 非交互安装、`-Products`、`-NoAutoJoin` 或 `-Rollback`，且未指定自启开关 | 不额外询问，也不新建或删除启动项。匹配的旧版 `app\current` 快捷方式仍会更新到固定入口。 |
| `-Uninstall` | 不询问。卸载单个产品保留启动项，全部卸载移除匹配的启动项。 |

要检查现有快捷方式或修改选择，见[登录自启管理](../operations/windows.md#windows-login)。

### 安装成功后能移动源码吗？

安装器在独立目录为新版本运行 `npm ci` 和 `npm test`，通过后才切换版本并启动后台守护进程。看到 `Installed Sesswire … at …\app\current` 后可以关闭安装窗口。它不写用户环境变量，也不把路由器令牌写进产品配置。

- **源码目录**（示例为 `$HOME\sesswire`）用于安装、升级、回退和卸载。独立安装成功后可以移动或重新克隆。若曾从仓库直接启动，或手动设置过 MCP、插件和登录快捷方式，请先[核对旧路径](#checkout-migration)。
- **安装和数据目录**（`%LOCALAPPDATA%\Sesswire`）供后台进程和各产品长期使用。请保持原位，不要覆盖 `app\current`、手动清理版本目录或在其中执行 `git pull`。可在资源管理器地址栏粘贴 `%LOCALAPPDATA%\Sesswire` 打开此目录。

| 路径 | 用途 |
| --- | --- |
| `app\versions\<版本>-<提交>` | 每个版本各自的程序和依赖，切换仓库分支不影响已安装版本 |
| `app\current` | 指向当前版本的目录联接，产品配置使用这个路径 |
| `bin\start.ps1`、`bin\stop.ps1` | 固定的后台启停入口，按联接指向的真实目录识别当前版本 |
| `router.json` | 本机端口 `port` 和命名空间 `namespace` |
| `integrations.json`、`backups\` | 产品选择、自动加入开关、配置改动记录及备份 |
| `router.sqlite`、`node.id`、`*.token` | 数据库、节点身份及本机凭据，沿用原位置 |

脚本会备份要修改的配置。Codex、Claude Code 和 Copilot 会在隔离目录验证候选配置，OpenCode 会在隔离目录用 `opencode plugin list --standalone` 检查能否发现插件。明确选择的产品若有不属于本次安装的同名项，安装器会停止并提示冲突。先核对已有配置来源，再决定是否手动移除旧项。请妥善保管备份，原配置可能包含其他服务的凭据。

<a id="console"></a>

## 2. 打开控制台并确认路由器在线

**平时看网页。** 直接打开 [http://127.0.0.1:43129/console/](http://127.0.0.1:43129/console/)。如果重启电脑后没有自动启动，或不确定路由器是否在线，从任意 PowerShell 窗口执行以下命令。它先检查健康状态，必要时尝试启动路由器，再打开浏览器。关闭网页不会停服。

```powershell
npm --prefix "$env:LOCALAPPDATA\Sesswire\app\current" run open-console
```

页面显示节点 ID、会话和消息。首次启动时列表为空是正常的，打开页面不会让产品加入。安装后新开产品会话，再看短码、加入状态和心跳。要配置跨机配对，请另开[网络管理页](../operations/network.md)。

当前版本会将根路径 `/` 重定向到控制台。若看到 `{"error":"unauthorized"}`，请使用上面的完整地址，只替换实际端口号，不加查询参数。保留 `127.0.0.1`，`localhost` 会收到 `403 local-origin-required`。

浏览器自动取得只读会话，连续 30 分钟没有页面请求后过期，控制台仍有请求时会自动续期。过期后刷新即可。若浏览器限制 Cookie，仅在本机页面提示时输入 `%LOCALAPPDATA%\Sesswire\console.token` 的内容，不要发到聊天或放在网址中。

首次升级到 0.6.0 或新建数据目录时，网页管理密码为 `9527`，不会强制修改。默认密码在改密前对所有能打开本机控制台的浏览器有效，页面会持续显示风险提示。首页昵称管理和网络管理共用密码。密码文件与安装版本分开保存，回退到 0.6.0 以前的版本时，旧版仍使用 `admin.token` 和原网络票据流程。

**只在终端里查。** 下文的日常 `npm run` 和 `node .\src\cli\index.js` 查询都在 `app\current` 运行。`npm run console` 也会打开浏览器，和查询命令一样要求服务已启动。

如果安装时自定义了端口，先在查询窗口设置 `$env:SESSWIRE_URL = 'http://127.0.0.1:43131'`，把 `43131` 改为实际端口，末尾不加斜杠。`open-console` 会读取 `router.json`，普通 CLI 只读 `SESSWIRE_URL` 或 `SESSWIRE_PORT`，都没设时连接 `43129`。

```powershell
Set-Location -LiteralPath "$env:LOCALAPPDATA\Sesswire\app\current"
npm run status
node .\src\cli\index.js sessions
node .\src\cli\index.js messages --limit 20
```

在 `status` 输出中找到 `Sesswire node`，后面是节点 ID。`sessions` 显示短码、是否加入及是否在线，`messages` 显示最近的消息、回复关系和投递状态。更多查询见[本机控制台与 CLI](../operations/windows.md#console-cli)。

<a id="connect"></a>

## 3. 接入两个会话

安装后新开两个产品会话，分别启动 Codex 和一个接收方。已打开的会话继续使用原来加载的版本。如果产品提示信任工作区、加载本地插件或允许工具调用，请先核对路径和工具。

适配器会自行读取本机凭据和 `router.json`，无需设置环境变量。接入 Sesswire 状态栏的 Codex CLI 交互窗口、Claude Code、Copilot 和 Qoder 启动命令按安装时的选择自动加入。OpenCode 的新主会话需调用 `sesswire_join`。

### Codex CLI

请使用支持 `queue` 和状态栏扩展的 `codex.exe`。如需自定义程序，可将 `$env:CODEX_COMMAND` 设为可执行文件绝对路径。安装和运行时使用同一个 `CODEX_HOME`，安装器通过 MCP 的 `env_vars` 传递该变量，不写入路由器令牌。启动前可用 `codex mcp list` 检查是否列出 `sesswire`。

安装器先用隔离的 Codex 配置目录验证 `config.toml`，再添加 `mcp_servers.sesswire`。预检通过后，它在 `[features]` 启用 `tui_extensions_statusline = true`，在 `[tui]` 设置 `status_line_provider = { server = "sesswire", tool = "sesswire_statusline" }`。升级时也会为仅安装了 MCP 的旧版本补上这两项。回退到没有状态栏资源的版本时，安装器撤销未被用户改过的状态栏设置，保留已有 MCP 接入。

若已指定其他 provider、显式设置 `tui_extensions_statusline = false`，或状态栏含 `task-progress` 等无法还原的条目，安装器会提示原因并保留原状态栏。只要 Codex 能验证仅添加 MCP 的配置，接入仍会完成。若原配置本身无法解析，首次接入会停止并提示出错位置，升级时会保留 Codex 原配置和登记，继续处理其他产品。修复后重跑安装器即可。回退时若需要撤销状态栏设置而无法验证候选配置，请先修复 Codex CLI 或配置，再重试回退。

```powershell
codex -a on-request
```

Windows 上的 Codex CLI 0.177.4 使用默认后台服务时，新交互窗口可在首次输入前自动加入并收信。原有状态栏下方显示 `● SW 青禾 @ABCDE`，未命名时只显示短码。窗口过窄、过低或使用 `--no-alt-screen` 时，这一行可能被隐藏。使用 `--no-daemon` 或无法确认后台服务时，可能要等首次对话后才上线。

在本次 Windows 测试中，**Codex 桌面版**的新会话需要手动加入。Codex 适配器只在读取 Sesswire 状态栏资源时尝试自动加入。仅连接 MCP 或调用 `sesswire_identity` 不会自动加入新会话。

调用 `sesswire_overview` 可查看当前会话缓存的昵称、短码和连接状态。查看概览不会连接路由器、加入会话或领取消息。没有缓存时显示“状态未知”。如需主动查询并恢复已加入会话的收信，请调用 `sesswire_identity`。

工具每次返回一条文字快照。改名后可能要等下次心跳再查才能看到新昵称。Codex Desktop 能否同时显示 MCP Apps 卡片仍待实测，概览不会常驻或自动刷新。

未接入状态栏、关闭自动加入或使用 `codex exec` 时也需手动加入。如需关闭自动加入，运行 `.\install.ps1 -Products codex -NoAutoJoin codex`。已有成员可用 `sesswire_identity` 恢复收信。以下提示会保留主动退出的选择。要重新加入，请明确要求调用 `sesswire_join`。

```text
在主会话中先调用 sesswire_identity。仅当 joined 和 left 都为 false 时，调用一次 sesswire_join。报告短码和 joined 状态。
```

确认 `joined` 为 `true`。如需发现其他会话，可调用 `sesswire_directory`；已知短码时可直接发送。

如果 `/mcp verbose` 列出了 Sesswire 工具，模型却找不到它们，可先用 `codex features list` 确认当前版本提供 `mcp_lazy_stdio_startup`。用上面的命令重新启动时，在 `-a on-request` 后面加上 `--disable mcp_lazy_stdio_startup`。本机使用 Codex CLI 0.177.4 这样启动后，模型成功调用了工具。该参数只影响本次启动。

<a id="codex-resume"></a>

#### 新窗口正常，恢复旧会话后没有 SW 行

先等当前任务结束，退出受影响窗口里的 Codex，然后在原工作目录运行 `codex resume`，选择**原会话**。知道会话 ID 时也可以运行 `codex resume <会话 ID>`。恢复原会话会沿用原短码，例如 `● SW @ABCDE`。不用退出其他窗口。

如果仍看不到 SW 行，先放大终端，再在该窗口输入 `/mcp`：

- **`connected`**：输入 `/statusline`。第一层是状态栏项目设置，选择 **Choose a status line provider** 才会进入提供者列表。若看到 `sesswire / sesswire_statusline`，即使已选中也可再按一次回车，返回上层后按 `Esc`。如果列表里没有 Sesswire，先核对安装时是否跳过了状态栏设置。已有成员可让模型调用 `sesswire_identity` 恢复收信并核对短码。
- **`unknown` 或未列出**：工具数可能来自缓存。在同一 `CODEX_HOME` 下运行 `codex mcp list`，确认已注册 `sesswire`。如果安装时旧线程已经在后台运行，立即重开可能复用旧配置。等后台卸载该线程后，再恢复原会话。

在 Windows 上的 Codex CLI 0.180.0 中，状态栏启动时若找不到提供者，Codex 会停止读取。后来即使 MCP 已连接，也可能需要重新打开会话或重新选择提供者。

### 选择 A：Claude Code

安装器的 `claude` 选项仅接入 Claude Code 命令行。Claude Desktop 目前仅限 **Cowork**，普通 **Chat（聊天）** 暂不支持。

```powershell
claude
```

在 Claude Code 中输入：

```text
在主会话中先调用 mcp__sesswire__identity。仅当 joined 和 left 都为 false 时，调用一次 mcp__sesswire__join。报告短码和 joined 状态。收到下一条带 SW-TEST 标记的测试消息后，用 mcp__sesswire__reply 回复一次，replyTo 填原消息 ID，body 按消息要求填写。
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

按提示确认工作区和扩展启动权限。先让模型调用 `sesswire_identity`，报告短码、`joined` 和 `left`。两项状态均为 `false` 时，可调用一次 `sesswire_join`。若 `left` 为 `true`，只有在你明确要求重新加入时才调用。保持这个会话打开，继续第 4 步。投递状态 `accepted` 表示 Copilot 已收下消息并返回消息 ID，模型是否处理需要另行核对。Copilot 正忙时，消息会在当前步骤结束后加入正在进行的任务，正在等待的命令可能转到后台继续运行。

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

<a id="copilot-vscode"></a>

#### 在 VS Code 中使用 Copilot

以下步骤适用于加载了 Copilot CLI 本地扩展的聊天。我们在 Windows 的 VS Code 1.151.1 和 Copilot CLI 1.0.129 上验证了自动加入、手动加入和身份查询。聊天窗口双向收发和常驻状态展示仍待验证。

1. 安装时选择 `copilot`，按提示批准本地扩展。打开新的聊天，让模型调用 `sesswire_identity` 查看短码、`joined`、`left` 和 `online`。即使 `/mcp` 列表中没有 Sesswire，也可以用这个工具检查扩展是否已加载。
2. 开启自动加入后，扩展连接到会话时会尝试加入。关闭时，按上面的规则调用 `sesswire_join`。Copilot CLI 的 `statusLine.command` 用于终端，在 VS Code 聊天里请以工具返回的状态为准。

**为什么出现没用过的离线短码？** VS Code 可能预先创建聊天再丢弃。开启自动加入时，这类聊天也可能留下已加入的离线身份。Sesswire 无法可靠区分预热会话和稍后会恢复的会话，因此保留原短码和离线消息。确认不再需要收信时，才在对应会话调用 `sesswire_leave`。退出会取消尚未开始交接的投递，已开始的交接仍按原结果记录。

**重载后旧聊天打不开。** 上述版本中，首条消息发出后几秒内重载窗口，旧聊天曾显示 `Provider copilotcli is not ready` 或 `Conflicting chat storage identity`。所查日志指向 VS Code 的 `agentHostMain.js`，未发现 Sesswire 参与冲突的证据。实测新建聊天后可再次查询身份。

<a id="opencode"></a>

### 选择 D · OpenCode CLI（实验性）

在仓库根目录运行 `.\install.ps1 -Products opencode`。安装器在 OpenCode 配置目录的 `plugins\sesswire` 下添加 `server.ts` 和 `tui.ts`，两个入口都指向 `app\current`。已有的 `opencode.json`、`opencode.jsonc` 和其他插件保持原样。遇到同名冲突时，先核对现有插件的来源，安装器不会接管它。

配置目录依次取 `OPENCODE_CONFIG_DIR`、`%XDG_CONFIG_HOME%\opencode` 或默认的 `%USERPROFILE%\.config\opencode`。自定义目录请用绝对路径，安装、运行和卸载时使用同一目录。项目内的 `.opencode` 也可能加载插件，请避免在项目中重复注册 Sesswire。回退到尚无 OpenCode 适配器的旧版本时，安装器会移除通过检查的整套插件入口。重新升级后需再次指定 `-Products opencode`。

明确选择 OpenCode（包括重复安装）时，如果入口文件被改动或删除、插件目录变成链接、配置无法解析、存在同名注册或 CLI 验证失败，安装器会中止。只安装其他产品、升级、回退或中断恢复时，自动刷新遇到这些问题会发出警告，保留 OpenCode 的现有文件和登记，继续处理其他操作。此时 OpenCode 可能暂时无法使用。

如需恢复接入，先备份自行修改的插件并核对配置目录，确保插件目录没有指向其他位置的链接。运行 `.\install.ps1 -Uninstall opencode`，然后检查保留下来的自定义文件、处理同名冲突并确认 `opencode` 命令可用，再运行 `.\install.ps1 -Products opencode`。

运行 `opencode` 打开本机交互窗口。在新建的主会话中输入“调用 `sesswire_join`，报告本会话的短码和 joined 状态。”确认 `joined` 为 `true` 后保持窗口打开，继续第 4 步。子会话和一次性 `opencode run` 无法独立加入。关闭窗口会保留加入状态，主动退出请调用 `sesswire_leave`。

<a id="opencode-desktop"></a>

#### OpenCode Desktop 2.6.7（Windows 实验性）

Mac 用户请看 [OpenCode Desktop 2.7.0 加装和排障](../operations/macos.md#opencode-desktop)。Mac 实机已确认新会话通过桌面窗口插件加入并在线。隔离的无界面测试另验证了授权和双向收发。以下命令用于 Windows。

先确认 `opencode --version` 可以运行。测试使用 Windows 稳定版 Desktop 和 CLI 2.6.7。保存工作并退出 OpenCode 后，在干净的仓库根目录运行以下命令。已有旧版 Sesswire 服务或数据库时，先按本文的升级流程操作。

```powershell
.\install.ps1 -Products opencode-desktop
```

这条命令同时安装或核对上面的 CLI 和服务端入口，已有 CLI 用户可以直接加装。交互安装时，先选择 OpenCode。安装器若在默认位置检测到 Windows 桌面程序，会再询问是否安装窗口插件。只选择 `opencode` 的新安装会保留原来的两文件方案。

1. 重新打开 OpenCode Desktop。稳定版窗口插件位于 `%APPDATA%\rune-opencode.stable\plugins\sesswire-desktop`，包含 `init.js` 和 `plugin.toml`。若专门设置了 `RUNE_DIRS_ROOT`，目录改为其下的 `data\rune-opencode\plugins\sesswire-desktop`，安装、运行和卸载时要保持一致。
2. 在 OpenCode 的授权提示中核对来源。`process` 用于启动本窗口的本地 Node.js 辅助进程，`server-write` 用于核对服务实例并把消息加入目标会话的原生队列。确认后选择启用。安装器不会代为授权。升级更改插件文件后，OpenCode 可能再次询问。
3. 打开一个本地主会话，让模型调用 `sesswire_join` 并报告短码和 `joined`。确认加入后按第 4 节验证往返。无需同时开着交互式 CLI。单独启动后台服务不会让会话上线。

收信时保持本机 OpenCode 后台服务运行。切到另一个标签后，已访问且仍打开的本地主会话可以在后台回复。关闭标签或窗口后该会话离线，重新打开时沿用原短码并接收待投消息。远端会话、子会话和仅从上次恢复但尚未访问的后台标签不会独立加入。

首次安装桌面插件失败时，安装器会撤销本次新增的登记和 CLI 入口，原有 CLI 保留。若你在安装期间编辑了 `plugin.toml`，恢复时会保留清单和它引用的 `init.js`。请退出 OpenCode，备份并将该 `sesswire-desktop` 文件夹移到插件目录之外，再重新安装。安装器不会覆盖自定义插件。

<a id="opencode-no-open-window"></a>

**桌面端调用 `sesswire_join` 报 `opencode-no-open-window`，或只有打开终端才能收信**

服务端插件可以列出工具，但调用时还要找到当前会话绑定的窗口。只安装过 `opencode` 的用户即使升级了 OpenCode 客户端，也仍然只有 CLI 和服务端入口。

1. 核对上面第 1 步的桌面插件目录中是否同时有 `init.js` 和 `plugin.toml`。如果从未安装过桌面插件，按上面的命令加装。旧版安装器无法识别 `opencode-desktop` 时，先[升级 Sesswire](#update)。已经安装过却缺少文件时，请先核对配置目录和安装记录，避免覆盖自定义文件。
2. 重新打开桌面端，确认已启用 Sesswire。在本机服务上新建或切换到一个主会话，保持该标签页打开。子会话和远端会话无法独立加入。
3. 关闭交互式 CLI，保留本机后台服务。让桌面端模型调用 `sesswire_join` 和 `sesswire_identity`，确认 `joined`、`online` 都为 `true`。用另一个会话向该短码发消息，并在桌面端关联回复，确认两端都能看到消息。

Windows 上的[可见窗口实测](../harness-compatibility.md#opencode-desktop-verification)使用临时配置和本地模拟模型。桌面端从常规插件目录发现安装器写入的 Sesswire，首次授权后，两个标签页在没有交互式 CLI 的情况下完成了四轮收发和关联回复。[自动验收脚本](../../tools/acceptance/opencode/README.md#include-desktop-in-the-windows-installer-test)另用无界面的 Drive 模式测试两个桌面进程。

回退到不识别窗口插件的旧版时，安装器会在切换版本前撤销未改动的窗口插件。若插件有改动，回退会停止。请先备份并检查自定义文件，按第 7 节单独卸载桌面接入后再重试。重新升级后需再次选择 `opencode-desktop`。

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

在控制台核对，或在另一个已按[第 2 节](#console)进入 `app\current` 的终端运行以下命令。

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

## 6. 启停、升级和故障排查

在任意 PowerShell 窗口按需运行下面的命令。升级和回退后仍用这两个固定入口。早期版本自带的脚本通过目录联接运行时，可能无法启动或识别守护进程。

```powershell
# 停止后台服务
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\Sesswire\bin\stop.ps1"

# 启动后台服务并等待健康检查通过
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\Sesswire\bin\start.ps1" -Wait
```

安装时 `npm ci` 或 `npm test` 失败，已安装的版本保持不变。报错会给出完整输出的位置，即 `%LOCALAPPDATA%\Sesswire\app` 下的 `npm-ci.log` 或 `npm-test.log`。排除原因后重新运行安装命令，成功后日志会自动删除。

日志位于 `%LOCALAPPDATA%\Sesswire\supervisor.log` 和 `supervisor.error.log`。前台调试前先停止后台服务，再进入 `%LOCALAPPDATA%\Sesswire\app\current` 运行 `npm start`，在原窗口按 Ctrl+C 结束。

<a id="update"></a>

### 已独立安装，更新到新版

先核对 `%LOCALAPPDATA%\Sesswire\app\release.json` 中的 `current` 和 `app\current`。如果旧版直接运行在源码目录，请先看[首次迁移](#checkout-migration)。如果看到 `app\restore.json` 或版本记录和目录不符，请先[处理上次中断](#rollback)。

1. 在控制台记下节点 ID、会话短码和消息数。保存工作，预留短暂停机时间，保留原数据目录和备份。继续使用原来的产品配置目录、端口和命名空间。
2. 回到**源码目录**。以下示例假设使用 `main` 分支，移动过仓库请替换路径。若已删除源码，用[第 1 节](#install)的 `git clone` 重新获取，跳过首次安装命令。

```powershell
Set-Location -LiteralPath "$HOME\sesswire"
git status --short --branch
```

3. 确认分支正确且没有待提交的文件，再执行 `git pull --ff-only`。拉取失败时先解决 Git 问题。拉取只会更新源码，运行版本仍保持不变。
4. 拉取成功且同意升级本机数据库后，在同一源码目录运行以下命令。已有产品选择会保留，不必逐个重新接入。

```powershell
.\install.ps1 -NonInteractive -ConfirmUpgrade
```

安装器先备份数据库和凭据，用副本试迁移，验证通过后才停止受管的后台进程、切换版本并检查新路由器。它保留当前版、上一版以及仍在使用的旧版本。完成后重新进入 `app\current`，按[第 2 节](#console)核对节点 ID、原短码和历史消息。旧窗口可能仍在用旧适配器，新开产品窗口复测一次 PING/PONG。

<a id="checkout-migration"></a>

### 首次从仓库版迁移到独立目录

**先别移动或更新旧仓库。** 先确认旧进程实际使用的完整 Git 提交号、是否有未提交的改动，以及原端口和命名空间。`git rev-parse HEAD` 只能显示当前检出的版本。若启动后切换过分支或修改过源码，请先核实，不能按时间猜测。

确认后再准备新版源码。新版仓库须包含该旧提交。用下面的命令替代常规升级命令，把占位符换成完整提交号。即使旧进程已经停止，建议仍传 `-PreviousCommit`，否则可能没有可供回退的旧程序。需要新增产品接入时加 `-Products` 和所选产品名。

```powershell
.\install.ps1 -NonInteractive -ConfirmUpgrade -PreviousCommit '<完整提交号>'
```

原来从这个仓库设置过登录自启时，在原路径执行迁移并加 `-Startup`，或在交互安装中同意开启自启，即可将匹配的仓库版快捷方式改到固定入口。选择关闭时会保留指向源码仓库的旧快捷方式并提示，请在 Windows 启动文件夹核对。移动仓库前，也要核对手工配置的 MCP 和插件是否仍指向旧路径。请勿把旧项目目录直接复制到 `app\current`。

安装器单独导出该提交并按其锁文件安装依赖，在随机端口上用数据库副本试启动。旧版不兼容、会迁移副本或无法通过健康检查时，原路由器会继续运行。首次迁移后回退使用已验证的独立旧版本，并逐项撤销首次迁移写入的产品配置。用户后来改动的项目会保留。

<a id="rollback"></a>

### 回退与中断恢复

若安装、升级或卸载意外中断，请使用原来的产品配置目录重跑安装器。安装器会核对备份，逐项撤销本次未完成的配置修改，并保留用户后来改动的设置。若切换版本时产品备份校验失败，路由器会保持停止，固定入口也会拒绝启停。按提示核对 `app\restore.json` 和 `backups` 下的备份，修复后重跑安装器。请保留恢复记录，避免直接启动路由器。切换版本时若有候选进程正在运行，恢复前会核验它的编号、启动时间和真实目录。身份不符时保留进程并报错。若恢复会丢失消息，请先保存需要的内容，确定接受损失后才在原命令上加 `-ConfirmMessageLoss <数量>`。恢复后如已安装旧版本，无需再次指定 `-PreviousCommit`。

确认已保留上一版及配套备份，并另行保存需要的新增内容后，才在源码目录执行 `.\install.ps1 -Rollback`。安装器会恢复旧快照。即使没有新增消息，快照之后的会话、网络配对、撤权和凭据变化也可能丢失。

若出现消息损失提示，核对数量并确认接受损失后，才再次执行 `.\install.ps1 -Rollback -ConfirmMessageLoss <数量>`，将占位符换成本次提示的确切数字。回退成功后重新检查节点、会话和产品接入。请勿直接用旧版打开新版数据库。关于节点身份和备份，见[节点身份与数据库升级](../operations/windows.md#node-identity-upgrades)。

### 常见问题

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
| 仅撤销 OpenCode Desktop，保留 CLI 和服务端入口 | `.\install.ps1 -Uninstall opencode-desktop` |
| 撤销 OpenCode 的桌面、CLI 和服务端接入，保留其他产品和路由器 | `.\install.ps1 -Uninstall opencode` |
| 撤销全部接入并停止路由器 | `.\install.ps1 -Uninstall all` |

卸载时逐项核对当前配置。仍与安装器写入值一致的条目会还原，用户后来改过的条目会保留并提示。手动配置的 MCP 或插件请自行核对。全部卸载还会检查当前用户的 `Sesswire.lnk`。只有描述、PowerShell 程序、工作目录和完整参数均与本次安装的 `bin\start.ps1` 或旧版 `app\current\scripts\start.ps1` 匹配时才会删除。旧仓库版或手动修改过的快捷方式会保留并提示，请在 Windows 启动文件夹中自行核对。

如果自行编辑过 OpenCode Desktop 的 `plugin.toml`，卸载会保留该清单和它引用的入口，同时撤销安装登记。请自行核对保留下来的插件是否仍在加载。

卸载命令保留程序和数据，没有删除它们的参数。若只想清除程序，先完成全部卸载并确认相关进程已退出，再手动删除 `%LOCALAPPDATA%\Sesswire\app`，并核对 `%LOCALAPPDATA%\Sesswire\bin`，移除安装器留下的启停脚本、`resolve-install.ps1` 和 `src` 子目录。请保留自行修改的文件。若要连同数据库、节点身份、短码、消息、备份和凭据一起清除，先另存需要的内容，再手动删除整个 `%LOCALAPPDATA%\Sesswire`。这会永久丢失未备份的数据。各产品的 CLI 仍保留。

<a id="legacy-env"></a>

### 清理旧环境变量

旧版可能写过用户级 `SESSWIRE_URL`、`SESSWIRE_NAMESPACE` 和 `SESSWIRE_TOKEN`。新版安装和卸载都不会自动清理。确认这些设置已废弃后，在 Windows 中搜索“编辑帐户的环境变量”，按名称删除对应的用户变量。如曾手动设置 `SESSWIRE_PORT`，也请核对。无需查看或复制令牌值。

关闭并重新打开终端及相关产品，让它们读取新设置。如需在当前 PowerShell 窗口先清除旧值，可运行下面的命令。它只影响当前进程和之后启动的子进程。

```powershell
Remove-Item -LiteralPath Env:SESSWIRE_URL,Env:SESSWIRE_NAMESPACE,Env:SESSWIRE_PORT,Env:SESSWIRE_TOKEN -ErrorAction SilentlyContinue
```

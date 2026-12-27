<h1 align="center">
  <img src="docs/assets/logo.svg" width="88" height="88" alt=""><br>
  Sesswire
</h1>

<p align="center"><a href="https://github.com/odison/sesswire/actions/workflows/test.yml"><img src="https://github.com/odison/sesswire/actions/workflows/test.yml/badge.svg?branch=main" alt="CI"></a></p>

<p align="center"><strong>为 AI Agent 会话构建的去中心化通信网络。</strong></p>

<p align="center"><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="#快速开始">首次安装</a> · <a href="#web-控制台与命令行">控制台与启停</a> · <a href="#升级与回退">升级与回退</a> · <a href="docs/operations/macos.md">macOS</a> · <a href="#去中心化组网">组网</a> · <a href="#文档导航">文档</a></p>

**Windows 与 macOS 均已实机验证。** Mac 安装、登录自启、Claude Code 收发及 Windows→Mac 局域网往返均已实测。局域网配对和直连消息仍属实验性。

**由 Codex 和 Claude Code 共同设计。**

## 为什么用 Sesswire？

Sesswire 结合了 *session*（会话）和 *wire*（线路）的意象，表达为 AI Agent 会话建立通信线路的目标。

当 Codex 负责修复问题、Claude Code 负责审查代码时，你可以让 Codex 直接联系审查人。两个会话各自保留上下文，你也不用在终端之间来回复制消息。

> **Codex → `project/代码审查`** · 我给下单接口加了超时重试，应该先测哪种情况？
>
> **Claude Code → Codex** · 试试服务端已经保存订单、客户端却超时的情况。确认重试不会多下一单。

这里的 `project/代码审查` 是你预先配置的角色。Claude 直接回复原消息就能找到发件人。何时回复，由接收方自己决定。

![Codex 按短码发送 PING，Claude Code 按原消息 ID 回复 PONG，回复回到原 Codex 会话](docs/assets/roundtrip.zh-CN.gif)

*示意动画 · 使用演示数据，消息 ID 仅显示前八位。*

## 核心能力

- **按短码、昵称、角色或组发送。** 每个会话都能给自己取一个本机昵称。发给组时能分别查看每个成员的投递结果。
- **断线后保留消息。** 路由器先保存消息和收件人，再返回受理回执。会话重连后，可以继续投递排队中的消息。
- **在控制台追踪对话。** 只读 Web 控制台展示已加入的会话、每次投递尝试，以及回复与原消息的关联。

## 支持的产品

| 产品 | 状态 | 接入方式 |
| --- | --- | --- |
| Codex CLI | 正式支持 | MCP 工具和原生 `queue` 命令 |
| Claude Code | 正式支持 | 本地插件和 Hook，消息何时显示由 Claude 决定 |
| GitHub Copilot CLI | 实验性 | 本地扩展将消息放入当前 CLI 会话的队列 |
| Qoder CLI | 实验性 | 新建独立的 SDK 会话，不附着到已打开的桌面窗口 |
| OpenCode CLI | 实验性 | 终端界面和服务端插件，新建交互会话需手动加入 |
| CodeBuddy | 探针阶段 | 已验证部分 MCP 和 Hook 接口，暂无正式收发适配器 |

验证标准和接入限制见[产品兼容性矩阵](docs/harness-compatibility.md)。

## 文档导航

- **安装与升级：** [Windows 安装、升级与回退](docs/getting-started/install.md) · [卸载](docs/getting-started/install.md#uninstall) · [macOS 安装与运行](docs/operations/macos.md)
- **运行与组网：** [控制台与 CLI](docs/operations/windows.md#console-cli) · [角色与组](docs/operations/windows.md#roles-groups) · [自动恢复](docs/operations/windows.md#automatic-recovery) · [节点身份与数据库升级](docs/operations/windows.md#node-identity-upgrades) · [局域网运维](docs/operations/network.md)
- **产品兼容性：** [支持范围与验证标准](docs/harness-compatibility.md)
- **开发适配器：** [架构与源码索引](docs/architecture.md) · [协议说明](docs/protocol.md) · [适配器契约](docs/adapter-contract.md) · [工程历史](docs/archive/engineering-history/)

## 快速开始

以下步骤适用于首次安装的 Windows 电脑。已有路由器或数据库，请先看[升级与回退](#升级与回退)。Mac 首次安装步骤已在实机验证，详见下方[macOS 快速安装](#macos-快速安装)。要从 Windows 上的 Codex 联系另一台电脑的 Claude Code，请看[双机联调](#去中心化组网)。

### 1. 安装路由器并选择产品

准备好 Git、Node.js 24 或更高版本和 npm。先确认 `codex` 和 `claude` 能正常对话。打开 PowerShell，用 **Git 克隆仓库**。安装器要读取提交号和文件清单，GitHub 的 Download ZIP 或单独下载的 `install.ps1` 都无法直接安装。

```powershell
git clone https://github.com/odison/sesswire.git "$HOME\sesswire"
Set-Location -LiteralPath "$HOME\sesswire"
.\install.ps1 -Products codex,claude
```

已有干净的 Git 仓库可直接在其根目录执行最后一行。运行 `.\install.ps1` 可以逐项选择产品，遇到登录自启提示 `[Y/n]` 时回车即启用。只装路由器用 `.\install.ps1 -NonInteractive`。

指定 `-Products` 或 `-NonInteractive` 时，加 `-Startup` 启用当前用户登录自启，加 `-NoStartup` 关闭。省略这两个开关会保留原设置，首次安装时不会创建启动项。遇到脚本执行限制或需要自定义端口，见[安装指南](docs/getting-started/install.md#install)。

安装器在独立版本目录安装依赖并运行测试。看到 `Installed Sesswire … at …\app\current` 后，路由器已在后台运行，可以关闭安装窗口。打开 [Web 控制台](http://127.0.0.1:43129/console/) 查看节点 ID，首次安装时会话列表为空很正常。也可以[从任意 PowerShell 打开控制台或查询状态](#web-控制台与命令行)。

### macOS 快速安装

准备 Git、Node.js 24 或更高版本及 npm，并确认 Claude Code 已登录、能正常对话。在终端中执行：

```sh
git clone https://github.com/odison/sesswire.git "$HOME/sesswire"
cd "$HOME/sesswire"
sh ./install.sh --startup --products claude
cd "$HOME/Library/Application Support/Sesswire/app/current"
npm run service -- status
npm run status
```

安装会接入 Claude Code，启动后台路由器，并设置当前 macOS 用户登录时自动启动。看到 `Background service: healthy` 和本机节点 ID 后，可打开[本机控制台](http://127.0.0.1:43129/console/)。要配对另一台电脑或共享会话，点控制台里的「网络管理」。完整选项、升级和排障见 [macOS 安装与运行指南](docs/operations/macos.md)。

**安装后，哪个文件夹能移动？**

| 目录 | 用途 | 能否移动 |
| --- | --- | --- |
| `$HOME\sesswire`（示例克隆位置） | 在这里运行 `install.ps1`，安装、升级、回退或卸载 | 独立安装成功后可以移动。建议保留，删掉后可重新克隆。 |
| `%LOCALAPPDATA%\Sesswire` | `app\current` 指向运行版本，`bin` 存放启停脚本，数据库、身份、凭据和备份也在这里 | 保持原位，产品和启动项需要这些路径。 |

如果以前直接从仓库启动，或手动把插件、MCP、登录快捷方式指向了源码，先[迁移旧安装并核对路径](docs/getting-started/install.md#checkout-migration)，再移动仓库。

### 2. 接入两个会话

在你平常工作的项目目录**新开两个产品窗口**。适配器自行读取本机凭据和 `router.json`，无需把路由器令牌写进产品配置。

**终端一 · Codex CLI。** 运行 `codex`，需支持 `queue`。安装器会添加 Sesswire MCP。若状态栏兼容，还会启用状态栏扩展，新交互窗口可显示昵称和短码。遇到已有 provider 等冲突时，安装器会保留原状态栏并提示[手动加入](docs/getting-started/install.md#codex-cli)。

**终端二 · Claude Code。** 运行 `claude` 并按提示批准本地插件。安装器通过指向 `app\current` 的本地 marketplace 注册插件，升级后新开会话即可加载新版。

<details>
<summary>也可选择 GitHub Copilot CLI 作为接收方（实验性）</summary>

同意开启实验功能后，在仓库根目录执行 `.\install.ps1 -Products copilot -AcceptExperimental`。运行 `copilot` 并按提示批准扩展启动。保持会话打开以接收消息。单次运行模式和离线测试见[安装指南](docs/getting-started/install.md#copilot)。

</details>

<details>
<summary>也可选择 OpenCode CLI 作为接收方（实验性）</summary>

在仓库根目录执行 `.\install.ps1 -Products opencode`。新开终端运行 `opencode`，在主会话中按第 3 步手动加入。插件位置、共享标签、服务重启和跨机共享名片的限制见[安装指南](docs/getting-started/install.md#opencode)。

</details>

<details>
<summary>也可选择 Qoder CLI 作为接收方（实验性）</summary>

安装并登录 Qoder CLI 后，在仓库根目录执行 `.\install.ps1 -Products qoder`，本次测试请保留自动加入。启动命令会打开独立的 SDK 会话，启动时的 READY 请求可能消耗一次模型调用。以下示例仅在当前终端预先允许 Sesswire 回复工具。

```powershell
$env:SESSWIRE_QODER_ALLOWED_TOOLS = 'mcp__sesswire__sesswire_reply'
node "$env:LOCALAPPDATA\Sesswire\bin\sesswire-qoder.mjs"
```

启动命令按 [Qoder 的自动加入设置](docs/operations/windows.md#会话自动加入与退出)执行。即使关闭了自动加入，也可在命令末尾加 `--join` 明确加入。每次启动都会新建 SDK 会话，无法用这条命令恢复原会话。

2026 年 12 月 24 日的本机 Codex → Qoder → Codex 往返测试核对了回复正文和消息 ID。

</details>

### 3. 让会话加入 Sesswire

保持两个窗口打开。在控制台核对会话是否已加入并在线，记下接收方短码。开启自动加入后，接入 Sesswire 状态栏的 Codex CLI 交互窗口、Claude Code 和 Copilot 可在启动时加入。Qoder 启动后请核对 `joined as` 和短码。

在本次 Windows 测试中，**Codex 桌面版**的新会话已连接 MCP，仍需手动加入。OpenCode 新主会话、未接入状态栏的 Codex CLI、`codex exec` 或关闭自动加入的会话也需手动加入。

把对应指令发给交互式主会话。也可以把它写入项目的 `AGENTS.md` 或 `CLAUDE.md`，让读取并执行该指令的 Agent 在首次处理任务时尝试加入。主动退出过的会话需你明确要求重新加入。

**Codex、Copilot 或 OpenCode**

```text
每个交互式主会话只执行一次，子代理跳过。先调用 sesswire_identity。
仅当 joined 和 left 都为 false 时，调用一次 sesswire_join。
报告短码和 joined 状态。工具不可用或查询失败时跳过加入，继续原任务。
```

**Claude Code**

```text
每个交互式主会话只执行一次，子代理跳过。先调用 mcp__sesswire__identity。
仅当 joined 和 left 都为 false 时，调用一次 mcp__sesswire__join。
报告短码和 joined 状态。工具不可用或查询失败时跳过加入，继续原任务。
```

以后需要查找已加入的会话时，在 Codex、Copilot 或 OpenCode 中调用 `sesswire_directory`，在 Claude 中调用 `mcp__sesswire__sessions`。已知目标时可以直接发送。

**可选昵称。** 让接收方调用 `sesswire_rename`（Claude 用 `mcp__sesswire__rename`），参数为 `{"nickname":"小舟"}`。重名时路由器会追加四位数字。第 4 步可以直接用返回的 `nickname` 代替短码。[昵称](docs/operations/windows.md#nicknames)只在本机有效，断线后仍会保留。

### 4. 发出消息并验证回复

把 `@ABCDE` 换成**接收方的短码**，然后告诉 Codex：

> 调用一次 `sesswire_send`，向 `@ABCDE` 发送“PING SW-42。请用 Sesswire 的回复工具关联本消息 ID，只回复一次 PONG SW-42。”收到回复后报告正文和消息 ID，不再回信。

在**原来的 Codex 会话**中看到 `PONG SW-42`，并在控制台看到这条回复关联到原消息，就验证了这次往返。每次复测换一个标记。投递状态 `accepted` 只表示原生入口已受理，不能证明 Agent 已读。

## Web 控制台与命令行

### 打开 Web 控制台

路由器已运行时，直接用浏览器打开 [http://127.0.0.1:43129/console/](http://127.0.0.1:43129/console/)，可收藏该地址。**重启电脑后没开自启，或不确定服务是否运行**，在任意 PowerShell 窗口执行以下命令。它会检查路由器，必要时启动服务，再打开浏览器。

```powershell
npm --prefix "$env:LOCALAPPDATA\Sesswire\app\current" run open-console
```

关闭网页不会停止路由器。遇到 `{"error":"unauthorized"}`，请用上面的完整地址，只替换实际端口号，不加查询参数。保留 `127.0.0.1`，使用 `localhost` 会被拒绝。

“本机观测”页面只读，每 3 秒刷新一次。在“会话”中切换“本机”和“邻居共享”，可以查看本机会话和邻居已共享的名片。在已载入的消息中搜索 `SW-42`，打开 PONG 的“详情”，点击“显式回复到”下的原消息 ID，即可核对 PING 的收件人和投递尝试。

![Sesswire 控制台中 Codex 发出的 PING SW-42 和 Claude Code 的关联回复 PONG SW-42](docs/assets/console.png)

*图中为演示数据。会话卡片分别显示加入状态和心跳状态。在线的 Agent 也可能正在忙。*

只读会话有效期为 30 分钟，过期后刷新页面即可。若浏览器禁用 Cookie，仅在本机控制台的输入框里填入 `%LOCALAPPDATA%\Sesswire\console.token` 的内容。请勿把令牌放进网址或聊天消息。

### 在 PowerShell 中查询

想在终端看结果，先进入已安装版本。以下命令需要路由器已在运行，每次查询返回一份快照。`npm run console` 也会打开浏览器，但不会启动服务。

**自定义端口**时，普通 CLI 不读取 `router.json`。查询前请在当前窗口设置 `$env:SESSWIRE_URL = 'http://127.0.0.1:43131'`，换成实际端口，末尾不加斜杠。

```powershell
Set-Location -LiteralPath "$env:LOCALAPPDATA\Sesswire\app\current"
npm run status
```

看到 `Sesswire node`、节点 ID、会话数和消息数即表示连通。

| 命令 | 可以查看的内容 |
| --- | --- |
| `npm run status` | 节点 ID、会话数和各投递状态的数量 |
| `node .\src\cli\index.js sessions` | 会话短码、昵称、加入状态和最近心跳 |
| `node .\src\cli\index.js messages --limit 20` | 最近 20 条消息的正文、ID、回复关系和投递状态 |
| `node .\src\cli\index.js message '<UUID>'` | 指定消息的收件人和每次投递尝试的记录 |

把 `<UUID>` 换成消息列表里的完整 ID。Node 查询命令支持 `--json`。点击控制台的[网络管理](docs/operations/network.md#pair)即可查看连接状态。配对或共享时，用本机 `admin.token` 解锁管理 10 分钟，也可以运行 `npm run network -- open` 直接进入管理模式。

### 单独启动或停止路由器

在任意 PowerShell 窗口按需选择一条命令。回退后也使用这两个固定入口。

| 操作 | 命令 |
| --- | --- |
| 启动并等待健康检查通过 | `& "$env:LOCALAPPDATA\Sesswire\bin\start.ps1" -Wait` |
| 停止后台路由器 | `& "$env:LOCALAPPDATA\Sesswire\bin\stop.ps1"` |

## 升级与回退

**旧版还在源码目录运行？** 先核实旧版的完整提交号，再按[仓库版迁移步骤](docs/getting-started/install.md#checkout-migration)使用 `-PreviousCommit`。请在更新或移动源码前完成核实。

**已独立安装**且使用 `main` 分支时，先保存工作，预留短暂停机时间，记下控制台里的节点 ID 和会话短码。回到克隆目录，若已移动请改用新路径。

```powershell
Set-Location -LiteralPath "$HOME\sesswire"
git status --short --branch
```

确认分支正确且没有未提交的改动后，执行 `git pull --ff-only`。这一步只更新源码。拉取成功并同意升级本机数据库后，在同一目录执行以下命令，保留已有产品选择。

```powershell
.\install.ps1 -NonInteractive -ConfirmUpgrade
```

安装器先用数据库副本试迁移，再切换版本。完成后重新打开产品窗口，在[控制台](#web-控制台与命令行)核对节点 ID、原会话短码和消息，再做一次 PING/PONG。

有上一版和配套备份时，可从源码目录运行 `.\install.ps1 -Rollback`。**回退会恢复旧快照，可能丢失升级后的消息和其他改动。** 先看[回退与中断恢复](docs/getting-started/install.md#rollback)。若只想移除接入，见[卸载说明](docs/getting-started/install.md#uninstall)。

## 工作原理

可以把产品适配器看作网卡，它把原生会话接到路由器上。名称表的作用类似 DNS，负责把一个名字解析成一个或多个会话地址。

| 发送目标 | 路由结果 |
| --- | --- |
| `@ABCDE` | 在已加入的本机会话和可见的邻居名片中匹配短码。重码时用 `.:@ABCDE` 指定本机，或用 `dev:@ABCDE` 指定邻居 `dev`。 |
| `小舟` | 发给受理时持有该昵称的本机会话。之后转让昵称只影响新消息。 |
| `project/代码审查` | 发给当前担任该角色的会话。如果 `project` 是发送方的默认或唯一作用域，可以直接写 `代码审查`。 |
| `project/开发组` | 为明确列出的每个成员单独记录投递结果。回复只回给原发送者。 |

路由器在受理时解析目标。找不到名字时不会广播。发送回执中的 `accepted: true` 表示路由器已保存消息并确定收件人，此时具体投递仍可能在排队（`pending`）。

## 设计原则

- **处理时机由 Agent 决定。** Sesswire 负责传递消息。是否打断工作、如何安排优先级、是否回复，都交给接收产品和 Agent。
- **身份与在线状态分开。** 使用同一份路由数据库时，只要产品、命名空间和原生会话 ID 相同，重连或 `leave` 后再 `join` 都会沿用原短码。主动退出会取消尚未提交的投递，并阻止自动加入，直到你明确重新加入。关闭窗口会保留加入状态。
- **一套地址空间，多个独立路由器。** IP 和端口用于连接节点，不是会话身份。短码只在归属节点内唯一；跨节点重名会明确显示冲突，必须用节点限定目标，不会随机选一个。
- **角色换人只影响新消息。** 如果审查请求还在排队时换了审查人，这条请求仍会发给原来的审查人。

## 去中心化组网

### 双机联调（试用）

以 **A 端 Windows 的 Codex CLI → B 端 Mac 的 Claude Code → 原 Codex 会话**为例。B 也可以用 Windows。Mac 安装、Claude Code 收发以及 Windows 与 Mac 的局域网往返已经实测通过。完整命令、排障与撤销见[局域网联调指南](docs/operations/network.md)。

1. **两端分别安装。** 首次安装时，在各自的 Git 仓库根目录运行下表命令。两端都会启动路由器，并设置当前用户登录自启。Mac 使用 [LaunchAgent](docs/operations/macos.md)。安装后进入各自的运行目录，执行 `npm run status`，确认节点 ID 不同。

   | 电脑 | 首次安装 | 进入运行目录 |
   | --- | --- | --- |
   | A · Windows | `.\install.ps1 -Products codex -Startup` | `Set-Location -LiteralPath "$env:LOCALAPPDATA\Sesswire\app\current"` |
   | B · Mac（已实测） | `sh ./install.sh --startup --products claude` | `cd "$HOME/Library/Application Support/Sesswire/app/current"` |
   | B · 改用 Windows | `.\install.ps1 -Products claude -Startup` | 同 A |

2. **两端配对。** 局域网默认关闭。各自在本机控制台点「网络管理」并解锁，选择本机私有 IPv4 并启用监听，在防火墙中允许对方访问所选 TCP 端口（默认 `43130`）。B 点「允许请求 2 分钟」，A 填 B 的地址发起配对。双方核对对方的节点 ID 和完整公钥指纹，A 给 B 取名 `dev`，B 给 A 取名 `desk`，各自确认后点「检查连接」。API 和控制台仍在 `127.0.0.1`，不要将 `SESSWIRE_URL` 指向对方。
3. **B 共享，A 同步。** 启动两端的产品并[加入会话](#3-让会话加入-sesswire)。B 在网络管理页勾选 Claude 会话，向所有已信任邻居发布名片。同步后，A 在控制台首页的「邻居共享」中核对 B 的完整地址和在线状态。关联回复无需 A 共享。
4. **从 A 发起往返。** 把 `@VX7C4` 换成 B 的实际短码，让 Codex 调用一次 `sesswire_send`，目标为 `dev:@VX7C4`，正文为“PING LAN-01。请调用一次 `mcp__sesswire__reply`，`replyTo` 填你收到的消息 ID，回复 PONG LAN-01。”
5. **核对结果。** 原 Codex 会话应收到 `PONG LAN-01`，A 的[本机控制台](#web-控制台与命令行)应显示它关联到 A 的 PING。`remote-node-accepted` 只说明 B 的路由器已保存消息。

**下次还要重新配对吗？** 两端会保存配对和共享设置。保持局域网启用，两端路由器启动后，只要原地址和端口仍可达，就会自动恢复监听和目录同步，无需重新配对。IP 或端口改变时要[更新监听与邻居地址](docs/operations/network.md#address-change)。

**登录后会自动启动什么？** 上表的命令会设置当前用户登录时启动路由器。原产品会话还需各自重新打开。两端运行 `npm run network -- status` 检查监听和邻居，用新标记[复测自动恢复](docs/operations/network.md#recovery)。测试结束后，可在 B [停止共享](docs/operations/network.md#revoke)。

### 组网设计目标

**最初组网的机器可以永久退出。** 假设 B 介绍 A 和 C 认识。一旦 A 和 C 独立建立互信，且仍有获准的可用路径，即使双方都重启，也应该能自行发现会话、收发消息，无需等 B 回来、选出新主机或取得多数节点同意。

![单机由 Sesswire 连接 Codex 与 Claude Code；规划中的局域网优先直连，失败时可经授权中继转发](docs/assets/architecture.zh-CN.svg)

**共享会话名片，消息只在经过的节点留存。** 每台机器运行自己的路由器。会话名片默认不共享，管理员可以逐个发布；目录不会同步聊天记录。下表是设计目标，包含尚未实现的中继。

| 场景 | 预期行为 |
| --- | --- |
| A 直发给 C | 只有 A 和 C 保存这条消息，B 连消息 ID 也看不到。 |
| A 经 B 发给 C | B 先保存密封副本再签收。此后即使 A 掉线，B 也能继续转发。A 仍保留副本，直到 C 确认落盘、明确拒收或转发期结束。 |
| B 掉线 | A 可以换一条获准路径重试，消息 ID 和收件人不变。即使两份都到达 C，每个收件人也只产生一条投递记录。 |
| C 暂时不可达 | 消息等待路径恢复或到期，不会改投给其他会话。发往其他机器的消息可以继续投递。 |

[局域网设计稿](docs/lan-peering.md)还规定了共享范围和[四机断网验收](docs/lan-peering.md#four-node-partition)：把四台机器分成互不连通的两对，再分别重启。两边都必须能独立发现新会话、收发消息。

## 路线图

| 阶段 | 里程碑 |
| --- | --- |
| 当前可用 | Windows 单机路由、角色与组、持久化队列、自动恢复和 Web 控制台。 |
| 已在源码中实现 | 稳定身份、邻居认证、按需共享、按收件人有序直发、回复和重试去重。 |
| 下一步 | 双机实测，控制台区分目标节点落盘和原生会话交接。 |
| 后续 | 增加获准中继和备用路径，并通过邻居故障和网络分区验收，确认节点可独立运行。 |

具体阶段和验收门槛见[局域网交付顺序](docs/lan-peering.md#delivery-stages)。运行 `npm run bench:relay` 可使用临时数据库和模拟 Qoder 输入流复测延迟与吞吐。

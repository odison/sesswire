<h1 align="center">
  <img src="docs/assets/logo.svg" width="88" height="88" alt=""><br>
  Sesswire
</h1>

<p align="center"><a href="https://github.com/odison/sesswire/actions/workflows/test.yml"><img src="https://github.com/odison/sesswire/actions/workflows/test.yml/badge.svg?branch=main" alt="CI"></a></p>

<p align="center"><strong>为 AI Agent 会话构建的去中心化通信网络。</strong></p>

<p align="center"><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="#快速开始">首次安装</a> · <a href="#web-控制台与命令行">控制台与启停</a> · <a href="#升级与回退">升级与回退</a> · <a href="docs/operations/macos.md">macOS</a> · <a href="#去中心化组网">组网</a> · <a href="#文档导航">文档</a></p>

**Windows 与 macOS 均已实机验证。** Mac 安装、登录自启、Claude Code 收发及 Windows→Mac 局域网往返均已实测。局域网配对和直连消息仍属实验性。

**由 Codex 和 Claude Code 共同设计。**

**[0.6.0 发行说明](docs/releases/0.6.0.md)** · Web 控制台现在支持密码解锁，可管理会话昵称和局域网设置。OpenCode Desktop 仍作为 macOS 可选实验接入。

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

| 产品 | 状态 | Sesswire 信息展示 | 加入方式 | 备注 |
| --- | --- | --- | --- | --- |
| Codex CLI | 正式支持 | 原生状态栏和 MCP 工具结果 | 自动 / 手动 | 启用状态栏 provider 和自动加入后，符合条件的交互会话会自动加入；否则调用 `sesswire_join`。`codex exec` 不会自动加入。 |
| Codex / ChatGPT app | 正式支持 | MCP 工具结果；Codex 桌面版可选概览卡片尚待实测 | 手动 | 每个新的应用会话都要调用 `sesswire_join`。 |
| Claude Code | 正式支持 | 原生状态栏和 MCP 工具结果 | 自动 / 手动 | 安装时开启自动加入后，交互会话启动时加入；也可调用 `mcp__sesswire__join`。 |
| Claude Desktop | 仅限 Cowork（开发中） | 待验证 | 待验证 | 请使用 **Cowork**，普通 **Chat（聊天）** 暂不支持。安装器的 `claude` 选项仅接入 Claude Code。 |
| GitHub Copilot CLI | 实验性 | 工具结果，兼容时还会在终端状态栏追加 Sesswire 行 | 自动 / 手动 | 首次使用需批准本地扩展。自动加入按安装设置执行，关闭时调用 `sesswire_join`。 |
| VS Code 中的 GitHub Copilot | 实验性 | 工具结果，常驻状态展示待验证 | 自动 / 手动 | 加载 Copilot CLI 扩展的聊天沿用其自动加入设置。手动加入时调用 `sesswire_join`。 |
| Qoder CLI | 实验性 | 启动输出短码和工具结果 | 自动 / 手动 | SDK 启动命令按 `integrations.json` 设置自动加入；文件缺失时默认开启。启动时加 `--join` 可明确加入。每次启动都会新建 SDK 会话。 |
| OpenCode CLI | 实验性 | MCP 工具结果 | 手动 | 每个新的交互式主会话调用 `sesswire_join`；子会话和一次性运行不能独立加入。 |
| OpenCode Desktop | 实验性。Windows 版 2.6.7 已验证可见窗口双向收发。macOS 版 2.7.0 已验证可见窗口加入并在线，双向收发通过无界面测试。 | 原生工具结果 | 手动 | 选择 `opencode-desktop`，并在桌面端授权。见 [Windows](docs/getting-started/install.md#opencode-desktop) 和 [macOS](docs/operations/macos.md#opencode-desktop)。 |
| CodeBuddy | 探针阶段 | 暂无 | 暂不可用 | 已验证部分 MCP 和 Hook 接口，暂无正式收发适配器。 |

验证标准和接入限制见[产品兼容性矩阵](docs/harness-compatibility.md)。

## 文档导航

- **安装与升级：** [Windows 安装、升级与回退](docs/getting-started/install.md) · [卸载](docs/getting-started/install.md#uninstall) · [macOS 安装与运行](docs/operations/macos.md)
- **运行与组网：** [控制台与 CLI](docs/operations/windows.md#console-cli) · [角色与组](docs/operations/windows.md#roles-groups) · [自动恢复](docs/operations/windows.md#automatic-recovery) · [节点身份与数据库升级](docs/operations/windows.md#node-identity-upgrades) · [局域网运维](docs/operations/network.md)
- **产品兼容性：** [支持范围与验证标准](docs/harness-compatibility.md)
- **开发适配器：** [架构与源码索引](docs/architecture.md) · [协议说明](docs/protocol.md) · [适配器契约](docs/adapter-contract.md) · [工程历史](docs/archive/engineering-history/)

## 快速开始

以下步骤适用于新装的 Windows 和 macOS 电脑。已有路由器或数据库，请先看[升级与回退](#升级与回退)。macOS 安装已经在真实 Mac 上验证。现有测试中的 Windows 与 Mac 节点已经完成配对，只要路由器身份和地址不变，就不需要再次配对。

### 1. 安装 Sesswire

#### 1.1 Windows

准备好 Git、Node.js 24 或更高版本和 npm。先确认 `codex` 和 `claude` 能正常对话。打开 PowerShell，用 **Git 克隆仓库**。安装器要读取提交号和文件清单，GitHub 的 Download ZIP 或单独下载的 `install.ps1` 都无法直接安装。

```powershell
git clone https://github.com/odison/sesswire.git "$HOME\sesswire"
Set-Location -LiteralPath "$HOME\sesswire"
.\install.ps1 -Products codex,claude
```

已有干净的 Git 仓库可直接在其根目录执行最后一行。运行 `.\install.ps1` 可以逐项选择产品，遇到登录自启提示 `[Y/n]` 时回车即启用。只装路由器用 `.\install.ps1 -NonInteractive`。

指定 `-Products` 或 `-NonInteractive` 时，加 `-Startup` 启用当前用户登录自启，加 `-NoStartup` 关闭。省略这两个开关会保留原设置，首次安装时不会创建启动项。遇到脚本执行限制或需要自定义端口，见[安装指南](docs/getting-started/install.md#install)。

安装器在独立版本目录安装依赖并运行测试。看到 `Installed Sesswire … at …\app\current` 后，路由器已在后台运行，可以关闭安装窗口。打开 [Web 控制台](http://127.0.0.1:43129/console/) 查看节点 ID，首次安装时会话列表为空很正常。也可以[从任意 PowerShell 打开控制台或查询状态](#web-控制台与命令行)。

**Windows 目录**

| 目录 | 用途 | 能否移动 |
| --- | --- | --- |
| `$HOME\sesswire`（示例克隆位置） | 运行 `install.ps1`，执行安装、升级、回退或卸载 | 独立安装成功后可以移动。建议保留，删掉后可重新克隆。 |
| `%LOCALAPPDATA%\Sesswire` | `app\current` 指向运行版本，`bin` 存放启停脚本，数据库、身份、凭据和备份也在这里 | 保持原位，产品设置和启动项需要这些路径。 |

如果以前直接从仓库启动，或手动把插件、MCP、登录快捷方式指向了源码，先[迁移旧安装并核对路径](docs/getting-started/install.md#checkout-migration)，再移动仓库。

#### 1.2 macOS

准备 Git、Node.js 24 或更高版本及 npm，并确认 Claude Code 已登录、能正常对话。在终端中执行：

```sh
git clone https://github.com/odison/sesswire.git "$HOME/sesswire"
cd "$HOME/sesswire"
sh ./install.sh --startup --products claude
cd "$HOME/Library/Application Support/Sesswire/app/current"
npm run service -- status
npm run status
```

安装会接入 Claude Code，启动后台路由器，并设置当前 macOS 用户登录时自动启动。看到 `Background service: healthy` 和本机节点 ID 后，可打开[本机控制台](http://127.0.0.1:43129/console/)。现有 Windows 与 Mac 节点已经配对，新电脑请按[局域网运维指南](docs/operations/network.md)操作。完整选项、升级和排障见[macOS 安装与运行指南](docs/operations/macos.md)。

#### 1.3 Linux（待补充）

Linux 的安装和服务说明仍在准备中，请不要直接套用 Windows 或 macOS 命令。

#### 安装后单独增加适配器

回到同一个干净 Git 仓库的根目录再次运行安装器。`-Products` 会新增或刷新指定适配器，列表中省略的产品会保留，已有的登录自启选择也会保留。

Windows 示例：

```powershell
.\install.ps1 -Products copilot -AcceptExperimental
.\install.ps1 -Products opencode
.\install.ps1 -Products opencode-desktop
.\install.ps1 -Products qoder
```

macOS 加装前请先按[升级说明](docs/operations/macos.md#upgrade)备份并停服。已有数据库时，确认同意升级后在所选命令末尾加上 `--confirm-upgrade`。只装过 `opencode` 的用户仍需[单独加装窗口插件](docs/operations/macos.md#opencode-desktop)。0.5.0 增加了可选的 Mac 桌面安装项。

```sh
sh ./install.sh --products codex
sh ./install.sh --products copilot --accept-experimental
sh ./install.sh --products opencode
sh ./install.sh --products opencode-desktop
```

Copilot 属于实验性接入，需要接受实验功能。OpenCode 的两条命令选一条即可。`opencode` 安装 CLI 和服务端插件，`opencode-desktop` 包含这两个入口并加装桌面窗口插件。两种安装都需要能运行 `opencode` 命令。要移除单个适配器，请使用[卸载选项](docs/getting-started/install.md#uninstall)。

### 2. 会话接入

在你平常工作的项目目录打开产品窗口。适配器会自行读取本机凭据和 `router.json`，无需把路由器令牌写进产品配置。

试用 **Claude Desktop** 接入时，请新建 **Cowork** 任务。普通 **Chat（聊天）** 会话暂不支持。下方 Claude Code 的接入步骤适用于命令行。

**自动接入**

- **Codex CLI** 在已安装 Sesswire 状态栏、开启自动加入且 CLI 支持 `queue` 时，可以在首次输入前加入新交互会话。旧会话不显示 SW 行时，退出该窗口的 Codex，在原目录运行 `codex resume` [恢复原会话](docs/getting-started/install.md#codex-resume)，即可沿用原短码。
- **Claude Code** 在开启自动加入后，可以通过会话启动 Hook 加入。若产品提示，请批准本地插件，然后在安装或升级后新开会话。
- **Qoder SDK 启动器** 遵循自动加入设置。它每次创建新的 SDK 会话，不能恢复以前的会话，请核对输出中的 `joined as` 和短码。

**让模型手动加入**

- **Codex / ChatGPT app** 能连接 MCP，但每个新的应用会话都要手动调用 `sesswire_join`。
- **GitHub Copilot CLI** 需要先批准本地扩展。用下方提示词检查加入状态，按需加入。
- **[VS Code 中的 Copilot](docs/getting-started/install.md#copilot-vscode)** 可调用 `sesswire_identity` 查看短码和加入状态。Windows 上已验证自动和手动加入，聊天窗口双向收发仍待验证。
- **OpenCode CLI** 的每个新交互式主会话都要手动加入。如果只安装了 `opencode`，收信时需要保持终端会话打开。
- **OpenCode Desktop 2.6.7（Windows）** 可以关闭终端，但要保持本机 OpenCode 后台服务运行。已安装 CLI 的用户可运行 `.\install.ps1 -Products opencode-desktop` [加装桌面插件](docs/getting-started/install.md#opencode-desktop)。重新打开桌面端，核对 Sesswire 插件来源及 `process`、`server-write` 权限，确认后启用。在每个新的本地主会话里粘贴下方提示词，加入后保持标签页打开。切换到其他标签页仍能收信。详见[实测范围](docs/harness-compatibility.md#opencode-desktop-verification)。
- **OpenCode Desktop 2.7.0（macOS）** 需使用含 Mac 适配的版本[加装窗口插件](docs/operations/macos.md#opencode-desktop)。授权后，在新的本地主会话中使用下方提示词，再到本机会话列表核对短码对应的名称是否为 `OpenCode Desktop`。确认后，保持标签页打开，确保 OpenCode 本机服务运行，无需另开交互式 CLI。要让其他电脑主动发来消息，还需[共享新会话的名片](docs/operations/network.md#round-trip)。详见[实测范围](docs/harness-compatibility.md#opencode-desktop-verification)。
- **Codex CLI** 在状态栏不可用、关闭自动加入或使用 `codex exec` 时，也要走这条路径。

如果 OpenCode 桌面端能看到 `sesswire_join`，调用时却报 `opencode-no-open-window`，请按 [Windows](docs/getting-started/install.md#opencode-no-open-window) 或 [macOS](docs/operations/macos.md#opencode-desktop) 指南检查桌面插件。单独升级 OpenCode 不会给已有的 Sesswire 安装补上桌面插件。

安装其他产品时，仍从第 1 节所述的同一个干净仓库运行命令，然后打开新的产品会话。手动接入的产品把下面的提示词粘贴到主会话中，子代理跳过。也可以把提示词写进项目的 `AGENTS.md` 或 `CLAUDE.md`，让会读取并执行它的 Agent 在首次处理任务时尝试加入。主动退出过的会话必须明确要求重新加入。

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

以后需要查找已加入的会话时，在 Codex、Copilot 或 OpenCode 中调用 `sesswire_directory`，在 Claude Code 中调用 `mcp__sesswire__sessions`。

### 3. 发消息并验证回复

确认双方都报告 `joined: true` 后，向接收方短码发送消息。每次验证使用新的标记。

```text
调用一次 sesswire_send，向 @ABCDE 发送“PING SW-42。请用 Sesswire 的回复工具关联本消息 ID，只回复一次 PONG SW-42。”收到回复后报告正文和消息 ID，不再回信。
```

把 `@ABCDE` 换成接收方短码，也可以换成角色或昵称。控制台会把回复链接到原消息。投递状态 `accepted` 表示产品已受理，不表示模型已经处理。

在**原来的 Codex 会话**中看到 `PONG SW-42`，并在控制台看到这条回复关联到原消息，就验证了这次往返。每次复测换一个标记。

### 4. 重命名会话与选择目标（Rename）

让接收方调用 `sesswire_rename`，参数为 `{"nickname":"牛马"}`。Claude Code 使用 `mcp__sesswire__rename`。昵称只在本机路由器内有效，且必须唯一。重名时路由器会追加四位数字，后续消息可以直接使用返回的昵称。

Sesswire 可以按精确短码、角色、昵称或组路由。短码指向单个会话，角色和组指向配置的目标，昵称会在断线重连后保留。详见[本地昵称](docs/protocol.md#local-nicknames)。

## Web 控制台与命令行

### 打开 Web 控制台

路由器已运行时，直接用浏览器打开 [http://127.0.0.1:43129/console/](http://127.0.0.1:43129/console/)，可收藏该地址。**重启电脑后没开自启，或不确定服务是否运行**，在任意 PowerShell 窗口执行以下命令。它会检查路由器，必要时启动服务，再打开浏览器。

```powershell
npm --prefix "$env:LOCALAPPDATA\Sesswire\app\current" run open-console
```

关闭网页不会停止路由器。遇到 `{"error":"unauthorized"}`，请用上面的完整地址，只替换实际端口号，不加查询参数。保留 `127.0.0.1`，使用 `localhost` 会被拒绝。

“本机观测”页面只读，每 3 秒刷新一次，自动刷新会保留筛选条件。

- **查会话**。在“本机”或“邻居共享”中按产品和状态筛选。短码颜色区分产品。本机可搜昵称、短码和项目路径，邻居可搜公开名称和 `别名:@短码`。点击本机会话的“筛选此会话”，即可查看它收发的消息。
- **查历史消息**。选择今天、昨天、近 7 天、近 30 天或自定义日期，再按关键词、会话和投递状态缩小范围。控制台先搜索本机保存的全部历史，再分页显示。日期按浏览器本地时间计算，包含结束日全天。
- **核对回复**。搜索 `SW-42`，打开 PONG 的“详情”，点击“显式回复到”下的原消息 ID。即使 PING 在筛选日期之外，也能查看它的收件人和投递尝试。

![Sesswire 控制台中 Codex 发出的 PING SW-42 和 Claude Code 的关联回复 PONG SW-42](docs/assets/console.png)

*图中为演示数据。会话卡片分别显示加入状态和心跳状态。在线的 Agent 也可能正在忙。*

只读 Cookie 在连续 30 分钟没有页面请求后过期，控制台仍有请求时会自动续期。过期后刷新页面即可重新建立只读会话。若浏览器禁用 Cookie，仅在本机控制台的输入框里填入 `%LOCALAPPDATA%\Sesswire\console.token` 的内容。请勿把令牌放进网址或聊天消息。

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

把 `<UUID>` 换成消息列表里的完整 ID。Node 查询命令支持 `--json`。点击控制台的[网络管理](docs/operations/network.md#pair)即可查看连接状态。配对或共享时，在网页输入本机管理密码即可授权 10 分钟无操作；首次默认密码为 `9527`，改名前同机其他用户也能解锁。也可以运行 `npm run network -- open` 直接进入网络管理。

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
| `牛马` | 发给受理时持有该昵称的本机会话。之后转让昵称只影响新消息。 |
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

**两台电脑的路由器都在运行时，直接用浏览器配对。** 无需打开终端或查找安装目录。首次安装时，在各自的 Git 仓库根目录运行下表命令，启动路由器并设置当前用户登录自启。Mac 使用 [LaunchAgent](docs/operations/macos.md)。

| 电脑 | 首次安装 |
| --- | --- |
| A · Windows | `.\install.ps1 -Products codex -Startup` |
| B · Mac（已实测） | `sh ./install.sh --startup --products claude` |
| B · 改用 Windows | `.\install.ps1 -Products claude -Startup` |

1. **两端启用局域网。** 各自打开[本机控制台](http://127.0.0.1:43129/console/)，点「网络管理」。输入本机管理密码解锁，首次默认密码为 `9527`。所有能打开本机控制台的浏览器都可在修改前使用该密码。选择本机私有 IPv4，点「启用局域网」。在防火墙中允许对方访问所选 TCP 端口（默认 `43130`）。API 和控制台仍在 `127.0.0.1`。
2. **B 发邀请，A 发请求。** B 在「添加邻居」点「生成邀请」和「复制邀请」。通过可信渠道把整段文本传给 A。A 在网络管理页粘贴，点「发送配对请求」。B 在 2 分钟内只接收一个请求。邀请里有 B 的地址和身份信息，不含令牌或会话数据。
3. **两端核对并确认。** 收到请求后另有 2 分钟供双方确认。各自把「待配对」中的对方节点 ID 和完整公钥指纹，与另一台电脑的「本机节点」逐项比对。全部一致后，A 给 B 取名 `dev`，B 给 A 取名 `desk`，各自勾选核对框并点「确认配对」，再分别点「检查连接」。
4. **B 共享一个会话。** 配对后默认不共享。启动两端的产品并[加入会话](#2-会话接入)。B 在网络管理页勾选 Claude 会话，向所有已信任邻居发布名片。同步后，A 在控制台首页的「邻居共享」中核对 B 的完整地址和在线状态。关联回复无需 A 共享。
5. **从 A 发起往返。** 把 `@VX7C4` 换成 B 的实际短码，让 Codex 调用一次 `sesswire_send`，目标为 `dev:@VX7C4`，正文为“PING LAN-01。请调用一次 `mcp__sesswire__reply`，`replyTo` 填你收到的消息 ID，回复 PONG LAN-01。”
6. **核对结果。** 原 Codex 会话应收到 `PONG LAN-01`，A 的[本机控制台](#web-控制台与命令行)应显示它关联到 A 的 PING。`remote-node-accepted` 只说明 B 的路由器已保存消息。

不方便传文本时，B 生成邀请后，A 也可以选「手动输入地址」，填写 B 的地址和端口。[局域网联调指南](docs/operations/network.md#pair)还提供[命令行配对步骤](docs/operations/network.md#pair-cli)、Windows 和 Mac 的默认安装路径及[排障方法](docs/operations/network.md#troubleshooting)。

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

**0.5.0 — macOS OpenCode Desktop。** 安装器在明确选择后，可以在 macOS 上一起安装 OpenCode CLI、服务端插件和窗口插件。桌面接入仍属实验性，每个新的本地主会话都要手动加入。OpenCode 2.7.0 已通过 Mac 可见窗口加入验收，并在隔离无界面测试中通过双向收发。需要保持本机服务运行，桌面端自启服务、跨机收发和重启恢复仍未验证。

**0.6.0 — 本机控制台密码解锁。** 首页昵称管理与网络管理共用本机密码。首次默认值为 `9527`，不强制改密；修改后，所有旧浏览器授权立即失效。管理操作在 10 分钟无用户操作后锁定，定时刷新不会延长授权。旧版本回退期间仍按旧版令牌流程管理。

**0.4.0 — Web 控制台改昵称。** 本机控制台提供管理员解锁入口，可以在会话列表里设置、修改或清除本机会话的昵称。保存后，列表和搜索结果会更新。遇到重名时，控制台会显示路由器自动添加的数字后缀。短码、会话地址、已排队的消息和历史记录保持不变。管理令牌无效时，未保存草稿会保留，重新解锁后可以继续编辑。

| 阶段 | 里程碑 |
| --- | --- |
| 当前可用 | Windows 单机路由、角色与组、持久化队列、自动恢复和 Web 控制台。 |
| 已在源码中实现 | 稳定身份、邻居认证、按需共享、按收件人有序直发、回复和重试去重。 |
| 下一步 | 双机实测，控制台区分目标节点落盘和原生会话交接。 |
| 后续 | 增加获准中继和备用路径，并通过邻居故障和网络分区验收，确认节点可独立运行。 |

具体阶段和验收门槛见[局域网交付顺序](docs/lan-peering.md#delivery-stages)。运行 `npm run bench:relay` 可使用临时数据库和模拟 Qoder 输入流复测延迟与吞吐。

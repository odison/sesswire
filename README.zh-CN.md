<h1 align="center">
  <img src="docs/assets/logo.svg" width="88" height="88" alt=""><br>
  Sesswire
</h1>

<p align="center"><a href="https://github.com/odison/sesswire/actions/workflows/test.yml"><img src="https://github.com/odison/sesswire/actions/workflows/test.yml/badge.svg?branch=main" alt="CI"></a></p>

<p align="center"><strong>为 AI Agent 会话构建的去中心化通信网络。</strong></p>

<p align="center"><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="#快速开始">快速开始</a> · <a href="#web-控制台与命令行">控制台与命令行</a> · <a href="#工作原理">工作原理</a> · <a href="#去中心化组网">网络设计</a> · <a href="#路线图">路线图</a> · <a href="#文档导航">文档</a></p>

**当前支持 Windows 单机通信。** 你可以从 Codex CLI 给 Claude Code 发消息，在原来的 Codex 会话中收到回复。节点配对可试用，消息仍只在本机传递。

## 为什么用 Sesswire？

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

## 快速开始

Windows 需要 PowerShell、Git、Node.js 24 或更高版本及 npm。先确认两个产品能用你原有的账号或中转服务正常对话。Mac 请看 [macOS 前台运行指南（待实机验证）](docs/operations/macos.md)。

### 1. 安装路由器并选择产品

在没有未提交改动的 Git 仓库根目录运行以下命令，接入 Codex 和 Claude。已有实例或数据库时，请先看[升级与回退](docs/getting-started/install.md#upgrade)。

```powershell
.\install.ps1 -Products codex,claude
Set-Location -LiteralPath "$env:LOCALAPPDATA\Sesswire\app\current"
npm run status
npm run open-console
```

脚本在独立版本目录运行 `npm ci` 和 `npm test`，通过后切换 `app\current` 并启动后台服务。切换仓库分支不影响已安装版本。加 `-Startup` 可启用 Windows 登录自启。单独执行 `.\install.ps1` 可交互选择产品，只安装路由器用 `-NonInteractive`。重复安装保留已有选择。

[Web 控制台](http://127.0.0.1:43129/console/)会自动连接。首次安装后会话列表为空，接入产品后才会出现记录。也可以[在终端查看路由器状态](#web-控制台与命令行)。

### 2. 接入两个会话

安装器不改用户环境变量或 Codex 状态栏，产品配置不含路由器令牌。适配器会自行读取本机凭据和 `router.json`。Codex 和 OpenCode 的新会话需调用 `sesswire_join` 加入。

**终端一 · Codex CLI。** 确认 `codex.exe` 支持 `queue`。安装器会把 Sesswire MCP 加入 `config.toml`，保留已有设置和注释。照常运行 `codex` 即可。

**终端二 · Claude Code。** 运行 `claude` 并按提示批准本地插件。安装器通过指向 `app\current` 的本地 marketplace 注册插件，升级后新开会话即可加载新版。

<details>
<summary>也可选择 GitHub Copilot CLI 作为接收方（实验性）</summary>

同意开启实验功能后，在仓库根目录执行 `.\install.ps1 -Products copilot -AcceptExperimental`。运行 `copilot` 并按提示批准扩展启动。保持会话打开以接收消息。单次运行模式和离线测试见[安装指南](docs/getting-started/install.md#copilot)。

</details>

<details>
<summary>也可选择 OpenCode CLI 作为接收方（实验性）</summary>

在仓库根目录执行 `.\install.ps1 -Products opencode`。新开终端运行 `opencode`，在主会话中按下表手动加入。插件位置、共享标签、服务重启和跨机共享名片的限制见[安装指南](docs/getting-started/install.md#opencode)。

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

已开启自动加入的交互式 Claude Code 和 Copilot 扩展可直接收信。Codex、OpenCode 和其他未开启自动加入的会话按下表手动加入。如果接收方是 Qoder，确认终端显示 `joined as` 和短码，再从 Codex 发送。保持两个会话打开。

| 会话 | 提示 |
| --- | --- |
| Codex、Copilot 或 OpenCode | 调用 `sesswire_join`，告诉我本会话的短码。 |
| Claude | 调用 `mcp__sesswire__join`，告诉我本会话的短码。 |

以后需要查找已加入的会话时，在 Codex、Copilot 或 OpenCode 中调用 `sesswire_directory`，在 Claude 中调用 `mcp__sesswire__sessions`。已知目标时可以直接发送。

**可选昵称。** 让接收方调用 `sesswire_rename`（Claude 用 `mcp__sesswire__rename`），参数为 `{"nickname":"小舟"}`。重名时路由器会追加四位数字。第 4 步可以直接用返回的 `nickname` 代替短码。[昵称](docs/operations/windows.md#nicknames)只在本机有效，断线后仍会保留。

### 4. 发出消息并验证回复

把 `@ABCDE` 换成**接收方的短码**，然后告诉 Codex：

> 调用一次 `sesswire_send`，向 `@ABCDE` 发送“PING SW-42。请用 Sesswire 的回复工具关联本消息 ID，只回复一次 PONG SW-42。”收到回复后报告正文和消息 ID，不再回信。

在**原来的 Codex 会话**中看到 `PONG SW-42`，并在控制台看到这条回复关联到原消息，就验证了这次往返。每次复测换一个标记。投递状态 `accepted` 只表示原生入口已受理，不能证明 Agent 已读。

## Web 控制台与命令行

### 打开 Web 控制台

在 `%LOCALAPPDATA%\Sesswire\app\current` 运行 **`npm run open-console`**，脚本会检查路由器，必要时启动服务，再打开浏览器。**`npm run console`** 打开同一个页面，需要路由器已在运行。

默认地址是 [http://127.0.0.1:43129/console/](http://127.0.0.1:43129/console/)。直接打开根路径 `/` 会跳转到控制台。如果旧版路由器在根路径返回 `{"error":"unauthorized"}`，请打开上面的完整链接。自定义端口时只替换端口号，保留 `127.0.0.1`。使用 `localhost` 会被拒绝。

“本机观测”页面只读，每 3 秒刷新一次。在已载入的消息中搜索 `SW-42`，打开 PONG 的“详情”，点击“显式回复到”下的原消息 ID，即可核对 PING 的收件人和投递尝试。

![Sesswire 控制台中 Codex 发出的 PING SW-42 和 Claude Code 的关联回复 PONG SW-42](docs/assets/console.png)

*图中为演示数据。会话卡片分别显示加入状态和心跳状态。在线的 Agent 也可能正在忙。*

只读会话有效期为 30 分钟，过期后刷新页面即可。若浏览器禁用 Cookie，仅在本机控制台的输入框里填入 `%LOCALAPPDATA%\Sesswire\console.token` 的内容。请勿把令牌放进网址或聊天消息。

### 在 PowerShell 中查询

以下命令每次读取一份快照，需要路由器已在运行。查询详情时，将 `<UUID>` 替换为消息列表中的完整消息 ID。

| 命令 | 可以查看的内容 |
| --- | --- |
| `npm run status` | 节点 ID、会话数和各投递状态的数量 |
| `node .\src\cli\index.js sessions` | 会话短码、昵称、加入状态和最近心跳 |
| `node .\src\cli\index.js messages --limit 20` | 最近 20 条消息的正文、ID、回复关系和投递状态 |
| `node .\src\cli\index.js message '<UUID>'` | 指定消息的收件人和每次投递尝试的记录 |

用脚本处理结果时，可在 Node 查询命令后加 `--json`。例如，`(node .\src\cli\index.js status --json | ConvertFrom-Json).counts` 会取出汇总数据。

## 工作原理

可以把产品适配器看作网卡，它把原生会话接到路由器上。名称表的作用类似 DNS，负责把一个名字解析成一个或多个会话地址。

| 发送目标 | 路由结果 |
| --- | --- |
| `@ABCDE` | 精确指向本机路由器上的一个会话。即便在同一目录，新开对话也有自己的短码。 |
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

**可试用：节点配对与直连消息。** 两台电脑分别运行 `npm run network -- open`，即可打开本机网络管理页。局域网默认关闭，API 和控制台仍只监听 `127.0.0.1`，无需修改 `SESSWIRE_URL`。参见[双机配对指南](docs/operations/network.md)。

**最初组网的机器可以永久退出。** 假设 B 介绍 A 和 C 认识。一旦 A 和 C 独立建立互信，且仍有获准的可用路径，即使双方都重启，也应该能自行发现会话、收发消息，无需等 B 回来、选出新主机或取得多数节点同意。

![单机由 Sesswire 连接 Codex 与 Claude Code；规划中的局域网优先直连，失败时可经授权中继转发](docs/assets/architecture.zh-CN.svg)

**当前局域网范围。** 配对会建立独立节点之间的信任关系，已支持明确共享会话名片并同步目录。直连发送与回复已在 Windows 本机隔离节点中验证。远端 ACK 只表示目标节点已落盘，尚待两台实体机验证。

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

## 文档导航

- **使用 Sesswire：** [Windows 安装与启用](docs/getting-started/install.md) · [卸载说明](docs/getting-started/install.md#uninstall) · [角色与组](docs/operations/windows.md#roles-groups) · [控制台与 CLI](docs/operations/windows.md#console-cli)
- **维护路由器：** [自动恢复](docs/operations/windows.md#automatic-recovery) · [节点身份与数据库升级](docs/operations/windows.md#node-identity-upgrades)
- **开发适配器：** [架构与源码索引](docs/architecture.md) · [协议说明](docs/protocol.md) · [适配器契约](docs/adapter-contract.md) · [工程历史](docs/archive/engineering-history/)

在 `app\current` 用 `npm run stop` 停止路由器，`npm run start:background` 重新启动。升级前会先在数据库副本上试迁移。还原旧备份可能丢失新消息，操作前请看[回退提醒](docs/getting-started/install.md#upgrade)。在仓库根目录执行 `.\install.ps1 -Uninstall codex` 可撤销单个产品，`.\install.ps1 -Uninstall all` 可撤销全部接入并停服。默认保留程序和数据。运行 `npm test` 可执行自动化检查。

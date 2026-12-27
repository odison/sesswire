# 局域网双机联调（试用）

从 **A 的 Windows Codex CLI** 发出 PING，让 **B 的 Mac Claude Code** 关联原消息回复 PONG，最后在 A 的原会话里核对结果。B 也可以使用 Windows。只想验证两台路由器能否互连，完成第 2 步即可，无需启动 Agent。

**验证范围**　Mac 安装、自启、Claude Code 接入，以及 Windows 与 Mac 两台实体机之间的直连收发已实测通过。两端仍需要能够直连，多跳中继尚未实现。

[安装与登录自启](#install) · [配对](#pair) · [共享与收发](#round-trip) · [重启与恢复](#recovery) · [排障](#troubleshooting) · [撤销](#revoke)

<a id="install"></a>

## 1. 两端分别安装，设置登录自启

两台电脑各准备 Git、Node.js 24 或更高版本及 npm。先确认 A 的 `codex` 支持 `queue`、B 的 `claude` 能加载本地插件，两端均能正常对话。**已有安装或数据库**时先看 [Windows 升级说明](../getting-started/install.md#update)或 [Mac 升级说明](macos.md#upgrade)。

首次安装时，两端各自执行 `git clone https://github.com/odison/sesswire.git "$HOME/sesswire"`。也可以使用已有的干净 Git 仓库。先进入各自的仓库根目录（例如 `cd "$HOME/sesswire"`），建议用相同版本。共享 OpenCode 会话前，请先将所有节点升级到支持 OpenCode 的版本，以免旧节点拒绝整批名片。按所在电脑选择下表的一行，先安装，再进入安装器输出的 `app/current`。以下为默认路径。

| 电脑与终端 | 首次安装并启用登录自启 | 进入运行目录 |
| --- | --- | --- |
| A · Windows PowerShell | `.\install.ps1 -Products codex -Startup` | `Set-Location -LiteralPath "$env:LOCALAPPDATA\Sesswire\app\current"` |
| B · Mac 终端 | `sh ./install.sh --startup --products claude` | `cd "$HOME/Library/Application Support/Sesswire/app/current"` |
| B · 改用 Windows PowerShell | `.\install.ps1 -Products claude -Startup` | 同 A |

- **Windows** 也可以运行 `.\install.ps1` 交互选择产品。登录自启提示 `[Y/n]` 默认选是。指定 `-Products` 或 `-NonInteractive` 时，用 `-Startup` 开启或 `-NoStartup` 关闭自启，省略时保留原设置。详见 [Windows 安装](../getting-started/install.md#install)。
- **Mac** 的 `--startup` 会安装并启动当前用户的 LaunchAgent。可在运行目录用 `npm run service -- status` 检查。详见 [macOS 启停与维护](macos.md)。

登录自启只负责路由器。重启后需要各自登录系统并恢复产品会话。两台电脑独立保存数据库、身份和令牌，不要互拷。

以下管理与查询命令都在各自的运行目录执行。先在两端运行 `npm run status`，确认都返回 `Sesswire node`，并记下两个不同的节点 ID。

| 用途 | 默认地址或端口 | 配置要点 |
| --- | --- | --- |
| 本机 API 和只读控制台 | `127.0.0.1:43129` | 只在本机访问。若自定义本机端口，例如 `43131`，在查询和管理前用 PowerShell 设置 `$env:SESSWIRE_URL = 'http://127.0.0.1:43131'`，Mac 用 `export SESSWIRE_URL=http://127.0.0.1:43131`。不要填另一台的 IP。 |
| 节点直连 | TCP `43130` | 两端防火墙各自允许对方访问本机选定端口。可选 `1024` 至 `65535`，无须对外开放管理端口。 |

下文假设 A 为 `192.168.1.2`、B 为 `192.168.1.3`，请换成各自网卡的私有 IPv4 地址（`10.x.x.x`、`172.16.x.x` 至 `172.31.x.x` 或 `192.168.x.x`）。只有同一台电脑上的两个隔离实例才使用 `127.0.0.1` 配对，此时两端都选回环地址并使用不同端口。

<a id="pair"></a>

## 2. 配对并双向检查连接

局域网默认关闭。下面两种方式任选一种。即使已看见对方的名片，也请从两端各检查一次连接，确认 PING 和 PONG 都有可用路径。

### 用网页配对

两端分别打开本机控制台（默认 `http://127.0.0.1:43129/`），点「网络管理」。也可以直接打开本机的 `/console/network`。允许本机 Cookie 后即可查看监听状态、已信任的邻居、待配对数量和共享目录。

配对或修改共享设置时，在各自电脑上用文本编辑器打开数据目录下的 `admin.token`，把内容粘贴到本机页面的「本机管理令牌」，点「解锁管理」。Windows 在文件资源管理器地址栏输入 `%LOCALAPPDATA%\Sesswire`。Mac 在访达按 ⌘⇧G，输入 `~/Library/Application Support/Sesswire`。请勿把令牌放进网址、发给对方或粘贴到聊天里。

管理权限只在当前标签页有效，最长 10 分钟。刷新、退出管理或到期后仍能查看状态，已保存的设置继续生效。也可在运行目录执行 `npm run network -- open` 直接打开管理页。网页会清除网址片段中有效期为 60 秒的一次性票据，并用它换取相同的管理权限。

1. **两端**在「本机节点」选择各自网卡，点「启用局域网」，确认都显示「正在监听」。
2. **B** 点「允许请求 2 分钟」，**A** 填写 B 的地址和端口，点「发送请求」。邀请只接收一次请求。收到请求后，另有 2 分钟供双方确认。
3. **两端**各自核对「待配对」中的对方节点 ID 和完整公钥指纹（SHA-256，SPKI），两项都应与另一台电脑「本机节点」的值一致。任一不符就点「拒绝配对」。一致时，A 给 B 取名 `dev`，B 给 A 取名 `desk`，分别勾选核对框并点「确认配对」。先后顺序不限，别名只在各自本机生效。
4. **两端**都在「已信任的邻居」看到对方后，各点一次「检查连接」。双方都显示连接成功，才说明两个方向此刻均可直连。「已信任」或上次验证时间本身不能说明当前在线。

![网络管理页：隔离测试实例配对后显示一个已信任的邻居](../assets/network.png)

截图来自同一台 Windows 电脑上两个独立的路由进程，使用回环地址和临时端口。跨电脑时请使用各自的局域网地址。

### 用命令行配对

表中尖括号及其中内容要替换为实际 UUID。`requestId` 取自 `Pending requests` 中方向后的 UUID；`nodeId` 取自对方的 `Local node`。两者用途不同。

| 顺序 | 电脑 | 执行命令 |
| --- | --- | --- |
| 1 | A | `npm run network -- enable 192.168.1.2` |
| 2 | B | `npm run network -- enable 192.168.1.3` |
| 3 | B | `npm run network -- invite` |
| 4 | A | `npm run network -- pair 192.168.1.3` |
| 5 | 两端 | `npm run network -- status`，将各自的 `Peer node`、`Peer fingerprint` 与另一台的 `Local node`、`Local fingerprint` 完整比对 |
| 6 | A | `npm run network -- confirm <requestId> dev` |
| 7 | B | `npm run network -- confirm <requestId> desk` |
| 8 | A | `npm run network -- probe <B的nodeId>` |
| 9 | B | `npm run network -- probe <A的nodeId>` |

指纹或节点 ID 不符时立即停止，执行 `npm run network -- reject <requestId>` 拒绝配对。自定义端口写在 IP 后，例如 B 用 `npm run network -- enable 192.168.1.3 43200`，A 用 `npm run network -- pair 192.168.1.3 43200`。

<a id="round-trip"></a>

## 3. 从 Windows 发出 PING，接收关联 PONG

### 让两个会话上线

在项目目录分别新开产品窗口，按提示批准本机插件和工具。以下请求发给 Agent，保留两个窗口。

| 电脑 | 启动 | 对 Agent 说 |
| --- | --- | --- |
| A | `codex` | 调用 `sesswire_join`，报告短码和 `joined`。 |
| B | `claude` | 调用 `mcp__sesswire__join`，报告短码和 `joined`。收到 PING LAN-01 时，用 `mcp__sesswire__reply` 只回一次 PONG LAN-01，`replyTo` 填这条来信的消息 ID。 |

两端确认 `joined: true`，在各自控制台「会话」的「本机」标签核对本机会话在线。记下 B 的短码，下文以 `@VX7C4` 为例。

### 只共享 B 的收件会话

| 电脑 | 网络管理页 | 等价命令 |
| --- | --- | --- |
| B | 解锁管理后，在「会话目录」→「本机会话」勾选 Claude 的短码。公开名称可选，例如填 `reviewer` 后点「保存」。 | `npm run network -- share '@VX7C4' reviewer` |
| A | 等待自动同步，或解锁后点「同步目录」。在「邻居会话」核对 `dev`、实际短码、产品和在线状态。 | `npm run network -- sync` |

共享会触发目录交换，之后约每 5 秒自动同步一次。手动同步也会双向交换，在 A 执行一次即可。**B 关联回复时，A 无需共享。** 若要让 B 主动发起新消息，A 也要共享目标会话，B 在同步后可让 Claude Code 调用 `mcp__sesswire__send`，目标填 `desk:@ABCDE`（把 `@ABCDE` 换成 A 的短码）。

默认不共享任何会话。勾选的名片对所有已信任邻居发布，包含地址、产品、短码、在线状态和可选公开名称。不会共享[本机昵称](windows.md#nicknames)、原生会话 ID、项目路径、绑定信息、令牌或聊天历史。

A 在控制台首页切到「邻居共享」即可看到 B 共享的名片。若公开名称或短码重复，使用名片上的完整地址，例如 `dev:@VX7C4`。这里的 `dev` 是 A 给 B 取的别名。页面顶部的会话统计只计算本机会话。

A 也可以让 Codex 调用 `sesswire_directory` 查看远端名片，或在 PowerShell 运行 `npm.cmd --silent run network -- status --json`，检查 `remoteSessions` 中的 `node`、`shortcode`、`qualifiedTarget` 和 `sendable`。`sendable: true` 只表示最近同步时节点可达、会话在线。普通 CLI 的 `node src/cli/index.js sessions` 只列本机会话。

### 发送一次并核对两端记录

在 **A 原来的 Codex 会话**中输入以下请求。`dev` 是 A 给 B 的别名，`@VX7C4` 要换成 B 的实际短码。收发由 Agent 工具完成。

> 调用一次 `sesswire_send`，目标为 `dev:@VX7C4`，正文为“PING LAN-01。请用 `mcp__sesswire__reply` 关联本条消息，只回复一次 PONG LAN-01。”报告发送回执中的消息 ID。收到回复后报告正文和消息 ID，不再回信。

**通过条件**　A 原来的 Codex 会话收到一次 `PONG LAN-01`。在 A 的只读控制台打开 PONG 详情，点击「显式回复到」下的消息 ID，能回到刚才的 PING。每次复测请在两端使用新的标记。

也可在两端各自执行 `node src/cli/index.js messages --limit 20`，用 `LAN-01` 找到这一对消息。两台电脑各自生成本地消息 ID。B 回复时填 **B 收到的 PING ID**，A 检查 PONG 的 `Reply to` 是否等于 **A 发出的 PING ID**。需要查看投递记录时，执行 `node src/cli/index.js message '<本机消息UUID>'`。

| 看到的状态 | 如何判断 |
| --- | --- |
| 发送回执 `accepted: true` | A 已保存消息和收件人，仍可能在排队。 |
| A 的 PING 为 `pending` | 尚未确认远端落盘。先查双方连接，暂时断网时队列会自动重试。 |
| A 的 PING 为 `accepted`，证据 `remote-node-accepted` | B 的路由器已落盘。到 B 查看本地投递，确认 Claude 是否在线。 |
| B 的 PING 本地投递为 `accepted` | 原生入口已受理。Agent 何时处理或回复仍取决于产品和会话。 |
| `failed` 或 `unknown` | 查看详情和两端记录。`unknown` 表示结果不确定，不能假定没送达。授权失效可能显示 `remote-grant-expired`，重新授权不会重发旧消息。 |

<a id="recovery"></a>

## 4. 复测登录自启和自动恢复

保持局域网启用并保留配对和共享。记下节点 ID、指纹、监听地址、邻居别名和原会话短码，保存工作。在方便中断时依次重启两台电脑，分别用安装时的用户登录。先不要手动启动路由器，以免掩盖自启失败。

1. **查本机路由器。** 两端进入各自的运行目录，执行 `npm run status`，应看到原节点 ID。Mac 可另查 `npm run service -- status`。失败时先检查 [Windows 登录自启](windows.md#windows-login)或 [Mac LaunchAgent](macos.md#service)。
2. **查局域网。** 两端运行 `npm run network -- status`，核对 `LAN: listening`、原地址、端口、完整指纹和已信任邻居。先观察共享目录能否自动刷新，再双向 `probe` 或点「检查连接」。IP 和端口不变且网络可达时，已有配对和共享设置应自动恢复，无需重新邀请或发布名片。未完成的邀请和配对请求会过期，重启后需要重新发起。
3. **查原会话。** 分别恢复原 Codex 和 Claude 对话，核对原短码、已加入和在线状态。等目录刷新后，换成 `LAN-02` 再做一次[关联往返](#round-trip)。新建对话会得到新短码，若换了 B 的收件会话，需重新共享它并更新 A 的目标。曾主动退出的会话需要手动重新加入。

**断网时会发生什么？** 已保存的连接设置会在路由器启动时加载。若网卡尚未就绪或端口被占用，本机路由器可先启动，局域网监听从 5 秒开始退避重试，最长间隔 60 秒。连接暂时中断后，目录超过约 15 秒没有成功同步就会显示不可达，旧名片最多保留 24 小时。路由器运行且局域网启用期间，每 2 秒扫描一次远端待发消息。保持原身份和授权有效，恢复连通后检查原消息 ID 的状态，避免重复发送。

<a id="troubleshooting"></a>

## 排障与维护

| 现象或操作 | 处理方法 |
| --- | --- |
| 页面显示「只读模式」，无法修改设置 | 按「在哪里找到管理令牌？」的说明，用本机 `admin.token` 解锁。若仍显示旧版「仅限本机管理」，可先用 `npm run network -- open`，并检查本机路由器版本。 |
| `network-bind-failed` 或 `peer-unreachable` | 用 `npm run network -- status` 核对两端实际监听的本机地址和端口，检查端口占用及两端防火墙是否允许对方访问所选 TCP 端口。本机管理端口 `43129` 不用于配对。 |
| `peer-identity-mismatch` 或 `peer-not-trusted` | 暂停联调，核实地址、两端节点 ID、完整公钥指纹与双方信任记录。不要因地址相同就接受新身份。 |
| `invite-closed` 或 `request-expired` | 先查看两端待处理请求。邀请已用完或过期时由 B 重新邀请。请求过期后需重新发起并核对身份。 |
| 确认中断，仅一端保存了邻居 | 若另一端仍有待配对请求，在过期前点「重试确认」或用原请求 ID 和原别名再次 `confirm`。若已过期，在保留邻居的一端撤销旧记录，再重新配对。 |
| A 看不到 B 的会话 | 在 B 查是否已加入并勾选共享，在 A 的「邻居共享」查看。必要时在 A 解锁管理并点「同步目录」，再查 `remoteSessions` 和 `peers[].syncError`。仅配对不会自动共享会话。 |
| `target-not-found` 或 `ambiguous-target` | 核对 A 端看到的 B 别名和实际短码，优先用 `dev:@VX7C4` 这样的节点限定目标。 |
| 收到 PING 却无法回复 | 确认操作的是 B 的原收件会话，`replyTo` 填 B 端来信的完整 ID。检查 A 的原会话是否退出过，双方是否仍保留原配对。 |

<a id="address-change"></a>

### 局域网 IP 或端口变了

例如 B 改用 `192.168.1.4`。B 在网络管理页关闭局域网，再选择新地址启用，或依次执行 `npm run network -- disable`、`npm run network -- enable 192.168.1.4`。A 在 B 的邻居卡片修改地址并「检查连接」，或执行 `npm run network -- probe <B的nodeId> 192.168.1.4`。自定义端口要在两条带 IP 的命令末尾都加上实际端口，并核对防火墙。

只有原节点的身份验证成功才会保存新地址。若双方地址都变了，两端都要重新选择本机监听地址，再分别更新邻居地址。最后重新检查两个方向并复测 PING/PONG。自动重试沿用已保存的地址，无法跟随任意 IP 变化。

<a id="revoke"></a>

### 停止共享、暂停组网或撤销信任

| 目的 | 操作与影响 |
| --- | --- |
| 停止共享 Claude | 验收结束后，在 B 取消勾选，或执行 `npm run network -- unshare '@VX7C4'`。A 同步后应看不到这张名片。此操作会影响所有邻居。 |
| 暂停局域网 | 在需要暂停的电脑上执行 `npm run network -- disable`，停止监听并清除临时请求，保留邻居和共享设置。需要时重新 `enable`。 |
| 解除配对 | 双方各自点「撤销信任」或运行 `npm run network -- revoke <对方nodeId>`。操作只在本机生效，另一端也要清理。撤销不会删除已收发的历史记录。 |

各自数据目录下的 `network.sqlite` 保存监听设置、邻居、共享和变更记录，`network.identity` 保存证书与私钥。请妥善保管。更多设计见[局域网互联](../lan-peering.md)。

## 直连投递与升级

每个收件人一次只传一条，同一邻居最多两条在途，全局最多八条。新消息触发调度，目标节点落盘后返回 ACK。连续消息可复用已经验证身份的连接，旧邻居仍支持逐条连接。

从 v7 之前的数据库升级时，旧库先备份。本机消息和已确认投递保持原状态。旧版未保存授权代次的远端待发消息转为 `unknown / remote-grant-expired`。请先核对目标端记录，再决定是否以新请求重发。撤销后重新授权不会复活旧信封。

运行 `npm run bench:relay` 可在随机端口复测。每行 JSON 的耗时数组依次为 P50、P95、P99（毫秒）；`http` 为本地请求耗时，`durableAck` 到源端写回远端确认，`input` 到模拟 SDK 接收输入。两个节点在同一进程，使用独立临时 SQLite 数据库、真实回环 HTTP 和 TLS，不调用模型。默认每条正文 256 字节。

2026-12-25 同机对照（Windows、Node 24.0.2，单轮，非额定容量）：

| 负载 | 调整前 | 调整后 |
| --- | ---: | ---: |
| 每秒 10 条，共 50 条，远端确认 P95 | 41.3 ms | 22.0 ms |
| 64 条，8 路请求发给同一收件人，确认 P95 | 1073.9 ms | 522.2 ms |
| 64 条分给 8 个收件人，确认 P95 | 1179.5 ms | 521.4 ms |
| 48 个请求同时提交，完成数 | 32/48 | 48/48 |
| Qoder 默认轮询，16 条全部进入模拟输入流 | 16.73 s | 1.45 s |

这些数据不包含模型生成时间，也未模拟真实局域网延迟。空闲时 Qoder 首条消息仍可能等一次轮询（默认 1 秒）。

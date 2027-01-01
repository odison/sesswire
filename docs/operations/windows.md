# Windows 本机运维与演示

首次安装和消息往返测试见 [Windows 安装与启用](../getting-started/install.md)。日常查询使用已安装的 `app\current`，安装、升级和卸载使用 Git 仓库。以下命令需要 PowerShell 和 Node.js 24 或更高版本。跨机试用见[双机配对与直连](network.md)。

<a id="console-cli"></a>

## 本机控制台与 CLI

`install.ps1` 安装成功后，路由器已在后台运行。从任意 PowerShell 窗口执行以下命令可打开 Web 控制台，必要时会先尝试启动路由器。只想启停服务时用[固定入口](../getting-started/install.md#upgrade)。

```powershell
npm --prefix "$env:LOCALAPPDATA\Sesswire\app\current" run open-console
```

只查看状态时，用下面的命令。后续日常查询都在这个目录执行。自定义端口时，先在当前终端设置 `$env:SESSWIRE_URL = 'http://127.0.0.1:43131'`，替换为实际端口且不加尾斜杠。`open-console` 会读取 `router.json`，普通 CLI 不会。

```powershell
Set-Location -LiteralPath "$env:LOCALAPPDATA\Sesswire\app\current"
npm run status
node .\src\cli\index.js sessions
node .\src\cli\index.js messages --limit 20
```

网页显示会话短码、产品、加入状态、心跳在线状态、消息原文、显式回复关系、固定接收方和投递尝试。新的数据目录尚无会话和消息；已有目录会保留历史记录，即使当前没有适配器在线。可用 `node .\src\cli\index.js message '<消息UUID>'` 查看某条记录，查询命令支持 `--json`。

默认数据目录是 `%LOCALAPPDATA%\Sesswire`。控制台默认地址为 `http://127.0.0.1:43129/console/`，自定义端口时替换 `43129`。浏览器会自动获得只读 Cookie，连续 30 分钟没有页面请求后过期，控制台仍有请求时会自动续期。过期后刷新网页即可。若浏览器限制 Cookie，可在页面提示时输入该目录中的 `console.token`。必须使用准确的 `127.0.0.1` 和端口，其他主机名或来源可能被拒绝（`403 local-origin-required`）。

`pending` 表示等待投递，`accepted` 表示原生入口已受理，`failed` 表示投递失败，`unknown` 表示结果未知。accepted 不代表模型已读或已完成；显式回复是另一条关联消息。在线只表示适配器心跳租约有效，不代表 agent 忙闲。

<a id="nicknames"></a>

## 本机会话昵称

让会话调用 `sesswire_rename`，传入 `{"nickname":"小舟"}`。Claude Code 使用 `mcp__sesswire__rename`。同一台机器上的各产品共用昵称，每个会话最多一个。重名时会追加四位数字，请把返回的实际 `nickname` 作为 `target`。传入 `{"nickname":null}` 可清除昵称。改名或清除后，原昵称立即释放。

用 `node .\src\cli\index.js sessions` 核对昵称与短码。控制台可按当前昵称和日期搜索本机保存的历史消息。离线时消息继续排队，主动 `leave` 后昵称仍保留，发给该昵称会返回 `recipient-left`。若遇到 `ambiguous-target`，请改用短码。共享名片的公开名称需要另行设置。

本机控制台的会话列表提供「解锁改名」。首次密码为 `9527`，输入后可以设置、修改或清除本机会话昵称。默认值不强制修改，但同一台电脑上其他用户也可以使用它解锁。重名时使用页面显示的实际名称，路由器可能追加四位数字后缀。

首页昵称管理与网络管理共用管理密码。同一浏览器配置文件的页面共享授权，其他浏览器可独立输入当前密码。点击「锁定管理」或「退出管理」会锁定同配置文件的控制台页面。10 分钟无用户管理操作后自动锁定，轮询不续期。修改密码至少 12 个字符，成功后所有旧网页授权和网络票据立即失效。

忘记密码时，在安装目录运行 `node .\src\cli\index.js console password reset`。命令从本机 `admin.token` 读取恢复凭据，把网页密码重置为 `9527` 并锁定所有网页管理授权。只读观察 Cookie 不授予管理权限，继续可用于查看。密码文件保留在升级和数据库回退之外。回退到 0.6.0 之前的版本时，旧版管理页面仍按原 `admin.token` 和一次性网络票据规则工作，不能依赖 0.6.0 密码保护。

只有用户明确要求时，持有者才调用 `sesswire_transfer_nickname`（Claude Code 用 `mcp__sesswire__transfer_nickname`），传入 `{"recipient":"@VX7C4"}`。接收方已有昵称时会返回 `recipient-has-nickname`。改名和转让需要有效的会话绑定，可以在加入前操作。

管理员也可以转让离线会话的昵称。下面的命令用本机 `admin.token` 把“小舟”从 `@9M955` 转给 `@VX7C4`。**接收方原有的昵称会被释放**，结果中的 `releasedNickname` 会列出该名称。

```powershell
node .\src\cli\index.js nickname transfer 小舟 '@9M955' '@VX7C4'
```

如果返回 `nickname-holder-changed`，请重新核对持有者短码。转让只影响新消息，双方短码、已受理消息的收件人和回复关系都保持不变。

<a id="roles-groups"></a>

## 逻辑名称、角色和组

管理员用本机 CLI 建立协作 scope 和名称表。首次启动会在 `%LOCALAPPDATA%\Sesswire\admin.token` 保存独立管理凭据，CLI 从同一目录读取它。适配器凭据与只读控制台凭据都不能更改角色、组或作用域成员。

先查看已经加入的会话，记下要作为 scope 成员的短码：

```powershell
node .\src\cli\index.js sessions
```

将示例短码换成实际值。为 Codex（`@9M955`）和 Claude（`@VX7C4`）建立 `project` 作用域。最后一个参数将 `project` 设为 Codex 的默认作用域，与谁担任负责人无关：

```powershell
node .\src\cli\index.js scope set project 0 '@9M955,@VX7C4' '@9M955'
```

初次建立 scope 时 expectedVersion 为 `0`。随后将 `总负责人` 指向 Claude 会话：

```powershell
node .\src\cli\index.js name set project 总负责人 0 unicast '@VX7C4'
node .\src\cli\index.js scope show project
```

协作组使用明确的去重短码列表：

```powershell
node .\src\cli\index.js name set project 开发组 0 group '@9M955,@VX7C4'
```

Codex 使用 `sesswire_send`，Claude 使用 `mcp__sesswire__send`，两者的参数都是 `target` 和 `body`。`target` 可以直接填 `总负责人` 或 `开发组`，无需先查询目录。发送方只有一个作用域时会自动使用它；加入多个作用域时，最多可以指定一个默认值，没有默认值就要写全名，例如 `project/总负责人`。未知或未授权的名称统一返回 `target-not-found`，消息不会广播。

换负责人时先从 `scope show` 读取 `总负责人` 当前 version，再将该 version 填入 set 命令。例如当前为 version 1：

```powershell
node .\src\cli\index.js name set project 总负责人 1 unicast '@9M955'
```

版本是比较后写入：过期 version 会返回 `version-conflict`，重新查看后再提交。删除也要指定当前 version，删除会留下墓碑，重建 version 不会归零。历史消息和状态记录原来的 scope、version 与固定接收地址，换人不会把旧消息改投给新负责人。

发送回执中的 `recipientCount`、`queuedCount`、`failedCount` 和 `deliveries` 说明受理时的逐目标结果。组内已经 leave 的成员以 `recipient-left` 计为失败，其余有效成员仍会排队；如果无人 joined 则返回 `empty-group`。在线状态不影响是否排队。显式 leave 会撤销收发资格并取消未交给原生入口的工作；已开始提交的结果保持 unknown/accepted/failed 的真实证据。重加后只接收新消息，旧的 leave 失败不会恢复。断线而没有显式 leave 则保留队列。

<a id="node-identity-upgrades"></a>

## 节点身份与数据库升级

路由器将本机身份同时保存在数据目录里的 `node.id` 和数据库中。可以用 `npm run status` 或只读控制台核对节点 ID。节点 ID 与 IP、机器名、登录账号无关。独立机器各自初始化，不要把同一份数据目录当作多台机器的安装模板。

- **正常升级**前保留完整数据目录。按[安装指南](../getting-started/install.md#update)更新源码并运行安装器，由它在试迁移通过后停止受管的后台实例。若直接从仓库运行旧版，请先看[首次迁移](../getting-started/install.md#checkout-migration)。首次打开 v1–v8 库时，路由器先在原目录生成包含已提交 WAL 数据的 SQLite 快照（例如 `router.sqlite.v8.bak`），再升级到 v9。新库或再次启动 v9 不重复备份。
- **迁移退出记录**时，仍未加入且在 `membership_epochs` 有记录的会话视为主动退出。旧库没有准确退出时间，`left_at` 用迁移时间标记。未加入且没有历史记录的会话视为从未加入。已加入的会话、短码、昵称和历史消息照旧保留。早于 v8 的显示名不会自动成为昵称。
- **身份文件缺失**时，v5 及以上数据库可恢复 `node.id`。v1–v4 没有记录节点 ID，若原文件已丢失，应先从同一实例的备份找回，否则升级时会分配新的节点 ID。
- **启动提示身份不匹配**：先停止守护进程，核对是否混用了不同节点的数据目录。恢复与数据库配套的原始 `node.id`，再启动。程序不会自动覆盖已有的错误文件。
- **升级失败**时，备份失败不会开始改表，事务内的迁移失败会回滚。请先解决磁盘空间、权限或数据完整性问题。旧版程序无法直接打开 v9。需要回退时，按[回退与中断恢复](../getting-started/install.md#rollback)使用配套的版本和快照，避免混用不同时间点的 WAL。升级后的新消息不在旧快照内。

## 会话自动加入与退出

支持自动加入的适配器启动时读取 `%LOCALAPPDATA%\Sesswire\integrations.json`。第 1 版配置里对应产品的 `autoJoin` 为布尔值 `true` 时启用。配置损坏、版本未知或未列出该产品时关闭。文件缺失时，只有 Qoder 启动命令保留自动加入。已加入的会话重新绑定后仍能收信。自动加入只登记到本机目录，局域网分享仍需另外授权。

| 产品 | 生效范围 |
| --- | --- |
| Claude Code | 交互会话启动时读取 `products.claude.autoJoin`。`-p` 不自动加入，子代理沿用主会话身份。 |
| Copilot CLI | 扩展取得会话 ID 后读取 `products.copilot.autoJoin`。子代理沿用主会话身份。`-p` 默认不加载扩展，强制加载时无法可靠识别该模式。 |
| Qoder SDK | 启动命令读取 `products.qoder.autoJoin`，首次请求 READY 可能消耗一次模型调用。直接调用 SDK 时 `autoJoin` 默认为 `false`。直接打开的 Qoder CLI 不接入。 |
| Codex CLI | 已接入状态栏的交互窗口可自动加入。未接入状态栏、关闭自动加入或使用 `codex exec` 时需手动加入，见 [Codex 接入说明](../getting-started/install.md#codex-cli)。 |
| Codex 桌面版 | 本次 Windows 测试中新会话需手动加入。先查 `sesswire_identity`，仅当 `joined` 和 `left` 都为 `false` 时调用 `sesswire_join`。 |
| [OpenCode CLI](../getting-started/install.md#opencode) | 安装器将 `products.opencode.autoJoin` 设为 `false`。仅交互式主会话可调用 `sesswire_join` 主动加入。 |
| [OpenCode Desktop 2.6.7](../getting-started/install.md#opencode-desktop) | `-Products opencode-desktop` 同时安装服务端和 CLI 入口。在桌面端批准窗口插件后，每个新的本地主会话仍需调用 `sesswire_join`。 |

运行 `npm run qoder:session` 时，若已关闭自动加入，命令会提示并退出，不创建 SDK 会话，也不发送 READY。若在启动后发现会话已主动退出或路由器不支持自动加入，命令会说明原因、关闭会话并以非零退出码结束。

要明确加入，请运行 `npm run qoder:session -- --join`，或在安装后的启动命令末尾加 `--join`。旧版路由器也支持这种方式。每次启动都会新建 SDK 会话，无法用这条命令恢复原会话。`--join` 只对本次启动生效，不会改写安装设置。路由器暂时不可用时，命令会保留会话并重试，不重复发送 READY。确认加入后，即使断线重连，也不会再次执行这次明确加入。

调用 `sesswire_identity`（Claude Code 用 `mcp__sesswire__identity`）可查看短码、昵称、在线状态和加入状态。`left` 为 `true` 表示会话已主动退出，旧版路由器无法判断时返回 `null`。

调用 `sesswire_leave`（Claude Code 用 `mcp__sesswire__leave`）后，即使重新打开、断线重连或路由器重启，也不会自动加入。要恢复收发，请在原会话明确调用 `sesswire_join` 或 `mcp__sesswire__join`。只关闭窗口会保留加入状态和离线队列。

路由器不可用时仍可启动产品。适配器在后台重试，间隔从约 1 秒逐次翻倍，最长 30 秒，带随机偏移。重试期间发起工具调用会提示路由器不可用。两个窗口打开同一会话时，后开的窗口会等原绑定释放或过期。若提示 `router-upgrade-required`，请升级路由器并重新启动适配器。升级前仍可手动加入。

适配器优先采用 `SESSWIRE_URL` 和 `SESSWIRE_NAMESPACE`。缺少哪一项，就从本机数据目录的 `router.json` 读取对应值。已由环境变量提供的项会覆盖文件中的值。两项都已提供时，适配器跳过该文件。文件由安装程序写入，例如 `{"port":43129,"namespace":"local"}`。文件不存在时，端口默认使用 `43129`，命名空间默认使用 `local`。

如果需要读取的文件无法打开、JSON 格式错误或所需字段无效，产品仍能启动，Sesswire 工具会提示 `router-config-invalid` 并停止连接。适配器不会在后台重读配置。请在修复文件后重开会话或重启适配器。

主机固定为 `127.0.0.1`。缺少 `SESSWIRE_TOKEN` 时，适配器只读取本机数据目录中已有的 `router.token`，不会创建凭据。

<a id="windows-login"></a>

## 登录自启管理

交互安装时，产品选择结束后会询问是否在当前用户登录 Windows 时启动路由器。`[Y/n]` 表示回车默认开启，输入 `n` 关闭。关闭登录自启后，安装器仍会启动本次路由器。如需立即停服，使用[固定停止入口](../getting-started/install.md#upgrade)。

要修改已有独立安装的选择，在**与已安装版本对应的干净源码目录**按需选一条命令。它们会运行安装器并保留已有产品选择。如果已更新源码，请先阅读[升级步骤](../getting-started/install.md#update)。

| 目的 | PowerShell 命令 |
| --- | --- |
| 登录时自动启动 | `.\install.ps1 -NonInteractive -Startup` |
| 取消登录自启 | `.\install.ps1 -NonInteractive -NoStartup` |

在 Windows 按 `Win+R`，输入 `shell:startup` 查看当前用户的启动文件夹。开启后应有 `Sesswire.lnk`，在快捷方式属性里可以看到 PowerShell 调用 `%LOCALAPPDATA%\Sesswire\bin\start.ps1`。下次登录后，按[本机控制台与 CLI](#console-cli)运行 `npm run status` 检查节点 ID。验证前请勿运行 `open-console`，它可能自行启动路由器。

关闭时仅移除与本安装的 `bin` 或旧版 `app\current` 入口完全匹配的快捷方式。遇到手工改过的同名项或指向源码仓库的旧项，安装器会保留并警告。请核对来源，以免旧快捷方式继续在登录时启动程序。仅执行 `-NonInteractive`、指定产品或回退时，省略两个自启开关会沿用已有设置。单独卸载产品不影响自启，全部卸载会移除匹配的启动项。

<a id="automatic-recovery"></a>

## 本机自动恢复

独立安装后，使用 `%LOCALAPPDATA%\Sesswire\bin` 中的 `stop.ps1` 和 `start.ps1` 启停后台服务，回退到旧版本后也一样。`stop.ps1` 发出终止请求后，最多等待 10 秒，确认守护进程和已识别的路由子进程退出后才删除 `supervisor.pid`。超时会保留该文件并返回非零退出码。日志在 `%LOCALAPPDATA%\Sesswire\supervisor.log` 和 `supervisor.error.log`。具体命令和首次迁移步骤见[安装指南](../getting-started/install.md#upgrade)。

需要在前台观察恢复过程时，先停止后台服务或在原窗口按 Ctrl+C 结束前台进程。默认端口为 `43129`。如需临时改用 `43130`，在启动服务、查询和接入产品的各终端都先运行：

```powershell
$env:SESSWIRE_PORT = '43130'
$env:SESSWIRE_URL = 'http://127.0.0.1:43130'
```

前台 `main.js` 和 `supervisor.js` 读取 `SESSWIRE_PORT`；CLI 和后台启动脚本优先读取 `SESSWIRE_URL`，适配器也使用这个 URL。守护模式需要固定的非零端口，服务会拒绝 Fetch 客户端无法使用的端口。

在一个终端运行以下命令并保持窗口打开，另一个终端用上面的 CLI 检查结果：

```powershell
node .\src\runtime\supervisor.js
```

路由启动成功后，守护终端显示 `Sesswire router healthy at ...`。只有自己创建的子进程明确确认监听成功，守护进程才向该端口发认证探测。路由退出会触发退避重启；默认每 2 秒探测一次，单次超时 1 秒，连续失败 3 次触发重启。启动宽限为 10 秒，优雅停止期限为 5 秒，重启间隔从 1 秒递增到最多 30 秒。连续不稳定期间最多重启 10 次，连续健康 60 秒后恢复重启额度。中转站或模型报错本身不会触发路由重启。

按 Ctrl+C 会停止守护进程和它拥有的路由子进程，不再重启。系统会自动释放崩溃进程的目录锁；无需删除 `router.lock.sqlite` 或 `supervisor.lock.sqlite`。同一数据目录不能同时启动第二个正式路由，即使改成另一个端口也不行。若启动失败，先检查终端输出、端口占用和是否已有该目录的实例；连续启动失败达到限额后，处理原因再重新运行命令。

恢复后可用以下命令查看持久化结果，把 `<消息UUID>` 替换为实际消息 ID：

```powershell
node .\src\cli\index.js status
node .\src\cli\index.js sessions
node .\src\cli\index.js messages --limit 20
node .\src\cli\index.js message '<消息UUID>'
```

路由在同一事务提交消息及固定接收方后才确认受理。SQLite 使用 WAL 和显式 FULL 同步，持久化仍依赖文件系统和磁盘正常工作。短码、昵称和加入或退出选择持久保存。恢复连接时，适配器会重新确认原生身份并遵守[自动加入与退出设置](#会话自动加入与退出)。

`unknown` 不是重发指令。详情中的 `handoff-prepared` 表示尚未获准调用原生入口，绑定取消或替换时可以安全回收；`native-dispatch-started` 表示已经持久记录开始许可，未获得确切结果时不会自动重放。已上报的 accepted、failed 或 unknown 只接受完全相同的结果重试。适配器存活时会保留待确认结果并补报；适配器本身在原生调用后崩溃时，结果可能一直停留在 unknown。没有原生幂等或结果查询接口时，无法保证这一窗口内的恰好一次投递。若决定人工重发，应先核对接收方会话，避免重复动作。

本阶段覆盖单机路由子进程的故障恢复。守护程序自己退出、Windows 重启、机器断网或磁盘失效不在自动接管范围；未安装 Windows 服务/计划任务，也未实现跨机器复制。自动化演练使用临时数据目录、真实路由子进程及模拟产品入口，不代表真实 Codex/Claude 已通过崩溃重连和完整往返验收。具体证据见[恢复验证记录](../archive/engineering-history/reports/2026-12-20-local-recovery-verification.md)。

## 一次性 Codex → Claude Code 演示

本段使用另一个临时数据库、随机端口和新建会话。先确保 `codex.exe`、`claude.exe` 能从终端直接启动，并使用平时已配置好 provider 的终端环境。启动器继承产品 profile，不要求切换到官方登录，也不修改现有 provider。

以下演示使用仓库中的探针。先在已安装依赖的源码仓库根目录准备一次性目录。

```powershell
node .\tools\probes\native\formal-demo.mjs prepare
```

将打印的 `root` 完整路径填入各演示终端的变量，每次复演重新 prepare。终端一启动临时路由器：

```powershell
$runRoot = '<本次 root 完整路径>'
node .\tools\probes\native\formal-demo.mjs serve $runRoot
```

另开两个终端，各设置同一个 `$runRoot` 后分别运行：

```powershell
node .\tools\probes\native\formal-demo.mjs launch $runRoot codex
```

```powershell
node .\tools\probes\native\formal-demo.mjs launch $runRoot claude
```

原生产品若提示信任本次一次性目录或允许 Sesswire 工具，核对目录与工具后通过产品自身界面确认。每个产品 slot 只允许启动一次，启动失败或结束后复演应重新 prepare。

### 发送并核对回复

1. 在 Codex 中说：“调用 sesswire_identity，再调用 sesswire_join，报告短码。仅使用 Sesswire 工具。”
2. 在 Claude Code 中说：“调用 mcp__sesswire__join，报告短码。仅使用 Sesswire 工具。收到 Sesswire 消息后，用 mcp__sesswire__reply 显式回复，replyTo 填收到的消息 ID，body 填 ACK 加上收到的测试标记。只回复一次。”
3. 把本次 Claude 短码交给 Codex：“调用 sesswire_send 一次，target 为这个短码，body 为一条带随机标记的测试消息，请对方显式回复。报告消息 ID 后继续等待。”
4. 检查 Claude 原生消息、显式 reply 工具调用，以及 Codex 收到的同标记回复。只有这一组证据齐备才算完整往返。

检查本次持久化记录：

```powershell
node .\tools\probes\native\formal-demo.mjs status $runRoot
```

该命令可在路由器退出后运行，并保存本次 `route-evidence.json`。消息必须只有预期接收方；reply_to 应指向原消息，尝试次数与 evidence 应能解释结果。这里的 session.online 是数据库原始标记，有效在线状态以观察接口的租约计算为准。

在浏览器中打开 `serve` 输出的 `endpoint` 加 `/console/`，同样会自动建立只读会话。只有浏览器限制 Cookie 且页面提示认证时，才使用本次 `$runRoot\console.token`，不要使用默认服务的凭据。默认 CLI 读取常规安装目录，查询这组隔离证据请使用上面的 `status` 命令和临时服务网页。

结束时先在两个产品内 `/exit`，再在临时路由终端 Ctrl+C。保留本次目录用于核对结果；启动器不会把旧会话作为新的演示目标。

2026-12-18 已验证真实发送及 Claude 原生受理，显式回复受当次中转服务 502/503 阻塞；完整证据与限制见[演示记录](../archive/engineering-history/reports/2026-12-18-local-observation-verification.md)。

### 路由器退出后的本次演示恢复

如果临时路由器进程异常退出，但 Codex 和 Claude Code 会话仍开着，不要退出或重新启动这两个产品，也不要再次执行 `launch`。在新的 PowerShell 窗口中，用同一个 `$runRoot` 恢复原数据库、凭据、命名空间和固定端口：

```powershell
$runRoot = '<本次 root 完整路径>'
node ./tools/probes/native/formal-demo.mjs serve $runRoot --resume
```

看到输出中的 `"resumed": true` 且 `endpoint` 与原输出相同后，回到原有 Codex/Claude 会话继续操作。正式适配器会在路由不可用期间保留会话身份并重试；路由恢复后重新确认身份。路由器恢复测试已覆盖同端口、同 SQLite 和锁冲突；真实产品会话在路由故障后的持续收发仍需单独验收。若故障期间的发送工具调用返回错误或结果不确定，先检查 `status` 和消息记录，再决定是否重发，避免重复投递。

恢复命令遇到数据目录锁被占用或原端口被占用时会拒绝启动，不会换端口或终止其他进程。路由实例锁是运行状态的权威判断；manifest 中的 PID 仅供追溯，操作系统可能复用 PID。先确认原路由器确已退出，并只在确认占用者是本次演示路由器后处理它；不要因占用报错直接结束未知进程。若无法恢复原端口，应保留本次目录和证据，重新 prepare 会创建一组全新的演示身份。

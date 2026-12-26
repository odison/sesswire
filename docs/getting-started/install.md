# Sesswire Windows 安装与启用

在 Mac 上请使用 [macOS 前台运行指南（待实机验证）](../operations/macos.md)。下面的安装脚本和后台启停命令仅适用于 Windows。

在同一台 Windows 电脑上，用 Codex CLI 向 Claude Code、GitHub Copilot CLI 或 Qoder CLI SDK 会话发送一条测试消息，再收到对方的回复。第一次只需要两个会话的短码，不需要配置角色或组。

## 1. 安装并启动

准备好 Windows PowerShell、Node.js 24 或更高版本及 npm。确认要接入的产品能用你原有的账号或中转服务正常对话。下面每个新终端都从 **Sesswire 仓库根目录**（含 `install.ps1` 和 `package.json`）开始。

```powershell
.\install.ps1 -Startup
```

脚本会运行 `npm ci` 和 `npm test`、初始化本机凭据、写入当前用户环境变量并启动后台守护进程。**安装成功后直接进入第 2 步**，不用再安装依赖或运行 `npm start`。Node.js 可能提示 `node:sqlite` 仍为实验功能；以自检和启动结果为准。

- `-Startup` 在当前用户的 Windows 启动文件夹中创建 `Sesswire.lnk`，登录时启动守护进程。首次安装不需要自动启动时，改用 `.\install.ps1`。省略参数不会移除已经创建的快捷方式。
- 如果 PowerShell 阻止直接运行脚本，可用 `powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Startup`。
- 需要定制端口和命名空间时，在首次安装命令中加入 `-Port 43130 -Namespace local`。安装后换端口、移动目录或升级的步骤见第 6 节。

默认用户环境变量是 `SESSWIRE_URL=http://127.0.0.1:43129`、`SESSWIRE_NAMESPACE=local` 和从本机 `router.token` 读取的 `SESSWIRE_TOKEN`。后者只用于连接本机路由器，无需粘贴到对话或配置示例中。安装脚本不会修改产品的登录信息，也不会自动注册 Codex MCP 或加载 Claude 插件。

## 2. 确认路由器在线

完全退出并重新打开终端和要接入的产品，让它们继承新的用户环境变量。回到仓库根目录：

```powershell
npm run status
npm run open-console
```

默认控制台是 `http://127.0.0.1:43129/console/`。浏览器直接打开 `http://127.0.0.1:43129/` 也会跳转到这里。如果旧版服务在根路径返回 `{"error":"unauthorized"}`，请直接打开带 `/console/` 的完整地址。

打开控制台时，浏览器会自动取得 30 分钟的只读会话。若浏览器限制 Cookie，可在页面提示时输入 `%LOCALAPPDATA%\Sesswire\console.token`。请保留 `127.0.0.1` 和实际端口，改用 `localhost` 或其他主机名可能收到 `403 local-origin-required`。

首次启动时会话列表为空是正常的。查看控制台和 CLI 不会让任何会话加入 Sesswire。

## 3. 接入两个会话

在一个终端启动 Codex，再另开终端选择 Claude Code、Qoder 或 Copilot。测试期间保持两个会话运行。如果产品提示信任工作区、加载本地插件或允许一次工具调用，在产品内核对路径和工具后确认。

### Codex CLI

下面的命令仅为本次启动配置 MCP。它显式将三个 Sesswire 变量传给 MCP 子进程，并让入站 `queue` 命令使用同一个 Codex 程序和可选的 `CODEX_HOME`：

```powershell
$adapter = (Resolve-Path -LiteralPath '.\src\adapters\codex-mcp.js').Path.Replace('\', '/')
$env:CODEX_COMMAND = (Get-Command codex.exe -ErrorAction Stop).Source
$mcpEnv = "'SESSWIRE_URL','SESSWIRE_TOKEN','SESSWIRE_NAMESPACE','CODEX_COMMAND'"
if ($env:CODEX_HOME) { $mcpEnv += ",'CODEX_HOME'" }
& $env:CODEX_COMMAND -a on-request `
  -c "mcp_servers.sesswire.command='node'" `
  -c "mcp_servers.sesswire.args=['$adapter']" `
  -c "mcp_servers.sesswire.env_vars=[$mcpEnv]" `
  -c 'mcp_servers.sesswire.required=true'
```

`codex.exe` 需在 PATH 中，且支持 `queue`。若使用自定义可执行文件，可将 `$env:CODEX_COMMAND` 设为它的绝对路径。示例使用 TOML 单引号字符串，请从路径不含单引号的仓库运行。需要长期使用时，可将同一组 `mcp_servers.sesswire` 设置合并到已有 Codex 配置中，使用适配器绝对路径并保留原有的模型、中转服务和其他 MCP 设置。

在 Codex 中输入：

```text
调用 sesswire_identity，再调用 sesswire_join，报告本会话的短码和 joined 状态。
```

确认 `joined` 为 `true`。如需发现其他会话，可调用 `sesswire_directory`；已知短码时可直接发送。

如果 `/mcp verbose` 列出了 Sesswire 的 7 个工具，模型却找不到它们，可先用 `codex features list` 确认当前版本提供 `mcp_lazy_stdio_startup`。用上面的命令重新启动时，在 `-a on-request` 后面加上 `--disable mcp_lazy_stdio_startup`。本机使用 Codex CLI 0.177.4 这样启动后，模型成功调用了工具。该参数只影响本次启动。

### 选择 A：Claude Code

```powershell
$plugin = (Resolve-Path -LiteralPath '.\src\adapters\claude-code').Path
claude --plugin-dir $plugin
```

在 Claude Code 中输入：

```text
调用 mcp__sesswire__join，报告短码和 joined 状态。收到下一条带 SW-TEST 标记的测试消息后，用 mcp__sesswire__reply 回复一次，replyTo 填原消息 ID，body 按消息要求填写。
```

Claude 的 `join` 直接返回短码，不需要单独查询身份。列出会话用 `mcp__sesswire__sessions`，发送用 `mcp__sesswire__send`，查询状态用 `mcp__sesswire__status`，参数为 `messageId`。

### 选择 B：Qoder CLI SDK（实验性）

如果还没有安装和登录 Qoder CLI，先运行：

```powershell
npm install -g @qoder-ai/qodercli
qodercli login
```

SDK 会话没有交互式工具审批界面。要测试回信，请在启动前仅预先允许回复工具：

```powershell
$env:SESSWIRE_QODER_ALLOWED_TOOLS = 'mcp__sesswire__sesswire_reply'
npm run qoder:session
```

这会启动一个独立的 SDK 会话，自动加入 Sesswire 并在终端打印短码，不会附着到已打开的 Qoder 桌面窗口。此设置只在当前 PowerShell 及其子进程中生效。只收消息时，可在新终端直接运行 `npm run qoder:session`；还需要主动发信时，启动前在允许列表末尾追加 `,mcp__sesswire__sesswire_send`。

<a id="copilot"></a>

### 选择 C：GitHub Copilot CLI（实验性）

在仓库中直接加载插件。扩展通过相对路径导入 `src/adapters/session-client.js`，单独复制 `copilot` 目录会缺少这个文件。

```powershell
$plugin = (Resolve-Path -LiteralPath '.\src\adapters\copilot').Path
copilot --experimental --plugin-dir $plugin
```

按提示确认工作区和扩展启动权限。在 Copilot 中输入“调用 `sesswire_join`，报告本会话的短码和 joined 状态。”保持这个会话打开，继续第 4 步。投递状态 `accepted` 表示 Copilot 返回了入队消息 ID，模型是否处理需要另行核对。

在 Copilot 终端里输入 `/model` 可以切换本会话的模型。若要换到另一个终端，先用 `/session id` 记下 Copilot 会话 ID，再用 `/exit` 退出。回到仓库根目录，将下面的 `<session-id>` 替换为该 ID，保留引号。这里要用 Copilot 的原生 ID，Sesswire 短码仅用于路由。

```powershell
$plugin = (Resolve-Path -LiteralPath '.\src\adapters\copilot').Path
copilot --experimental --plugin-dir $plugin --resume='<session-id>'
```

按提示确认扩展启动，再调用 `sesswire_identity`。已加入的会话会沿用原短码，离线期间排队的消息会继续投递。

使用 `-p` 单次运行时，先在当前 PowerShell 设置 `$env:GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS = 'true'`，并预先批准扩展启动和所需工具。下面的离线测试脚本会在子进程中设置该变量，只预先允许 `extension-launch(plugin:sesswire:sesswire)`、`custom-tool(sesswire_identity)`、`custom-tool(sesswire_join)` 和 `custom-tool(sesswire_reply)`。

```powershell
node .\tools\probes\native\copilot-smoke.mjs
```

该脚本检查忙碌时的 PING 入队和关联 PONG。退出后，它向同一短码发送一条离线消息，立即用 `--resume` 恢复会话，检查原生 ID、地址、短码和加入状态是否保留，并确认离线消息只投递一次。

如需验证交互式空闲收信，在 Windows 上使用已安装 `pywinpty` 的 Python 和英文界面的 Copilot CLI，运行以下命令。

```powershell
node .\tools\probes\native\copilot-idle.mjs
```

两项测试都使用临时配置、独立路由器和本地模拟模型，已在 Copilot CLI 1.0.129 上通过。扩展通过本地长连接通知路由器释放绑定。若连接未能建立，异常退出后可能需要等待默认的 30 秒租约到期才能恢复。

## 4. 用短码验证第一次往返

把下面的 `@ABCDE` 替换为接收方的短码。每次复测换一个标记，例如 `SW-TEST-7C42`。在 Codex 中输入：

```text
只调用一次 sesswire_send，target 为 @ABCDE，body 为“PING SW-TEST-7C42。请用 Sesswire 的回复工具关联这条消息，正文只写 PONG SW-TEST-7C42，只回复一次。”报告发送消息 ID。收到回复后报告回复正文和消息 ID，不要再次回信。
```

Claude 使用 `mcp__sesswire__reply`，参数为 `replyTo` 和 `body`。Qoder、Copilot 和 Codex 使用 `sesswire_reply`，参数为 `message_id` 和 `body`。回复都应引用收到的原消息 ID。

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

## 6. 停止、升级和故障排查

后台模式用 `npm run stop` 停止，用 `npm run start:background` 恢复。查看日志：`%LOCALAPPDATA%\Sesswire\supervisor.log` 和 `supervisor.error.log`。如果只需前台调试，先停后台服务，再执行 `npm start`，结束时在原窗口按 Ctrl+C。前台进程读取 `SESSWIRE_PORT`；使用自定义端口时，应同时设置 `SESSWIRE_URL` 和 `SESSWIRE_PORT`，详见[运维指南](../operations/windows.md)。

**移动仓库、升级或换端口**：先退出适配器会话，记下原端口和 `SESSWIRE_NAMESPACE`，在旧目录运行 `npm run stop`。移动或更新后，从新仓库根目录重新安装，保留原端口和命名空间；如需换端口，只改 `-Port`。例如原来使用默认设置且已启用登录自启：

```powershell
.\install.ps1 -Port 43129 -Namespace local -Startup
```

`-Startup` 会更新快捷方式路径。如果原来未启用且不需要自启，可省略。同步更新 Codex MCP、Claude 插件等配置中保存的绝对路径，再完全重开终端和产品。保留 `%LOCALAPPDATA%\Sesswire` 中的 `router.sqlite`、`node.id` 和本机凭据，避免丢失历史、名称和稳定短码。

| 现象 | 排查步骤 |
| --- | --- |
| 找不到工具、`session-not-observed` 或 `SESSWIRE_TOKEN must contain at least 32 characters` | 完全重开终端和产品，核对第三步的适配器路径、MCP `env_vars` 和插件加载情况。 |
| `session-not-joined` | 在 Codex、Copilot 或 Qoder 中调用 `sesswire_join`，在 Claude 中调用 `mcp__sesswire__join`。 |
| `target-not-found` | 先用短码测试，再检查作用域、默认值和名称拼写。 |
| `recipient-left` | 让接收方重新加入，或由管理员更新名称映射。 |
| `version-conflict` | 用 `node .\src\cli\index.js scope show project` 查当前版本再修改。 |
| 页面没有本次消息 | 确认浏览器、CLI 和适配器都连接本次路由器的地址和端口。 |

旧版单机数据库在首次启动新版时会自动备份并升级到 v5。关于备份文件位置、节点 ID 不匹配和回退，见[节点身份与数据库升级](../operations/windows.md#node-identity-upgrades)。

<a id="uninstall"></a>

## 7. 卸载

先退出 Codex、Claude Code、Qoder 等产品中的 Sesswire 会话，并在 Sesswire 仓库根目录运行：

~~~powershell
npm run stop
~~~

然后从各产品配置中移除手动添加的 Sesswire MCP 或插件项。只删除 Sesswire 自己的配置，不要覆盖产品中其他 MCP、插件或模型设置。接着清理当前用户的登录自启快捷方式和安装脚本设置的环境变量：

```powershell
$shortcut = Join-Path ([Environment]::GetFolderPath('Startup')) 'Sesswire.lnk'
if (Test-Path -LiteralPath $shortcut) { Remove-Item -LiteralPath $shortcut }
foreach ($name in 'SESSWIRE_URL', 'SESSWIRE_TOKEN', 'SESSWIRE_NAMESPACE') {
  [Environment]::SetEnvironmentVariable($name, $null, 'User')
}
```

关闭旧终端后可移除源码目录。这些步骤保留 `%LOCALAPPDATA%\Sesswire` 中的节点身份、短码、消息记录、名称配置和本机凭据。只有确定不再需要这些数据时，才运行 `Remove-Item -LiteralPath (Join-Path $env:LOCALAPPDATA ("Sesswire")) -Recurse -Force` 删除整个数据目录；删除后相关历史和身份无法恢复。独立安装的 Qoder CLI 等产品不会随 Sesswire 一同卸载。

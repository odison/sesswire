# Windows 原生接口探针

这些探针只验证逐调用身份和原生入站前提，不包含 Sesswire 路由器。所有日志、工作目录与产品 profile 放入一次性测试目录；不复制登录文件、不读取现有 transcript、不修改用户常用配置。原生交互、正常登录、目录信任、插件与 Channel 确认由测试者在新终端完成。

## 安装与无需登录的检查

在仓库根目录运行，依赖固定为本机已通过 smoke 的 SDK 1.32.2：

~~~powershell
npm install --prefix ./tools/native-probe --ignore-scripts --save-exact @modelcontextprotocol/sdk@1.32.2
npm ls --prefix ./tools/native-probe --depth=0
node --check ./tools/native-probe/codex.mjs
node --check ./tools/native-probe/channel.mjs
node --check ./tools/native-probe/cc-mod/hooks/register.js
node ./tools/native-probe/codex-smoke.mjs
node ./tools/native-probe/smoke.mjs
~~~

Codex smoke 验证原始 MCP 身份字段、冲突和有上限的等待；Channel smoke 验证 MCP/本机 HTTP 写入及显式观察工具。它们均未启动产品、调用模型或证明终端收信。HTTP 202 中的 native_receipt 始终为 unknown，transport write 不能作为 Claude 原生受理证明。

## 准备与独立登录

~~~powershell
./tools/native-probe/prepare.ps1
~~~

命令打印唯一的 ProbeRoot，并建立 workspace、codex-home、cc-config、mcp-a.json、mcp-b.json 和 prepared.json。A/B 共用一个产品 profile 和工作目录，使用不同证据文件。根目录位于 %LOCALAPPDATA%/Sesswire/native-probe/UUID；本机 Codex 不允许在系统 TEMP 中创建 helper 二进制，所以此处不用 TEMP。JSON 使用 UTF-8 无 BOM，兼容 Windows PowerShell 5 的读写。

为每个产品打开一个**新的 PowerShell**，先粘贴以下公共准备，再选择对应的认证命令。把路径替换为 prepare 打印的完整路径。清除变量仅作用于这个新终端；关闭终端即可结束其环境。

~~~powershell
$probeRoot = '<prepare 打印的完整路径>'
$authNames = @('OPENAI_API_KEY', 'CODEX_ACCESS_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN')
foreach ($name in $authNames) { [Environment]::SetEnvironmentVariable($name, $null, 'Process') }
~~~

Codex 认证终端：

~~~powershell
$env:CODEX_HOME = Join-Path $probeRoot 'codex-home'
codex login status
codex login
~~~

Claude Code 认证终端：

~~~powershell
$env:CLAUDE_CONFIG_DIR = Join-Path $probeRoot 'cc-config'
claude auth status
claude auth login
~~~

不要读取、打印或复制常用 profile 的凭证。登录命令如果不能完成就记录实际阻塞，不注入 key，也不改变全局认证配置。登录完成后，在同一隔离 profile 中执行后面的启动步骤。

## 原生独立启动

必须实际验证直接启动产品的路径，不能只证明辅助脚本能开会话。以下直接命令使用 PowerShell 7.3+ 的原生参数传递，保留 Codex 配置中的引号。每个新终端重复公共准备并设置对应 profile；A/B 使用相同 ProbeRoot，将 slot 分别设为 a、b。

Codex 的 A/B 终端各执行：

~~~powershell
$PSNativeCommandArgumentPassing = 'Standard'
$env:CODEX_HOME = Join-Path $probeRoot 'codex-home'
$slot = 'a'
$prepared = Get-Content -LiteralPath (Join-Path $probeRoot 'prepared.json') -Raw | ConvertFrom-Json
$probeDirectory = $prepared.probeDirectory
$nodeConfig = 'mcp_servers.sesswire_probe.command=' + ($prepared.nodePath.Replace([char]92, [char]47) | ConvertTo-Json -Compress)
$argumentConfig = 'mcp_servers.sesswire_probe.args=' + (@((Join-Path $probeDirectory 'codex.mjs').Replace([char]92, [char]47), (Join-Path $probeRoot "codex-$slot.jsonl").Replace([char]92, [char]47)) | ConvertTo-Json -Compress)
$codexArguments = @('--no-daemon', '--no-alt-screen', '-C', (Join-Path $probeRoot 'workspace'), '-s', 'read-only', '-a', 'never', '-c', $nodeConfig, '-c', $argumentConfig, '-c', 'mcp_servers.sesswire_probe.required=true')
codex @codexArguments
~~~

Claude Code 先在隔离认证终端验证 mod，然后在 A/B 新终端分别启动：

~~~powershell
$env:CLAUDE_CONFIG_DIR = Join-Path $probeRoot 'cc-config'
$prepared = Get-Content -LiteralPath (Join-Path $probeRoot 'prepared.json') -Raw | ConvertFrom-Json
$probeDirectory = $prepared.probeDirectory
claude plugin validate (Join-Path $probeDirectory 'cc-mod') --json
$slot = 'a'
Set-Location -LiteralPath (Join-Path $probeRoot 'workspace')
claude --strict-mcp-config --mcp-config (Join-Path $probeRoot "mcp-$slot.json") --plugin-dir (Join-Path $probeDirectory 'cc-mod') --dangerously-load-development-channels server:sesswire-probe-channel
~~~

保持交互模式，完成产品自己的确认。不要使用 -p、bare、safe 或绕过工具审批的参数代替这个实验。参数被拒绝或 Channel 被 policy/provider 禁用时记录原始状态；不能凭版本号宣称已加载。

2026-12-16 本机隔离 profile 中的 plugin validate --json 退出 0、success=true，识别 session.start、精确 tool.call 匹配、$.session.id 与 $.tool.register。它还报告缺少 author 的警告，以及仅针对插件目录提交的 LICENSE/icon finding；本实验未请求目录提交检查。静态检查不能证明运行时身份工具已加载。当前官方 mod 回调顺序为 ($, e, next)，read-only 注册字段为 isReadOnly。

辅助启动器是可选便利入口，支持 Windows PowerShell 5，并保留原生 JSON 参数引号。每个新终端完成公共准备后运行：

~~~powershell
& '<仓库路径>/tools/native-probe/start-session.ps1' -ProbeRoot $probeRoot -Product codex -Slot a
& '<仓库路径>/tools/native-probe/start-session.ps1' -ProbeRoot $probeRoot -Product claude -Slot b
~~~

上面两条是分别在各自终端使用的例子。启动器校验 prepared.json 和固定子目录，用当前进程的产品 profile，运行期间清除五个显式认证变量，结束时在 finally 恢复环境与目录；它不自动登录或打开窗口。恢复旧测试会话时追加 -Resume '<精确 UUID>'；该参数只接受 UUID。

## 身份与 Codex queue

在 Codex A/B 中分别要求：“调用 sesswire_identity 一次，逐字报告工具返回的 threadId、sessionId、windowId、itemId；不要从名称或工作目录推断身份。”日志只保留允许字段、时间与固定事件。两条 threadId 应来自各自本次工具结果。字段缺失或 conflict=true 时记 identity-unproven，停止投递。

在第三个新测试 PowerShell 中执行公共准备，并设置同一 CODEX_HOME。thread UUID 必须来自本次 A 的 sesswire_identity 结果：

~~~powershell
$env:CODEX_HOME = Join-Path $probeRoot 'codex-home'
$probeThreadUuid = '<本次 A 工具实际返回的 threadId UUID>'
$marker = 'sesswire-idle-' + [guid]::NewGuid().ToString('N')
$queueStarted = Get-Date -Format o
codex queue --thread $probeThreadUuid --message $marker
$queueExitCode = $LASTEXITCODE
$queueFinished = Get-Date -Format o
~~~

每个 marker 只调用一次 queue，不加 --resume、--last 或自动重试。保存起止时间、退出码、非敏感状态，以及 A 终端实际出现 marker 的时间。退出 0 只证明原生排队；最多观察 30 秒，超时记“未观察到”，不推断确定丢失。超时或回执丢失记 outcome-unknown；重跑会生成新的原生 client ID。

空闲实验后，要求 A：“严格连续调用六次 sesswire_wait，每次 milliseconds=5000，然后停止。不要增加调用次数。”在六次有上限的等待期间，第三终端生成一个新 marker 并只 queue 一次。记录消息出现在当前 turn、工具间隙、空闲或下一 turn；未按提示调用六次工具则记实验无效。

离线实验先正常退出 A，确认其探针进程结束，保持 B 运行。向 A 的已观察 UUID 只排队一次新 marker，再在原 A 测试终端用原来的配置恢复：

~~~powershell
codex @codexArguments resume $probeThreadUuid
~~~

恢复后再次调用 identity，记录 UUID 是否延续以及 marker 到达时机。不要用 B 的结果推导 A 已收到。

## Claude Code identity 与 Channel

在 A/B 各检查 /mcp、启动 Channel notice 和 identity 工具。运行时生成的 cc-mod/.claude-plugin/types/claude-code/index.d.ts 如存在，核对 session.id API。提示：“调用 mcp__sesswire-probe__identity 一次，报告原样 sessionId。”此工具每次调用 $.session.id()，不缓存启动身份、不接受模型提供来源 ID。

记录初始 identity；同进程 /clear 后再次调用；/mcp reconnect 后再次调用；正常退出并用 --resume '<旧测试 UUID>' 明确恢复后再调用。直接恢复需重复相同 --strict-mcp-config、--mcp-config、--plugin-dir 和 Channel 参数。记录实际变化，不预设每个动作必然换 ID。A/B 同目录的结果单独记录。

向空闲 A 投递一个 marker 时，在第三个已完成公共准备的 PowerShell 中运行：

~~~powershell
$ready = Get-Content -LiteralPath (Join-Path $probeRoot 'ready-a.json') -Raw | ConvertFrom-Json
$marker = 'sesswire-cc-idle-' + [guid]::NewGuid().ToString('N')
$body = @{ message_id = $marker; text = 'Sesswire disposable ingress test. Call observe with this event message_id.' } | ConvertTo-Json
$httpStarted = Get-Date -Format o
Invoke-WebRequest -UseBasicParsing -Uri ('http://127.0.0.1:' + $ready.port + '/in') -Method Post -ContentType 'application/json' -Body $body
$httpFinished = Get-Date -Format o
~~~

请求只发一次，不因没有终端响应而重试。分别记录 http-ingress、channel-transport-write、终端可见、model-observation-tool 的时间。HTTP 202 仍为 native_receipt=unknown；明确调用 observe 只证明该测试会话观察到 marker，不代表业务任务完成，也不是正式产品强制回执。

忙时要求测试 CC 执行次数明确、有上限的只读工具操作，期间发送两个不同 marker，记录是否在后续 turn 批量出现。对 A/B 各自的 ready 端口各发一次新 marker，检查是否串会话。正常退出 A 后确认进程退出和端口关闭；旧 ready 文件不代表服务在线。若探针成为孤儿，先记生命周期失败，不继续声称 offline 行为已通过。

## 证据、热接入与退出

记录每个场景的产品版本、时区、起止时间、命令、唯一 marker、JSONL 路径、终端观察和 proven/failed/unproven。报告不要包含凭证、整份 transcript 或未经筛选的协议请求。未经原生运行的实验保持 unproven；smoke、静态验证和配置读取不能替代终端与模型证据。

“预先配置探针后，用户独立原生启动”与“完全未配置的已打开会话热接入”分别验证。后者尚未证明：只能在新的隔离原生会话尝试产品公开的配置加载或 MCP 重连；若需恢复/重启，记录该要求。不做按键注入或替身会话，也不删除独立启动支持要求。

正常退出所有测试会话，检查各 ready 文件中记录的 PID 是否仍存在，并核对监听端口；不要终止其他槽位或常用会话。关闭测试终端后，用资源管理器打开 %LOCALAPPDATA%/Sesswire/native-probe，只删除与本次输出 ProbeRoot 完全一致的 UUID 目录。日志、profile 和登录状态均在该目录内；无需运行递归删除命令。

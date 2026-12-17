# Windows 原生接口探针

这些探针只验证逐调用身份和原生入站前提，不包含 Sesswire 路由器。日志和工作目录放入一次性测试目录；探针启动器不复制登录文件、不读取现有 transcript、不直接修改用户常用配置。原生交互、目录信任、插件与 Channel 确认由测试者在新终端完成。

**已有中转站或网关配置时，推荐显式使用 `-ProfileMode current`。** 该模式继承启动终端的全部环境和当前产品 profile，包括 CODEX_HOME、CLAUDE_CONFIG_DIR、key、token、base URL 与 provider 变量；探针启动器不读取、复制或打印凭证，也不清除或覆盖环境变量。它仍在准备好的 workspace 中新建测试会话，使用一次性 MCP 参数和 A/B 证据路径。`isolated` 是可选隔离路径，并保留为脚本默认值以兼容已有调用；省略参数不会使用当前配置。

官方账号登录状态只是诊断信息。现有 provider 能否用于本实验，要以新测试会话的真实模型和原生身份结果为准；通常先调用本次 identity 工具，polling 的新鲜空闲会话变体也可由实际原生注册与后续同 UUID 的模型 observe 闭环确认，具体步骤见末节。不能把官方 OAuth 状态作为统一前提。Claude Code Channel 是否支持该 provider 还需单独取得运行时证据。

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

## 准备与现有 provider

~~~powershell
./tools/native-probe/prepare.ps1
~~~

命令打印唯一的 ProbeRoot，并建立 workspace、codex-home、cc-config、mcp-a.json、mcp-b.json 和 prepared.json。A/B 共用工作目录，使用不同证据文件；current 模式沿用同一个已配置的产品 profile，isolated 模式使用准备目录中的产品 profile。根目录位于 %LOCALAPPDATA%/Sesswire/native-probe/UUID；本机 Codex 不允许在系统 TEMP 中创建 helper 二进制，所以此处不用 TEMP。JSON 使用 UTF-8 无 BOM，兼容 Windows PowerShell 5 的读写。

为每个产品打开一个**已具备现有 provider 配置的新 PowerShell**，粘贴以下公共准备。把路径替换为 prepare 打印的完整路径。current 模式下不要设置空白 CODEX_HOME/CLAUDE_CONFIG_DIR，不要清除认证或 provider 环境变量，也不需要先完成官方账号登录。

~~~powershell
$probeRoot = '<prepare 打印的完整路径>'
~~~

保持 A/B 与 queue 终端使用相同的 provider/profile 环境。若配置只在另一个终端中临时设置，应使用正常的 provider 启动方式建立这些新终端；不要为此读取、打印或复制凭证。

## 可选的隔离 profile

只有主动选择 `-ProfileMode isolated` 时才使用本节。该路径不继承现有产品 profile 或下列五个显式认证变量，适合单独测试正常认证。每个新测试终端先运行公共准备，再执行：

~~~powershell
$authNames = @('OPENAI_API_KEY', 'CODEX_ACCESS_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN')
foreach ($name in $authNames) { [Environment]::SetEnvironmentVariable($name, $null, 'Process') }
~~~

Codex 隔离认证终端：

~~~powershell
$env:CODEX_HOME = Join-Path $probeRoot 'codex-home'
codex login status
codex login
~~~

Claude Code 隔离认证终端：

~~~powershell
$env:CLAUDE_CONFIG_DIR = Join-Path $probeRoot 'cc-config'
claude auth status
claude auth login
~~~

不要读取、打印或复制常用 profile 的凭证。隔离登录命令如果不能完成就记录这一可选路径的实际阻塞，不注入 key，也不改变全局认证配置。隔离路径不能作为现有中转站路径的登录前提。登录完成后，在同一隔离 profile 中执行后面的启动步骤；脚本仍保留原有隔离行为，不保证清除所有 provider/base URL 变量。

## 原生独立启动

必须实际验证直接启动产品的路径，不能只证明辅助脚本能开会话。以下直接命令使用 PowerShell 7.3+ 的原生参数传递，保留 Codex 配置中的引号。每个已配置 provider 的新终端只重复公共准备；current 路径不设置空白 profile、不清除认证或 provider 变量。A/B 使用相同 ProbeRoot 和 provider/profile 环境，将 slot 分别设为 a、b。选择 isolated 路径时，才先按上一节设置对应隔离 profile。

Codex 的 A/B 终端各执行：

~~~powershell
$PSNativeCommandArgumentPassing = 'Standard'
$slot = 'a'
$prepared = Get-Content -LiteralPath (Join-Path $probeRoot 'prepared.json') -Raw | ConvertFrom-Json
$probeDirectory = $prepared.probeDirectory
$nodeConfig = 'mcp_servers.sesswire_probe.command=' + ($prepared.nodePath.Replace([char]92, [char]47) | ConvertTo-Json -Compress)
$argumentConfig = 'mcp_servers.sesswire_probe.args=' + (@((Join-Path $probeDirectory 'codex.mjs').Replace([char]92, [char]47), (Join-Path $probeRoot "codex-$slot.jsonl").Replace([char]92, [char]47)) | ConvertTo-Json -Compress)
$codexArguments = @('--no-daemon', '--no-alt-screen', '-C', (Join-Path $probeRoot 'workspace'), '-s', 'read-only', '-a', 'on-request', '-c', $nodeConfig, '-c', $argumentConfig, '-c', 'mcp_servers.sesswire_probe.required=true')
codex @codexArguments
~~~

Claude Code 先在同一 provider/profile 环境验证 mod，然后在 A/B 新终端分别启动：

~~~powershell
$prepared = Get-Content -LiteralPath (Join-Path $probeRoot 'prepared.json') -Raw | ConvertFrom-Json
$probeDirectory = $prepared.probeDirectory
claude plugin validate (Join-Path $probeDirectory 'cc-mod') --json
$slot = 'a'
Set-Location -LiteralPath (Join-Path $probeRoot 'workspace')
claude --strict-mcp-config --mcp-config (Join-Path $probeRoot "mcp-$slot.json") --plugin-dir (Join-Path $probeDirectory 'cc-mod') --dangerously-load-development-channels server:sesswire-probe-channel
~~~

保持交互模式，完成产品自己的确认。Codex 保持 read-only sandbox，使用 on-request 审批策略，按原生提示批准已知的探针工具；never 会阻止需要审批的 MCP 调用，不能用于本次 identity 验证。不要使用 -p、bare、safe 或绕过工具审批的参数代替这个实验。参数被拒绝或 Channel 被 policy/provider 禁用时记录原始状态；不能凭版本号宣称已加载。

2026-12-16 本机隔离 profile 中的 plugin validate --json 退出 0、success=true，识别 session.start、精确 tool.call 匹配、$.session.id 与 $.tool.register。它还报告缺少 author 的警告，以及仅针对插件目录提交的 LICENSE/icon finding；本实验未请求目录提交检查。静态检查不能证明运行时身份工具已加载。当前官方 mod 回调顺序为 ($, e, next)，read-only 注册字段为 isReadOnly。

辅助启动器是可选便利入口，支持 Windows PowerShell 5，并保留原生 JSON 参数引号。已有中转站用户在每个已配置 provider 的新终端完成公共准备后，显式使用 current：

~~~powershell
& '<仓库路径>/tools/native-probe/start-session.ps1' -ProbeRoot $probeRoot -Product codex -Slot a -ProfileMode current
& '<仓库路径>/tools/native-probe/start-session.ps1' -ProbeRoot $probeRoot -Product claude -Slot b -ProfileMode current
~~~

上面两条是分别在各自终端使用的例子。启动器校验 prepared.json 和固定子目录；current 不读写环境变量，isolated 才临时设置准备目录中的产品 profile、清除五个显式认证变量，并在 finally 恢复环境。两种模式都不自动登录或打开窗口。恢复旧测试会话时追加 -Resume '<精确 UUID>'，并保持相同 ProfileMode、provider/profile 与探针参数；该参数只接受 UUID。

启动器用 `Get-Command -CommandType Application` 定位产品，因此会绕过 PowerShell function/alias 包装器。current 继承的是终端已经导出的环境；它不会运行包装器中的临时 provider 设置，也不能自动复现外部启动器的全部配置。若平时依赖包装器，先用正常方式准备带有所需环境的终端，或使用上面的独立原生命令；不读取凭证来补齐设置。

## 身份与 Codex queue

在 Codex A/B 中分别要求：“调用 sesswire_identity 一次，逐字报告工具返回的 threadId、sessionId、windowId、itemId；不要从名称或工作目录推断身份。”日志只保留允许字段、时间与固定事件。两条 threadId 应来自各自本次工具结果。字段缺失或 conflict=true 时记 identity-unproven，停止投递。

在第三个已配置相同 provider/profile 的新测试 PowerShell 中执行公共准备。current 路径保留继承环境；isolated 路径才设置同一测试 CODEX_HOME。thread UUID 必须来自本次 A 的 sesswire_identity 结果：

~~~powershell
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

在 A/B 各检查 /mcp、启动 Channel notice 和 identity 工具。运行时生成的 cc-mod/.claude-plugin/types/claude-code/index.d.ts 如存在，核对 session.id API。运行时也会生成 cc-mod/tsconfig.json，其中 extends 指向 ./.claude-plugin/types/tsconfig.json；生成的类型目录与该配置文件均由 .gitignore 忽略，保留在本地。提示：“调用 mcp__sesswire-probe__identity 一次，报告原样 sessionId。”此工具每次调用 $.session.id()，不缓存启动身份、不接受模型提供来源 ID。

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

“预先配置探针后，用户独立原生启动”与“完全未配置的已打开会话热接入”分别验证。后者尚未证明：只能在新的测试原生会话尝试产品公开的配置加载或 MCP 重连；若需恢复/重启，记录该要求。不做按键注入或替身会话，也不删除独立启动支持要求。

正常退出所有测试会话，检查各 ready 文件中记录的 PID 是否仍存在，并核对监听端口；不要终止其他槽位或常用会话。关闭测试终端后，用资源管理器打开 %LOCALAPPDATA%/Sesswire/native-probe，只删除与本次输出 ProbeRoot 完全一致的 UUID 目录。探针证据与 isolated profile 位于该目录；current 会话沿用产品的现有 profile，其会话记录遵循产品自身行为，清理时不要删除该 profile。无需运行递归删除命令。

## 实验性 Claude Code mod 轮询入站（不依赖 Channel）

`cc-poll.mjs` 与 `cc-poll-mod` 是一次性公开 mod API 探针，不包含路由器。它用于 Channel 在当前运行时不可用时，单独验证 `$.session.id()` 与后台 `$.prompt.submit({ text })`。保留已有 relay/provider 环境；不要求官方账号登录，不改变全局配置或 provider。此路径已取得新鲜空闲会话、有界双原生进程定向投递和 /clear 后新身份投递的实测证据；静态校验、HTTP 202、smoke 或 identity 成功仍不能单独当作原生入站成功。

截至 2026-12-17，根代理已运行两轮 Node 语法检查与 loopback/fake-host smoke，均通过；末次证据为 `C:/Users/odison/AppData/Local/Temp/sesswire-poll-smoke-WxuXjg`。`claude plugin validate --json` 为 success=true、退出 0，规格和质量审查均批准。validate 警告缺少 author，并提示两个 tool.call gate 没有链式 `.catch`；回调内部已捕获异常。插件目录提交检查仍可报告缺少 LICENSE/icon，此实验不提交插件目录。首次原生加载另发现 observe 的 `isReadOnly=false` 不被接受，已改为省略该 trait，identity 保持 true。

原生结果：修正后的 identity 实际返回 `pollActive=true`，其后出现的 relay 502 与 Esc 取消单独记录；一次 Stop 后的 marker 获 HTTP 202，后由原生 submit 返回 dropped，原因未证实，没有重投。新鲜空闲 A、A 在线时的 B，以及 B 在线时原 A 进程 /clear 后的新 UUID，均有单次 marker 的 HTTP ingress → handoff → native accepted → model observe，终端也确认插件来源、marker、真实 observe 与同一 UUID。/clear 后实际轮询 UUID 从 `a4e4d03f-dc0b-4a97-9969-e99e0928b160` 变为 `30937431-17af-4c72-9574-442876c08430`；两日志交叉检查未出现对方 marker。因此本次同 cwd、两个同时在线原生进程、独立探针端口和实际 UUID 下的各目标定向投递，以及 /clear 的 ID 变化和首次后续投递为 **proven**。这不覆盖更广 namespace、错误配置或多运行时同 ID 的隔离。三次 ingress→observe 分别为 36.518 / 37.977 / 48.853 秒，均未达到 30 秒内观察标准；首次可见时间未捕获，不作为延迟基准，也不证明完整任务完成。resume/reconnect、忙时和离线恢复仍待独立验证。详细 UUID、marker、时间和证据路径见[实测报告第 8 节](../../docs/superpowers/reports/2026-12-16-native-interface-verification.md#8-2026-12-17-独立-polling-mod-原生入站)。

本次 A/B 原生会话分别 /exit，产品退出码均为 0；独立 HTTP 服务随后分别 Ctrl+C，shell 退出码均为 1、无 stderr，检查确认两个服务 PID 和监听端口均消失。这是显式服务关闭后的清理证据，不能声称原生产品退出自动关闭服务，或真实原生测试证明自然 EOF 退出 0；自然 EOF 退出 0 仅由本地 smoke 验证。

~~~powershell
node --check ./tools/native-probe/cc-poll.mjs
node --check ./tools/native-probe/cc-poll-mod/hooks/register.js
node --check ./tools/native-probe/cc-poll-smoke.mjs
node ./tools/native-probe/cc-poll-smoke.mjs
claude plugin validate ./tools/native-probe/cc-poll-mod --json
~~~

smoke 使用两个独立 Node 端口及假的 mod host API，验证 Host/Origin、body/text 字节上限、目标 UUID 隔离、每个 marker 只交出一次、accepted/dropped/unknown 区分、提交前身份复查与 stdin EOF 自然退出。它不启动 Claude、不调用模型、不证明原生收信。运行时生成的 `cc-poll-mod/.claude-plugin/types/` 和 `cc-poll-mod/tsconfig.json` 仅留在本地并由精确路径忽略。

先运行本文公共准备。在 A/B 的**独立探针 PowerShell 终端**分别启动一个 HTTP 服务，slot 分别为 a、b。保持该终端运行；此处不会自动启动产品或修改配置：

~~~powershell
$slot = 'a'
$prepared = Get-Content -LiteralPath (Join-Path $probeRoot 'prepared.json') -Raw | ConvertFrom-Json
$probeDirectory = $prepared.probeDirectory
node (Join-Path $probeDirectory 'cc-poll.mjs') (Join-Path $probeRoot "cc-poll-$slot.jsonl") (Join-Path $probeRoot "cc-poll-ready-$slot.json")
~~~

在各自**已有 provider 配置的新 Claude PowerShell 终端**重复公共准备，再使用对应 slot 的端口启动 mod；不加 Channel 参数，不设置空白产品 profile，不清除已有环境：

~~~powershell
$slot = 'a'
$prepared = Get-Content -LiteralPath (Join-Path $probeRoot 'prepared.json') -Raw | ConvertFrom-Json
$probeDirectory = $prepared.probeDirectory
$ready = Get-Content -LiteralPath (Join-Path $probeRoot "cc-poll-ready-$slot.json") -Raw | ConvertFrom-Json
$env:SESSWIRE_PROBE_URL = 'http://127.0.0.1:' + $ready.port
Set-Location -LiteralPath (Join-Path $probeRoot 'workspace')
claude --strict-mcp-config --plugin-dir (Join-Path $probeDirectory 'cc-poll-mod')
~~~

通常在 A/B 各明确要求：调用 `mcp__sesswire-poll-probe__identity` 一次，原样报告 sessionId 和 pollActive；不要从窗口名或目录推断身份。每次工具调用都重新读取原生身份。URL 未设置或不是严格的 `http://127.0.0.1:<port>` 时仍注册 identity，轮询不启动。轮询每秒读取当前原生 UUID；日志仅在 UUID 变化时记录 native-session-registered。发消息前在对应 JSONL 中确认本次 identity 的 UUID 已注册。

允许单独运行“新鲜空闲会话”变体：原生启动后先不发送用户 turn，不先调用 identity，在对应端口的本次 JSONL 中等待 `native-session-registered`。该 UUID 必须由本次轮询实际调用 `$.session.id()` 产生；确认它属于刚启动的本次服务和会话后，用它作为目标只投递一个新 marker。之后必须由模型实际调用 observe，且该调用重新读取的原生 UUID 与目标相同，才能将身份、入站和模型观察记为闭环通过。只有注册、HTTP 或 accepted 而没有该 observe 时，模型观察仍为 unproven。这个变体避免 identity 后 relay 502/Stop 先改变待测状态，不能掩盖先前失败。

在第三个测试 PowerShell 中为 A 发送一次新 marker。`target_session_id` 必须来自本次 A identity 的实际结果，或上述新鲜空闲变体的本次实际原生注册，且与 A 端口最新注册 UUID 完全相同：

~~~powershell
$slot = 'a'
$ready = Get-Content -LiteralPath (Join-Path $probeRoot "cc-poll-ready-$slot.json") -Raw | ConvertFrom-Json
$nativeSessionId = '<本次 A identity 或新鲜空闲会话实际原生注册的 UUID>'
$marker = 'sesswire-poll-idle-' + [guid]::NewGuid().ToString('N')
$body = @{ target_session_id = $nativeSessionId; message_id = $marker; text = 'Disposable ingress experiment. Call mcp__sesswire-poll-probe__observe once with this message_id, then stop.' } | ConvertTo-Json -Compress
Invoke-WebRequest -UseBasicParsing -Uri ('http://127.0.0.1:' + $ready.port + '/in') -Method Post -ContentType 'application/json' -Body ([Text.Encoding]::UTF8.GetBytes($body))
~~~

HTTP 202 只表示 pending，native_receipt 为 unknown。GET /poll 交出消息即消费唯一 handoff，记录 poll-handoff/outcome=unknown；丢失响应、submit 抛错或回执丢失都不自动重新投递。后台只调用一次 `$.prompt.submit({ text })`，保留插件来源并使用默认等待 idle 的行为；不设置 wait:false、asUser、优先级，不中断 turn。仅当返回对象含字符串 text 且无 drop 时记录 accepted；含字符串 drop 时记录 dropped，其余记 unknown，不记录原文、drop 理由或模型内容。accepted 只表示该 API 返回受理结果，不表示模型完成任务；observe 记录独立的显式模型观察证据。

每实例最多接纳 128 个不同 marker；body 不超过 8192 字节、text 不超过 4096 UTF-8 字节。每个 marker 只能进入一次；HTTP 拒绝、dropped、超时、响应丢失或其他含糊结果都不重投该 marker。目标 UUID 变化后，旧 pending 只绑定旧 UUID，不转交新身份。A/B 必须使用不同服务/端口；同目录不能替代目标身份。日志只写固定事件、时间、UUID、marker 和固定 outcome。若现有 relay 在 identity 工具之后返回模型 502，分别保存 identity 成功和后续传输故障，停止该次重试；若另开新鲜会话验证，使用独立新 marker 并保留原失败，不修改 provider 来掩盖失败。

先完成空闲投递并记录终端可见与 observe，再按明确次数、有上限的只读工具工作测 busy 行为。以 30 秒为预设观察检查点；届时没有证据记 unknown，不重发。之后可继续只读观察同一单次 marker，若出现晚到 observe 则另记实际时间，不能补记为 30 秒内通过。终端首次可见时间与模型 observe 时间分别记录；二者都不是完整任务完成证明。恢复或 /clear 后重新核对当次原生身份：通常调用 identity，也可按上述实际注册与后续同 UUID observe 的变体验证；不能沿用旧 UUID。HTTP 服务与 Claude 是独立进程，Claude 退出不会自动关闭它；结束每个 slot 后在该服务终端 Ctrl+C，或由启动它的进程关闭 stdin，核对 ready 中 PID 已退出且端口关闭。旧 ready 文件不代表在线。已经运行的 /clear 和显式关闭结果不自动证明 offline/resume 或其他生命周期行为。

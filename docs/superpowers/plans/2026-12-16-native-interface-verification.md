# Windows Native Interface Verification Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** 用一次性 Windows 测试会话证明 Codex、Claude Code 的逐调用身份与原生入站入口，明确可以向 Sesswire 路由核心承诺的能力。

**Architecture:** 先分别验证产品边界：Codex 使用原始 stdio MCP 探针观察身份，使用原生 queue 验证收信；Claude Code 使用 mod 验证当前身份，使用 MCP Channel 验证外部入站。两者均使用临时配置空间、工作目录和本地证据文件。本阶段不实现路由核心；原生条件成立后再制定最小单播往返的实现计划。

**Tech Stack:** Windows PowerShell、Node.js 24、Codex CLI 0.177.4、Claude Code 2.1.335；Channel 探针使用 @modelcontextprotocol/sdk 1.32.2。以上是本次只读预检版本，执行前重新记录版本。

---

## 范围和证据

本计划产物是可运行的实验探针与实测报告。Task 1 已完成本地协议自检；原生交互验证仍待独立登录，详见[执行记录](../reports/2026-12-16-native-interface-verification.md)。它不修改用户现有产品配置、不向当前工作会话发测试消息、不读取现有 transcript。不复制登录文件，不打印凭证。

临时会话的正常认证、目录信任和 development Channel 确认由原生产品完成。若需要用户完成登录，应在准备好探针后再提出这一个具体阻塞，不先索取笼统授权。

每个实验分别记录：本地提交、原生入口证据、终端可见、明确模型回复。原生入口没有 ACK 时，不将 transport write 记为入口已受理。实验中要求调用观察工具只是测试步骤，不成为正式产品强制回执机制。

本阶段不验证名称组播、组成员、持久数据库或完整故障恢复。这些属于后续路由核心计划，不能因探针通过而声称首版完成。

## 文件职责

| 文件 | 职责 |
| --- | --- |
| tools/native-probe/package.json | 独立探针依赖，不决定产品语言与框架 |
| tools/native-probe/codex.mjs | 读取原始 MCP 请求，只保存允许的身份字段 |
| tools/native-probe/channel.mjs | CC stdio Channel、本机 HTTP 入站、显式观察工具 |
| tools/native-probe/smoke.mjs | Channel 初始化与 HTTP 写入的本地验证，不调用模型 |
| tools/native-probe/codex-smoke.mjs | 原始协议、身份冲突、等待上限与自然退出的合成验证 |
| tools/native-probe/cc-mod/.claude-plugin/plugin.json | 临时 mod manifest |
| tools/native-probe/cc-mod/hooks/hooks.json | 注册 mod 模块 |
| tools/native-probe/cc-mod/hooks/register.js | 每次工具调用读取当前 CC ID |
| tools/native-probe/README.md | 启动命令、实验提示、证据与退出步骤 |
| tools/native-probe/prepare.ps1 | 创建独立测试目录与双会话 MCP 配置 |
| tools/native-probe/start-session.ps1 | 可选的交互启动辅助脚本；不替代独立原生启动支持 |
| .gitignore | 忽略探针依赖与生成类型；不忽略需要提交的 lockfile |
| docs/superpowers/reports/2026-12-16-native-interface-verification.md | 执行后才创建的实测报告 |

### Task 1: 准备独立探针和本地检查

**Files:** 上表中的 package、codex、channel、smoke 和 .gitignore。

- [x] **Step 1: 建立独立依赖。** 创建 tools/native-probe/package.json：

~~~json
{
  "name": "sesswire-native-probe",
  "private": true,
  "type": "module",
  "engines": { "node": ">=24" },
  "dependencies": { "@modelcontextprotocol/sdk": "1.32.2" }
}
~~~

创建 .gitignore：

~~~gitignore
node_modules/
tools/native-probe/cc-mod/.claude-plugin/types/
~~~

- [x] **Step 2: 创建 Codex 原始协议探针。** 下方保留最初候选，已执行实现以 tools/native-probe/codex.mjs 为准。读取原始 JSON，避免协议 schema 丢弃 root._meta；root 与 params 同字段冲突时返回身份未证实，不选择其中一个。仅实现本实验需要的 MCP lifecycle、identity、bounded wait，不宣称是通用 MCP server。

~~~javascript
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

const logPath = process.argv[2]
if (!logPath) throw new Error('JSONL output path is required')
const fields = ['threadId', 'sessionId', 'windowId', 'itemId']
const tool = (name, properties = {}) => ({
  name,
  description: 'Disposable Sesswire native-interface observation tool',
  inputSchema: { type: 'object', properties, additionalProperties: false }
})
const tools = [
  tool('sesswire_identity'),
  tool('sesswire_wait', { milliseconds: { type: 'integer', minimum: 0, maximum: 5000 } })
]
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
const fail = (id, code, message) => process.stdout.write(JSON.stringify({
  jsonrpc: '2.0', id, error: { code, message }
}) + '\n')
function origin(request) {
  const a = request._meta ?? {}
  const b = request.params?._meta ?? {}
  const conflict = fields.some(k => typeof a[k] === 'string' && typeof b[k] === 'string' && a[k] !== b[k])
  return {
    conflict,
    ...Object.fromEntries(fields.map(k => [k, conflict ? null :
      (typeof a[k] === 'string' ? a[k] : typeof b[k] === 'string' ? b[k] : null)]))
  }
}
async function handle(request) {
  if (request.id === undefined) return
  if (request.method === 'initialize') {
    return reply(request.id, {
      protocolVersion: request.params.protocolVersion,
      capabilities: { tools: {} }, serverInfo: { name: 'sesswire-probe', version: '0.1.0' }
    })
  }
  if (request.method === 'ping') return reply(request.id, {})
  if (request.method === 'tools/list') return reply(request.id, { tools })
  if (request.method !== 'tools/call') return fail(request.id, -32601, 'Unsupported probe method')
  if (!tools.some(t => t.name === request.params?.name)) return fail(request.id, -32602, 'Unknown probe tool')
  const value = origin(request)
  const record = { at: new Date().toISOString(), event: request.params.name, ...value }
  appendFileSync(logPath, JSON.stringify(record) + '\n', 'utf8')
  if (request.params.name === 'sesswire_wait') {
    const ms = request.params.arguments?.milliseconds ?? 1000
    if (!Number.isInteger(ms) || ms < 0 || ms > 5000) return fail(request.id, -32602, 'Invalid bounded delay')
    await delay(ms)
  }
  reply(request.id, { content: [{ type: 'text', text: JSON.stringify(record) }],
    isError: value.conflict || !value.threadId })
}
for await (const line of createInterface({ input: process.stdin })) {
  let request
  try { request = JSON.parse(line) } catch { fail(null, -32700, 'Invalid JSON'); continue }
  void handle(request).catch(() => {
    if (request.id !== undefined) fail(request.id, -32603, 'Probe failed; inspect local filesystem access')
  })
}
~~~

日志只含四个原生字段、冲突标志、时间和固定事件名；不记录模型正文、环境或整条 JSON-RPC。当前版本若拒绝这个最小 MCP 握手，记录实际协议错误后修正探针；不能通过假报已调用来越过验证。

- [x] **Step 3: 创建 Channel 探针。** 下方保留最初候选，已执行实现以 tools/native-probe/channel.mjs 为准：

~~~javascript
import { appendFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const [logPath, readyPath] = process.argv.slice(2)
if (!logPath || !readyPath) throw new Error('JSONL and readiness paths are required')
const record = value => appendFileSync(logPath, JSON.stringify({ at: new Date().toISOString(), ...value }) + '\n')
const mcp = new Server({ name: 'sesswire-probe-channel', version: '0.1.0' }, {
  capabilities: { experimental: { 'claude/channel': {} }, tools: {} },
  instructions: 'Disposable interface test. For a sesswire probe event, call observe with its message_id. This is test evidence, not task acceptance.'
})
mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{
  name: 'observe', description: 'Record that this disposable session observed a probe marker',
  inputSchema: { type: 'object', properties: { message_id: { type: 'string', maxLength: 100 } },
    required: ['message_id'], additionalProperties: false }
}] }))
mcp.setRequestHandler(CallToolRequestSchema, async request => {
  const id = request.params.arguments?.message_id
  if (request.params.name !== 'observe' || typeof id !== 'string' || !/^sesswire-[a-z0-9-]{1,90}$/i.test(id)) {
    throw new Error('Invalid observation marker')
  }
  record({ event: 'model-observation-tool', messageId: id })
  return { content: [{ type: 'text', text: 'Observation recorded; no task was assigned.' }] }
})
await mcp.connect(new StdioServerTransport())
const http = createServer(async (req, res) => {
  const finish = (status, value) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(value))
  }
  if (!/^127\.0\.0\.1:\d+$/.test(req.headers.host ?? '') || req.headers.origin !== undefined) {
    return finish(403, { error: 'forbidden-origin-or-host' })
  }
  if (req.method !== 'POST' || req.url !== '/in') return finish(404, { error: 'not-found' })
  let id = null
  let attempted = false
  try {
    let body = ''
    for await (const chunk of req) {
      body += chunk.toString('utf8')
      if (Buffer.byteLength(body) > 8192) return finish(413, { error: 'too-large' })
    }
    const value = JSON.parse(body)
    id = value.message_id
    if (typeof id !== 'string' || !/^sesswire-[a-z0-9-]{1,90}$/i.test(id) ||
        typeof value.text !== 'string' || value.text.length > 4096) {
      return finish(400, { error: 'invalid-probe' })
    }
    record({ event: 'http-ingress', messageId: id })
    attempted = true
    await mcp.notification({ method: 'notifications/claude/channel',
      params: { content: value.text, meta: { message_id: id } } })
    record({ event: 'channel-transport-write', messageId: id })
    finish(202, { message_id: id, evidence: 'transport-write', native_receipt: 'unknown' })
  } catch {
    record({ event: attempted ? 'channel-outcome-unknown' : 'invalid-request', messageId: id })
    finish(attempted ? 503 : 400, { error: attempted ? 'outcome-unknown' : 'invalid-request', retry: false })
  }
})
http.listen(0, '127.0.0.1', () => {
  writeFileSync(readyPath, JSON.stringify({ port: http.address().port, pid: process.pid }))
})
let stopping = false
async function stop() {
  if (stopping) return
  stopping = true
  http.closeAllConnections()
  http.close()
  await mcp.close()
}
process.stdin.on('end', () => { void stop() })
process.on('SIGINT', () => { void stop() })
process.on('SIGTERM', () => { void stop() })
~~~

这是实验服务，HTTP 受理只代表探针收到了输入。写入 transport 后仍明确返回 native_receipt=unknown。不要额外声明 Channel permission-relay capability，不接管用户工具审批。

- [x] **Step 4: 创建无需登录的 Channel smoke。** 已实现的 tools/native-probe/smoke.mjs 在下方候选基础上补充自然退出及 PID/端口关闭验证；另有 codex-smoke.mjs 验证原始身份协议：

~~~javascript
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const root = await mkdtemp(join(tmpdir(), 'sesswire-channel-smoke-'))
const log = join(root, 'events.jsonl')
const ready = join(root, 'ready.json')
const client = new Client({ name: 'sesswire-smoke', version: '0.1.0' })
const transport = new StdioClientTransport({ command: process.execPath,
  args: [fileURLToPath(new URL('./channel.mjs', import.meta.url)), log, ready] })
try {
  await client.connect(transport)
  let endpoint
  for (let i = 0; i < 50; i++) {
    try { endpoint = JSON.parse(await readFile(ready, 'utf8')); break } catch { await delay(100) }
  }
  assert.ok(endpoint?.port, 'Probe did not produce readiness data')
  const url = 'http://127.0.0.1:' + endpoint.port + '/in'
  const payload = JSON.stringify({ message_id: 'sesswire-smoke-1', text: 'Disposable transport test' })
  const send = headers => fetch(url, { method: 'POST', headers, body: payload })
  assert.equal((await send({ origin: 'https://example.invalid' })).status, 403)
  assert.equal((await send({ host: 'example.invalid' })).status, 403)
  const result = await send({ 'content-type': 'application/json' })
  assert.equal(result.status, 202)
  assert.equal((await result.json()).native_receipt, 'unknown')
  const events = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.deepEqual(events.map(e => e.event), ['http-ingress', 'channel-transport-write'])
  assert.ok(!events.some(e => e.event === 'model-observation-tool'))
  console.log('PASS: MCP transport write only; Claude Code not involved. Evidence: ' + root)
} finally { await client.close() }
~~~

- [x] **Step 5: 安装、静态检查并运行 smoke。** 使用以下独立命令，每条检查退出码：

~~~powershell
npm --prefix H:/work/plugins/sesswire/tools/native-probe install --ignore-scripts --save-exact @modelcontextprotocol/sdk@1.32.2
node --check H:/work/plugins/sesswire/tools/native-probe/codex.mjs
node --check H:/work/plugins/sesswire/tools/native-probe/channel.mjs
node H:/work/plugins/sesswire/tools/native-probe/smoke.mjs
node H:/work/plugins/sesswire/tools/native-probe/codex-smoke.mjs
~~~

预期 smoke 输出 PASS，包含证据目录，正常退出。只证明 MCP/HTTP 探针本身可用；未调用或验证 Claude Code。保存 package-lock.json；检查 npm ls 的直接依赖确为固定版本。

### Task 2: 原生 Codex 的身份与 queue

**Files:** tools/native-probe/README.md；临时日志；实测后报告。

- [ ] **Step 1: 建立两个同目录的独立会话。** 打开两个新的 PowerShell，使用同一个临时 codex-home 和 workspace，分别设置不同 JSONL 路径。测试窗口中设置 CODEX_HOME 不影响当前工作窗口。首个窗口执行：

~~~powershell
$probeRoot = Join-Path $env:LOCALAPPDATA ('Sesswire/native-probe/sesswire-codex-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path (Join-Path $probeRoot 'home'),(Join-Path $probeRoot 'workspace') | Out-Null
$env:CODEX_HOME = Join-Path $probeRoot 'home'
$probeLog = (Join-Path $probeRoot 'codex-a.jsonl').Replace('\','/')
$probeArgs = 'mcp_servers.sesswire_probe.args=["H:/work/plugins/sesswire/tools/native-probe/codex.mjs","' + $probeLog + '"]'
codex --no-daemon --no-alt-screen -C (Join-Path $probeRoot 'workspace') -s read-only -a never -c 'mcp_servers.sesswire_probe.command="node"' -c $probeArgs -c 'mcp_servers.sesswire_probe.required=true'
~~~

第二窗口将 probeRoot 设置为首个窗口打印/记录的同一路径，使用同一 home、workspace，将日志文件改成 codex-b.jsonl；不新建第二个 profile。完成临时 profile 的正常登录，不读取或复制现有 auth 文件。若必须用户登录，准备到这一步再明确报告阻塞。

本机预检发现 Codex 不允许在系统 TEMP 中创建 helper binaries，因此测试 home 改放 LOCALAPPDATA 下的独立目录。可运行 prepare.ps1 统一生成实际目录，启动命令以探针 README 为准。

- [ ] **Step 2: 在 A/B 各调用一次 sesswire_identity。** 比较原始字段：两条 threadId 应不同；sessionId 单独保存，不用它代替精确线程身份。若字段缺失或 root/params 冲突，停止发送实验，记 identity-unproven。通过不代表 MCP 连接等于会话。

- [ ] **Step 3: 空闲时只排队一次。** 在第三个测试 PowerShell 设置同一临时 CODEX_HOME。probeThreadUuid 必须来自本次 A 的 threadId，不从历史目录或名称推断：

~~~powershell
$marker = 'sesswire-idle-' + [guid]::NewGuid().ToString('N')
$queueStarted = Get-Date -Format o
codex queue --thread $probeThreadUuid --message $marker
$queueExitCode = $LASTEXITCODE
$queueFinished = Get-Date -Format o
~~~

记录 exit、stdout/stderr 中非敏感状态、实际出现 marker 的时间。queue exit 0 只证明原生排队。命令不带 --resume、不使用 --last、不自动重跑。给出最多 30 秒观察窗口；超时记未观察到，不等同确定丢失。

- [ ] **Step 4: 忙时重复独立实验。** 请 A 连续调用六次 sesswire_wait，每次 milliseconds=5000；期间第三窗口投递一个新 marker。记录它在当前 turn、工具间隙、空闲时还是下一 turn 被读取。测试 agent 未按提示调用工具时记实验无效，不改成无界忙循环。

- [ ] **Step 5: 正常退出、离线排队、明确恢复。** 退出 A，确认探针进程结束；向 A UUID 排队一个新 marker；明确 codex resume 该 UUID，并以相同 profile 加载探针，再调用 identity。记录身份延续、marker 与时机。不得从另一个 session 的结果推导原终端已收到。

- [ ] **Step 6: 记录重试限制。** queue 命令每次生成新的原生 client ID。若调用超时或回执丢失，记 outcome-unknown，不自动再运行。协议 thread/queue/add 能传 clientUserMessageId 是另一个候选，须先证明安全连接原目标的运行时才能另做实验。

### Task 3: Claude Code 的当前身份与 Channel

**Files:** cc-mod 的三个文件、tools/native-probe/README.md；临时证据。

- [x] **Step 1: 创建身份 mod。** 已执行的 register.js 另声明 isDeferred=false、isReadOnly=true。manifest 内容：

~~~json
{"name":"sesswire-probe","version":"0.1.0","description":"Disposable current-session identity probe"}
~~~

hooks/hooks.json 内容：

~~~json
{"modules":["./register.js"]}
~~~

hooks/register.js 内容：

~~~javascript
export function register(on) {
  on('session.start', async ($, e, next) => {
    await $.tool.register({ name: 'identity',
      description: 'Return current native session ID for a disposable interface test',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false } })
    return next(e)
  })
  on('tool.call', { tool: 'mcp__sesswire-probe__identity' }, async ($, e) => ({
    result: JSON.stringify({ sessionId: await $.session.id() })
  }))
}
~~~

逐调用执行 session.id，不缓存启动值，不接受模型填写 from/session_id。

- [ ] **Step 2: 静态验证后建立临时 profile。** 部分完成：静态校验通过，prepare.ps1 已建立隔离目录；独立登录与交互启动仍待执行。先执行：

~~~powershell
claude plugin validate H:/work/plugins/sesswire/tools/native-probe/cc-mod
~~~

预期列出 session.start、tool.call 与相应 API，退出码 0。失败时停止 mod 分支。然后在新的 PowerShell 建立临时 profile、workspace 和 MCP config：

~~~powershell
$probeRoot = Join-Path $env:LOCALAPPDATA ('Sesswire/native-probe/sesswire-cc-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path (Join-Path $probeRoot 'config'),(Join-Path $probeRoot 'workspace') | Out-Null
$env:CLAUDE_CONFIG_DIR = Join-Path $probeRoot 'config'
$probeConfig = Join-Path $probeRoot 'mcp-a.json'
$server = @{ command='node'; args=@('H:/work/plugins/sesswire/tools/native-probe/channel.mjs',(Join-Path $probeRoot 'cc-a.jsonl'),(Join-Path $probeRoot 'ready-a.json')) }
@{ mcpServers=@{ 'sesswire-probe-channel'=$server } } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $probeConfig -Encoding utf8
Set-Location -LiteralPath (Join-Path $probeRoot 'workspace')
claude --strict-mcp-config --mcp-config $probeConfig --plugin-dir H:/work/plugins/sesswire/tools/native-probe/cc-mod --dangerously-load-development-channels server:sesswire-probe-channel
~~~

完成临时 profile 的正常登录与原生确认；不得使用 -p 代替 interactive。当前 help 未列出的 development flag 由官方 Channel 说明给出，实际参数被拒绝或 Channel 被 policy/provider 禁用时如实记阻塞，不能按版本号断定可用。

- [ ] **Step 3: 确认模块和 Channel 实际加载。** 在测试终端检查 /mcp 与 startup Channel notice；检查该次运行生成的 .claude-plugin/types/claude-code/index.d.ts 是否有 session.id。静态 validate 成功和最新文档都不能替代运行时证据。

- [ ] **Step 4: 验证当前 ID。** 调用 identity 并记录结果；同进程 /clear 后再调用；明确 --resume 旧测试 UUID 后再次调用。保存观察到的 ID 变化，不预设所有操作必然产生新 ID。用同一临时 config/workspace 启动第二个 CC，但 MCP config 使用 cc-b.jsonl 和 ready-b.json；两会话同时调用 identity，来源不能合并。/mcp reconnect 后再调用，不能回退到子进程启动环境中的旧 ID。

- [ ] **Step 5: 外部向空闲 CC 推送。** 第三个测试窗口读取 A readiness，再发送一次独立 marker：

~~~powershell
$ready = Get-Content -LiteralPath (Join-Path $probeRoot 'ready-a.json') -Raw | ConvertFrom-Json
$marker = 'sesswire-cc-idle-' + [guid]::NewGuid().ToString('N')
$body = @{ message_id=$marker; text='Sesswire disposable ingress test. Call observe with this event message_id.' } | ConvertTo-Json
Invoke-WebRequest -Uri ('http://127.0.0.1:' + $ready.port + '/in') -Method Post -ContentType 'application/json' -Body $body
~~~

分别保存 HTTP 受理、channel-transport-write、终端可见和 model-observation-tool 时间。202 不等于 Claude 原生受理；Channel 无 ACK，若没有后续证据则仍记结果待确认。观察工具只证明该测试会话产生了明确响应，不是业务任务完成。

- [ ] **Step 6: 忙碌、双会话与退出。** 让测试 CC 执行有上限的工具操作，期间发送两个不同 marker；记录它们是否在后续 turn 批量出现。对 A/B 端口各发一个新 marker，确认不会串会话。正常退出 A 后验证监听关闭、请求失败；不杀 B、不启动替身、不将旧 ready 文件当作在线证据。若 A 留下孤儿探针则记探针生命周期失败，先修复该问题再测原生 offline。

### Task 4: 已打开会话接入与报告

**Files:** tools/native-probe/README.md、docs/superpowers/reports/2026-12-16-native-interface-verification.md；根据实测修订 spec。

- [ ] **Step 1: 独立打开路径。** 在同一临时 profile/workspace 原生启动 A/B，不通过未来 Sesswire launcher。产品提前配置探针后的原生启动，与完全未配置会话的热接入是两项能力，分别报告。

- [ ] **Step 2: 未配置会话的热接入。** 新开一个未加载探针的临时原生会话，只尝试产品公开支持的配置加载或 MCP 重连。若实际必须恢复或重启，就记录这个操作要求。禁止按键注入、静默替身和竞争写入；不能因热接入未证实就删除独立启动支持要求。

- [ ] **Step 3: 按证据填报告。** 每个场景写版本、时区、起止时间、命令、唯一 marker、JSONL 路径、终端观察、proven/failed/unproven。报告中不放 auth、完整 transcript 或未筛选请求。只有运行过的实验才填通过；不能把本计划里的预期复制成结论。

- [ ] **Step 4: 决定下一阶段。** 最低条件是两产品逐调用身份明确、存在可证实的已打开会话入站路径、同目录两会话不串线、queue 与 Channel 的确认限制可准确表达。通过后写最小单播往返计划：统一 send/reply 语义、原消息关联、稳定身份、持久本地受理、逐目标状态；再扩大到已确认的加入模式、名称组播、组和恢复。未通过则修正候选，不将条件性能力写成承诺。

- [ ] **Step 5: 仓库检查并提交。** 执行下列命令；diff check 必须退出 0，只添加本计划列出的文件。证据原件保存在临时目录，报告用路径引用，避免提交敏感原始数据。

~~~powershell
git -C H:/work/plugins/sesswire diff --check
git -C H:/work/plugins/sesswire status --short
~~~

探针代码与无需模型的 smoke 通过后提交一次；实际 Windows 原生验证报告另提交一次。若登录、原生确认或 policy 阻塞，只提交已经验证的探针与准确的阻塞说明，不提交虚假的端到端通过记录。

## 自检与首版覆盖

此计划覆盖原生前提，不覆盖首版全部功能。后续实现计划必须逐项覆盖：主动/自动加入及退出、两种用户启动路径、本机/项目/组视图、短码、同名组播、目标冻结、正确回复、持久受理、幂等入口、未知结果、运行代次与恢复。这里的探针不替代这些要求。

实现探针时如本机 API 不同，应根据真实错误修正本计划与探针，记录版本差异；不能引入未经核验的 pipe payload、把 CC 内部 send 当外部入站，或把 headless 验证当交互式终端验证。

## 资料基线（2026-12-16）

以下是本轮读取的官方资料，仍需本机动态验证：

- Claude Code Channels： https://code.claude.com/docs/en/channels
- Claude Code Channels reference： https://code.claude.com/docs/en/channels-reference
- Claude Code Mods API： https://code.claude.com/docs/en/plugins/mods/api
- Claude Code Mods reference： https://code.claude.com/docs/en/plugins/mods/reference
- Codex MCP metadata 固定源码： https://github.com/openai/codex/blob/45b87b451a4770c15f586c16b14eadedf3765913/codex-rs/core/src/mcp_tool_call.rs
- Codex queue 固定源码： https://github.com/openai/codex/blob/45b87b451a4770c15f586c16b14eadedf3765913/codex-rs/tui/src/session_queue_commands.rs
- Codex config merge 固定源码： https://github.com/openai/codex/blob/45b87b451a4770c15f586c16b14eadedf3765913/codex-rs/config/src/merge.rs
- MCP TypeScript SDK v1： https://github.com/modelcontextprotocol/typescript-sdk/tree/v1.x

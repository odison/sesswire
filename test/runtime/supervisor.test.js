import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { createCodexMcp } from '../../src/adapters/codex/mcp.js'
import { register } from '../../src/adapters/claude-code/hooks/register.js'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer, request } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { acquireSupervisorLock } from '../../src/runtime/instance-lock.js'
import { startSesswire } from '../../src/runtime/main.js'
import { startSupervisor } from '../../src/runtime/supervisor.js'
import { isRouterPort } from '../../src/runtime/port.js'

const mainUrl = new URL('../../src/runtime/main.js', import.meta.url).href
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
async function deadline(promise, timeoutMs = 8000) {
  let timer
  try { return await Promise.race([promise, new Promise(resolve => { timer = setTimeout(() => resolve({ phase: 'timed-out' }), timeoutMs) })]) }
  finally { clearTimeout(timer) }
}
async function until(predicate, message, timeout = 8000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await predicate()) return
    await wait(20)
  }
  assert.fail(message)
}
function httpStatus(url, options = {}, body) {
  return new Promise((resolve, reject) => {
    const req = request(url, options, response => { response.resume(); response.on('end', () => resolve(response.statusCode)) })
    req.on('error', reject)
    req.end(body)
  })
}
async function fixture(t) {
  const local = await mkdtemp(join(tmpdir(), 'sesswire-supervisor-'))
  const cleanup = []
  t.after(async () => {
    for (const close of cleanup) await close()
    await rm(local, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  let port
  for (let i = 0; i < 16 && !isRouterPort(port); i++) {
    const socket = createServer()
    await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve))
    port = socket.address().port
    await new Promise(resolve => socket.close(resolve))
  }
  assert.ok(isRouterPort(port))
  const env = { ...process.env, LOCALAPPDATA: local }
  const options = { env, port, probeIntervalMs: 25, probeTimeoutMs: 100, failureThreshold: 2, startupGraceMs: 2000, restartBaseMs: 25, restartMaxMs: 100, maxRestarts: 3 }
  return { local, env, port, options, cleanup }
}

test('supervisor restarts its crashed router, preserves local identity, and stops gracefully', async t => {
  const { local, options, cleanup } = await fixture(t)
  const events = []
  const supervisor = await startSupervisor({ ...options, onEvent: event => events.push(event) })
  cleanup.push(() => supervisor.close())
  await until(() => supervisor.status.phase === 'healthy', 'router never became healthy')
  const firstPid = supervisor.status.childPid
  const nodeId = await readFile(join(local, 'Sesswire', 'node.id'), 'utf8')
  const token = await readFile(join(local, 'Sesswire', 'router.token'), 'utf8')
  const post = async (path, body) => {
    const response = await fetch(supervisor.endpoint + path, { method: 'POST', headers: { authorization: 'Bearer ' + token.trim(), 'content-type': 'application/json' }, body: JSON.stringify(body) })
    assert.ok(response.ok, 'API request failed: ' + response.status)
    return response.json()
  }
  const source = { product: 'codex', namespace: 'supervisor', nativeId: 'source', runtimeId: 'source-runtime' }
  const recipient = { product: 'claude', namespace: 'supervisor', nativeId: 'recipient', runtimeId: 'recipient-runtime' }
  const sourceSession = (await post('/v1/session/observe', { ...source, displayName: null, projectPath: null })).session
  const recipientSession = (await post('/v1/session/observe', { ...recipient, displayName: null, projectPath: null })).session
  await post('/v1/session/join', source)
  await post('/v1/session/join', recipient)
  const messageId = randomUUID()
  const sent = await post('/v1/message/send', { ...source, requestId: messageId, target: recipientSession.shortcode, body: 'durable before crash' })
  assert.equal(sent.accepted, true)
  assert.equal(sent.delivery.state, 'pending')
  process.kill(firstPid, 'SIGKILL')
  await until(() => supervisor.status.phase === 'healthy' && supervisor.status.childPid !== firstPid, 'router did not restart')
  assert.equal(supervisor.status.starts, 2)
  assert.equal(supervisor.status.restarts, 1)
  const firstExit = events.findIndex(event => event.type === 'child-exit' && event.pid === firstPid)
  const secondStart = events.findIndex(event => event.type === 'child-started' && event.pid !== firstPid)
  assert.ok(firstExit >= 0 && secondStart > firstExit, 'new child started before the prior process exited')
  assert.equal(await readFile(join(local, 'Sesswire', 'node.id'), 'utf8'), nodeId)
  assert.equal(await readFile(join(local, 'Sesswire', 'router.token'), 'utf8'), token)
  const reboundSource = (await post('/v1/session/observe', { ...source, displayName: null, projectPath: null })).session
  const reboundRecipient = (await post('/v1/session/observe', { ...recipient, displayName: null, projectPath: null })).session
  assert.equal(reboundSource.shortcode, sourceSession.shortcode)
  assert.equal(reboundRecipient.shortcode, recipientSession.shortcode)
  assert.equal(reboundSource.joined, true)
  assert.equal(reboundRecipient.joined, true)
  const delivery = await post('/v1/adapter/poll', recipient)
  assert.equal(delivery.message.id, messageId)
  assert.equal(delivery.message.body, 'durable before crash')
  const recoveredPid = supervisor.status.childPid
  await supervisor.close()
  assert.equal(supervisor.status.phase, 'stopped')
  assert.equal(supervisor.status.childPid, null)
  assert.equal((await supervisor.done).phase, 'stopped')
  const exit = events.find(event => event.type === 'child-exit' && event.pid === recoveredPid)
  assert.equal(exit?.code, 0)
  assert.equal(exit.signal, null)
  assert.ok(!events.some(event => event.type === 'child-killed' && event.reason === 'shutdown'))
  assert.ok(!JSON.stringify(events).includes(token.trim()))
  await wait(100)
  assert.equal(supervisor.status.starts, 2)
})

test('failed authenticated health probes replace a hung child and close stays bounded', async t => {
  const { local, options, cleanup } = await fixture(t)
  const childScript = join(local, 'hung-child.mjs')
  const marker = join(local, 'hang-pid')
  await writeFile(childScript, `import { readFile } from 'node:fs/promises'
import { READY_MESSAGE, startSesswire } from ${JSON.stringify(mainUrl)}
await startSesswire()
process.send(READY_MESSAGE)
setInterval(async () => {
  try { if ((await readFile(${JSON.stringify(marker)}, 'utf8')).trim() === String(process.pid)) while (true) {} } catch {}
}, 10)
`)
  const events = []
  const supervisor = await startSupervisor({ ...options, childScript, shutdownTimeoutMs: 100, onEvent: event => events.push(event) })
  cleanup.push(() => supervisor.close())
  await until(() => supervisor.status.phase === 'healthy', 'fixture never became healthy')
  const firstPid = supervisor.status.childPid
  await writeFile(marker, String(firstPid))
  await until(() => supervisor.status.phase === 'healthy' && supervisor.status.childPid !== firstPid, 'hung child was not replaced')
  assert.ok(events.some(event => event.type === 'child-killed' && event.pid === firstPid && event.reason === 'health-failed'))
  const closing = Date.now()
  await supervisor.close()
  assert.ok(Date.now() - closing < 2000, 'uncooperative child exceeded bounded shutdown')
  assert.ok(events.some(event => event.type === 'child-killed' && event.reason === 'shutdown'))
})

test('restart budget is bounded and repeated startup failure terminates supervision', async t => {
  const { local, options, cleanup } = await fixture(t)
  const childScript = join(local, 'exit-child.mjs')
  await writeFile(childScript, 'process.exit(2)\n')
  const supervisor = await startSupervisor({ ...options, childScript, maxRestarts: 2 })
  cleanup.push(() => supervisor.close())
  const result = await deadline(supervisor.done)
  assert.equal(result.phase, 'failed')
  assert.equal(result.starts, 3)
  assert.equal(result.restarts, 2)
  assert.equal(result.childPid, null)
  assert.match(result.lastError, /restart.*budget/i)
})

test('supervision never stops a preexisting router owning the same data directory', async t => {
  const { env, options, cleanup } = await fixture(t)
  const original = await startSesswire({ env, port: 0 })
  cleanup.push(() => original.close())
  const supervisor = await startSupervisor({ ...options, maxRestarts: 0 })
  cleanup.push(() => supervisor.close())
  const result = await deadline(supervisor.done)
  assert.equal(result.phase, 'failed')
  const token = (await readFile(original.tokenPath, 'utf8')).trim()
  assert.equal(await httpStatus(original.endpoint + '/v1/health', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } }, '{}'), 200)
  await supervisor.close()
  assert.equal(await httpStatus(original.consoleUrl), 200)
})

for (const [entry, linked, signal] of [
  ['supervisor', false, 'SIGINT'],
  ['supervisor', true, 'SIGINT'],
  ['main', true, 'SIGTERM']
]) {
  test(`foreground ${entry} started ${linked ? 'via symlink' : 'directly'} releases its process group, port and locks on ${signal}`, { skip: process.platform === 'win32' }, async t => {
    const { local, env, port, cleanup } = await fixture(t)
    const script = fileURLToPath(new URL(`../../src/runtime/${entry}.js`, import.meta.url))
    const path = linked ? join(local, 'linked entry.js') : script
    if (linked) await symlink(script, path)
    // A separate POSIX process group lets us simulate Ctrl+C without signalling the test runner.
    const child = spawn(process.execPath, [path], {
      env: { ...env, SESSWIRE_PORT: String(port) }, detached: true, stdio: ['ignore', 'pipe', 'pipe']
    })
    const exited = once(child, 'close')
    cleanup.push(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await exited
    })
    let output = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk })
    const ready = (entry === 'supervisor' ? 'Sesswire router healthy at ' : 'Sesswire listening at ') + 'http://127.0.0.1:' + port
    await until(() => output.includes(ready) || child.exitCode !== null || child.signalCode !== null, 'foreground startup timed out')
    assert.ok(output.includes(ready), 'entry exited before readiness: ' + output)
    process.kill(-child.pid, signal)
    assert.deepEqual(await deadline(exited), [0, null], output)
    assert.throws(() => process.kill(-child.pid, 0), { code: 'ESRCH' })
    const reopened = await startSesswire({ env, port })
    cleanup.push(() => reopened.close())
    if (entry === 'supervisor') acquireSupervisorLock(reopened.databasePath).close()
  })
}

async function windowsScript(name, env, ...args) {
  const path = fileURLToPath(new URL(`../../scripts/${name}.ps1`, import.meta.url))
  // A background supervisor can outlive PowerShell and inherit its output handles.
  // Wait for the launcher itself, not the last inherited pipe to close.
  const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path, ...args], {
    env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], timeout: 25000
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const [code, signal] = await once(child, 'exit')
  child.stderr.destroy()
  if (code !== 0) throw Object.assign(new Error(stderr || 'PowerShell stopped: ' + signal), { code })
}

test('Windows startup cannot claim another supervisor’s healthy router or overwrite its PID', { skip: process.platform !== 'win32' }, async t => {
  const { local, options, cleanup } = await fixture(t)
  // This process manages a real router, but was not launched from this checkout's start script.
  const owner = await startSupervisor(options)
  cleanup.push(() => owner.close())
  await until(() => owner.status.phase === 'healthy', 'owner never became healthy')
  const pidPath = join(local, 'Sesswire', 'supervisor.pid')
  await writeFile(pidPath, String(process.pid))
  const env = { ...options.env, SESSWIRE_URL: owner.endpoint }
  delete env.SESSWIRE_TOKEN
  await assert.rejects(windowsScript('start', env, '-Wait'), { code: 1, message: /another Sesswire supervisor/i })
  assert.equal(await readFile(pidPath, 'utf8'), String(process.pid))
  assert.equal(owner.status.phase, 'healthy')
})

test('Windows background startup waits for its own router, reuses it and stops it', { skip: process.platform !== 'win32' }, async t => {
  const { local, env, port, cleanup } = await fixture(t)
  env.SESSWIRE_URL = 'http://127.0.0.1:' + port
  delete env.SESSWIRE_TOKEN
  const pidPath = join(local, 'Sesswire', 'supervisor.pid')
  cleanup.push(() => windowsScript('stop', env))
  await windowsScript('start', env, '-Wait')
  const pid = await readFile(pidPath, 'utf8')
  const token = (await readFile(join(local, 'Sesswire', 'router.token'), 'utf8')).trim()
  const health = () => httpStatus(env.SESSWIRE_URL + '/v1/health', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
  }, '{}')
  assert.equal(await health(), 200)
  // An older terminal may still have the previous installation's token.
  env.SESSWIRE_TOKEN = '0'.repeat(64)
  await windowsScript('start', env, '-Wait')
  assert.equal(await readFile(pidPath, 'utf8'), pid)
  await windowsScript('stop', env)
  cleanup.pop()
  await assert.rejects(stat(pidPath), { code: 'ENOENT' })
  await assert.rejects(health(), { code: 'ECONNREFUSED' })
})

test('Windows stop retains the PID on timeout and can stop a supervisor between router starts', { skip: process.platform !== 'win32' }, async t => {
  const { local: tempDir, env, cleanup } = await fixture(t)
  // PowerShell expands 8.3 paths in $PSScriptRoot. Match that spelling in the supervisor command line.
  const local = await realpath(tempDir)
  env.LOCALAPPDATA = local
  // Hold a real process in the childless state without racing the supervisor's restart timer.
  const runtime = join(local, 'src', 'runtime')
  const scripts = join(local, 'scripts')
  const pidPath = join(local, 'Sesswire', 'supervisor.pid')
  await mkdir(runtime, { recursive: true })
  await mkdir(scripts)
  await mkdir(join(local, 'Sesswire'))
  for (const script of ['stop.ps1', 'resolve-install.ps1']) {
    await copyFile(new URL('../../scripts/' + script, import.meta.url), join(scripts, script))
  }
  const script = join(runtime, 'supervisor.js')
  await writeFile(script, 'process.send("ready"); process.on("disconnect", () => process.exit())')
  const owner = spawn(process.execPath, [script], { env, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  const exited = once(owner, 'exit')
  cleanup.push(async () => { if (owner.connected) owner.disconnect(); await exited })
  assert.deepEqual(await deadline(once(owner, 'message').then(([message]) => message)), 'ready')
  await writeFile(pidPath, String(owner.pid))

  // Make taskkill report success before the process exits. Only the test shell sees this function.
  const run = async command => {
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command], {
      cwd: local, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 25000
    })
    let output = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk })
    const [code] = await once(child, 'close')
    return { code, output }
  }
  const stop = '& ./scripts/stop.ps1; exit $LASTEXITCODE'
  const timedOut = await run('function taskkill.exe { $global:LASTEXITCODE = 0 }; ' + stop)
  assert.equal(timedOut.code, 1, timedOut.output)
  assert.match(timedOut.output, /timed out/i)
  assert.equal(await readFile(pidPath, 'utf8'), String(owner.pid))
  assert.equal(owner.exitCode, null)
  // Windows keeps a dead parent's PID, which may now belong to the supervisor.
  // Report this older test process as such an orphan. It must not be stopped or block shutdown.
  const orphan = `function Get-CimInstance($ClassName, $Filter) {
    CimCmdlets\\Get-CimInstance $ClassName -Filter $Filter
    if ($Filter -like 'ParentProcessId=*') { CimCmdlets\\Get-CimInstance $ClassName -Filter 'ProcessId=${process.pid}' }
  }; function taskkill.exe { if ($args -contains '/T') { throw 'Must not stop a tree by parent PID' }; & "$env:SystemRoot\\System32\\taskkill.exe" @args }; `
  const stopped = await run(orphan + stop)
  assert.equal(stopped.code, 0, stopped.output)
  assert.ok(Array.isArray(await deadline(exited)), 'supervisor still running after stop')
  await assert.rejects(stat(pidPath), { code: 'ENOENT' })
})

test('supervisor rejects ephemeral and unusable HTTP ports before initializing local state', async t => {
  const { local, options } = await fixture(t)
  for (const port of [0, -1, 65536, 1.5, NaN, 10080]) await assert.rejects(startSupervisor({ ...options, port }), /SESSWIRE_PORT/)
  await assert.rejects(stat(join(local, 'Sesswire')), { code: 'ENOENT' })
})

test('a stable healthy interval renews the bounded restart budget', async t => {
  const { options, cleanup } = await fixture(t)
  const events = []
  const supervisor = await startSupervisor({ ...options, maxRestarts: 1, stableHealthyMs: 100, onEvent: event => events.push(event) })
  cleanup.push(() => supervisor.close())
  await until(() => supervisor.status.phase === 'healthy', 'initial router never became healthy')
  const firstPid = supervisor.status.childPid
  process.kill(firstPid, 'SIGKILL')
  await until(() => supervisor.status.phase === 'healthy' && supervisor.status.childPid !== firstPid, 'first restart failed')
  await until(() => events.some(event => event.type === 'restart-budget-reset'), 'stable interval did not reset restart budget')
  const secondPid = supervisor.status.childPid
  process.kill(secondPid, 'SIGKILL')
  await until(() => supervisor.status.phase === 'healthy' && supervisor.status.childPid !== secondPid, 'later isolated crash exhausted the restart budget')
  assert.equal(supervisor.status.restarts, 2)
})

test('only one supervisor owns a data directory and ownership is released on close', async t => {
  const { options, cleanup } = await fixture(t)
  const first = await startSupervisor(options)
  cleanup.push(() => first.close())
  await until(() => first.status.phase === 'healthy', 'first supervisor did not start')
  await assert.rejects(startSupervisor(options), { code: 'SESSWIRE_SUPERVISOR_RUNNING' })
  await first.close()
  const next = await startSupervisor(options)
  cleanup.push(() => next.close())
  await until(() => next.status.phase === 'healthy', 'supervisor ownership did not release')
})

test('closing during restart backoff cancels the next child start', async t => {
  const { local, options, cleanup } = await fixture(t)
  const childScript = join(local, 'exiting-child.mjs')
  await writeFile(childScript, 'process.exit(1)\n')
  const supervisor = await startSupervisor({ ...options, childScript, restartBaseMs: 200, restartMaxMs: 200 })
  cleanup.push(() => supervisor.close())
  await until(() => supervisor.status.phase === 'backoff', 'child did not enter restart backoff')
  await supervisor.close()
  await wait(250)
  assert.equal(supervisor.status.starts, 1)
  assert.equal(supervisor.status.phase, 'stopped')
})

test('an occupied port receives no health requests before the owned child reports ready', async t => {
  const { options, cleanup } = await fixture(t)
  let requests = 0
  const unrelated = createHttpServer((request, response) => {
    requests++
    request.resume()
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('{"ready":true}')
  })
  await new Promise(resolve => unrelated.listen(options.port, '127.0.0.1', resolve))
  cleanup.push(() => new Promise(resolve => unrelated.close(resolve)))
  const events = []
  const supervisor = await startSupervisor({ ...options, maxRestarts: 0, onEvent: event => events.push(event) })
  cleanup.push(() => supervisor.close())
  assert.equal((await deadline(supervisor.done)).phase, 'failed')
  assert.equal(requests, 0, 'supervisor sent an authenticated probe to the unrelated service')
  assert.ok(!events.some(event => event.type === 'healthy'), 'unrelated service was mistaken for the owned router')
})

test('a child that never reports ready reaches its startup deadline without health probes', async t => {
  const { local, options, cleanup } = await fixture(t)
  const childScript = join(local, 'never-ready.mjs')
  await writeFile(childScript, 'setInterval(() => {}, 1000)\n')
  const events = []
  const supervisor = await startSupervisor({ ...options, childScript, startupGraceMs: 100, shutdownTimeoutMs: 100, failureThreshold: 1000, maxRestarts: 1, onEvent: event => events.push(event) })
  cleanup.push(() => supervisor.close())
  const result = await deadline(supervisor.done, 2000)
  assert.equal(result.phase, 'failed')
  assert.equal(result.starts, 2)
  assert.match(result.lastError, /ready|startup/i)
  assert.ok(events.some(event => event.type === 'child-killed' && event.reason === 'startup-timeout'))
})

test('the router exits if its parent disconnects before startup finishes', async t => {
  const { env, options, cleanup } = await fixture(t)
  const child = spawn(process.execPath, [fileURLToPath(mainUrl)], { env: { ...env, SESSWIRE_PORT: String(options.port) }, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  const exited = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (code, signal) => resolve({ code, signal })) })
  cleanup.push(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited })
  await new Promise(resolve => child.once('spawn', resolve))
  child.disconnect()
  const result = await deadline(exited, 2000)
  assert.equal(result.code, 0, 'router remained running after its parent disconnected during startup')
  assert.equal(result.signal, null)
  const reopened = await startSesswire({ env, port: options.port })
  cleanup.push(() => reopened.close())
})

// Real adapter code, HTTP, SQLite and router processes. Only the product host
// callbacks and native entry points are simulated; no product is launched.
test('both adapters recover across a router crash between native acceptance and result reporting', { timeout: 15000 }, async t => {
  const { local, options, cleanup } = await fixture(t)
  let crashedPid
  let notifyOwnedExit
  let ownedExitObserved = false
  const ownedExited = new Promise(resolve => { notifyOwnedExit = resolve })
  const router = await startSupervisor({ ...options, onEvent: event => {
    if (event.type === 'child-exit' && event.pid === crashedPid) {
      ownedExitObserved = true
      notifyOwnedExit(event)
    }
  } })
  cleanup.push(() => router.close())
  await until(() => router.status.phase === 'healthy', 'initial router not ready')
  const env = {
    SESSWIRE_URL: router.endpoint, SESSWIRE_NAMESPACE: 'disposable',
    SESSWIRE_TOKEN: (await readFile(join(local, 'Sesswire', 'router.token'), 'utf8')).trim()
  }
  const codexId = randomUUID()
  const claudeId = randomUUID()
  const queues = []
  const prompts = []
  const reports = []
  const reportOutages = []
  let failPrompt
  const promptFailed = new Promise((_, reject) => { failPrompt = reject })
  void promptFailed.catch(() => {})
  const checked = promise => Promise.race([promise, promptFailed])
  let codexRecovered = false
  const fetchImpl = async (url, init) => {
    const response = await fetch(url, init)
    if (response.ok && router.status.starts === 2 && url.endsWith('/session/heartbeat')) codexRecovered = true
    return response
  }
  const codex = createCodexMcp({ env, fetchImpl, pollIntervalMs: 40, heartbeatIntervalMs: 90, spawnProcess: (_, args) => {
    queues.push(args)
    const child = new EventEmitter()
    setImmediate(() => { child.emit('spawn'); child.emit('close', 0) })
    return child
  } })
  cleanup.unshift(() => codex.close())
  const tool = async (name, args = {}) => {
    const response = await codex.handle({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call',
      _meta: { threadId: codexId }, params: { name: 'sesswire_' + name, arguments: args } })
    assert.ok(!response.result.isError, response.result.content[0].text)
    return JSON.parse(response.result.content[0].text)
  }
  const hooks = new Map()
  const timers = new Map()
  register((name, matcher, handler) => hooks.set(matcher.tool ?? name, handler ?? matcher))
  const host = {
    session: { id: async () => claudeId }, env: { get: async name => env[name] }, tool: { register: async () => {} },
    clock: { every: (ms, fn) => { timers.set(ms, fn); return { cancel: () => timers.delete(ms) } } },
    http: { fetch: async (url, init) => {
      if (url.endsWith('/v1/adapter/result')) {
        reports.push(JSON.parse(init.body))
        // Extend only result transport failure beyond the confirmed process
        // exit, independently of how quickly the supervisor restarts it.
        if (reportOutages.length < 2) {
          reportOutages.push({ ownedExitObserved, body: JSON.parse(init.body) })
          throw new TypeError('Simulated result transport outage after owned router exit')
        }
      }
      const response = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs) })
      return { ok: response.ok, status: response.status, text: await response.text() }
    } },
    prompt: { submit: async value => {
      try {
        prompts.push(value.text)
        if (prompts.length === 1) {
          crashedPid = router.status.childPid
          assert.ok(Number.isInteger(crashedPid) && crashedPid > 0, 'owned router PID is unavailable')
          process.kill(crashedPid, 'SIGKILL')
          const exited = await deadline(ownedExited, 2000)
          assert.equal(exited.pid, crashedPid, 'owned router did not exit before result reporting')
        }
        return { text: value.text }
      } catch (error) {
        // The adapter treats native exceptions as unknown. Surface fixture
        // failures separately so that behavior cannot swallow a test error.
        failPrompt(error)
        throw error
      }
    } }
  }
  const next = async event => event
  await hooks.get('session.start')(host, {}, next)
  cleanup.unshift(() => hooks.get('session.end')(host, { sessionId: claudeId, reason: 'prompt_input_exit' }, next))
  const claude = async (name, args = {}) => {
    const value = await hooks.get('mcp__sesswire__' + name)(host, args)
    assert.ok(!value.deny, value.deny)
    return JSON.parse(value.result)
  }
  await tool('join')
  const { shortcode: target } = await claude('join')
  const first = await tool('send', { target, body: 'accepted before crash' })
  assert.equal(first.accepted, true)
  const pending = await tool('send', { target, body: 'pending during crash' })
  assert.equal(pending.accepted, true)
  timers.get(1000)()
  await checked(until(() => reportOutages.length === 2, 'result retry did not encounter both transport outages'))
  assert.ok(reportOutages.every(outage => outage.ownedExitObserved), 'result transport outage was injected before the owned child exited')
  await checked(until(() => router.status.starts === 2 && router.status.phase === 'healthy', 'replacement router not healthy'))
  // The replacement may be ready while the adapter is still backing off.
  // Require an independent recovery without a tool call to trigger it.
  await checked(until(() => codexRecovered, 'Codex did not resume heartbeats after restart'))
  const accepted = async message_id => {
    const status = await tool('status', { message_id })
    const delivery = status.deliveries[0]
    assert.ok(delivery.attemptCount <= 1)
    return delivery.state === 'accepted'
  }
  await checked(until(async () => {
    timers.get(1000)()
    return await accepted(first.messageId) && await accepted(pending.messageId)
  }, 'Claude adapter did not drain its result and the pending message'))
  assert.deepEqual(reports[0], reports[1])
  assert.deepEqual(reports[0], reports[2])
  assert.equal(prompts.length, 2)
  assert.ok(prompts[0].includes(first.messageId) && prompts[0].endsWith('accepted before crash'))
  assert.ok(prompts[1].includes(pending.messageId) && prompts[1].endsWith('pending during crash'))
  const ack = await claude('reply', { replyTo: first.messageId, body: 'explicit reply after crash' })
  assert.equal(ack.accepted, true)
  assert.equal(ack.replyTo, first.messageId)
  await checked(until(() => accepted(ack.messageId), 'Codex did not receive the reply after restart'))
  assert.equal(queues.length, 1)
  assert.equal(queues[0][2], codexId)
  assert.ok(queues[0][4].includes(ack.messageId) && queues[0][4].includes('explicit reply after crash'))
})

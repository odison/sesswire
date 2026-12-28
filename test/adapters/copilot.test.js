import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { attachCopilot } from '../../src/adapters/copilot/adapter.js'
import { Router } from '../../src/core/router.js'
import { Store } from '../../src/core/store.js'
import { createRouterServer } from '../../src/transport/server.js'

const plugin = new URL('../../src/adapters/copilot/', import.meta.url)
const token = 'copilot-adapter-test-token-over-32-characters'
const namespace = 'copilot-test'

test('Copilot plugin exposes a local session extension', () => {
  const manifest = new URL('plugin.json', plugin)
  assert.ok(existsSync(manifest), 'missing Copilot plugin manifest')
  const config = JSON.parse(readFileSync(manifest, 'utf8'))
  assert.equal(config.name, 'sesswire')
  assert.ok(existsSync(new URL('extensions/sesswire/extension.mjs', plugin)))
})

async function fixture(t, settings) {
  const home = mkdtempSync(join(tmpdir(), 'sesswire-copilot-'))
  const root = join(home, 'Sesswire')
  mkdirSync(root)
  if (settings !== undefined) writeFileSync(join(root, 'integrations.json'), settings)
  let offset = 0
  const open = () => new Store(join(root, 'router.sqlite'), { now: () => Date.now() + offset })
  let store = open()
  let router = new Router(store)
  let service = createRouterServer({ router, store, token })
  const { port } = await service.listen(0)
  const env = { LOCALAPPDATA: home, SESSWIRE_URL: 'http://127.0.0.1:' + port, SESSWIRE_TOKEN: token, SESSWIRE_NAMESPACE: namespace }
  const adapters = []
  t.after(async () => {
    await Promise.all(adapters.map(adapter => adapter.close()))
    await service.close()
    store.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const peer = router.observe({ product: 'codex', namespace, nativeId: 'peer', runtimeId: 'peer' })
  router.join(peer.address)

  async function connect({ sessionId = randomUUID(), send = async () => randomUUID(), ...options } = {}) {
    const inputs = []
    const session = { sessionId, send(input) { inputs.push(input); return send(input) } }
    let config
    const adapter = await attachCopilot({
      env, pollIntervalMs: 10, heartbeatIntervalMs: 50, ...options,
      joinSession: async value => { config = value; return session }
    })
    adapters.push(adapter)
    const tools = new Map(config.tools.map(tool => [tool.name, tool]))
    const invoke = (name, args = {}, invocation = { sessionId }) => tools.get('sesswire_' + name).handler(args, invocation)
    async function call(name, args) {
      const result = await invoke(name, args)
      assert.equal(typeof result, 'string', result?.textResultForLlm)
      return JSON.parse(result)
    }
    const current = () => store.getSessionByNative('copilot', namespace, sessionId)
    return { sessionId, tools, invoke, call, inputs, current, close: adapter.close }
  }
  const send = (target, body) => router.send({ senderAddress: peer.address, target, body }).id
  const delivery = (id, address) => store.getDelivery(id, address).delivery
  async function restart() {
    await service.close()
    store.close()
    offset += 31_000
    store = open()
    router = new Router(store)
    service = createRouterServer({ router, store, token })
    await delay(120)
    await service.listen(port)
  }
  return { connect, store, peer, send, delivery, env, root, restart }
}

async function waitFor(check, message) {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await delay(10)
  }
  assert.fail(message)
}

const enabled = JSON.stringify({ version: 1, products: { copilot: { autoJoin: true } }, changes: [] })

function statusFiles(root, id) {
  const dir = join(root, 'copilot-status', id)
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(name => name.endsWith('.json')).map(name => join(dir, name))
}

async function waitStatus(root, id, matches) {
  const deadline = Date.now() + 15000
  do {
    for (const file of statusFiles(root, id)) {
      const record = JSON.parse(readFileSync(file, 'utf8'))
      if (matches(record)) return { file, record }
    }
    await delay(30)
  } while (Date.now() < deadline)
  assert.fail('No matching Copilot status file for ' + id)
}

test('Copilot publishes only private display fields, follows membership and removes its own record', async t => {
  const { root, connect } = await fixture(t)
  const a = await connect()
  const { shortcode } = await a.call('identity')
  const { file } = await waitStatus(root, a.sessionId, s => s.session?.joined === false)
  if (process.platform === 'win32') {
    const check = '$ErrorActionPreference = "Stop"; $rules = [IO.FileInfo]::new($env:SW_TEST_FILE).GetAccessControl().Access; ' +
      'if ($rules.Count -ne 1 -or $rules[0].IdentityReference.Translate([Security.Principal.SecurityIdentifier]) -ne [Security.Principal.WindowsIdentity]::GetCurrent().User) { exit 1 }'
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', check], {
      windowsHide: true, env: { ...process.env, SW_TEST_FILE: file }
    })
  } else {
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.equal(statSync(join(root, 'copilot-status', a.sessionId)).mode & 0o777, 0o700)
  }
  await a.call('join')
  await a.call('rename', { nickname: '始皇' })
  const { record } = await waitStatus(root, a.sessionId, s => s.session?.nickname === '始皇')
  assert.deepEqual(record.session, { nativeId: a.sessionId, nickname: '始皇', shortcode, online: true, joined: true, left: false })
  assert.ok(!JSON.stringify(record).includes(token))
  assert.ok(!JSON.stringify(record).includes(a.current().runtimeId))
  await a.call('leave')
  await waitStatus(root, a.sessionId, s => s.session?.left === true)
  const b = await connect({ sessionId: a.sessionId })
  await waitStatus(root, a.sessionId, s => s.conflict)
  await b.close()
  assert.deepEqual(statusFiles(root, a.sessionId), [file])
  const closing = a.close()
  // Windows Copilot can terminate the extension as soon as stdin.end returns.
  assert.deepEqual(statusFiles(root, a.sessionId), [], 'cleanup must precede the first await')
  await closing
  assert.deepEqual(statusFiles(root, a.sessionId), [])
})

test('Copilot publishes a disconnection and recovery without changing delivery or automatic joining', async t => {
  const { root, connect } = await fixture(t, enabled)
  let online = true
  const a = await connect({ retryDelay: () => 100, fetchImpl(url, init) {
    if (!online) throw new Error('offline')
    return fetch(url, init)
  } })
  const { record } = await waitStatus(root, a.sessionId, s => s.session?.joined)
  online = false
  await waitStatus(root, a.sessionId, s => s.retrying && !s.conflict)
  online = true
  const back = await waitStatus(root, a.sessionId, s => !s.retrying && s.session?.online)
  assert.equal(back.record.session.shortcode, record.session.shortcode)
  assert.deepEqual(a.inputs, [])
})

test('Copilot ignores broken, unknown or other product settings and uses explicit credentials first', async t => {
  const { connect, root } = await fixture(t)
  writeFileSync(join(root, 'router.token'), 'x'.repeat(64))
  for (const settings of ['{', 'null', enabled.replace('1', '2'), enabled.replace('true', '"true"'), enabled.replace('copilot', 'claude')]) {
    writeFileSync(join(root, 'integrations.json'), settings)
    const a = await connect()
    assert.equal((await a.call('identity')).joined, false)
    await a.close()
  }
})

test('adapters resolve the loopback port and namespace independently and only read existing files', async t => {
  const { connect, env, root } = await fixture(t, enabled)
  const path = join(root, 'router.json')
  const port = Number(new URL(env.SESSWIRE_URL).port)
  writeFileSync(join(root, 'router.token'), token + '\n')
  for (const [overrides, settings] of [
    [{}, { port, namespace }],
    [{ SESSWIRE_URL: env.SESSWIRE_URL }, { port: 43128, namespace }],
    [{ SESSWIRE_URL: env.SESSWIRE_URL }, { port: 'invalid', namespace }],
    [{ SESSWIRE_NAMESPACE: namespace }, { port, namespace: 'different' }],
    [{ SESSWIRE_NAMESPACE: namespace }, { port, namespace: null }],
    [{ SESSWIRE_URL: env.SESSWIRE_URL, SESSWIRE_NAMESPACE: namespace }, null]
  ]) {
    const original = JSON.stringify(settings)
    writeFileSync(path, original)
    const requests = []
    const adapter = await connect({ env: { LOCALAPPDATA: env.LOCALAPPDATA, ...overrides }, fetchImpl(url, init) {
      requests.push(url)
      if (!url.startsWith(env.SESSWIRE_URL + '/')) throw new Error('wrong endpoint')
      return fetch(url, init)
    } })
    try {
      assert.equal((await adapter.call('identity')).joined, true)
      assert.equal(adapter.current().namespace, namespace)
      assert.equal(requests[0], env.SESSWIRE_URL + '/v1/session/observe')
      assert.equal(readFileSync(path, 'utf8'), original)
    } finally { await adapter.close() }
  }
})

test('invalid or unreadable router.json keeps Copilot tools registered without any fallback requests', async t => {
  const { connect, env, root } = await fixture(t, enabled)
  const path = join(root, 'router.json')
  const values = [null, [], {}, { port: 43128 }, { namespace }, ...[0, 80, 70000, 1234.5, '43128'].map(port => ({ port, namespace })),
    ...[null, 1, '', '  ', 'x'.repeat(129), 'a\0b', '\ud800'].map(namespace => ({ port: 43128, namespace })),
    { port: 43128, namespace, host: 'example.org' }, { port: 43128, namespace, token: 'sensitive' }]
  for (const data of ['{sensitive', ...values.map(value => JSON.stringify(value)), undefined]) {
    if (data === undefined) { rmSync(path); mkdirSync(path) } else writeFileSync(path, data)
    const warnings = []
    let requests = 0
    const adapter = await connect({ env: { LOCALAPPDATA: env.LOCALAPPDATA, SESSWIRE_TOKEN: token },
      fetchImpl() { requests++; throw new Error('unexpected router request') }, onWarning: text => warnings.push(text) })
    assert.equal(adapter.tools.size, 9)
    for (const name of ['identity', 'join']) {
      const failure = await adapter.invoke(name)
      assert.equal(failure.resultType, 'failure')
      assert.match(failure.textResultForLlm, /router-config-invalid.*router\.json/)
      assert.doesNotMatch(failure.textResultForLlm, /sensitive/)
    }
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /router-config-invalid/)
    assert.doesNotMatch(warnings[0], /sensitive/)
    await adapter.close()
    assert.equal(requests, 0)
  }
})

test('Copilot uses repaired settings only on restart and never exposes the token or falls back to a default port', async t => {
  const { connect, env, root } = await fixture(t, enabled)
  const path = join(root, 'router.json')
  const requests = [], warnings = []
  const options = {
    sessionId: randomUUID(), env: { LOCALAPPDATA: env.LOCALAPPDATA, SESSWIRE_TOKEN: token, SESSWIRE_NAMESPACE: namespace },
    onWarning: message => warnings.push(message), retryDelay: () => 10,
    fetchImpl(url, init) {
      requests.push(url)
      if (!url.startsWith(env.SESSWIRE_URL + '/')) throw new Error('wrong endpoint')
      return fetch(url, init)
    }
  }
  writeFileSync(path, '{' + token)
  const initial = await connect(options)
  writeFileSync(path, JSON.stringify({ port: Number(new URL(env.SESSWIRE_URL).port), namespace: 'other' }))
  await delay(30)
  const failure = await initial.invoke('identity')
  assert.match(failure.textResultForLlm, /router-config-invalid/)
  assert.equal(JSON.stringify([warnings, failure]).includes(token), false)
  assert.deepEqual(requests, [])
  await initial.close()
  const restarted = await connect(options)
  assert.equal((await restarted.call('identity')).joined, true)
  assert.equal(restarted.current().namespace, namespace)
  assert.equal(requests[0], env.SESSWIRE_URL + '/v1/session/observe')
  assert.equal(warnings.length, 1)
})

test('the fallback endpoint stays local and retries back off with jitter capped at thirty seconds', async t => {
  const { connect, env } = await fixture(t, enabled)
  const seen = []
  const a = await connect({ env: { ...env, SESSWIRE_URL: undefined }, fetchImpl(url) {
    seen.push(url)
    throw new Error('unreachable')
  } })
  await waitFor(() => seen.length, 'no observation')
  assert.deepEqual(seen, ['http://127.0.0.1:43129/v1/session/observe'])
  await a.close()
  const { reconnectDelay } = await import('../../src/adapters/shared/session-client.js')
  for (const [attempt, limit] of [1000, 2000, 4000, 8000, 16000, 30000, 30000].entries()) {
    assert.equal(reconnectDelay(attempt, false, 0), limit * 0.9)
    assert.equal(reconnectDelay(attempt, false, 1), limit)
  }
  assert.ok(reconnectDelay(0, true) >= 27000)
})

test('Copilot starts without waiting for the router and recovers automatically without prompting', async t => {
  const { connect, send, delivery, env, root, store } = await fixture(t, enabled)
  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const requests = []
  writeFileSync(join(root, 'router.token'), token + '\n')
  const connecting = connect({ env: { ...env, SESSWIRE_TOKEN: undefined }, fetchImpl: async (url, init) => {
    requests.push(url)
    if (requests.length === 1) {
      entered.resolve()
      await gate.promise
      throw new Error('router stopped')
    }
    return fetch(url, init)
  } })
  t.after(() => gate.resolve())
  await entered.promise
  const a = await Promise.race([connecting, delay(250).then(() => null)])
  gate.resolve()
  assert.ok(a, 'startup waited for the first observation')
  await delay(20)
  assert.match((await a.invoke('identity')).textResultForLlm, /router-unavailable/)
  assert.equal(requests.length, 1, 'tools must not trigger another connection during backoff')
  await waitFor(() => a.current()?.joined, 'startup did not recover')
  assert.equal(a.inputs.length, 0)
  const { shortcode, address } = a.current()
  const sub = await a.invoke('identity', {}, { sessionId: a.sessionId, agentId: 'subagent' })
  assert.equal(JSON.parse(sub).shortcode, shortcode)
  assert.equal(store.getSessionByNative('copilot', namespace, 'subagent'), null)
  const id = send(shortcode, 'hello')
  await waitFor(() => delivery(id, address).state === 'accepted', 'not receiving after recovery')
  assert.equal(a.inputs.length, 1)
})

test('Copilot respects a leave across restart, disconnection and reopen until an explicit join', async t => {
  const { connect, restart } = await fixture(t, enabled)
  const joins = []
  const fetchImpl = (url, init) => {
    if (url.endsWith('/join')) joins.push(JSON.parse(init.body))
    return fetch(url, init)
  }
  const a = await connect({ fetchImpl })
  await waitFor(() => a.current()?.joined, 'no automatic membership')
  const { shortcode, generation } = a.current()
  await a.call('rename', { nickname: '始皇' })
  await a.call('leave')
  await restart()
  await waitFor(() => a.current().online && a.current().generation > generation, 'router restart lost binding')
  assert.equal(a.current().left, true)
  await a.close()
  const b = await connect({ sessionId: a.sessionId, fetchImpl })
  await waitFor(() => b.current().online, 'reopened session missing')
  assert.deepEqual(await b.call('identity'), { shortcode, nickname: '始皇', joined: false, left: true, online: true })
  assert.deepEqual(joins.map(payload => payload.automatic), [true])
  assert.equal((await b.call('join')).joined, true)
  assert.equal(b.current().left, false)
  await b.close()
  const c = await connect({ sessionId: a.sessionId, fetchImpl })
  await waitFor(() => c.current().online, 'rejoined identity did not resume')
  assert.equal((await c.call('identity')).joined, true)
  assert.deepEqual(joins.map(payload => payload.automatic), [true, undefined])
})

test('Copilot honors a leave between observation and automatic join without claiming messages', async t => {
  const { connect } = await fixture(t, enabled)
  const observations = [], joins = []
  let claims = 0, heartbeats = 0
  const a = await connect({ onObserved: session => observations.push(session), fetchImpl: async (url, init) => {
    if (url.endsWith('/claim')) claims++
    if (url.endsWith('/join')) {
      const { automatic, ...identity } = JSON.parse(init.body)
      const leave = await fetch(url.replace('/join', '/leave'), { ...init, body: JSON.stringify(identity) })
      await leave.text()
      const response = await fetch(url, init)
      joins.push([automatic, leave.status, response.status])
      return response
    }
    const response = await fetch(url, init)
    if (url.endsWith('/heartbeat') && response.ok) heartbeats++
    return response
  } })
  await waitFor(() => heartbeats >= 2, 'left session stopped renewing its binding')
  assert.equal(observations[0].joined, false)
  assert.equal(observations[0].left, true)
  assert.equal((await a.call('identity')).left, true)
  assert.deepEqual(joins, [[true, 200, 200]])
  assert.equal(claims, 0)
  assert.equal(a.inputs.length, 0)
})

test('Copilot retries automatic join after a 400 unrelated to legacy field validation', async t => {
  const { connect } = await fixture(t, enabled)
  const joins = [], warnings = []
  const a = await connect({ retryDelay: () => 10, onWarning: warning => warnings.push(warning), fetchImpl(url, init) {
    if (url.endsWith('/join')) {
      joins.push(JSON.parse(init.body).automatic)
      if (joins.length === 1) return Response.json({ error: 'invalid-identity' }, { status: 400 })
    }
    return fetch(url, init)
  } })
  await waitFor(() => a.current()?.joined, 'automatic join did not recover')
  assert.deepEqual(joins, [true, true])
  assert.deepEqual(warnings, [])
  assert.equal(a.inputs.length, 0)
})

test('legacy routers disable only automatic joins and explicit members can still receive', async t => {
  const { connect, send, delivery } = await fixture(t, enabled)
  const joins = [], warnings = []
  let renewed = false
  const a = await connect({ onWarning: warning => warnings.push(warning), fetchImpl: async (url, init) => {
    if (url.endsWith('/join')) {
      const payload = JSON.parse(init.body)
      joins.push(payload)
      if ('automatic' in payload) return Response.json({ error: 'invalid-fields' }, { status: 400 })
    }
    const response = await fetch(url, init)
    if (url.endsWith('/heartbeat') && response.ok) renewed = true
    if (!url.endsWith('/observe')) return response
    const data = await response.json()
    delete data.session.left
    return Response.json(data)
  } })
  await waitFor(() => warnings.length, 'missing router upgrade warning')
  assert.match(warnings[0], /router-upgrade-required/)
  await waitFor(() => renewed, 'legacy router stopped receiving heartbeats')
  assert.equal((await a.call('identity')).left, null)
  assert.equal((await a.call('identity')).joined, false)
  assert.deepEqual(joins.map(payload => payload.automatic), [true])
  assert.equal(a.inputs.length, 0)
  assert.equal((await a.call('join')).joined, true)
  const { shortcode, address } = a.current()
  const id = send(shortcode, 'after explicit join')
  await waitFor(() => delivery(id, address).state === 'accepted', 'legacy router did not deliver')
  assert.equal(a.inputs.length, 1)
  assert.equal(warnings.length, 1)
  assert.deepEqual(joins.map(payload => payload.automatic), [true, undefined])
})

test('a lost automatic join response is recovered by observation and close cancels outstanding retries', async t => {
  const { connect } = await fixture(t, enabled)
  const joins = [], delays = []
  let attempts = 0
  const a = await connect({ retryDelay(attempt) { delays.push(attempt); return 30 }, fetchImpl: async (url, init) => {
    if (url.endsWith('/observe') && ++attempts < 3) throw new Error('offline')
    const response = await fetch(url, init)
    if (url.endsWith('/join')) {
      joins.push(JSON.parse(init.body))
      await response.text()
      throw new Error('acknowledgment lost')
    }
    return response
  } })
  await waitFor(() => attempts >= 4, 'no retry after lost join')
  assert.equal((await a.call('identity')).joined, true)
  assert.deepEqual(joins.map(body => body.automatic), [true])
  assert.deepEqual(delays, [0, 1, 2])
  await a.close()
  let failed = 0
  const b = await connect({ retryDelay: () => 30, fetchImpl: () => { failed++; throw new Error('offline') } })
  await b.close()
  await delay(60)
  assert.equal(failed, 1)
})

test('a tool sharing a failed startup observation receives the same sanitized unavailable error', async t => {
  const { connect } = await fixture(t, enabled)
  const gate = Promise.withResolvers()
  const a = await connect({ fetchImpl: async () => { await gate.promise; throw new Error('internal failure') } })
  const pending = a.invoke('identity')
  gate.resolve()
  assert.equal((await pending).textResultForLlm, 'router-unavailable')
})

test('Copilot uses the CLI identity for all nine tools and requires explicit membership', async t => {
  const { connect, peer, env } = await fixture(t)
  await assert.rejects(connect({ sessionId: '' }), /session ID/)
  await assert.rejects(connect({ env: { ...env, SESSWIRE_URL: 'https://example.com:8080' } }), /SESSWIRE_URL/)
  const a = await connect()
  assert.deepEqual([...a.tools.keys()].sort(), ['directory', 'identity', 'join', 'leave', 'rename', 'reply', 'send', 'status', 'transfer_nickname'].map(key => 'sesswire_' + key))
  assert.deepEqual(a.tools.get('sesswire_reply').parameters.required, ['message_id', 'body'])
  await waitFor(() => a.current(), 'missing background observation')
  assert.equal(a.current().joined, false)
  const { shortcode } = a.current()
  assert.deepEqual(await a.call('identity'), { shortcode, joined: false, left: false, online: true, nickname: null })
  assert.equal((await a.call('rename', { nickname: '始皇' })).nickname, '始皇')
  assert.equal((await a.call('identity')).nickname, '始皇')
  assert.equal((await a.invoke('transfer_nickname', { recipient: peer.shortcode, holder: shortcode })).resultType, 'failure')
  assert.equal((await a.call('transfer_nickname', { recipient: peer.shortcode })).nickname, '始皇')
  assert.equal((await a.call('identity')).nickname, null)
  for (const invocation of [{}, { sessionId: randomUUID() }]) {
    assert.equal((await a.invoke('join', {}, invocation)).resultType, 'failure')
  }
  assert.equal(a.current().joined, false)
  assert.equal((await a.call('join')).shortcode, shortcode)
  const target = peer.shortcode
  const directory = await a.call('directory', { shortcode: target })
  assert.deepEqual(directory.sessions.map(s => s.shortcode), [target])
  assert.equal((await a.invoke('send', { target, body: 'forged', nativeId: 'peer' })).resultType, 'failure')
  assert.equal((await a.call('leave')).joined, false)
  assert.equal((await a.call('identity')).left, true)
  assert.match((await a.invoke('send', { target, body: 'left' })).textResultForLlm, /session-not-joined/)
  assert.equal((await a.call('join')).shortcode, shortcode)
  await a.close()
  assert.equal(a.current().online, false)
  assert.equal((await a.invoke('join')).resultType, 'failure')
})

test('Copilot and Codex session tools bound router responses and explain UTF-8 message limits', async t => {
  const { connect, peer } = await fixture(t)
  const directory = { sessions: Array.from({ length: 500 }, (_, i) => ({ nativeId: String(i), projectPath: '目'.repeat(256) })) }
  const a = await connect({ fetchImpl: (url, init) => {
    if (url.endsWith('/sessions/list')) return Response.json(directory)
    if (url.endsWith('/message/reply')) return Response.json({ error: 'message-too-large' }, { status: 413 })
    return fetch(url, init)
  } })
  await a.call('join')
  assert.deepEqual((await a.call('directory')).sessions, directory.sessions)
  directory.sessions = ['😀'.repeat(2 * 1024 * 1024)]
  assert.match((await a.invoke('directory')).textResultForLlm, /response exceeded limit/)
  const body = '😀'.repeat(4096)
  const target = peer.shortcode
  const { messageId } = await a.call('send', { target, body })
  for (const name of ['send', 'reply']) assert.match(a.tools.get('sesswire_' + name).description, /16384 UTF-8 bytes/)
  for (const [name, args] of [['send', { target, body: body + 'x' }], ['reply', { message_id: messageId, body: 'server rejection' }]]) {
    assert.match((await a.invoke(name, args)).textResultForLlm, /message-too-large.*16384 UTF-8 bytes/)
  }
  for (const invalid of ['\0', '\ud800']) assert.equal((await a.invoke('send', { target, body: body + invalid })).textResultForLlm, 'invalid-message')
})

test('concurrent Copilot sessions route by logical name and reply only to the original sender', async t => {
  const { connect, store, delivery } = await fixture(t)
  const [a, b] = await Promise.all([connect(), connect()])
  const from = await a.call('join')
  const to = await b.call('join')
  assert.notEqual(from.shortcode, to.shortcode)
  store.setScope({ scope: 'project', expectedVersion: 0, members: [from.shortcode, to.shortcode], defaults: [] })
  store.setName({ scope: 'project', name: 'review', expectedVersion: 0, mode: 'unicast', targets: [to.shortcode] })
  const { messageId } = await a.call('send', { target: 'project/review', body: '中文 PING' })
  await waitFor(() => delivery(messageId, b.current().address).state === 'accepted', 'missing Copilot enqueue acknowledgement')
  assert.equal(b.inputs.length, 1)
  assert.equal(b.inputs[0].mode, 'immediate')
  for (const value of [messageId, from.shortcode, '中文 PING', 'sesswire_reply', 'message_id']) assert.ok(b.inputs[0].prompt.includes(value))
  assert.equal(a.inputs.length, 0)
  assert.equal((await a.call('status', { message_id: messageId })).deliveries[0].state, 'accepted')
  const reply = await b.call('reply', { message_id: messageId, body: 'PONG' })
  assert.equal(reply.replyTo, messageId)
  await waitFor(() => delivery(reply.messageId, a.current().address).state === 'accepted', 'reply did not return')
  assert.equal(a.inputs.length, 1)
  assert.ok(a.inputs[0].prompt.includes('replying to ' + messageId))
  assert.ok(a.inputs[0].prompt.includes('PONG'))
})

test('resuming a joined Copilot session preserves its address and drains offline work', async t => {
  const { connect, send, delivery } = await fixture(t)
  const a = await connect()
  const { shortcode } = await a.call('join')
  const { address, generation } = a.current()
  await a.close()
  const body = '\u0001'.repeat(16_384)
  const id = send(shortcode, body)
  const b = await connect({ sessionId: a.sessionId })
  await waitFor(() => delivery(id, address).state === 'accepted', 'joined session did not reconnect')
  assert.equal(b.current().shortcode, shortcode)
  assert.ok(b.current().generation > generation)
  assert.equal(a.inputs.length, 0)
  assert.equal(b.inputs.length, 1)
  assert.ok(b.inputs[0].prompt.includes(body))
})

test('an abrupt extension exit releases its joined binding before the lease expires', async t => {
  const { connect, env, send, store, delivery } = await fixture(t)
  const sessionId = randomUUID()
  const current = () => store.getSessionByNative('copilot', namespace, sessionId)
  // Copilot on Windows terminates the extension without waiting for close().
  const child = `
    import { attachCopilot } from '${new URL('adapter.js', plugin)}'
    const sessionId = '${sessionId}'
    let join
    await attachCopilot({ joinSession: async ({ tools }) => {
      join = tools.find(tool => tool.name === 'sesswire_join')
      return { sessionId }
    } })
    const result = await join.handler({}, { sessionId })
    if (!JSON.parse(result).joined) throw new Error('Expected membership')
    process.stdout.write('joined')
  `
  const extension = spawn(process.execPath, ['--input-type=module', '--eval', child], {
    env: { ...process.env, ...env }, windowsHide: true, timeout: 10_000, stdio: ['ignore', 'pipe', 'inherit']
  })
  extension.stdout.once('data', () => extension.kill('SIGKILL'))
  const [, signal] = await once(extension, 'close')
  assert.equal(signal, 'SIGKILL')
  await waitFor(() => current()?.online === false, 'terminated extension still owns the session')
  const { address, shortcode, generation, joined } = current()
  assert.equal(joined, true)
  const id = send(shortcode, 'while the extension is stopped')
  assert.equal(delivery(id, address).attemptCount, 0)
  const resumed = await connect({ sessionId })
  await waitFor(() => delivery(id, address).state === 'accepted', 'resume missed the offline message')
  assert.equal(current().shortcode, shortcode)
  assert.equal(current().generation, generation + 1)
  assert.equal(resumed.inputs.length, 1)
  assert.equal(delivery(id, address).attemptCount, 1)
})

test('a competing extension starts quietly, waits for release and delivers exactly once', async t => {
  const { connect, send, delivery } = await fixture(t, enabled)
  const a = await connect()
  await waitFor(() => a.current()?.joined, 'first window not joined')
  const initial = a.current()
  const attempts = []
  const b = await connect({ sessionId: a.sessionId, retryDelay: (attempt, conflict) => {
    attempts.push(conflict)
    return 250
  } })
  await waitFor(() => attempts.length, 'no conflict retry scheduled')
  assert.deepEqual(attempts, [true])
  assert.match((await b.invoke('identity')).textResultForLlm, /active-runtime-binding/)
  assert.deepEqual(a.current(), initial)
  await a.close()
  const id = send(initial.shortcode, 'held for the other window')
  await waitFor(() => delivery(id, initial.address).state === 'accepted', 'second window did not take over')
  assert.notEqual(b.current().runtimeId, initial.runtimeId)
  assert.equal(b.inputs.length, 1)
  assert.equal(a.inputs.length, 0)
  assert.equal(delivery(id, initial.address).attemptCount, 1)
})

test('Copilot rechecks ownership after the disconnect watch is lost before enqueue', async t => {
  const { connect, store, send, delivery } = await fixture(t)
  let started = false
  let replacement
  let fenced = false
  const a = await connect({ heartbeatIntervalMs: 60_000, fetchImpl: async (url, options) => {
    if (url.endsWith('/session/watch')) {
      if (!started || replacement) throw new Error('watch unavailable')
      // The router sees the connection close before the adapter receives the headers.
      const response = await fetch(url, options)
      await response.body.cancel()
      await waitFor(() => !a.current().online, 'router did not release the disconnected binding')
      replacement = store.observeSession({ product: 'copilot', namespace, nativeId: a.sessionId, runtimeId: randomUUID() })
      throw new Error('watch acknowledgement lost')
    }
    const response = await fetch(url, options)
    if (url.endsWith('/adapter/start') && response.ok) started = true
    if (replacement && response.status === 409 && url.endsWith('/session/observe')) fenced = true
    return response
  } })
  const { shortcode } = await a.call('join')
  const id = send(shortcode, 'ownership changes while reconnecting')
  await waitFor(() => fenced || a.inputs.length > 0, 'handoff did not reach the ownership check')
  assert.ok(replacement, 'expected another runtime to acquire the session')
  assert.equal(a.inputs.length, 0, 'stale runtime submitted a native message')
  assert.equal(delivery(id, replacement.address).state, 'unknown')
  await a.close()
  assert.deepEqual(a.current(), replacement)
})

test('heartbeat starts polling after a successful join response was lost', async t => {
  const { connect, send, delivery } = await fixture(t)
  const a = await connect({ fetchImpl: async (url, options) => {
    const response = await fetch(url, options)
    if (url.endsWith('/session/join')) {
      await response.arrayBuffer()
      throw new Error('lost join acknowledgement')
    }
    return response
  } })
  assert.equal((await a.invoke('join')).resultType, 'failure')
  const { address, shortcode, joined } = a.current()
  assert.equal(joined, true)
  const id = send(shortcode, 'without another tool call')
  await waitFor(() => delivery(id, address).state === 'accepted', 'heartbeat did not resume polling')
  assert.equal(a.inputs.length, 1)
  assert.equal(delivery(id, address).attemptCount, 1)
})

test('Copilot retries lost claim/start/result responses without replaying a native submission', async t => {
  const { connect, send, delivery } = await fixture(t)
  const requests = { claim: [], start: [], result: [] }
  const a = await connect({ fetchImpl: async (url, options) => {
    const response = await fetch(url, options)
    const stage = url.split('/').at(-1)
    if (requests[stage] && (stage !== 'claim' || (await response.clone().json()).message)) {
      requests[stage].push(JSON.parse(options.body))
      if (requests[stage].length === 1) {
        await response.arrayBuffer()
        throw new Error('lost response')
      }
    }
    return response
  } })
  const { shortcode } = await a.call('join')
  const id = send(shortcode, 'only once')
  await waitFor(() => requests.result.length >= 2, 'missing result retry')
  assert.equal(a.inputs.length, 1)
  assert.equal(delivery(id, a.current().address).state, 'accepted')
  for (const history of Object.values(requests)) assert.deepEqual(history[0], history[1])
})

test('ambiguous Copilot sends remain unknown without blocking later messages or being replayed', async t => {
  const { connect, send, delivery } = await fixture(t)
  const outcomes = [() => { throw new Error('connection closed') }, () => '', () => new Promise(() => {}), () => randomUUID()]
  const a = await connect({ send: () => outcomes.shift()(), queueTimeoutMs: 30 })
  const { shortcode } = await a.call('join')
  const ids = ['error', 'no ID', 'timeout', 'accepted'].map(body => send(shortcode, body))
  const get = id => delivery(id, a.current().address)
  await waitFor(() => get(ids[3]).state === 'accepted', 'queue stalled after an ambiguous send')
  assert.deepEqual(ids.map(id => get(id).state), ['unknown', 'unknown', 'unknown', 'accepted'])
  assert.equal(a.inputs.length, 4)
  assert.ok(a.inputs.every(({ prompt }, i) => prompt.includes(ids[i])))
  assert.ok(ids.every(id => get(id).attemptCount === 1))
})

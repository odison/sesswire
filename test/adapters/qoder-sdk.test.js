import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createRouterServer } from '../../src/transport/server.js'
import { Router } from '../../src/core/router.js'
import { Store } from '../../src/core/store.js'
import { createQoderSdkSession } from '../../src/adapters/qoder-sdk.js'

const token = 'qoder-adapter-test-token-with-more-than-32-bytes'
const envFor = ({ url, dir }) => ({ LOCALAPPDATA: dir, SESSWIRE_URL: url, SESSWIRE_TOKEN: token, SESSWIRE_NAMESPACE: 'qoder-test-profile' })

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sesswire-qoder-adapter-'))
  const store = new Store(join(dir, 'router.db'))
  const router = new Router(store)
  const service = createRouterServer({ router, store, token })
  const address = await service.listen(0)
  t.after(async () => {
    await service.close()
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  return { store, router, dir, url: `http://127.0.0.1:${address.port}/` }
}

function createSdkHarness(sessionId, waitForFirstInput = false, afterInput) {
  const received = []
  const toolDefinitions = new Map()
  let endOutput
  let inputTask
  let queryOptions
  const sdk = {
    qodercliAuth: () => ({ type: 'qodercli' }),
    createSdkMcpServer: server => server,
    tool: (name, description, schema, handler) => {
      const definition = { name, description, schema, handler }
      toolDefinitions.set(name, definition)
      return definition
    },
    query({ prompt, options }) {
      queryOptions = options
      assert.equal(options.auth.type, 'qodercli')
      assert.equal(options.mcpServers.sesswire.name, 'sesswire')
      let finishOutput
      const outputFinished = new Promise(resolve => { finishOutput = resolve })
      endOutput = finishOutput
      inputTask = (async () => {
        for await (const message of prompt) {
          received.push(message)
          await afterInput?.(message)
        }
      })()
      return {
        async *[Symbol.asyncIterator]() {
          if (waitForFirstInput) await waitFor(() => received.length, 'no startup input before init')
          yield { type: 'system', subtype: 'init', session_id: sessionId }
          await outputFinished
        },
        async close() {
          finishOutput()
          await inputTask
        }
      }
    },
    shutdownDaemon: async () => {}
  }
  return { sdk, received, toolDefinitions, get queryOptions() { return queryOptions } }
}

async function waitFor(check, message) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return
    await delay(10)
  }
  assert.fail(message)
}

test('Qoder launcher defers to adapter settings and never reports an unjoined or unavailable session as joined', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sesswire-launcher-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const launcher = readFileSync(new URL('../../tools/sessions/qoder-sdk.js', import.meta.url), 'utf8')
  const stub = `function createQoderSdkSession(options) {
    if (options.autoJoin === true) throw new Error('launcher bypassed install settings')
    let submits = 0
    return {
      submit() { submits++ },
      ready: Promise.resolve(JSON.parse(process.argv[2])),
      async run() { if (submits !== 1) throw new Error('expected only the SDK startup prompt') },
      async close() {}
    }
  }`
  const path = join(dir, 'launch.mjs')
  const source = launcher.replace("import { createQoderSdkSession } from '../../src/adapters/qoder-sdk.js'", stub)
  assert.notEqual(source, launcher)
  writeFileSync(path, source)
  for (const [identity, message] of [
    [{ online: false }, /retry/i],
    [{ online: true, joined: false, left: true, shortcode: '@ABCDE' }, /left/i],
    [{ online: true, joined: false, shortcode: '@ABCDE' }, /not joined/i],
    [{ online: true, joined: true, shortcode: '@ABCDE' }, /joined as @ABCDE/]
  ]) {
    const result = spawnSync(process.execPath, [path, JSON.stringify({ nativeId: 'test', ...identity })], {
      encoding: 'utf8', env: { LOCALAPPDATA: dir }, windowsHide: true, timeout: 5000
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, message)
    if (!identity.joined) assert.doesNotMatch(result.stderr, /joined as/)
  }
})

test('Qoder automatic activation uses the guarded join and honors a leave on reopen', async t => {
  const f = await fixture(t)
  const requests = []
  const root = join(f.dir, 'Sesswire')
  mkdirSync(root)
  writeFileSync(join(root, 'router.token'), token + '\n')
  writeFileSync(join(root, 'router.json'), JSON.stringify({ port: Number(new URL(f.url).port), namespace: 'from-file' }))
  writeFileSync(join(root, 'integrations.json'), JSON.stringify({ version: 1, products: { qoder: { autoJoin: true } }, changes: [] }))
  const start = async (id, autoJoin) => {
    const harness = createSdkHarness(id)
    const session = createQoderSdkSession({ env: { LOCALAPPDATA: f.dir }, sdk: harness.sdk, autoJoin,
      fetchImpl(url, init) {
        if (!url.startsWith(f.url)) throw new Error('wrong endpoint')
        if (url.endsWith('/join')) requests.push(JSON.parse(init.body))
        return fetch(url, init)
      } })
    const completion = session.run()
    const close = async () => { await session.close(); await completion }
    t.after(close)
    const call = async name => JSON.parse((await harness.toolDefinitions.get('sesswire_' + name).handler({})).content[0].text)
    const ready = await session.ready
    assert.deepEqual(harness.received, [])
    return { ready, close, call }
  }
  const a = await start('original')
  assert.equal(a.ready.joined, true)
  assert.equal(requests[0].namespace, 'from-file')
  assert.deepEqual(requests.map(r => r.automatic), [true])
  await a.call('leave')
  await a.close()
  const b = await start('original', true)
  assert.equal(b.ready.shortcode, a.ready.shortcode)
  assert.equal(b.ready.joined, false)
  assert.equal((await b.call('identity')).left, true)
  assert.deepEqual(requests.map(r => r.automatic), [true])
  assert.equal((await b.call('join')).joined, true)
  assert.deepEqual(requests.map(r => r.automatic), [true, undefined])
  const c = await start('other', false)
  assert.equal(c.ready.joined, false)
})

test('Qoder stays open during an initial outage and automatically receives after recovery', async t => {
  const f = await fixture(t)
  const harness = createSdkHarness('initial-outage')
  let down = true
  const session = createQoderSdkSession({ env: envFor(f), sdk: harness.sdk, autoJoin: true, pollIntervalMs: 20,
    fetchImpl(url, init) {
      if (down) throw new Error('connection refused')
      return fetch(url, init)
    } })
  const completion = session.run()
  t.after(async () => { await session.close(); await completion })
  const ready = await session.ready
  assert.equal(ready.online, false)
  assert.equal(ready.shortcode, null)
  const response = await harness.toolDefinitions.get('sesswire_identity').handler({})
  assert.equal(response.isError, true)
  assert.match(response.content[0].text, /router-unavailable/)
  down = false
  const current = () => f.store.getSessionByNative('qoder', 'qoder-test-profile', 'initial-outage')
  await waitFor(() => current()?.joined, 'failed to recover')
  assert.equal(harness.received.length, 0)
  const peer = f.router.observe({ product: 'claude', namespace: 'local', nativeId: 'peer', runtimeId: 'peer' })
  f.router.join(peer.address)
  const message = f.router.send({ senderAddress: peer.address, target: current().shortcode, body: 'wake' })
  await waitFor(() => harness.received.length, 'missing input after outage')
  assert.equal(harness.received[0].uuid, message.id)
})

test('Qoder never falls back to an ordinary join with an old router', async t => {
  const f = await fixture(t)
  const harness = createSdkHarness('old')
  const joins = [], warnings = []
  const session = createQoderSdkSession({ env: envFor(f), sdk: harness.sdk, autoJoin: true,
    onWarning: message => warnings.push(message), fetchImpl: (url, init) => {
      if (url.endsWith('/join')) {
        joins.push(JSON.parse(init.body))
        return Response.json({ error: 'invalid-fields' }, { status: 400 })
      }
      return fetch(url, init)
    } })
  const completion = session.run()
  t.after(async () => { await session.close(); await completion })
  assert.equal((await session.ready).joined, false)
  await harness.toolDefinitions.get('sesswire_identity').handler({})
  assert.deepEqual(joins.map(r => r.automatic), [true])
  assert.match(warnings[0], /router-upgrade-required/)
  assert.deepEqual(harness.received, [])
})

test('Qoder SDK session receives a routed message through its live input stream', async t => {
  const f = await fixture(t)
  const nativeId = '8b9c1d5e-a0bb-41ac-a7c0-440bdd69096a'
  const harness = createSdkHarness(nativeId, true)
  const session = createQoderSdkSession({
    env: envFor(f),
    sdk: harness.sdk,
    autoJoin: true,
    pollIntervalMs: 10,
    heartbeatIntervalMs: 50
  })
  t.after(() => session.close())

  session.submit('startup probe')
  const completion = session.run()
  const ready = await session.ready
  assert.equal(ready.product, 'qoder')
  assert.equal(ready.nativeId, nativeId)
  assert.equal(ready.joined, true)

  const sender = f.router.observe({ product: 'codex', namespace: 'source-profile', nativeId: 'codex-source', runtimeId: 'codex-runtime' })
  f.router.join(sender.address)
  const body = '\u0001'.repeat(16_384)
  const message = f.router.send({ senderAddress: sender.address, target: ready.shortcode, body })

  await waitFor(() => harness.received.some(input => input.uuid === message.id), 'Qoder SDK input stream did not receive the routed message')
  const input = harness.received.find(value => value.uuid === message.id)
  assert.ok(input.message.content[0].text.includes(body))
  assert.match(input.message.content[0].text, new RegExp(message.id))
  assert.match(input.message.content[0].text, new RegExp('from ' + sender.shortcode + ']'))
  const recipient = f.store.getSessionByNative('qoder', 'qoder-test-profile', nativeId)
  await waitFor(() => f.store.getDelivery(message.id, recipient.address).delivery.state === 'accepted', 'router did not record SDK input acceptance')

  await session.close()
  await completion
  assert.equal(f.store.getSessionByNative('qoder', 'qoder-test-profile', nativeId).online, false)
})

test('Qoder drains queued inputs in order, respecting SDK backpressure and lost result acknowledgements', async t => {
  const f = await fixture(t)
  const gate = Promise.withResolvers()
  const harness = createSdkHarness('burst-session', false, () => gate.promise)
  const reports = []
  let claims = 0
  const session = createQoderSdkSession({
    env: envFor(f), sdk: harness.sdk, autoJoin: true,
    fetchImpl: async (url, options) => {
      if (url.endsWith('/claim')) claims++
      const response = await fetch(url, options)
      if (url.endsWith('/result')) {
        if (!reports.length) {
          await response.text()
          reports.push(JSON.parse(options.body))
          throw new Error('Lost result acknowledgement')
        }
        reports.push(JSON.parse(options.body))
      }
      return response
    }
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const completion = session.run()
  try {
    const ready = await session.ready
    const sender = f.router.observe({ product: 'codex', namespace: 'local', nativeId: 'source', runtimeId: 'runtime' })
    f.router.join(sender.address)
    const ids = ['first', 'second', 'third'].map(body => f.router.send({ senderAddress: sender.address, target: ready.shortcode, body }).id)
    const recipient = f.store.getSessionByShortcode(ready.shortcode)
    const deliveries = () => ids.map(id => f.store.getDelivery(id, recipient.address).delivery)
    t.mock.timers.tick(1000)
    await waitFor(() => harness.received.length === 1, 'missing first input')
    t.mock.timers.tick(1000)
    assert.deepEqual(deliveries().map(item => item.state), ['unknown', 'pending', 'pending'])
    assert.equal(claims, 1)
    gate.resolve()
    await waitFor(() => reports.length === 1, 'missing SDK result')
    t.mock.timers.tick(500)
    assert.equal(claims, 1)
    assert.equal(reports.length, 1)
    t.mock.timers.tick(500)
    await waitFor(() => {
      t.mock.timers.tick(1)
      return claims === ids.length + 1 && deliveries().every(item => item.state === 'accepted')
    }, 'backlog stalled for another idle poll after the first result was acknowledged')
    assert.deepEqual(reports[0], reports[1])
    assert.deepEqual(harness.received.map(item => item.uuid), ids)
    assert.ok(deliveries().every(item => item.attemptCount === 1))
  } finally {
    t.mock.timers.reset()
    gate.resolve()
    await session.close()
    await completion
  }
})

test('Qoder in-process Sesswire tools preserve the session identity for send and reply', async t => {
  const f = await fixture(t)
  const nativeId = '99f22c52-a6af-4cb8-a9a1-7304a6ff100d'
  const harness = createSdkHarness(nativeId)
  const session = createQoderSdkSession({ env: envFor(f), sdk: harness.sdk, autoJoin: true, pollIntervalMs: 10 })
  t.after(() => session.close())
  const completion = session.run()
  const ready = await session.ready
  const peer = f.router.observe({ product: 'claude', namespace: 'cc-profile', nativeId: 'claude-peer', runtimeId: 'claude-runtime' })
  f.router.join(peer.address)

  const sendTool = harness.toolDefinitions.get('sesswire_send')
  const sent = await sendTool.handler({ target: peer.shortcode, body: 'from Qoder SDK' }, {})
  const sentValue = JSON.parse(sent.content[0].text)
  assert.equal(sentValue.accepted, true)
  assert.equal(f.store.getDelivery(sentValue.messageId, peer.address).delivery.state, 'pending')
  f.store.setScope({ scope: 'project', expectedVersion: 0, members: [ready.shortcode, peer.shortcode], defaults: [ready.shortcode] })
  f.store.setName({ scope: 'project', name: 'owner', expectedVersion: 0, mode: 'unicast', targets: [peer.shortcode] })
  const logical = await sendTool.handler({ target: 'project/owner', body: 'logical target from Qoder SDK' }, {})
  const logicalValue = JSON.parse(logical.content[0].text)
  assert.equal(logicalValue.accepted, true)
  assert.equal(logicalValue.queuedCount, 1)
  assert.equal(logicalValue.resolution.name, 'owner')
  assert.equal(f.store.getDelivery(logicalValue.messageId, peer.address).delivery.state, 'pending')

  const inbound = f.router.send({ senderAddress: peer.address, target: ready.shortcode, body: 'please reply' })
  const replyTool = harness.toolDefinitions.get('sesswire_reply')
  const replied = await replyTool.handler({ message_id: inbound.id, body: 'reply from Qoder SDK' }, {})
  const replyValue = JSON.parse(replied.content[0].text)
  assert.equal(replyValue.accepted, true)
  assert.equal(replyValue.replyTo, inbound.id)
  assert.equal(f.store.getDelivery(replyValue.messageId, peer.address).delivery.state, 'pending')

  await session.close()
  await completion
})


test('Qoder nickname tools work before joining and identity reflects transfers without waiting for a heartbeat', async t => {
  const f = await fixture(t)
  const harness = createSdkHarness('qoder-nicknames')
  const session = createQoderSdkSession({ env: envFor(f), sdk: harness.sdk, heartbeatIntervalMs: 60_000 })
  const completion = session.run()
  t.after(async () => { await session.close(); await completion })
  const ready = await session.ready
  const peer = f.router.observe({ product: 'codex', namespace: 'local', nativeId: 'peer', runtimeId: 'runtime' })
  const call = async (name, args = {}) => {
    const reply = await harness.toolDefinitions.get('sesswire_' + name).handler(args)
    assert.ok(!reply.isError, reply.content[0].text)
    return JSON.parse(reply.content[0].text)
  }
  assert.equal(ready.nickname, null)
  const rename = harness.toolDefinitions.get('sesswire_rename')
  assert.equal(rename.schema.nickname.safeParse(null).success, true)
  assert.equal(rename.schema.nickname.safeParse(undefined).success, false)
  assert.match(harness.toolDefinitions.get('sesswire_transfer_nickname').description, /explicit/i)
  assert.equal((await call('rename', { nickname: '始皇' })).shortcode, ready.shortcode)
  assert.equal((await call('identity')).nickname, '始皇')
  assert.equal((await call('identity')).left, false)
  assert.equal((await call('rename', { nickname: null })).nickname, null)
  await call('rename', { nickname: '始皇' })
  assert.equal((await call('join')).nickname, '始皇')
  assert.equal((await call('directory')).sessions[0].nickname, '始皇')
  assert.equal((await call('transfer_nickname', { recipient: peer.shortcode })).holder, ready.shortcode)
  assert.equal((await call('identity')).nickname, null)
  f.store.adminTransferNickname({ nickname: '始皇', holder: peer.shortcode, recipient: ready.shortcode })
  assert.equal((await call('identity')).nickname, '始皇')
})

test('Qoder distinguishes unknown nickname routes from missing recipients and ordinary 404s', async t => {
  const f = await fixture(t)
  const harness = createSdkHarness('qoder-legacy')
  let error = 'not-found'
  const session = createQoderSdkSession({ env: envFor(f), sdk: harness.sdk,
    fetchImpl: (url, init) => ['/rename', '/transfer', '/message/send'].some(path => url.endsWith(path))
      ? Response.json({ error }, { status: 404 }) : fetch(url, init) })
  const completion = session.run()
  t.after(async () => { await session.close(); await completion })
  await session.ready
  const failure = async (name, args) => {
    const reply = await harness.toolDefinitions.get('sesswire_' + name).handler(args)
    assert.equal(reply.isError, true)
    return reply.content[0].text
  }
  const hint = 'router-upgrade-required: 路由器需要升级'
  assert.equal(await failure('rename', { nickname: null }), hint)
  assert.equal(await failure('transfer_nickname', { recipient: '@ABCDE' }), hint)
  assert.equal(await failure('send', { target: '@ABCDE', body: 'test' }), 'not-found')
  error = 'session-not-found'
  assert.equal(await failure('transfer_nickname', { recipient: '@ABCDE' }), error)
})

test('Qoder bounds group receipts and explains UTF-8 message limits', async t => {
  const f = await fixture(t)
  const harness = createSdkHarness('qoder-limits')
  const targets = Array.from({ length: 256 }, () => randomUUID())
  const receipt = { resolution: { mode: 'group', targets },
    deliveries: targets.map(recipientAddress => ({ recipientAddress, state: 'pending', attemptCount: 0, attemptId: null, detail: null })) }
  const session = createQoderSdkSession({
    env: envFor(f), sdk: harness.sdk, fetchImpl: (url, init) => {
      if (url.endsWith('/message/send')) return Response.json(receipt)
      if (url.endsWith('/message/reply')) return Response.json({ error: 'message-too-large' }, { status: 413 })
      return fetch(url, init)
    }
  })
  const completion = session.run()
  t.after(async () => { await session.close(); await completion })
  await session.ready
  const send = harness.toolDefinitions.get('sesswire_send')
  const reply = harness.toolDefinitions.get('sesswire_reply')
  const body = '😀'.repeat(4096)
  const target = 'project/team'
  assert.deepEqual(JSON.parse((await send.handler({ target, body })).content[0].text), receipt)
  receipt.deliveries = ['😀'.repeat(2 * 1024 * 1024)]
  assert.match((await send.handler({ target, body })).content[0].text, /response exceeded limit/)
  for (const tool of [send, reply]) assert.match(tool.description, /16384 UTF-8 bytes/)
  assert.match((await send.handler({ target, body: body + 'x' })).content[0].text, /message-too-large.*16384 UTF-8 bytes/)
  const rejected = await reply.handler({ message_id: '99f22c52-a6af-4cb8-a9a1-7304a6ff100d', body: 'server rejection' })
  assert.match(rejected.content[0].text, /message-too-large.*16384 UTF-8 bytes/)
  for (const invalid of ['\0', '\ud800']) assert.equal((await send.handler({ target, body: body + invalid })).content[0].text, 'invalid-message')
})

test('Qoder SDK session forwards an explicit MCP tool allow list', async t => {
  const f = await fixture(t)
  const harness = createSdkHarness('qoder-allowed-tool-session')
  const allowedTools = ['mcp__sesswire__sesswire_reply']
  const session = createQoderSdkSession({
    env: envFor(f), sdk: harness.sdk, allowedTools
  })
  t.after(() => session.close())
  const completion = session.run()
  await session.ready

  assert.deepEqual(harness.queryOptions.allowedTools, allowedTools)

  await session.close()
  await completion
})


test('Qoder preserves prior membership and reobserves after a stale heartbeat', async t => {
  const f = await fixture(t)
  const nativeId = 'persisted-qoder-session'
  const identity = { product: 'qoder', namespace: 'qoder-test-profile', nativeId, runtimeId: 'previous' }
  const prior = f.router.observe(identity)
  f.router.join(prior.address)
  f.store.setOffline(prior.address, prior.bindingId, prior.generation)
  const harness = createSdkHarness(nativeId)
  let observations = 0
  let stale = true
  const session = createQoderSdkSession({
    env: envFor(f), sdk: harness.sdk, heartbeatIntervalMs: 10,
    fetchImpl: async (url, options) => {
      if (url.endsWith('/observe')) observations++
      if (stale && url.endsWith('/heartbeat')) {
        stale = false
        return Response.json({ error: 'stale-runtime-binding' }, { status: 409 })
      }
      return fetch(url, options)
    }
  })
  t.after(() => session.close())
  const completion = session.run()
  assert.equal((await session.ready).joined, true)
  await waitFor(() => observations >= 2, 'adapter did not reobserve')
  await session.close()
  await completion
})

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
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

async function fixture(t) {
  const store = new Store(':memory:')
  const router = new Router(store)
  const service = createRouterServer({ router, store, token })
  const { port } = await service.listen(0)
  const env = { SESSWIRE_URL: 'http://127.0.0.1:' + port, SESSWIRE_TOKEN: token, SESSWIRE_NAMESPACE: namespace }
  const adapters = []
  t.after(async () => {
    await Promise.all(adapters.map(adapter => adapter.close()))
    await service.close()
    store.close()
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
  return { connect, store, peer, send, delivery, env }
}

async function waitFor(check, message) {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await delay(10)
  }
  assert.fail(message)
}

test('Copilot uses the CLI identity for all nine tools and requires explicit membership', async t => {
  const { connect, peer, env } = await fixture(t)
  await assert.rejects(connect({ sessionId: '' }), /session ID/)
  await assert.rejects(connect({ env: { ...env, SESSWIRE_URL: 'https://example.com:8080' } }), /SESSWIRE_URL/)
  const a = await connect()
  assert.deepEqual([...a.tools.keys()].sort(), ['directory', 'identity', 'join', 'leave', 'rename', 'reply', 'send', 'status', 'transfer_nickname'].map(key => 'sesswire_' + key))
  assert.deepEqual(a.tools.get('sesswire_reply').parameters.required, ['message_id', 'body'])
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
  assert.equal(b.inputs[0].mode, 'enqueue')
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

test('a competing extension cannot take over a live Copilot session', async t => {
  const { connect } = await fixture(t)
  const a = await connect()
  const initial = a.current()
  await assert.rejects(connect({ sessionId: a.sessionId }), /active-runtime-binding/)
  assert.deepEqual(a.current(), initial)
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

import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { Router } from '../../src/core/router.js'
import { Store } from '../../src/core/store.js'
import { createRouterServer } from '../../src/transport/server.js'

const root = new URL('../../src/adapters/claude-desktop/', import.meta.url)
const readJson = path => JSON.parse(readFileSync(new URL(path, root), 'utf8'))
const plugin = new URL('hooks/register.js', root)

test('the plugin manifest and module declaration load the same Chat entry tested below', () => {
  assert.equal(readJson('.claude-plugin/plugin.json').name, 'sesswire-desktop')
  assert.deepEqual(readJson('hooks/hooks.json'), { modules: ['./register.js'] })
})
const full = name => 'mcp__sesswire-desktop__sesswire_' + name
const pass = async event => event
const isolatedPortStart = 49152
const isolatedPortCount = 65535 - isolatedPortStart + 1
let nextIsolatedPort = isolatedPortStart + (process.pid % isolatedPortCount)

async function listenIsolated(service) {
  for (let attempt = 0; attempt < isolatedPortCount; attempt++) {
    const port = isolatedPortStart + ((nextIsolatedPort++ - isolatedPortStart) % isolatedPortCount)
    try { return await service.listen(port) } catch (error) {
      if (error?.code !== 'EADDRINUSE') throw error
    }
  }
  throw new Error('No isolated test port available')
}

async function fixture(t) {
  const token = randomBytes(32).toString('hex')
  const store = new Store(':memory:')
  const service = createRouterServer({ store, router: new Router(store), token })
  t.after(async () => { await service.close(); store.close() })
  const { port } = await listenIsolated(service)
  assert.ok(port >= isolatedPortStart && port <= 65535 && port !== 43129,
    'test router did not receive a valid isolated port')
  const base = 'http://127.0.0.1:' + port
  const settings = { SESSWIRE_DESKTOP_TEST_URL: base, SESSWIRE_DESKTOP_TEST_TOKEN: token, SESSWIRE_DESKTOP_TEST_NAMESPACE: 'isolated' }
  const requests = []
  const delivery = id => store.observe({ sessionLimit: 10, messageLimit: 10, messageId: id }).selectedMessage.deliveries[0]
  async function chat(id = randomUUID(), start = { isInteractive: false }) {
    const { register } = await import(plugin)
    const hooks = new Map(), tools = new Map()
    const host = { id, tools, settings: { ...settings } }
    const context = {
      session: { id: async () => host.id },
      env: { get: async key => host.settings[key] },
      tool: { register: async item => {
        tools.set(item.name, item)
        return { tool: 'mcp__sesswire-desktop__' + item.name }
      } },
      http: { fetch: async (url, options) => {
        assert.ok(url.startsWith(base + '/v1/'))
        assert.equal(options.redirect, 'manual')
        assert.equal(options.headers.authorization, 'Bearer ' + token)
        const path = url.slice((base + '/v1/').length)
        const payload = JSON.parse(options.body)
        requests.push({ path, payload })
        const res = await fetch(url, options)
        const reply = { ok: res.ok, status: res.status, text: await res.text() }
        await host.after?.(path, reply, payload)
        return reply
      } }
    }
    register((name, filter, callback) => hooks.set(filter.tool ?? name, callback ?? filter))
    await hooks.get('session.start')(context, start, pass)
    host.call = (name, args = {}, use = randomUUID()) => hooks.get(full(name))(context,
      { tool: full(name), tool_use_id: use, ...args })
    host.ok = async (...args) => {
      const r = await host.call(...args)
      assert.equal(r.deny, undefined, r.deny)
      return JSON.parse(r.result)
    }
    host.append = (row, next = pass) => hooks.get('session.append')(context, row, next)
    host.started = event => hooks.get('classic.SessionStart')(context, event, pass)
    host.end = (reason = 'clear') => hooks.get('session.end')(context, { sessionId: host.id, reason }, pass)
    return host
  }
  return { chat, requests, store, delivery }
}

async function pair(t) {
  const f = await fixture(t)
  const a = await f.chat(), b = await f.chat()
  const A = await a.ok('join'), B = await b.ok('join')
  const body = 'hello\n测试 💬'
  const { messageId: id } = await b.ok('send', { target: A.shortcode, body })
  return { ...f, a, b, A, B, body, id }
}

async function read(host, use = randomUUID()) {
  const { result, deny } = await host.call('receive', {}, use)
  assert.equal(deny, undefined, deny)
  return { door: 'tool-result', uuid: randomUUID(), origin: { kind: 'tool', tool: full('receive') },
    message: { type: 'user', role: 'user', content: [{ type: 'tool_result', tool_use_id: use, content: result }] } }
}
const message = row => JSON.parse(row.message.content[0].content).message

test('Chat registers explicit tools only, with no traffic at startup or from subagents', async t => {
  const { chat, requests } = await fixture(t)
  const a = await chat()
  assert.deepEqual([...a.tools.keys()].sort(), ['identity', 'join', 'leave', 'receive', 'reply', 'send'].map(k => 'sesswire_' + k))
  for (const item of a.tools.values()) assert.equal(item.inputSchema.additionalProperties, false)
  for (const key of ['send', 'reply']) assert.match(a.tools.get('sesswire_' + key).description, /16384 UTF-8 bytes/)
  assert.equal((await chat('child', { agentId: 'worker' })).tools.size, 0)
  for (const extra of [{ agentId: 'child' }, { $shadowed: {} }, { tool: 'wrong' }, { tool_use_id: '' },
    { nativeId: 'other' }, { runtimeId: 'other' }, { sender: 'other' }, { bindingId: 'other' }]) {
    assert.ok((await a.call('join', extra)).deny)
    assert.ok((await a.call('receive', extra)).deny)
  }
  for (const id of [null, '', ' ', 'A\n', 'a'.repeat(513)]) {
    a.id = id
    assert.ok((await a.call('join')).deny)
  }
  assert.deepEqual(requests, [])
})

test('an unconfigured test plugin cannot fall back to the user router or send a credential elsewhere', async t => {
  const { chat, requests } = await fixture(t)
  const a = await chat()
  for (const url of [undefined, 'http://127.0.0.1:43129', 'http://127.0.0.1:65536', 'http://localhost:43212',
    'http://127.0.0.1:45678@other', 'http://127.0.0.1:45678/other', 'https://127.0.0.1:49810']) {
    a.settings.SESSWIRE_DESKTOP_TEST_URL = url
    assert.deepEqual(await a.call('identity'), { deny: 'desktop-test-config-invalid' })
  }
  for (const setting of ['TOKEN', 'NAMESPACE']) {
    const b = await chat()
    delete b.settings['SESSWIRE_DESKTOP_TEST_' + setting]
    assert.deepEqual(await b.call('identity'), { deny: 'desktop-test-config-invalid' })
  }
  assert.deepEqual(requests, [])
})

test('explicit membership survives a fresh plugin and releases the exact lease after each call', async t => {
  const { chat, requests, store } = await fixture(t)
  const a = await chat()
  const initial = await a.ok('identity')
  assert.deepEqual(initial, { shortcode: initial.shortcode, joined: false, left: false, nickname: null })
  assert.equal((await a.call('receive')).deny, 'session-not-joined')
  const joined = await a.ok('join')
  const original = store.getSessionByShortcode(joined.shortcode)
  assert.equal(original.online, false)
  assert.equal(original.product, 'claude-desktop')
  assert.match(original.nativeId, /^[a-f0-9]{64}$/)
  assert.equal(JSON.stringify(requests).includes(a.id), false)
  const b = await chat(a.id)
  assert.deepEqual(await b.ok('identity'), { ...initial, joined: true })
  assert.deepEqual(await b.ok('leave'), { ...initial, left: true })
  assert.deepEqual(await a.ok('identity'), { ...initial, left: true })
  assert.deepEqual(await a.ok('join'), joined)
  const observed = requests.filter(r => r.path === 'session/observe')
  const released = requests.filter(r => r.path === 'session/offline')
  assert.equal(new Set(observed.map(r => r.payload.runtimeId)).size, 7)
  assert.deepEqual(released.map(r => r.payload.runtimeId), observed.map(r => r.payload.runtimeId))
  assert.deepEqual(released.map(r => r.payload.generation), [1, 2, 3, 4, 5, 6, 7])
  assert.equal(requests.some(r => r.path.startsWith('adapter/')), false)
})

test('only the addressed Chat receives one queued message, with an exact saved receipt and correlated reply', async t => {
  const { a, b, A, B, chat, id, body, delivery, store } = await pair(t)
  assert.notEqual(A.shortcode, B.shortcode)
  assert.deepEqual(await a.ok('identity'), A)
  assert.deepEqual(await b.ok('receive'), { message: null })
  assert.equal(delivery(id).attemptCount, 0)
  const resumed = await chat(a.id)
  const row = await read(resumed)
  assert.deepEqual(message(row), { id, from: B.shortcode, body, replyTo: null })
  assert.equal(store.getSessionByShortcode(A.shortcode).online, false)
  assert.equal(delivery(id).state, 'unknown')
  assert.deepEqual(await a.ok('receive'), { message: null })
  const saved = { message: row.message, uuid: row.uuid }
  assert.equal(await resumed.append(row, async () => {
    assert.equal(delivery(id).state, 'unknown')
    return saved
  }), saved)
  assert.equal(delivery(id).state, 'accepted')
  assert.equal(delivery(id).attemptCount, 1)
  assert.equal((await b.call('reply', { messageId: id, body })).deny, 'reply-not-authorized')
  const { messageId } = await a.ok('reply', { messageId: id, body: 'pong' })
  const reply = await read(b)
  assert.deepEqual(message(reply), { id: messageId, from: A.shortcode, body: 'pong', replyTo: id })
  await b.append(reply)
  assert.equal(delivery(messageId).state, 'accepted')
  assert.deepEqual(await b.ok('receive'), { message: null })
})

test('sender validation rejects forged fields and enforces UTF-8 byte limits before contacting the router', async t => {
  const { chat, requests } = await fixture(t)
  const a = await chat()
  for (const args of [{}, { target: '@ABCDE', body: 'ok', from: 'fake' }, { target: '', body: 'bad' },
    { target: '@ABCDE', body: '\0' }, { target: '@ABCDE', body: '\uD800' }]) assert.ok((await a.call('send', args)).deny)
  assert.ok((await a.call('reply', { messageId: 'abc', body: 'hi' })).deny)
  assert.match((await a.call('send', { target: '@ABCDE', body: '💬'.repeat(4097) })).deny, /16384 UTF-8 bytes/)
  assert.deepEqual(requests, [])
  const { shortcode } = await a.ok('join')
  const body = '💬'.repeat(4096)
  await a.ok('send', { target: shortcode, body })
  assert.equal(message(await read(a)).body, body)
})

for (const boundary of ['session/observe', 'adapter/claim', 'adapter/start', 'session/offline']) {
  test('a root switch during ' + boundary + ' withholds the result and releases only the old binding', async t => {
    const { a, A, id, body, delivery, store, chat } = await pair(t)
    const original = a.id
    a.after = path => { if (path === boundary) a.id = randomUUID() }
    const result = await a.call('receive')
    const started = ['adapter/start', 'session/offline'].includes(boundary)
    assert.deepEqual(result, { deny: started ? 'delivery-outcome-unknown' : 'native-session-changed' })
    assert.equal(store.getSessionByShortcode(A.shortcode).online, false)
    const resumed = await chat(original)
    if (started) {
      assert.deepEqual(await resumed.ok('receive'), { message: null })
      assert.equal(delivery(id).state, 'unknown')
    } else {
      assert.equal(message(await read(resumed)).body, body)
    }
  })
}

test('a root end invalidates a call even when a new visit has the same ID', async t => {
  const { a, requests } = await pair(t)
  a.after = async path => { if (path === 'adapter/claim') await a.end('resume') }
  assert.deepEqual(await a.call('receive'), { deny: 'native-session-changed' })
  assert.equal(requests.some(r => r.path === 'adapter/start'), false)
})

test('a second window cannot release a competing binding or take its claim', async t => {
  const { a, A, chat, store, requests } = await pair(t)
  const other = await chat(a.id)
  let check
  a.after = async path => {
    if (path !== 'adapter/claim') return
    const lease = store.getSessionByShortcode(A.shortcode)
    const count = requests.length
    const result = await other.call('receive')
    check = { result, requests: requests.length - count, preserved: store.getSessionByShortcode(A.shortcode).bindingId === lease.bindingId }
  }
  const row = await read(a)
  assert.deepEqual(check, { result: { deny: 'active-runtime-binding' }, requests: 1, preserved: true })
  await a.append(row)
  assert.deepEqual(await other.ok('receive'), { message: null })
})

test('a mismatched claim or observation never exposes the body or another session', async t => {
  const { a, body, requests } = await pair(t)
  a.after = (path, reply) => {
    if (path === 'adapter/claim') {
      const value = JSON.parse(reply.text)
      value.attempt.generation++
      reply.text = JSON.stringify(value)
    }
  }
  assert.deepEqual(await a.call('receive'), { deny: 'claim-mismatch' })
  assert.equal(requests.some(r => r.path === 'adapter/start'), false)
  a.after = (path, reply) => {
    if (path === 'session/observe') {
      const value = JSON.parse(reply.text)
      value.session.nativeId = 'wrong'
      value.session.nickname = body
      reply.text = JSON.stringify(value)
    }
  }
  assert.deepEqual(await a.call('identity'), { deny: 'router-session-mismatch' })
  assert.equal(requests.at(-1).path, 'session/observe')
})

test('transport diagnostics are private, and a lost send response never causes a duplicate', async t => {
  const { a, A, requests, delivery } = await pair(t)
  a.after = (path, reply) => {
    if (path === 'message/send') throw Error('synthetic private value')
    if (path === 'session/leave') Object.assign(reply, { ok: false, status: 400, text: '{"error":"synthetic private value"}' })
  }
  const count = requests.length
  assert.deepEqual(await a.call('send', { target: A.shortcode, body: 'once' }), { deny: 'message-outcome-unknown' })
  const sends = requests.slice(count).filter(r => r.path === 'message/send')
  assert.equal(sends.length, 1)
  assert.equal(delivery(sends[0].payload.requestId).state, 'pending')
  assert.deepEqual(await a.call('leave'), { deny: 'router-request-failed' })
})

for (const issue of ['uuid', 'wrong tool', 'child', 'call id', 'error', 'body', 'denied', 'switch', 'throw', 'lost receipt', 'lost test environment']) {
  test('missing reliable receipt stays unknown without replay after ' + issue, async t => {
    const { a, chat, delivery, id, requests } = await pair(t)
    const original = a.id
    const row = await read(a)
    const saved = structuredClone(row)
    if (issue === 'uuid') saved.uuid = randomUUID()
    if (issue === 'wrong tool') row.origin.tool = full('identity')
    if (issue === 'child') row.agentId = 'agent'
    if (issue === 'call id') saved.message.content[0].tool_use_id = randomUUID()
    if (issue === 'error') saved.message.content[0].is_error = true
    if (issue === 'body') saved.message.content[0].content += 'changed'
    if (issue === 'lost receipt') {
      // Simulate failure before the result can leave the plugin.
      a.settings.SESSWIRE_DESKTOP_TEST_URL = 'invalid'
    }
    if (issue === 'lost test environment') {
      // Even matching ordinary settings cannot authorize an isolated receipt.
      a.settings = { SESSWIRE_URL: a.settings.SESSWIRE_DESKTOP_TEST_URL, SESSWIRE_TOKEN: a.settings.SESSWIRE_DESKTOP_TEST_TOKEN,
        SESSWIRE_NAMESPACE: a.settings.SESSWIRE_DESKTOP_TEST_NAMESPACE }
    }
    let calls = 0
    const append = () => a.append(row, async () => {
      calls++
      if (issue === 'switch') a.id = randomUUID()
      if (issue === 'throw') throw Error('host failure')
      return issue === 'denied' ? { deny: 'blocked' } : saved
    })
    if (issue === 'throw') await assert.rejects(append(), /host failure/)
    else await append()
    assert.equal(calls, 1)
    assert.equal(requests.some(r => r.path === 'adapter/result'), false)
    assert.deepEqual(await (await chat(original)).ok('receive'), { message: null })
    assert.equal(delivery(id).state, 'unknown')
    assert.equal(delivery(id).attemptCount, 1)
  })
}

for (const reason of ['clear', 'resume']) {
  test('after ' + reason + ' a stale host ID cannot open the old inbox', async t => {
    const { a, delivery, id, requests } = await pair(t)
    const count = requests.length
    await a.end(reason)
    assert.equal((await a.call('receive')).deny, 'native-session-changed')
    assert.equal(requests.length, count)
    a.id = randomUUID()
    assert.equal((await a.ok('identity')).joined, false)
    assert.equal(delivery(id).attemptCount, 0)
  })
}

test('a self-resume requires a matching root event after end and a new ID read', async t => {
  const { a, A } = await pair(t)
  const resume = { session_id: a.id, source: 'resume' }
  await a.started(resume)
  await a.end('resume')
  for (const bad of [{ agent_id: 'sub' }, { agent_type: 'worker' }, { source: 'clear' }, { session_id: randomUUID() }]) {
    await a.started({ ...resume, ...bad })
    assert.equal((await a.call('identity')).deny, 'native-session-changed')
  }
  const old = a.call('identity')
  await a.started(resume)
  assert.equal((await old).deny, 'native-session-changed')
  assert.deepEqual(await a.ok('identity'), A)
  await a.end('clear')
  await a.started(resume)
  assert.equal((await a.call('identity')).deny, 'native-session-changed')
})

test('a lost start response is unknown, never retried or exposed', async t => {
  const { a, delivery, id } = await pair(t)
  a.after = path => { if (path === 'adapter/start') throw Error('disconnected') }
  assert.deepEqual(await a.call('receive'), { deny: 'delivery-outcome-unknown' })
  assert.deepEqual(await a.ok('receive'), { message: null })
  assert.equal(delivery(id).state, 'unknown')
  assert.equal(delivery(id).attemptCount, 1)
})

test('a lost send followed by replay of the same host call does not send twice', async t => {
  const { a, b, chat, B, store } = await pair(t)
  const use = randomUUID(), args = { target: B.shortcode, body: 'once' }
  const original = a.id
  a.after = path => { if (path === 'message/send') a.id = randomUUID() }
  assert.deepEqual(await a.call('send', args, use), { deny: 'message-outcome-unknown' })
  const reopened = await chat(original)
  const sent = await reopened.ok('send', args, use)
  assert.deepEqual(await reopened.ok('send', args, use), sent)
  const row = await read(b)
  assert.equal(message(row).id, sent.messageId)
  assert.deepEqual(await b.ok('receive'), { message: null })
  assert.equal(store.observe({ sessionLimit: 10, messageLimit: 10 }).counts.messages, 2)
})

test('reusing an already stored receive call cannot consume the next message', async t => {
  const { a, b, A, delivery } = await pair(t)
  const second = await b.ok('send', { target: A.shortcode, body: 'next' })
  const use = randomUUID()
  await a.append(await read(a, use))
  assert.equal((await a.call('receive', {}, use)).deny, 'invalid-tool-call')
  assert.equal(delivery(second.messageId).attemptCount, 0)
})

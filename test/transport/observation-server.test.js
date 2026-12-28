import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { request } from 'node:http'
import test from 'node:test'
import { createRouterServer } from '../../src/transport/server.js'
import { Store } from '../../src/core/store.js'
import { Router } from '../../src/core/router.js'

const token = 'a'.repeat(64)
const observerToken = 'b'.repeat(64)
async function fixture(t) {
  const store = new Store(':memory:')
  const router = new Router(store)
  const service = createRouterServer({ store, router, token, observerToken })
  t.after(async () => { await service.close(); store.close() })
  const address = await service.listen(0)
  const endpoint = `http://127.0.0.1:${address.port}`
  const observe = (body = { sessionLimit: 100, messageLimit: 50, messageId: null }, headers = {}) => fetch(endpoint + '/v1/observe', {
    method: 'POST', headers: { authorization: `Bearer ${observerToken}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body)
  })
  return { store, router, endpoint, observe }
}

test('operator token reads without joining and cannot invoke adapter operations', async t => {
  const { store, endpoint, observe } = await fixture(t)
  store.observeSession({ product: 'codex', namespace: 'test', nativeId: 'a', runtimeId: 'a' })
  const res = await observe()
  assert.equal(res.status, 200)
  const view = await res.json()
  assert.equal(view.sessions.length, 1)
  assert.equal(view.sessions[0].joined, false)
  assert.equal(view.node.id, store.nodeId)
  assert.equal((await observe(undefined, { authorization: `Bearer ${token}` })).status, 401)
  const mutation = await fetch(endpoint + '/v1/session/observe', { method: 'POST', headers: { authorization: `Bearer ${observerToken}`, 'content-type': 'application/json' }, body: '{}' })
  assert.equal(mutation.status, 401)
})

test('console shows current nicknames separately from display names and the original recipient', async t => {
  const { store, router, observe } = await fixture(t)
  const session = (product, displayName) => {
    const item = router.observe({ product, namespace: 'test', nativeId: randomUUID(), runtimeId: randomUUID(), displayName })
    return router.join(item.address)
  }
  const sender = session('codex', 'Writer')
  const owner = session('copilot', 'Review terminal')
  const next = session('claude', 'Second terminal')
  store.renameSession(owner, '校对Ａ')
  const { messageId } = router.send({ senderAddress: sender.address, target: '校对a', body: 'review' })
  store.transferNickname(owner, next.shortcode)
  const res = await observe({ sessionLimit: 3, messageLimit: 1, messageId })
  assert.equal(res.status, 200)
  const { sessions, messages, selectedMessage } = await res.json()
  const original = sessions.find(item => item.address === owner.address)
  assert.equal(original.displayName, 'Review terminal')
  assert.equal(original.nickname, null)
  assert.equal(sessions.find(item => item.address === next.address).nickname, '校对Ａ')
  for (const message of [messages[0], selectedMessage]) {
    assert.equal(message.target, '校对a')
    assert.equal(message.resolution.kind, 'nickname')
    assert.deepEqual(message.resolution.targets, [owner.address])
    assert.equal(message.deliveries[0].recipientShortcode, owner.shortcode)
  }
})

test('observation permits exact same-origin browser only and validates fields', async t => {
  const { endpoint, observe } = await fixture(t)
  assert.equal((await observe(undefined, { origin: endpoint })).status, 200)
  for (const origin of ['null', 'http://localhost:43129', 'https://example.invalid']) assert.equal((await observe(undefined, { origin })).status, 403)
  const badHostStatus = await new Promise((resolve, reject) => {
    const req = request(endpoint + '/v1/observe', { method: 'POST', headers: { host: 'localhost', authorization: 'Bearer ' + observerToken, 'content-type': 'application/json' } }, res => {
      res.resume(); res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.end('{}')
  })
  assert.equal(badHostStatus, 403)
  assert.equal((await observe(undefined, { authorization: '' })).status, 401)
  for (const body of [{}, { sessionLimit: 0, messageLimit: 1, messageId: null }, { sessionLimit: 1, messageLimit: 101, messageId: null }, { sessionLimit: 1, messageLimit: 1, messageId: 'bad' }, { sessionLimit: 1, messageLimit: 1, messageId: null, extra: true }]) assert.equal((await observe(body)).status, 400)
  const adapterOrigin = await fetch(endpoint + '/v1/session/join', { method: 'POST', headers: { origin: endpoint, authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' })
  assert.equal(adapterOrigin.status, 403)
})

test('observation API accepts a stable message history cursor', async t => {
  const { store, observe } = await fixture(t)
  const sender = store.observeSession({ product: 'codex', namespace: 'test', nativeId: 'cursor-sender', runtimeId: 'cursor-sender-runtime' })
  const recipient = store.observeSession({ product: 'claude', namespace: 'test', nativeId: 'cursor-recipient', runtimeId: 'cursor-recipient-runtime' })
  store.setJoined(sender.address, true)
  store.setJoined(recipient.address, true)
  const ids = [randomUUID(), randomUUID(), randomUUID()]
  for (const id of ids) store.createMessage({ id, senderAddress: sender.address, recipientAddress: recipient.address, target: recipient.shortcode, body: id })

  const response = await observe({ sessionLimit: 10, messageLimit: 2, messageId: null, beforeMessageId: ids[2] })
  assert.equal(response.status, 200)
  const view = await response.json()
  assert.deepEqual(view.messages.map(message => message.id), [ids[1], ids[0]])
  assert.equal(view.hasMore.messages, false)
  assert.equal((await observe({ sessionLimit: 10, messageLimit: 2, messageId: null, beforeMessageId: 'bad' })).status, 400)
})

test('observation filters are opt-in and strictly validated', async t => {
  const { observe } = await fixture(t)
  const options = { sessionLimit: 10, messageLimit: 2, messageId: null, beforeMessageId: null }
  const legacy = await (await observe(options)).json()
  assert.ok(!('participants' in legacy) && !('matched' in legacy))
  const filtered = filters => observe({ ...options, filters })
  const empty = await filtered({ from: null, until: '', participant: '', product: '', sessionOffset: 0, state: '', query: '校'.repeat(200) })
  assert.equal(empty.status, 200)
  const result = await empty.json()
  assert.deepEqual(result.matched, { sessions: 0, messages: 0 })
  assert.deepEqual(result.participants, [])
  const from = '2026-12-28T16:00:00.000Z'
  for (const filters of [null, [], false, { extra: true }, { query: 0 }, { query: 'x'.repeat(201) }, { sessionQuery: '测'.repeat(201) },
    { from: '2026-02-30T00:00:00.000Z' }, { until: '2026-12-12' }, { from: 0 }, { from, until: from }, { from, until: '2026-12-27T16:00:00.000Z' },
    { participant: 'bad' }, { product: [] }, { state: 'online' }, { sessionState: 'pending' }, { sessionOffset: -1 }, { sessionOffset: 1.5 }]) {
    const bad = await filtered(filters)
    assert.equal(bad.status, 400, JSON.stringify(filters))
    assert.equal((await bad.json()).error, 'invalid-observation-options')
  }
})

test('opening the local router root redirects to the console without issuing credentials', async t => {
  const { endpoint } = await fixture(t)
  for (const headers of [{}, { origin: endpoint }]) {
    const res = await fetch(endpoint, { headers, redirect: 'manual' })
    assert.equal(res.status, 302)
    assert.equal(res.headers.get('location'), '/console/')
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.equal(res.headers.get('set-cookie'), null)
  }
  const page = await fetch(endpoint)
  assert.equal(page.url, endpoint + '/console/')
  assert.equal(page.status, 200)
  assert.match(page.headers.get('set-cookie'), /^sesswire_console=[^;]+; HttpOnly;/)
})

test('the console root checks both Host and Origin before redirecting', async t => {
  const { endpoint } = await fixture(t)
  const wrongHost = 'localhost:' + new URL(endpoint).port
  for (const headers of [{ host: wrongHost }, { origin: 'https://example.invalid' }]) {
    const res = await new Promise((resolve, reject) => {
      request(endpoint, { headers }, resolve).on('error', reject).end()
    })
    res.resume()
    assert.equal(res.statusCode, 403)
    assert.equal(res.headers.location, undefined)
    assert.equal(res.headers['set-cookie'], undefined)
  }
})

test('the console shortcut only handles an exact local GET and leaves API authentication intact', async t => {
  const { endpoint } = await fixture(t)
  const getStatus = async (path, options = {}) => (await fetch(endpoint + path, { ...options, redirect: 'manual' })).status
  assert.equal(await getStatus('/', { method: 'POST' }), 401)
  assert.equal(await getStatus('/?extra=1'), 401)
  assert.equal(await getStatus('/v1/observe'), 401)
})

test('console serves only fixed assets with no credentials and restrictive browser headers', async t => {
  const { endpoint } = await fixture(t)
  const res = await fetch(endpoint + '/console/')
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-security-policy'), /default-src 'none'/)
  assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer')
  const html = await res.text()
  assert.ok(!html.includes(token) && !html.includes(observerToken))
  const cookie = res.headers.get('set-cookie')
  assert.match(cookie || '', /^sesswire_console=[^;]+;/)
  const autoAuth = await fetch(endpoint + '/v1/observe', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ sessionLimit: 100, messageLimit: 50, messageId: null })
  })
  assert.equal(autoAuth.status, 200)
  const notAdapterAuth = await fetch(endpoint + '/v1/session/observe', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({})
  })
  assert.equal(notAdapterAuth.status, 401)
  for (const path of ['/console/app.js', '/console/filters.js', '/console/style.css']) assert.equal((await fetch(endpoint + path)).status, 200)
  assert.notEqual((await fetch(endpoint + '/console/router.token')).status, 200)
  assert.notEqual((await fetch(endpoint + '/console/?secret=x')).status, 200)
})

test('the server cannot advertise a different identity than its database', () => {
  const store = new Store(':memory:')
  const other = new Store(':memory:')
  try {
    assert.throws(() => createRouterServer({ store, router: new Router(store), token, observerToken, nodeId: other.nodeId }), /node ID does not match/i)
    assert.throws(() => createRouterServer({ store, router: new Router(other), token, observerToken }), /node ID does not match/i)
  } finally { store.close(); other.close() }
})

test('server rejects shared observation and adapter credentials', () => {
  const store = new Store(':memory:')
  try { assert.throws(() => createRouterServer({ store, router: new Router(store), token, observerToken: token }), /distinct/i) }
  finally { store.close() }
})

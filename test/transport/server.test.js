import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRouterServer } from '../../src/transport/server.js'
import { Store } from '../../src/core/store.js'
import { Router } from '../../src/core/router.js'

const token = 'local-test-token-with-enough-entropy-0123456789'
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sesswire-server-'))
  const store = new Store(join(dir, 'router.db'))
  const router = new Router(store)
  const service = createRouterServer({ router, store, token })
  t.after(async () => { await service.close(); store.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  return { store, router, service, dir }
}
async function listen(service) { return service.listen(0) }
function call(service, method, path, body, { tokenValue = token, headers = {} } = {}) {
  const address = service.address()
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: address.port, method, path,
      headers: { host: `127.0.0.1:${address.port}`, authorization: `Bearer ${tokenValue}`, 'content-type': 'application/json', ...headers } }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
    })
    req.on('error', reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}
const identity = (product, namespace, nativeId, runtimeId) => ({ product, namespace, nativeId, runtimeId })

test('loopback API handles 48 concurrent health requests without resetting connections', async t => {
  const { service } = fixture(t)
  await listen(service)
  const responses = await Promise.all(Array.from({ length: 48 }, () => call(service, 'POST', '/v1/health', {})))
  for (const response of responses) assert.deepEqual(response, { status: 200, body: { ready: true } })
})

test('authenticated loopback API joins, durably accepts exact shortcode sends, and authorizes replies', async t => {
  const { service } = fixture(t)
  await listen(service)
  const a = identity('codex', 'codex-profile', 'thread-a', 'codex-process-1')
  const b = identity('claude', 'claude-profile', 'session-b', 'claude-process-1')
  const observedA = await call(service, 'POST', '/v1/session/observe', { ...a, displayName: null, projectPath: null })
  const observedB = await call(service, 'POST', '/v1/session/observe', { ...b, displayName: null, projectPath: null })
  assert.equal(observedA.status, 200)
  assert.equal(observedB.status, 200)
  await call(service, 'POST', '/v1/session/join', a)
  await call(service, 'POST', '/v1/session/join', b)
  const directory = await call(service, 'POST', '/v1/sessions/list', { ...a, shortcode: null })
  assert.equal(directory.status, 200)
  assert.equal(directory.body.sessions.length, 2)
  assert.deepEqual(Object.keys(directory.body.sessions[0]).sort(), ['address', 'displayName', 'online', 'product', 'projectPath', 'shortcode'])
  const exactDirectory = await call(service, 'POST', '/v1/sessions/list', { ...a, shortcode: observedB.body.session.shortcode })
  assert.deepEqual(exactDirectory.body.sessions.map(session => session.address), [observedB.body.session.address])
  const messageId = randomUUID()
  const sent = await call(service, 'POST', '/v1/message/send', { ...a, requestId: messageId, target: observedB.body.session.shortcode, body: 'hello' })
  assert.equal(sent.status, 202)
  assert.equal(sent.body.accepted, true)
  assert.equal(sent.body.delivery.state, 'pending')
  const replay = await call(service, 'POST', '/v1/message/send', { ...a, requestId: messageId, target: observedB.body.session.shortcode, body: 'hello' })
  assert.equal(replay.status, 202)
  assert.equal(replay.body.messageId, messageId)
  const conflict = await call(service, 'POST', '/v1/message/send', { ...a, requestId: messageId, target: observedB.body.session.shortcode, body: 'different' })
  assert.equal(conflict.status, 409)
  const replyId = randomUUID()
  const reply = await call(service, 'POST', '/v1/message/reply', { ...b, requestId: replyId, replyTo: messageId, body: 'answer' })
  assert.equal(reply.status, 202)
  assert.equal(reply.body.delivery.recipientAddress, observedA.body.session.address)
  const status = await call(service, 'POST', '/v1/message/status', { ...a, messageId })
  assert.equal(status.status, 200)
  assert.equal(status.body.deliveries[0].recipientAddress, observedB.body.session.address)
})

test('unauthorized or malformed requests do not observe sessions or mutate data', async t => {
  const { service, store } = fixture(t)
  await listen(service)
  const root = await fetch(`http://127.0.0.1:${service.address().port}/`, { redirect: 'manual' })
  assert.equal(root.status, 401, 'no console redirect when observation is disabled')
  assert.equal(root.headers.get('location'), null)
  assert.deepEqual(await root.json(), { error: 'unauthorized' })
  const a = identity('codex', 'space', 'thread-a', 'runtime-a')
  assert.equal((await call(service, 'POST', '/v1/session/observe', a, { tokenValue: 'wrong' })).status, 401)
  assert.equal((await call(service, 'POST', '/v1/session/observe', { ...a, extra: 'no' })).status, 400)
  assert.equal((await call(service, 'POST', '/v1/session/observe', a, { headers: { origin: 'https://example.invalid' } })).status, 403)
  assert.equal((await call(service, 'POST', '/v1/session/observe', a, { headers: { 'content-type': 'text/plain' } })).status, 415)
  assert.equal(store.getSessionByNative('codex', 'space', 'thread-a'), null)
})

test('poll persists one attempt before handoff and does not repeat after uncertain result or stale generation', async t => {
  const { service, store } = fixture(t)
  await listen(service)
  const a = identity('codex', 'space', 'thread-a', 'runtime-a')
  const b = identity('claude', 'space', 'session-b', 'runtime-b1')
  const aObserved = (await call(service, 'POST', '/v1/session/observe', { ...a, displayName: null, projectPath: null })).body.session
  const bObserved = (await call(service, 'POST', '/v1/session/observe', { ...b, displayName: null, projectPath: null })).body.session
  await call(service, 'POST', '/v1/session/join', a)
  await call(service, 'POST', '/v1/session/join', b)
  const messageId = randomUUID()
  await call(service, 'POST', '/v1/message/send', { ...a, requestId: messageId, target: bObserved.shortcode, body: 'one delivery' })
  const poll = await call(service, 'POST', '/v1/adapter/poll', b)
  assert.equal(poll.status, 200)
  assert.equal(poll.body.message.id, messageId)
  assert.ok(poll.body.attempt.id)
  assert.equal(poll.body.message.senderShortcode, aObserved.shortcode)
  const repeated = await call(service, 'POST', '/v1/adapter/poll', b)
  assert.deepEqual(repeated.body, { message: null })
  const b2 = identity('claude', 'space', 'session-b', 'runtime-b2')
  const blocked = await call(service, 'POST', '/v1/session/observe', { ...b2, displayName: null, projectPath: null })
  assert.equal(blocked.status, 409)
  const offline = await call(service, 'POST', '/v1/session/offline', { ...b, bindingId: bObserved.bindingId, generation: bObserved.generation })
  assert.equal(offline.status, 200)
  const b2Observed = (await call(service, 'POST', '/v1/session/observe', { ...b2, displayName: null, projectPath: null })).body.session
  assert.equal(b2Observed.generation, bObserved.generation + 1)
  const wrongGeneration = await call(service, 'POST', '/v1/adapter/result', { ...b2, attemptId: poll.body.attempt.id,
    bindingId: b2Observed.bindingId, generation: b2Observed.generation, outcome: 'accepted', evidence: 'wrong-current-generation' })
  assert.equal(wrongGeneration.status, 409)
  const lateResult = await call(service, 'POST', '/v1/adapter/result', { ...b, attemptId: poll.body.attempt.id,
    bindingId: poll.body.attempt.bindingId, generation: poll.body.attempt.generation, outcome: 'unknown', evidence: 'late-result-for-exact-attempt' })
  assert.equal(lateResult.status, 200)
  assert.equal(lateResult.body.recorded, true)
  const noRepeat = await call(service, 'POST', '/v1/adapter/poll', b2)
  assert.deepEqual(noRepeat.body, { message: null })
  const status = await call(service, 'POST', '/v1/message/status', { ...a, messageId })
  assert.equal(status.body.deliveries[0].state, 'unknown')
})

test('wrong host, path, method, oversized body, and invalid identity are rejected', async t => {
  const { service } = fixture(t)
  await listen(service)
  const address = service.address()
  const sendRaw = (path, method, headers, raw) => new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: address.port, path, method, headers }, res => {
      res.resume(); res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.end(raw)
  })
  const base = { host: `127.0.0.1:${address.port}`, authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  assert.equal(await sendRaw('/v1/session/observe', 'POST', { ...base, host: 'localhost' }, '{}'), 403)
  assert.equal(await sendRaw('/nope', 'POST', base, '{}'), 404)
  assert.equal(await sendRaw('/v1/session/observe', 'GET', base, ''), 404)
  assert.equal(await sendRaw('/v1/session/observe', 'POST', base, 'x'.repeat(25_000)), 413)
  assert.equal((await call(service, 'POST', '/v1/session/observe', identity('other', 'space', 'x', 'r'))).status, 400)
})

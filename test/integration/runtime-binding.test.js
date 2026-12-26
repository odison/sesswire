import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRouterServer } from '../../src/transport/server.js'
import { Store } from '../../src/core/store.js'
import { Router } from '../../src/core/router.js'

const token = 'runtime-binding-test-token-with-more-than-32-bytes'
const identity = (runtimeId, nativeId = 'native-session') => ({
  product: 'claude', namespace: 'test-profile', nativeId, runtimeId
})

async function request(service, path, body) {
  const response = await fetch(`http://127.0.0.1:${service.address().port}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
  return { status: response.status, body: await response.json() }
}

test('runtime leases expire, allow one new binding, and fence stale disconnects', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sesswire-runtime-binding-'))
  let now = Date.now()
  const store = new Store(join(dir, 'router.db'), { now: () => now, leaseMs: 1000 })
  const router = new Router(store)
  const service = createRouterServer({ router, store, token })
  await service.listen(0)
  t.after(async () => {
    await service.close()
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const oldIdentity = identity('runtime-old')
  const observed = await request(service, '/v1/session/observe', {
    ...oldIdentity, displayName: null, projectPath: null
  })
  assert.equal(observed.status, 200)
  const oldSession = observed.body.session

  const competing = await request(service, '/v1/session/observe', {
    ...identity('runtime-competing'), displayName: null, projectPath: null
  })
  assert.equal(competing.status, 409, 'a live runtime binding cannot be replaced')

  const heartbeat = await request(service, '/v1/session/heartbeat', {
    ...oldIdentity, bindingId: oldSession.bindingId, generation: oldSession.generation
  })
  assert.equal(heartbeat.status, 200)
  assert.equal(heartbeat.body.session.bindingId, oldSession.bindingId)
  now += 1000
  const replacementIdentity = identity('runtime-new')
  const replacement = await request(service, '/v1/session/observe', {
    ...replacementIdentity, displayName: null, projectPath: null
  })
  assert.equal(replacement.status, 200, 'an expired binding can be reclaimed')
  assert.equal(replacement.body.session.address, oldSession.address)
  assert.equal(replacement.body.session.generation, oldSession.generation + 1)
  assert.notEqual(replacement.body.session.bindingId, oldSession.bindingId)

  const staleOffline = await request(service, '/v1/session/offline', {
    ...oldIdentity, bindingId: oldSession.bindingId, generation: oldSession.generation
  })
  assert.equal(staleOffline.status, 409, 'the old runtime cannot take the new binding offline')
  const staleHeartbeat = await request(service, '/v1/session/heartbeat', {
    ...oldIdentity, bindingId: oldSession.bindingId, generation: oldSession.generation
  })
  assert.equal(staleHeartbeat.status, 409)
  const current = store.getSessionByNative('claude', 'test-profile', 'native-session')
  assert.equal(current.runtimeId, 'runtime-new')
  assert.equal(current.online, true)
})

test('a disconnect watch can only release its own authenticated binding and generation', { timeout: 5000 }, async t => {
  let now = Date.now()
  const store = new Store(':memory:', { now: () => now, leaseMs: 1000 })
  const router = new Router(store)
  const service = createRouterServer({ router, store, token })
  const { port } = await service.listen(0)
  t.after(async () => { await service.close(); store.close() })
  const original = router.observe(identity('first'))
  const watch = (data, bearer = token) => fetch(`http://127.0.0.1:${port}/v1/session/watch`, {
    method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify(data), signal: AbortSignal.timeout(5000)
  })
  const binding = { ...identity('first'), bindingId: original.bindingId, generation: original.generation }
  assert.equal((await watch(binding, 'invalid')).status, 401)
  assert.equal((await watch({ ...binding, runtimeId: 'another' })).status, 409)
  assert.equal((await watch({ ...binding, generation: original.generation + 1 })).status, 409)
  const watched = await watch(binding)
  assert.equal(watched.status, 200)
  assert.equal(store.getSessionByAddress(original.address).online, true)
  now += 1001
  const next = router.observe(identity('next'))
  const released = Promise.withResolvers()
  const setOffline = store.setOffline.bind(store)
  t.mock.method(store, 'setOffline', (...args) => {
    const changed = setOffline(...args)
    released.resolve({ args, changed })
    return changed
  })
  await watched.body.cancel()
  assert.deepEqual(await released.promise, {
    args: [original.address, original.bindingId, original.generation], changed: false
  })
  assert.deepEqual(store.getSessionByAddress(original.address), next)
})

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Store } from '../../src/core/store.js'

function fixture(t, options) {
  const dir = mkdtempSync(join(tmpdir(), 'sesswire-store-'))
  const path = join(dir, 'router.db')
  const stores = []
  const open = () => { const store = new Store(path, options); stores.push(store); return store }
  const store = open()
  t.after(() => { try { for (const item of stores) { try { item.close() } catch {} } } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } })
  return { store, path, open }
}
function session(store, nativeId, runtimeId = 'runtime-a') {
  return store.observeSession({ product: 'claude', namespace: 'profile-main', nativeId, runtimeId })
}

test('native keys are namespaced and shortcodes are permanent across leave and restart', t => {
  const { store, path, open } = fixture(t)
  const a = session(store, 'native-a')
  const sameNativeOtherSpace = store.observeSession({ product: 'claude', namespace: 'profile-other', nativeId: 'native-a', runtimeId: 'runtime-a' })
  assert.notEqual(a.address, sameNativeOtherSpace.address)
  assert.match(a.shortcode, /^@[A-Z2-9]{5}$/)
  store.setJoined(a.address, true)
  store.setJoined(a.address, false)
  store.close()
  const reopened = open()
  assert.equal(reopened.getSessionByShortcode(a.shortcode.toLowerCase()).address, a.address)
  assert.equal(reopened.observeSession({ product: 'claude', namespace: 'profile-main', nativeId: 'native-a', runtimeId: 'runtime-a' }).shortcode, a.shortcode)
})

test('same request is idempotent but conflicting content is rejected; pending recipient is fixed', t => {
  const { store } = fixture(t)
  const sender = session(store, 'sender')
  const recipient = session(store, 'recipient', 'runtime-b')
  store.setJoined(sender.address, true)
  store.setJoined(recipient.address, true)
  const message = { id: 'message-1', senderAddress: sender.address, target: recipient.shortcode, body: 'hello', recipientAddress: recipient.address }
  const first = store.createMessage(message)
  store.setJoined(recipient.address, false)
  assert.equal(store.createMessage(message).id, first.id)
  assert.deepEqual(store.pendingFor(recipient.address), [])
  assert.equal(store.getDelivery('message-1', recipient.address).delivery.detail, 'recipient-left')
  assert.throws(() => store.createMessage({ ...message, body: 'changed' }), /conflicts/)
})

test('dispatch attempts persist as unknown and cannot be silently replayed after restart', t => {
  let now = Date.now()
  const { store, open } = fixture(t, { now: () => now })
  const sender = session(store, 'sender')
  const recipient = session(store, 'recipient', 'runtime-b')
  store.setJoined(sender.address, true)
  store.setJoined(recipient.address, true)
  store.createMessage({ id: 'message-2', senderAddress: sender.address, target: recipient.shortcode, body: 'hello', recipientAddress: recipient.address })
  const attempt = store.beginAttempt('message-2', recipient.address, recipient.bindingId, recipient.generation)
  assert.ok(attempt)
  store.close()
  const reopened = open()
  assert.equal(reopened.pendingFor(recipient.address).length, 0)
  assert.equal(reopened.getDelivery('message-2', recipient.address).delivery.state, 'unknown')
  assert.equal(reopened.beginAttempt('message-2', recipient.address, recipient.bindingId, recipient.generation), null)
  now += 30_000
  const rebound = reopened.observeSession({ product: 'claude', namespace: 'profile-main', nativeId: 'recipient', runtimeId: 'runtime-b-restarted' })
  assert.equal(rebound.address, recipient.address)
  assert.ok(rebound.generation > recipient.generation)
  assert.notEqual(rebound.bindingId, recipient.bindingId)
  assert.equal(reopened.setOffline(recipient.address, recipient.bindingId, recipient.generation), false, 'old binding cannot mark new runtime offline')
  assert.equal(reopened.recordAttemptResult({ attemptId: attempt.id, recipientAddress: recipient.address, bindingId: recipient.bindingId, generation: recipient.generation, outcome: 'accepted', evidence: 'native-queue-accepted' }), true)
  assert.equal(reopened.recordAttemptResult({ attemptId: attempt.id, recipientAddress: recipient.address, bindingId: recipient.bindingId, generation: recipient.generation, outcome: 'failed', evidence: 'contradictory-late-result' }), false)
})

test('leases expire at the boundary on reads and a resumed runtime receives a fresh generation', t => {
  let now = Date.now()
  const { store } = fixture(t, { now: () => now, leaseMs: 1000 })
  const first = session(store, 'native-a')
  store.setJoined(first.address, true)
  now += 999
  assert.equal(store.getSessionByAddress(first.address).online, true)
  now++
  assert.equal(store.listSessions()[0].online, false)
  assert.equal(store.getSessionByNative('claude', 'profile-main', 'native-a').bindingId, null)
  const resumed = session(store, 'native-a')
  assert.equal(resumed.address, first.address)
  assert.equal(resumed.shortcode, first.shortcode)
  assert.equal(resumed.joined, true)
  assert.equal(resumed.generation, first.generation + 1)
  assert.notEqual(resumed.bindingId, first.bindingId)
})

test('heartbeat renews only the exact live binding and cannot reclaim a replacement', t => {
  let now = Date.now()
  const { store } = fixture(t, { now: () => now, leaseMs: 1000 })
  const first = session(store, 'native-a')
  const heartbeat = value => store.heartbeatSession({ product: 'claude', namespace: 'profile-main', nativeId: 'native-a',
    runtimeId: value.runtimeId, bindingId: value.bindingId, generation: value.generation })
  now += 900
  assert.equal(heartbeat(first).generation, first.generation)
  now += 900
  assert.throws(() => session(store, 'native-a', 'runtime-new'), /active runtime binding/)
  assert.equal(heartbeat({ ...first, generation: first.generation + 1 }), null)
  now += 100
  assert.equal(heartbeat(first), null, 'expired heartbeats cannot revive a binding')
  const replacement = session(store, 'native-a', 'runtime-new')
  assert.equal(heartbeat(first), null)
  assert.equal(store.setOffline(first.address, first.bindingId, first.generation), false)
  assert.equal(store.getSessionByAddress(first.address).runtimeId, replacement.runtimeId)
})

test('opening the database preserves a live binding rather than taking ownership from its runtime', t => {
  const { store, open } = fixture(t)
  const first = session(store, 'native-a')
  const secondConnection = open()
  assert.deepEqual(secondConnection.getSessionByAddress(first.address), first)
  assert.throws(() => session(secondConnection, 'native-a', 'runtime-new'), /active runtime binding/)
})

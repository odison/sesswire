import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { Store } from '../../src/core/store.js'
import { legacyNow, seedLegacyStore } from '../fixtures/legacy-schema.js'
import { Dispatcher } from '../../src/transport/dispatcher.js'
import { Router } from '../../src/core/router.js'
import { createRouterServer } from '../../src/transport/server.js'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'sesswire-recovery-'))
  const path = join(root, 'router.sqlite')
  let now = Date.now()
  let store = new Store(path, { now: () => now, leaseMs: 1000 })
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  const source = store.observeSession({ product: 'codex', namespace: 'probe', nativeId: 'source', runtimeId: 'source-runtime' })
  const recipient = store.observeSession({ product: 'claude', namespace: 'probe', nativeId: 'target', runtimeId: 'runtime-1' })
  store.setJoined(source.address, true)
  store.setJoined(recipient.address, true)
  const input = { id: randomUUID(), senderAddress: source.address, target: recipient.shortcode, body: 'durable transport', recipientAddress: recipient.address }
  store.createMessage(input)
  const claim = { recipientAddress: recipient.address, runtimeId: recipient.runtimeId, bindingId: recipient.bindingId, generation: recipient.generation, requestId: randomUUID() }
  return { get store() { return store }, path, source, recipient, input, claim,
    reopen() { store.close(); store = new Store(path, { now: () => now, leaseMs: 1000 }); return store },
    advance() { now += 1000 } }
}

test('durable claims survive reopen and replay one attempt after a lost response', t => {
  const f = fixture(t)
  const first = f.store.claimDelivery(f.claim)
  assert.equal(first.message.id, f.input.id)
  assert.equal(first.attempt.requiresStart, true)
  f.reopen()
  assert.deepEqual(f.store.claimDelivery(f.claim), first)
  assert.equal(f.store.getDelivery(f.input.id, f.recipient.address).delivery.attemptCount, 1)
  const start = { ...f.claim, attemptId: first.attempt.id }
  assert.equal(f.store.startClaim(start), true)
  assert.equal(f.store.startClaim(start), true)
  const result = { ...start, outcome: 'accepted', evidence: 'native-input-accepted' }
  assert.equal(f.store.recordAttemptResult(result), true)
  f.reopen()
  assert.equal(f.store.recordAttemptResult(result), true, 'lost result response is idempotent after reopen')
  assert.equal(f.store.recordAttemptResult({ ...result, outcome: 'failed' }), false)
  assert.equal(f.store.recordAttemptResult({ ...result, evidence: 'conflicting-evidence' }), false)
  assert.equal(f.store.getDelivery(f.input.id, f.recipient.address).delivery.state, 'accepted')
})

test('prepared handoff recovers after binding replacement but old start is fenced', t => {
  const f = fixture(t)
  const first = f.store.claimDelivery(f.claim)
  assert.equal(f.store.recordAttemptResult({ ...f.claim, attemptId: first.attempt.id, outcome: 'accepted', evidence: 'not-started' }), false)
  f.advance()
  const replacement = f.store.observeSession({ product: 'claude', namespace: 'probe', nativeId: 'target', runtimeId: 'runtime-2' })
  const nextClaim = { recipientAddress: replacement.address, runtimeId: replacement.runtimeId, bindingId: replacement.bindingId, generation: replacement.generation, requestId: randomUUID() }
  const recovered = f.store.claimDelivery(nextClaim)
  assert.equal(recovered.message.id, first.message.id)
  assert.notEqual(recovered.attempt.id, first.attempt.id)
  assert.equal(f.store.startClaim({ ...f.claim, attemptId: first.attempt.id }), false)
  assert.equal(f.store.recordAttemptResult({ ...f.claim, attemptId: first.attempt.id, outcome: 'accepted', evidence: 'late-old-result' }), false)
  assert.equal(f.store.startClaim({ ...nextClaim, attemptId: recovered.attempt.id }), true)
  assert.equal(f.store.getSessionByAddress(replacement.address).shortcode, f.recipient.shortcode)
  assert.equal(replacement.joined, true)
})

test('started uncertain native handoff is never replayed after replacement', t => {
  const f = fixture(t)
  const first = f.store.claimDelivery(f.claim)
  assert.equal(f.store.startClaim({ ...f.claim, attemptId: first.attempt.id }), true)
  f.advance()
  const replacement = f.store.observeSession({ product: 'claude', namespace: 'probe', nativeId: 'target', runtimeId: 'runtime-2' })
  assert.equal(f.store.claimDelivery({ recipientAddress: replacement.address, runtimeId: replacement.runtimeId, bindingId: replacement.bindingId, generation: replacement.generation, requestId: randomUUID() }), null)
  assert.equal(f.store.getDelivery(f.input.id, f.recipient.address).delivery.state, 'unknown')
  assert.equal(f.store.recordAttemptResult({ ...f.claim, runtimeId: replacement.runtimeId, attemptId: first.attempt.id, outcome: 'failed', evidence: 'different-runtime' }), false)
  assert.equal(f.store.recordAttemptResult({ ...f.claim, attemptId: first.attempt.id, outcome: 'accepted', evidence: 'late-native-result' }), true)
})

test('a reported unknown is final even after reopen and cannot grant another start', t => {
  const f = fixture(t)
  const { attempt } = f.store.claimDelivery(f.claim)
  const start = { ...f.claim, attemptId: attempt.id }
  const result = { ...start, outcome: 'unknown', evidence: 'native-submit-outcome-unknown' }
  assert.equal(f.store.startClaim(start), true)
  assert.equal(f.store.recordAttemptResult(result), true)
  f.reopen()
  assert.equal(f.store.recordAttemptResult(result), true)
  assert.equal(f.store.startClaim(start), false)
  assert.equal(f.store.recordAttemptResult({ ...result, evidence: 'different-evidence' }), false)
  assert.equal(f.store.recordAttemptResult({ ...result, outcome: 'accepted' }), false)
  assert.equal(f.store.getDelivery(f.input.id, f.recipient.address).delivery.detail, result.evidence)
})

test('leaving cancels prepared work permanently while runtime replacement still recovers it', t => {
  const f = fixture(t)
  const first = f.store.claimDelivery(f.claim)
  f.store.setJoined(f.recipient.address, false)
  assert.equal(f.store.startClaim({ ...f.claim, attemptId: first.attempt.id }), false)
  f.store.setJoined(f.recipient.address, true)
  assert.equal(f.store.startClaim({ ...f.claim, attemptId: first.attempt.id }), false)
  assert.throws(() => f.store.claimDelivery(f.claim), /Claim no longer active/)
  assert.equal(f.store.claimDelivery({ ...f.claim, requestId: randomUUID() }), null, 'started work cannot be recovered by leaving')
  assert.equal(f.store.getDelivery(f.input.id, f.recipient.address).delivery.detail, 'recipient-left')
})

test('direct dispatch records its exact attempt', async t => {
  const f = fixture(t)
  const delivered = await new Dispatcher({ store: f.store }).dispatchOne(f.recipient.address, async () => ({ outcome: 'accepted', evidence: 'direct-accepted' }))
  assert.equal(delivered.message.id, f.input.id)
  assert.equal(delivered.delivery.state, 'accepted')
})

for (const version of [2, 3]) {
  test(`v${version} migration preserves queued messages and durable claims`, t => {
    const root = mkdtempSync(join(tmpdir(), 'sesswire-legacy-recovery-'))
    const path = join(root, 'router.sqlite')
    let store
    t.after(() => {
      store?.close()
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    })
    const db = new DatabaseSync(path)
    try { seedLegacyStore(db, version) } finally { db.close() }
    store = new Store(path, { now: () => legacyNow })
    assert.equal(store.getSessionByAddress('left').product, 'codebuddy')
    const binding = { recipientAddress: 'recipient', runtimeId: 'runtime-recipient', bindingId: 'binding-recipient', generation: 9 }
    if (version === 3) {
      const replay = store.claimDelivery({ ...binding, requestId: 'legacy-claim' })
      assert.equal(replay.message.id, 'unknown-message')
      assert.equal(replay.attempt.id, 'unknown-attempt')
      assert.equal(store.startClaim({ ...binding, attemptId: replay.attempt.id }), true)
    }
    const claim = { ...binding, requestId: randomUUID() }
    const queued = store.claimDelivery(claim)
    assert.equal(queued.message.id, 'pending-message')
    assert.equal(queued.message.body, 'body for pending-message')
    assert.equal(queued.attempt.requiresStart, true)
    assert.deepEqual(store.claimDelivery(claim), queued)
    assert.equal(store.claimDelivery({ ...binding, requestId: randomUUID() }), null)
    const migrated = new DatabaseSync(path, { readOnly: true })
    try {
      assert.equal(migrated.prepare('SELECT version FROM schema_meta').get().version, 9)
      assert.equal(store.getSessionByAddress('left').left, false)
      assert.equal(migrated.prepare('SELECT count(*) AS n FROM nicknames').get().n, 0)
      assert.deepEqual(migrated.prepare('PRAGMA foreign_key_check').all(), [])
    } finally { migrated.close() }
  })
}

test('health authenticates independently of sessions and storage failure cannot acknowledge send', async t => {
  const f = fixture(t)
  const token = 'local-recovery-test-token-over-32-characters'
  const service = createRouterServer({ store: f.store, router: new Router(f.store), token })
  const address = await service.listen(0)
  t.after(() => service.close())
  const post = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: response.status, body: await response.json() }
  }
  assert.deepEqual(await post('/v1/health', {}), { status: 200, body: { ready: true } })
  const old = f.store.acceptMessage
  f.store.acceptMessage = () => { const error = new Error('disk full'); error.code = 'ERR_SQLITE_ERROR'; error.errcode = 13; throw error }
  const response = await post('/v1/message/send', { product: f.source.product, namespace: 'probe', nativeId: 'source', runtimeId: f.source.runtimeId, requestId: randomUUID(), target: f.recipient.shortcode, body: 'must fail' })
  assert.deepEqual(response, { status: 503, body: { error: 'storage-unavailable' } })
  f.store.acceptMessage = old
  const closed = new Store(':memory:')
  closed.close()
  f.store.health = () => closed.health()
  assert.deepEqual(await post('/v1/health', {}), { status: 503, body: { error: 'storage-unavailable' } })
})

test('an unavailable result store cannot turn native acceptance into a reported unknown', async t => {
  const f = fixture(t)
  const record = f.store.recordAttemptResult.bind(f.store)
  let original
  f.store.recordAttemptResult = result => {
    if (original) return record(result)
    original = result
    throw Object.assign(new Error('storage busy'), { errcode: 5 })
  }
  const dispatch = new Dispatcher({ store: f.store })
  await assert.rejects(dispatch.dispatchOne(f.recipient.address, async () => ({ outcome: 'accepted', evidence: 'native-ok' })), /storage busy/)
  assert.equal(f.store.getDelivery(f.input.id, f.recipient.address).delivery.detail, 'dispatch-started')
  assert.equal(record(original), true)
  assert.equal(f.store.getDelivery(f.input.id, f.recipient.address).delivery.state, 'accepted')
})

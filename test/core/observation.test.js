import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { Store } from '../../src/core/store.js'

function fixture(t) {
  let now = Date.now()
  const store = new Store(':memory:', { now: () => now, leaseMs: 1000 })
  t.after(() => store.close())
  const session = (nativeId, product = 'codex') => store.observeSession({ product, namespace: 'test', nativeId, runtimeId: nativeId + '-runtime' })
  return { store, session, advance: ms => { now += ms } }
}

test('observer detects remote conflicts even when a matching local session is outside the page', t => {
  const { store, session } = fixture(t)
  const local = [session('a'), session('b')]
  for (const item of local) store.setJoined(item.address, true)
  const hidden = store.networkStatusSessions()[1]
  store.setCardReader(() => ({
    sharing: [{ address: hidden.address, name: 'reviewer' }],
    remote: [{ node: 'desk', shortcode: hidden.shortcode, name: 'reviewer', product: 'claude', homeNodeId: randomUUID(), address: randomUUID() }]
  }))
  const view = store.observe({ sessionLimit: 1, messageLimit: 1 })
  assert.notEqual(view.sessions[0].address, hidden.address)
  assert.equal(view.counts.sessions, 2)
  assert.equal(view.remoteSessions.length, 1)
  assert.equal(view.remoteSessions[0].target, `desk:${hidden.shortcode}`)
  assert.equal(view.remoteSessions[0].nameConflict, true)
  assert.equal(view.remoteSessions[0].codeConflict, true)
})

test('operator snapshot shows all sessions and effective leases without changing runtime ownership', t => {
  const { store, session, advance } = fixture(t)
  const a = session('a')
  const b = session('b', 'claude')
  store.setJoined(a.address, true)
  advance(1000)
  const view = store.observe({ sessionLimit: 1, messageLimit: 1, messageId: null })
  assert.equal(view.counts.sessions, 2)
  assert.equal(view.counts.joined, 1)
  assert.equal(view.counts.online, 0)
  assert.equal(view.sessions.length, 1)
  assert.equal(view.sessions[0].address, a.address)
  assert.equal(view.sessions[0].online, false)
  assert.equal(view.hasMore.sessions, true)
  assert.deepEqual(Object.keys(view.sessions[0]).sort(), ['address', 'displayName', 'joined', 'lastSeenAt', 'nickname', 'online', 'product', 'projectPath', 'shortcode'])
  assert.deepEqual(store.networkStatusSessions(), [
    { address: a.address, product: a.product, shortcode: a.shortcode, nickname: null, online: false }
  ])
  // A display-only expired lease must not mark the stored binding offline.
  advance(-1000)
  assert.equal(store.getSessionByAddress(a.address).bindingId, a.bindingId)
  assert.equal(store.getSessionByAddress(b.address).bindingId, b.bindingId)
})

test('snapshot includes replies, delivery evidence and bounded details independently of recent lists', t => {
  const { store, session } = fixture(t)
  const a = session('a')
  const b = session('b', 'claude')
  store.setJoined(a.address, true)
  store.setJoined(b.address, true)
  const id = randomUUID()
  store.createMessage({ id, senderAddress: a.address, recipientAddress: b.address, target: b.shortcode, body: '<script>test</script>' })
  const attempt = store.beginAttempt(id, b.address, b.bindingId, b.generation)
  store.recordAttemptResult({ attemptId: attempt.id, recipientAddress: b.address, bindingId: b.bindingId, generation: b.generation, outcome: 'accepted', evidence: 'native-queue-accepted' })
  const replyId = randomUUID()
  store.createMessage({ id: replyId, senderAddress: b.address, recipientAddress: a.address, target: a.shortcode, body: 'explicit reply', replyTo: id })
  const view = store.observe({ sessionLimit: 10, messageLimit: 1, messageId: id })
  assert.equal(view.counts.messages, 2)
  assert.deepEqual(view.counts.deliveries, { pending: 1, accepted: 1, failed: 0, unknown: 0 })
  assert.equal(view.messages.length, 1)
  assert.equal(view.hasMore.messages, true)
  assert.equal(view.selectedMessage.body, '<script>test</script>')
  assert.equal(view.selectedMessage.senderShortcode, a.shortcode)
  assert.equal(view.selectedMessage.deliveries[0].recipientShortcode, b.shortcode)
  assert.equal(view.selectedMessage.deliveries[0].state, 'accepted')
  assert.equal(view.selectedMessage.attempts[0].evidence, 'native-queue-accepted')
  assert.equal(view.selectedMessage.attempts[0].id, attempt.id)
  assert.equal(view.selectedMessage.attemptsTruncated, false)
  assert.ok(view.capturedAt)
  assert.equal(store.observe({ sessionLimit: 10, messageLimit: 10, messageId: replyId }).selectedMessage.replyTo, id)
  assert.equal(store.observe({ sessionLimit: 10, messageLimit: 10, messageId: randomUUID() }).selectedMessage, null)
})

test('message history cursor loads older pages without shifting when newer messages arrive', t => {
  const { store, session } = fixture(t)
  const sender = session('cursor-sender')
  const recipient = session('cursor-recipient', 'claude')
  store.setJoined(sender.address, true)
  store.setJoined(recipient.address, true)
  const ids = Array.from({ length: 5 }, () => randomUUID())
  for (const id of ids) store.createMessage({ id, senderAddress: sender.address, recipientAddress: recipient.address, target: recipient.shortcode, body: id })

  const first = store.observe({ sessionLimit: 10, messageLimit: 2, messageId: null, beforeMessageId: null })
  assert.deepEqual(first.messages.map(message => message.id), ids.slice(-2).reverse())
  assert.equal(first.hasMore.messages, true)

  const inserted = randomUUID()
  store.createMessage({ id: inserted, senderAddress: sender.address, recipientAddress: recipient.address, target: recipient.shortcode, body: inserted })
  const second = store.observe({ sessionLimit: 10, messageLimit: 2, messageId: null, beforeMessageId: first.messages.at(-1).id })
  assert.deepEqual(second.messages.map(message => message.id), ids.slice(1, 3).reverse())
  assert.equal(second.hasMore.messages, true)

  const third = store.observe({ sessionLimit: 10, messageLimit: 2, messageId: null, beforeMessageId: second.messages.at(-1).id })
  assert.deepEqual(third.messages.map(message => message.id), [ids[0]])
  assert.equal(third.hasMore.messages, false)
  assert.throws(() => store.observe({ sessionLimit: 10, messageLimit: 2, messageId: null, beforeMessageId: 'bad' }), /observation/i)
})
test('snapshot validates bounds before issuing queries', t => {
  const { store } = fixture(t)
  for (const sessionLimit of [0, -1, 501, 1.5, '10']) assert.throws(() => store.observe({ sessionLimit, messageLimit: 1, messageId: null }), /observation/i)
  for (const messageLimit of [0, 101, 1.5]) assert.throws(() => store.observe({ sessionLimit: 1, messageLimit, messageId: null }), /observation/i)
  assert.throws(() => store.observe({ sessionLimit: 1, messageLimit: 1, messageId: 'bad' }), /observation/i)
})

test('snapshot breaks equal-time ties by persisted insertion order', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sesswire-observation-'))
  const path = join(dir, 'router.db')
  let store = new Store(path)
  t.after(() => { try { store?.close() } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } })
  const a = store.observeSession({ product: 'codex', namespace: 'test', nativeId: 'a', runtimeId: 'a-runtime' })
  const b = store.observeSession({ product: 'codex', namespace: 'test', nativeId: 'b', runtimeId: 'b-runtime' })
  store.setJoined(b.address, true)
  const uuid = value => `00000000-0000-4000-8000-${value.toString(16).padStart(12, '0')}`
  const first = uuid(2)
  const second = uuid(1)
  for (const id of [first, second]) store.createMessage({ id, senderAddress: a.address, recipientAddress: b.address, target: b.shortcode, body: id })
  const originalAttemptIds = []
  for (let i = 0; i < 101; i++) {
    const attempt = store.beginAttempt(first, b.address, b.bindingId, b.generation)
    originalAttemptIds.push(attempt.id)
    if (i < 100) assert.equal(store.markDefinitelyNotStarted(attempt.id), true)
  }
  const attemptIds = originalAttemptIds.map((_, index) => uuid(101 - index))
  const raw = new DatabaseSync(path)
  try {
    // Force equal timestamps and UUIDs opposite to insertion order without changing runtime APIs.
    const timestamp = '2026-12-18T00:00:00.000Z'
    raw.prepare('UPDATE messages SET created_at=?').run(timestamp)
    const updateAttempt = raw.prepare('UPDATE attempts SET id=?,started_at=? WHERE id=?')
    originalAttemptIds.forEach((id, index) => updateAttempt.run(attemptIds[index], timestamp, id))
    raw.prepare('UPDATE deliveries SET last_attempt_id=? WHERE message_id=?').run(attemptIds.at(-1), first)
  } finally { raw.close() }
  store.close()
  store = null
  store = new Store(path)
  const view = store.observe({ sessionLimit: 2, messageLimit: 1, messageId: first })
  await t.test('recent message limit keeps the latest insertion', () => {
    assert.deepEqual(view.messages.map(message => message.id), [second])
    assert.equal(view.hasMore.messages, true)
  })
  await t.test('attempt history cap keeps the latest insertions', () => {
    assert.deepEqual(view.selectedMessage.attempts.map(attempt => attempt.id), attemptIds.slice(-100).reverse())
    assert.equal(view.selectedMessage.attemptsTruncated, true)
  })
})

test('observation retains unknown and failed evidence and caps attempt history', t => {
  const { store, session } = fixture(t)
  const a = session('a')
  const b = session('b')
  store.setJoined(a.address, true)
  store.setJoined(b.address, true)
  const first = randomUUID()
  const second = randomUUID()
  for (const id of [first, second]) store.createMessage({ id, senderAddress: a.address, recipientAddress: b.address, target: b.shortcode, body: id })
  for (let i = 0; i < 101; i++) {
    const attempt = store.beginAttempt(first, b.address, b.bindingId, b.generation)
    assert.equal(store.markDefinitelyNotStarted(attempt.id), true)
  }
  store.beginAttempt(first, b.address, b.bindingId, b.generation)
  const failed = store.beginAttempt(second, b.address, b.bindingId, b.generation)
  store.recordAttemptResult({ attemptId: failed.id, recipientAddress: b.address, bindingId: b.bindingId, generation: b.generation, outcome: 'failed', evidence: 'native-refused' })
  const view = store.observe({ sessionLimit: 2, messageLimit: 2, messageId: first })
  assert.deepEqual(view.counts.deliveries, { pending: 0, accepted: 0, failed: 1, unknown: 1 })
  assert.equal(view.selectedMessage.attempts.length, 100)
  assert.equal(view.selectedMessage.attemptsTruncated, true)
  assert.equal(view.selectedMessage.deliveries[0].attemptCount, 102)
  assert.deepEqual(view.messages.map(message => message.id), store.observe({ sessionLimit: 2, messageLimit: 2 }).messages.map(message => message.id))
  assert.equal(store.pendingFor(b.address).length, 0)
})

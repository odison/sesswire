import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { initializeSchema } from '../../src/core/schema.js'
import { messagePage, registerObservationSearch } from '../../src/core/observation.js'
import { Store } from '../../src/core/store.js'
import { Router } from '../../src/core/router.js'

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
test('session filters use effective leases and page matching sessions independently of messages', t => {
  const { store, session, advance } = fixture(t)
  const a = session('expired')
  store.setJoined(a.address, true)
  advance(900)
  const b = session('new')
  const c = store.observeSession({ product: 'claude', namespace: 'test', nativeId: 'c', runtimeId: 'r',
    displayName: 'Review Agent', projectPath: '/work/Sesswire_100%' })
  store.setJoined(c.address, true)
  store.renameSession(c, '审校Ａ')
  advance(100)
  const page = filters => store.observe({ filters, sessionLimit: 1, messageLimit: 1 })
  const first = page({})
  assert.deepEqual(first.matched, { sessions: 3, messages: 0 })
  assert.equal(first.sessions[0].address, c.address)
  assert.equal(first.hasMore.sessions, true)
  assert.equal(page({ sessionOffset: 1 }).sessions[0].address, b.address)
  const last = page({ sessionOffset: 2 })
  assert.equal(last.sessions[0].address, a.address)
  assert.equal(last.hasMore.sessions, false)
  assert.equal(page({ sessionOffset: 3 }).matched.sessions, 3)
  assert.equal(page({ sessionState: 'offline' }).sessions[0].address, a.address)
  assert.equal(page({ product: 'codex', sessionState: 'online' }).sessions[0].address, b.address)
  assert.equal(page({ sessionState: 'joined' }).matched.sessions, 2)
  assert.equal(page({ sessionState: 'unjoined' }).matched.sessions, 1)
  for (const sessionQuery of ['校a', c.shortcode.toLowerCase(), c.address, 'ＲＥＶＩＥＷ', 'sesswire_100%']) {
    const result = page({ sessionQuery })
    assert.equal(result.matched.sessions, 1)
    assert.equal(result.sessions[0].address, c.address)
    assert.equal(result.counts.sessions, 3)
  }
  assert.equal(page({ sessionQuery: 'sesswire_100%', product: 'codex' }).matched.sessions, 0)
  advance(-100)
  assert.equal(store.getSessionByAddress(a.address).bindingId, a.bindingId)
})

test('filtered message pages apply inclusive start and exclusive end before limits and keep equal-time ties', t => {
  let now = Date.parse('2026-12-27T15:59:59.999Z')
  const store = new Store(':memory:', { now: () => now })
  t.after(() => store.close())
  const router = new Router(store)
  const join = id => router.join(router.observe({ product: 'codex', namespace: 'demo', nativeId: id, runtimeId: id }).address)
  const a = join('a'), b = join('b'), c = join('c')
  const send = (body, recipient = b) => router.send({ senderAddress: a.address, target: recipient.shortcode, body }).id
  const original = send('outside', c)
  now++
  const first = send('ｏＫ 100%')
  const second = send('ok 100%')
  send('ok 100!')
  send('ok 100%', c)
  now += 86_400_000
  for (let i = 0; i < 51; i++) send('ok 100%')
  const filters = { from: '2026-12-27T16:00:00.000Z', until: '2026-12-28T16:00:00.000Z',
    query: 'OK 100%', participant: b.address, state: 'pending', product: 'claude' }
  const options = { messageId: original, messageLimit: 1, sessionLimit: 1, filters }
  const page = store.observe(options)
  assert.deepEqual(page.messages.map(m => m.id), [second])
  assert.equal(page.selectedMessage.id, original)
  assert.deepEqual(page.matched, { messages: 2, sessions: 0 })
  assert.deepEqual(new Set(page.participants.map(p => p.address)), new Set([a.address, b.address, c.address]))
  assert.equal(page.participants.length, 3)
  assert.equal(page.counts.messages, 56)
  assert.equal(page.hasMore.messages, true)
  const next = store.observe({ ...options, beforeMessageId: second })
  assert.deepEqual(next.messages.map(m => m.id), [first])
  assert.deepEqual(next.matched, page.matched)
  assert.equal(next.hasMore.messages, false)
  const empty = store.observe({ ...options, messageId: null, beforeMessageId: first })
  assert.deepEqual(empty.messages, [])
  assert.deepEqual(empty.participants, [{ address: b.address, product: 'codex', shortcode: b.shortcode, nickname: null, displayName: null }])
  const range = filters => store.observe({ sessionLimit: 1, messageLimit: 1, filters }).matched.messages
  assert.equal(range({ until: filters.from }), 1)
  assert.equal(range({ from: filters.until }), 51)
})

test('group matches require the same recipient and delivery state, and search current names off the session page', t => {
  const { store, session } = fixture(t)
  const [a, b, c] = ['a', 'b', 'c'].map(id => session(id))
  for (const item of [a, b, c]) store.setJoined(item.address, true)
  store.renameSession(b, '审校Ｂ')
  store.setScope({ scope: 'scope', expectedVersion: 0, members: [a.address, b.address, c.address], defaults: [a.address] })
  store.setName({ scope: 'scope', name: '开发组', mode: 'group', expectedVersion: 0, targets: [b.address, c.address] })
  store.setJoined(c.address, false)
  const sent = new Router(store).send({ senderAddress: a.address, target: '开发组', body: 'hello' })
  const result = filters => store.observe({ filters: { product: 'claude', ...filters }, sessionLimit: 1, messageLimit: 1 })
  assert.equal(result({ participant: b.address, state: 'failed' }).messages.length, 0)
  assert.equal(result({ participant: c.address, state: 'pending' }).messages.length, 0)
  assert.equal(result({ participant: a.address, state: 'failed' }).messages[0].id, sent.id)
  assert.equal(result({ participant: c.address, state: 'failed' }).messages[0].deliveries.length, 2)
  for (const query of ['校b', '开发组', a.shortcode, b.shortcode, sent.id, a.address, c.address]) {
    const page = result({ query })
    assert.deepEqual(page.matched, { sessions: 0, messages: 1 })
    assert.equal(page.participants.find(p => p.address === b.address).nickname, '审校Ｂ')
  }
  store.renameSession(b, '新名')
  assert.equal(result({ query: '校b' }).matched.messages, 0)
})

test('message participants use exact endpoint keys and current public cards even with matching local addresses', t => {
  const { store, session } = fixture(t)
  const a = session('local')
  store.setJoined(a.address, true)
  store.renameSession(a, '本机')
  const card = { address: a.address, shortcode: a.shortcode, product: 'claude', name: '外部', node: 'desk', homeNodeId: randomUUID() }
  const other = { ...card, homeNodeId: randomUUID(), node: 'other', name: '其他' }
  store.setCardReader(() => ({ remote: [other, card] }))
  const { localMessageId } = store.receiveRemoteMessage({ originNodeId: card.homeNodeId, originMessageId: randomUUID(),
    sender: card, recipient: a.address, body: 'hello' })
  const key = store.getEndpointKey(card)
  const view = filters => store.observe({ sessionLimit: 1, messageLimit: 1, filters })
  const page = view({ participant: key })
  assert.equal(page.messages[0].id, localMessageId)
  assert.equal(page.participants.length, 2)
  assert.equal(page.participants.find(p => p.address === a.address).nickname, '本机')
  assert.deepEqual(page.participants.find(p => p.address === key), {
    address: key, product: 'claude', nickname: null, displayName: '外部', shortcode: a.shortcode, node: 'desk'
  })
  assert.equal(view({ query: '外部' }).matched.messages, 1)
  store.setCardReader(() => ({ remote: [other] }))
  assert.equal(view({}).participants.length, 1)
  assert.equal(view({ query: '外部' }).matched.messages, 0)
})

test('snapshot validates bounds before issuing queries', t => {
  const { store } = fixture(t)
  for (const sessionLimit of [0, -1, 501, 1.5, '10']) assert.throws(() => store.observe({ sessionLimit, messageLimit: 1, messageId: null }), /observation/i)
  for (const messageLimit of [0, 101, 1.5]) assert.throws(() => store.observe({ sessionLimit: 1, messageLimit, messageId: null }), /observation/i)
  assert.throws(() => store.observe({ sessionLimit: 1, messageLimit: 1, messageId: 'bad' }), /observation/i)
  assert.throws(() => store.observe({ sessionLimit: 1, messageLimit: 1, filters: { from: 'bad' } }), /observation/i)
})

function historyDb(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  initializeSchema(db)
  registerObservationSearch(db)
  const sender = randomUUID(), recipient = randomUUID()
  const add = db.prepare("INSERT INTO sessions(address,product,namespace,native_id,shortcode,seen_at) VALUES(?,?,'test',?,?,?)")
  const now = new Date().toISOString()
  add.run(sender, 'codex', 'a', '@AAAAA', now)
  add.run(recipient, 'copilot', 'b', '@BBBBB', now)
  const id = randomUUID()
  db.prepare("INSERT INTO messages(id,sender_address,original_target,body,fingerprint,created_at) VALUES(?,?,'team','hello','f',?)").run(id, sender, now)
  db.prepare("INSERT INTO deliveries(message_id,recipient_address,state) VALUES(?,?,'accepted')").run(id, recipient)
  return { db, recipient }
}

// Explain the actual count and page queries. Wall-clock limits are sensitive to CI load.
function historyPlans(db, filters) {
  const plans = []
  const traced = { prepare(sql) {
    if (sql.includes('FROM messages m')) {
      plans.push(db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail).join('\n'))
    }
    return db.prepare(sql)
  } }
  const { rows, matched } = messagePage(traced, filters, [], null, 50, 1)
  assert.equal(matched, 1)
  assert.equal(rows.length, 1)
  assert.equal(plans.length, 2)
  return plans
}

test('delivery state filters seek by message on fresh and existing v9 databases before ANALYZE', t => {
  const { db, recipient } = historyDb(t)
  for (const existing of [false, true]) {
    if (existing) {
      db.exec('DROP INDEX deliveries_message_state_idx')
      initializeSchema(db)
    }
    for (const filters of [{ state: 'accepted' }, { state: 'accepted', participant: recipient }]) {
      for (const plan of historyPlans(db, filters)) {
        assert.match(plan, /SEARCH d .*\(message_id=\? AND state=\?/)
      }
    }
  }
})

test('recipient search computes matching messages independently of the history rows', t => {
  const { db, recipient } = historyDb(t)
  const second = randomUUID()
  db.prepare("INSERT INTO sessions(address,product,namespace,native_id,shortcode,seen_at) VALUES(?,'copilot','test','c','@CCCCC',?)")
    .run(second, new Date().toISOString())
  db.prepare("INSERT INTO deliveries(message_id,recipient_address,state) SELECT id,?,'pending' FROM messages").run(second)
  // Both recipients match the product name. The group message must appear only once.
  for (const plan of historyPlans(db, { query: 'ＣＯＰＩＬＯＴ' })) assert.doesNotMatch(plan, /CORRELATED/)
  const filtered = state => messagePage(db, { query: 'copilot', participant: recipient, state }, [], null, 50, 1)
  assert.equal(filtered('accepted').matched, 1)
  assert.equal(filtered('pending').matched, 0)
  db.exec("UPDATE sessions SET product='codex'")
  assert.equal(filtered('accepted').matched, 0)
})

test('date pages can seek across senders on new and pre-filter databases', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sesswire-history-'))
  const path = join(dir, 'router.db')
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  for (const fresh of [true, false]) {
    const store = new Store(path)
    store.close()
    const db = new DatabaseSync(path)
    try {
      const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT m.*, s.shortcode FROM messages m
        JOIN endpoints s ON s.endpoint_key=m.sender_address WHERE m.created_at>=? AND m.created_at<?
        ORDER BY m.created_at DESC,m.rowid DESC LIMIT 51`).all('2026-12-01', '2026-12-02')
      assert.ok(plan.some(row => row.detail.includes('messages_created_idx')))
      assert.ok(!plan.some(row => row.detail.includes('TEMP B-TREE')))
      if (fresh) db.exec('DROP INDEX messages_created_idx')
    } finally { db.close() }
  }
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

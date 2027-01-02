import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { KNOWN_PRODUCTS } from '../../src/core/products.js'
import { Router } from '../../src/core/router.js'
import { createRouterServer } from '../../src/transport/server.js'
import { Store } from '../../src/core/store.js'
import { legacyNow as now, seedLegacyStore } from '../fixtures/legacy-schema.js'

const token = 'local-product-test-token-with-enough-entropy'
const invalidProducts = ['other', '', 'CodeBuddy', 'codebuddy ', 'code_buddy', 'x'.repeat(65), 'codebuddy\0', null, 7, {}, ['codebuddy']]

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sesswire-products-'))
  const path = join(dir, 'router.db')
  const connections = []
  t.after(() => {
    for (const connection of connections) { try { connection.close() } catch {} }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  return { path,
    open: () => { const store = new Store(path, { now: () => now }); connections.push(store); return store },
    raw: () => { const db = new DatabaseSync(path); connections.push(db); return db } }
}

function snapshot(db) {
  return {
    sessions: db.prepare('SELECT * FROM sessions ORDER BY address').all(),
    messages: db.prepare('SELECT id,sender_address,original_target,body,reply_to,fingerprint,created_at FROM messages ORDER BY id').all(),
    deliveries: db.prepare('SELECT message_id,recipient_address,state,attempt_count,last_attempt_id,detail FROM deliveries ORDER BY message_id,recipient_address').all(),
    attempts: db.prepare('SELECT * FROM attempts ORDER BY id').all()
  }
}

test('fresh schema separates all known product identities and keeps product registration in application code', t => {
  const { open, raw } = fixture(t)
  const store = open()
  assert.deepEqual(KNOWN_PRODUCTS, ['codex', 'claude', 'codebuddy', 'qoder', 'copilot', 'opencode', 'claude-desktop'])
  const sessions = KNOWN_PRODUCTS.map(product => store.observeSession({ product, namespace: 'same-space', nativeId: 'same-native', runtimeId: 'same-runtime' }))
  assert.equal(new Set(sessions.map(session => session.address)).size, KNOWN_PRODUCTS.length)
  assert.equal(new Set(sessions.map(session => session.shortcode)).size, KNOWN_PRODUCTS.length)
  for (const session of sessions) {
    assert.equal(store.getSessionByNative(session.product, 'same-space', 'same-native').address, session.address)
  }
  for (const product of invalidProducts) {
    assert.throws(() => store.observeSession({ product, namespace: 'same-space', nativeId: 'rejected', runtimeId: 'runtime' }), /Invalid session identity/)
  }
  const db = raw()
  assert.equal(db.prepare('SELECT version FROM schema_meta').get().version, 9)
  const insert = db.prepare(`INSERT INTO sessions (address,product,namespace,native_id,shortcode,seen_at) VALUES (?,?,?,?,?,?)`)
  insert.run('future', 'future-product', 'space', 'native', '@DDDDD', new Date(now).toISOString())
  assert.throws(() => insert.run('too-long', 'x'.repeat(65), 'space', 'native', '@EEEEE', new Date(now).toISOString()), /CHECK constraint failed/)
  assert.throws(() => insert.run('malformed', 'bad_product', 'space', 'native', '@EEEEE', new Date(now).toISOString()), /CHECK constraint failed/)
  assert.throws(() => insert.run('nul', 'good\0bad', 'space', 'native', '@EEEEE', new Date(now).toISOString()), /CHECK constraint failed/)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('only local sessions can own nicknames and both owner and normalized name are unique', t => {
  const { open, raw } = fixture(t)
  const store = open()
  const addresses = ['codex', 'claude'].map(product => store.observeSession({ product, namespace: 'local', nativeId: 'one', runtimeId: 'one' }).address)
  const remote = store.rememberRemoteEndpoint({ homeNodeId: randomUUID(), address: randomUUID(), shortcode: '@ABCDE' })
  const db = raw()
  const insert = db.prepare('INSERT INTO nicknames(address,name,display_name,requested_name,updated_at) VALUES(?,?,?,?,?)')
  const assign = (address, name) => insert.run(address, name, name, name, new Date(now).toISOString())
  assign(addresses[0], 'leader')
  assert.throws(() => assign(addresses[0], 'another'), /UNIQUE constraint failed/)
  assert.throws(() => assign(addresses[1], 'leader'), /UNIQUE constraint failed/)
  assert.throws(() => assign(remote, 'remote'), /FOREIGN KEY constraint failed/)
})

test('version 1 migration preserves sessions, bindings, fixed recipients, replies and every delivery attempt', t => {
  const { open, raw } = fixture(t)
  const original = raw()
  seedLegacyStore(original, 1)
  const before = snapshot(original)
  original.close()
  const store = open()
  const migrated = raw()
  assert.equal(migrated.prepare('SELECT version FROM schema_meta').get().version, 9)
  for (const row of before.sessions) row.left_at = null
  assert.equal(migrated.prepare('SELECT count(*) AS n FROM nicknames').get().n, 0)
  assert.deepEqual(snapshot(migrated), before)
  assert.deepEqual(migrated.prepare('PRAGMA foreign_key_check').all(), [])
  const recipient = store.getSessionByAddress('recipient')
  assert.deepEqual({ shortcode: recipient.shortcode, joined: recipient.joined, bindingId: recipient.bindingId, generation: recipient.generation, online: recipient.online },
    { shortcode: '@BBBBB', joined: true, bindingId: 'binding-recipient', generation: 9, online: true })
  assert.equal(store.getDelivery('unknown-message', 'recipient').delivery.state, 'unknown')
  assert.equal(store.beginAttempt('unknown-message', 'recipient', recipient.bindingId, recipient.generation), null)
  assert.deepEqual(store.pendingFor('left').map(row => row.id), ['pending-message'])
  assert.equal(store.getSessionByAddress('left').joined, false)
  assert.throws(() => store.createMessage({ id: 'invalid-sender', senderAddress: 'missing', target: '@BBBBB', body: 'invalid', recipientAddress: 'recipient' }), /FOREIGN KEY constraint failed/)
  const third = store.observeSession({ product: 'codebuddy', namespace: 'same-space', nativeId: 'same-native', runtimeId: 'runtime-third' })
  assert.notEqual(third.address, 'sender')
  assert.notEqual(third.address, 'recipient')
  migrated.close()
  store.close()
  const reopened = open()
  assert.equal(reopened.getSessionByNative('codebuddy', 'same-space', 'same-native').shortcode, third.shortcode)
  assert.equal(reopened.getDelivery('unknown-message', 'recipient').delivery.state, 'unknown')
})

test('a failed migration rolls back schema and data before reporting a foreign key violation', t => {
  const { open, raw } = fixture(t)
  const original = raw()
  seedLegacyStore(original, 1)
  original.exec('PRAGMA foreign_keys = OFF')
  original.exec("INSERT INTO deliveries (message_id,recipient_address,state) VALUES ('pending-message','missing','pending')")
  const before = snapshot(original)
  const schema = () => original.prepare("SELECT name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all()
  const beforeSchema = schema()
  assert.throws(open, /Database migration failed foreign key check/)
  assert.equal(original.prepare('SELECT version FROM schema_meta').get().version, 1)
  assert.deepEqual(snapshot(original), before)
  assert.deepEqual(schema(), beforeSchema)
  assert.equal(original.prepare('PRAGMA foreign_key_check').all().length, 1)
})

test('future database schema versions fail clearly without rewriting metadata or session data', t => {
  const { open, raw } = fixture(t)
  const original = raw()
  seedLegacyStore(original, 1)
  original.exec('UPDATE schema_meta SET version=99')
  const before = snapshot(original)
  assert.throws(open, /Unsupported database schema version: 99/)
  assert.equal(original.prepare('SELECT version FROM schema_meta').get().version, 99)
  assert.deepEqual(snapshot(original), before)
})

test('the HTTP API routes and replies across all registered products with identical native identity components', async t => {
  const { open } = fixture(t)
  const store = open()
  const service = createRouterServer({ router: new Router(store), store, token })
  t.after(() => service.close())
  const address = await service.listen(0)
  const call = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, { method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: response.status, body: await response.json() }
  }
  const identities = KNOWN_PRODUCTS.map(product => ({ product, namespace: 'same-space', nativeId: 'same-native', runtimeId: 'same-runtime' }))
  const sessions = []
  for (const identity of identities) {
    const observed = await call('/v1/session/observe', { ...identity, displayName: null, projectPath: null })
    assert.equal(observed.status, 200)
    sessions.push(observed.body.session)
    assert.equal((await call('/v1/session/join', identity)).status, 200)
  }
  assert.equal(new Set(sessions.map(session => session.address)).size, KNOWN_PRODUCTS.length)
  assert.equal(new Set(sessions.map(session => session.shortcode)).size, KNOWN_PRODUCTS.length)
  for (const product of invalidProducts) {
    const rejected = await call('/v1/session/observe', { ...identities[0], product, displayName: null, projectPath: null })
    assert.deepEqual(rejected, { status: 400, body: { error: 'invalid-identity' } })
  }
  for (let index = 0; index < identities.length; index++) {
    const next = (index + 1) % identities.length
    const id = randomUUID()
    const body = `message from ${identities[index].product} to ${identities[next].product}`
    const sent = await call('/v1/message/send', { ...identities[index], requestId: id, target: sessions[next].shortcode, body })
    assert.equal(sent.status, 202)
    assert.equal(sent.body.delivery.recipientAddress, sessions[next].address)
    const polled = await call('/v1/adapter/poll', identities[next])
    assert.equal(polled.status, 200)
    assert.equal(polled.body.message.id, id)
    assert.equal(polled.body.message.body, body)
    assert.equal(polled.body.message.senderAddress, sessions[index].address)
    const result = await call('/v1/adapter/result', { ...identities[next], attemptId: polled.body.attempt.id,
      bindingId: polled.body.attempt.bindingId, generation: polled.body.attempt.generation, outcome: 'accepted', evidence: 'test-adapter-accepted' })
    assert.equal(result.status, 200)
    const replyId = randomUUID()
    const reply = await call('/v1/message/reply', { ...identities[next], requestId: replyId, replyTo: id, body: 'reply' })
    assert.equal(reply.status, 202)
    assert.equal(reply.body.delivery.recipientAddress, sessions[index].address)
    const replyPoll = await call('/v1/adapter/poll', identities[index])
    assert.equal(replyPoll.body.message.id, replyId)
    assert.equal(replyPoll.body.message.replyTo, id)
    assert.equal(replyPoll.body.message.recipientAddress, sessions[index].address)
    const status = await call('/v1/message/status', { ...identities[index], messageId: id })
    assert.equal(status.body.deliveries[0].state, 'accepted')
  }
  assert.equal((await call('/v1/sessions/list', { ...identities[0], shortcode: null })).body.sessions.length, KNOWN_PRODUCTS.length)
})

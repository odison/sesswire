import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { Store } from '../../src/core/store.js'

const snapshot = readFileSync(new URL('../fixtures/router-v4.sql', import.meta.url), 'utf8')
const messageId = '10101010-1010-4010-8010-101010101010'
const replyId = '93bead67-56e7-45c3-849a-473650180a21'
const sentAt = Date.parse('2026-11-01T00:00:00Z')
const day = 86_400_000

function fixture(t, extra = '') {
  const root = mkdtempSync(join(tmpdir(), 'sesswire-v4-'))
  const path = join(root, 'router.sqlite')
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const db = new DatabaseSync(path)
  try {
    db.exec(snapshot)
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    if (extra) db.exec(extra)
  } finally { db.close() }
  return path
}

function checkDatabase(path, version, violations = 0) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    assert.equal(db.prepare('SELECT version FROM schema_meta').get().version, version)
    assert.equal(db.prepare('PRAGMA table_info(sessions)').all().some(column => column.name === 'left_at'), version >= 9)
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, violations)
    assert.equal(db.prepare('SELECT body FROM messages WHERE reply_to=?').get(messageId).body, 'PONG')
    assert.equal(db.prepare('SELECT phase FROM handoffs').get().phase, 'started')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM directory_audit').get().n, 3)
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('nicknames','nickname_audit')").all()
    assert.equal(tables.length, version >= 8 ? 2 : 0)
    assert.equal(db.prepare('PRAGMA table_info(messages)').all().some(column => column.name === 'resolution_kind'), version >= 8)
    if (version >= 8) {
      assert.equal(db.prepare('SELECT count(*) AS n FROM nicknames').get().n, 0)
      assert.equal(db.prepare('SELECT count(*) AS n FROM nickname_audit').get().n, 0)
      assert.equal(db.prepare('SELECT count(resolution_kind) AS n FROM messages').get().n, 0)
    }
    if (version === 4) assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='endpoints'").get(), undefined)
  } finally { db.close() }
}

test('v4 upgrade preserves session addresses, delivery history and reply IDs after restart', t => {
  const path = fixture(t)
  const nodeId = randomUUID()
  const store = new Store(path, { nodeId, now: () => sentAt })
  try { assert.equal(store.nodeId, nodeId) } finally { store.close() }
  checkDatabase(path + '.v4.bak', 4)
  checkDatabase(path, 9)

  const reopened = new Store(path, { now: () => sentAt })
  try {
    assert.equal(reopened.nodeId, nodeId)
    for (const [product, address, code, joined] of [
      ['codex', '47c1753a-b315-4cfa-a418-308994d88cc4', '@3BYXD', true],
      ['claude', '9bfdc38e-ed72-41a8-a96c-f245ed7bd633', '@KBCPJ', false],
      ['qoder', '28ff59a5-269b-42ee-a20c-4fbd2ba0bfcd', '@8KZ4R', true]
    ]) {
      const session = reopened.getSessionByNative(product, 'v4', product)
      assert.equal(session.address, address)
      assert.equal(session.shortcode, code)
      assert.equal(session.joined, joined)
      assert.equal(session.left, false)
      assert.deepEqual(reopened.getEndpoint(address), { homeNodeId: nodeId, address, shortcode: code })
    }
    // Both senders supplied the same request ID. Only the stored message IDs identify the two origins.
    for (const id of [messageId, replyId]) {
      const origin = { originNodeId: nodeId, originMessageId: id }
      assert.deepEqual(reopened.getMessageOrigin(id), origin)
      assert.equal(reopened.getLocalMessageId(origin), id)
    }
    const view = reopened.observe({ sessionLimit: 3, messageLimit: 2, messageId })
    assert.deepEqual(view.messages.map(m => [m.id, m.replyTo, m.body]), [[replyId, messageId, 'PONG'], [messageId, null, 'PING']])
    assert.equal(view.selectedMessage.attempts[0].evidence, 'native-input-accepted')
    assert.equal(view.selectedMessage.deliveries[0].state, 'accepted')
    assert.equal(view.selectedMessage.resolution.version, 1)
    const [role] = reopened.showScope({ scope: 'review' }).names
    assert.equal(role.version, 2)
    assert.equal(role.targets[0].shortcode, '@8KZ4R')
    assert.deepEqual(reopened.pendingFor(reopened.getSessionByShortcode('@3BYXD').address).map(m => m.id), [replyId])
  } finally { reopened.close() }
})

test('v8 migration honors leave history while preserving nicknames, messages and joined sessions', t => {
  const path = fixture(t)
  const store = new Store(path)
  const fresh = store.observeSession({ product: 'copilot', namespace: 'v8', nativeId: 'fresh', runtimeId: 'r' })
  const exited = store.getSessionByShortcode('@KBCPJ')
  const member = store.getSessionByShortcode('@3BYXD')
  try { store.renameSession(fresh, '始皇') } finally { store.close() }
  const db = new DatabaseSync(path)
  try {
    db.exec('ALTER TABLE sessions DROP COLUMN left_at; UPDATE schema_meta SET version=8')
    db.prepare('INSERT INTO membership_epochs VALUES(?,1),(?,2)').run(exited.address, member.address)
  } finally { db.close() }
  for (let i = 0; i < 2; i++) {
    const upgraded = new Store(path)
    try {
      assert.equal(upgraded.getSessionByShortcode(fresh.shortcode).nickname, '始皇')
      assert.equal(upgraded.getSessionByAddress(fresh.address).left, false)
      assert.equal(upgraded.getSessionByAddress(member.address).left, false)
      assert.equal(upgraded.getSessionByAddress(member.address).joined, true)
      assert.equal(upgraded.getSessionByAddress(exited.address).left, true)
      assert.equal(upgraded.setJoined(exited.address, true, { automatic: true }).joined, false)
      assert.equal(upgraded.membershipEpoch(exited.address), 1)
      assert.equal(upgraded.pendingFor(member.address)[0].id, replyId)
    } finally { upgraded.close() }
  }
  const saved = new DatabaseSync(path + '.v8.bak', { readOnly: true })
  try {
    assert.equal(saved.prepare('SELECT version FROM schema_meta').get().version, 8)
    assert.equal(saved.prepare('SELECT display_name FROM nicknames').get().display_name, '始皇')
    assert.equal(saved.prepare('PRAGMA table_info(sessions)').all().some(c => c.name === 'left_at'), false)
  } finally { saved.close() }
})

function downgradeToV7(db) {
  db.exec(`ALTER TABLE sessions DROP COLUMN left_at;
    DROP TABLE nickname_audit;
    DROP TABLE nicknames;
    ALTER TABLE messages DROP COLUMN resolution_kind;
    UPDATE schema_meta SET version=7;`)
}

for (const version of [5, 6]) {
  test(`v${version} upgrade isolates pending remote deliveries without replacing their grants`, t => {
    const path = fixture(t)
    const nodeId = randomUUID()
    const localAddress = '47c1753a-b315-4cfa-a418-308994d88cc4'
    const store = new Store(path, { nodeId })
    let remoteKey
    try {
      // Duplicate the local public identity on another node. Only the internal
      // endpoint key and home node distinguish these two recipients.
      remoteKey = store.rememberRemoteEndpoint({ homeNodeId: randomUUID(), address: localAddress, shortcode: '@3BYXD' })
    } finally { store.close() }
    const db = new DatabaseSync(path)
    try {
      downgradeToV7(db)
      // v5 and v6 share the endpoint schema, but neither persisted delivery grants.
      db.exec(`ALTER TABLE deliveries DROP COLUMN remote_grant_id;
        ALTER TABLE deliveries DROP COLUMN peer_grant_id;
        ALTER TABLE deliveries DROP COLUMN sender_epoch;`)
      if (version === 5) db.exec('DROP TABLE membership_epochs')
      else db.prepare('INSERT INTO membership_epochs(address,epoch) VALUES(?,3)').run(localAddress)
      db.prepare('UPDATE schema_meta SET version=?').run(version)
      db.prepare(`INSERT INTO deliveries(message_id,recipient_address,state,detail) VALUES
        (?,?,'pending',NULL), (?,?,'accepted','remote-node-accepted')`).run(replyId, remoteKey, messageId, remoteKey)
    } finally { db.close() }

    const upgraded = new Store(path, { nodeId })
    try {
      assert.equal(upgraded.nodeId, nodeId)
      assert.equal(upgraded.getDelivery(replyId, localAddress).delivery.state, 'pending')
      assert.equal(upgraded.getDelivery(messageId, remoteKey).delivery.state, 'accepted')
      assert.equal(upgraded.getDelivery(messageId, remoteKey).delivery.detail, 'remote-node-accepted')
      const unconfirmed = upgraded.getDelivery(replyId, remoteKey).delivery
      assert.equal(unconfirmed.state, 'unknown')
      assert.equal(unconfirmed.detail, 'remote-grant-expired')
      assert.equal(upgraded.publicationSessions().find(item => item.address === localAddress).epoch, version === 5 ? 0 : 3)
    } finally { upgraded.close() }
    checkDatabase(path, 9)
    const backupPath = path + `.v${version}.bak`
    checkDatabase(backupPath, version)
    const backup = new DatabaseSync(backupPath, { readOnly: true })
    try {
      assert.equal(backup.prepare('SELECT state FROM deliveries WHERE message_id=? AND recipient_address=?')
        .get(replyId, remoteKey).state, 'pending')
    } finally { backup.close() }
  })
}

test('v7 upgrade preserves queued remote grants and display names without inferring nicknames', t => {
  const path = fixture(t, "UPDATE sessions SET display_name='始皇' WHERE product='codex'")
  const store = new Store(path)
  const nodeId = store.nodeId
  let remoteKey
  try {
    remoteKey = store.rememberRemoteEndpoint({ homeNodeId: randomUUID(), address: randomUUID(), shortcode: '@ABCDE' })
  } finally { store.close() }
  const db = new DatabaseSync(path)
  try {
    downgradeToV7(db)
    db.prepare(`INSERT INTO deliveries(message_id,recipient_address,state,remote_grant_id,peer_grant_id,sender_epoch)
      VALUES(?,?,'pending','original-remote','original-peer',3)`).run(messageId, remoteKey)
  } finally { db.close() }

  const upgraded = new Store(path, { nodeId })
  try {
    assert.equal(upgraded.getSessionByShortcode('@3BYXD').displayName, '始皇')
    assert.equal(upgraded.nextRemoteDelivery(remoteKey).id, messageId)
  } finally { upgraded.close() }
  checkDatabase(path, 9)
  checkDatabase(path + '.v7.bak', 7)
  for (const file of [path, path + '.v7.bak']) {
    const saved = new DatabaseSync(file, { readOnly: true })
    try {
      const delivery = saved.prepare(`SELECT state,remote_grant_id,peer_grant_id,sender_epoch FROM deliveries
        WHERE message_id=? AND recipient_address=?`).get(messageId, remoteKey)
      assert.deepEqual({ ...delivery }, { state: 'pending', remote_grant_id: 'original-remote', peer_grant_id: 'original-peer', sender_epoch: 3 })
    } finally { saved.close() }
  }
  new Store(path, { nodeId }).close()
  assert.equal(readdirSync(dirname(path)).some(name => name.includes('.v8.bak')), false)
})

test('a failed v7 upgrade rolls back the nickname tables and resolution column and preserves the backup', t => {
  const path = fixture(t)
  new Store(path).close()
  const db = new DatabaseSync(path)
  try {
    downgradeToV7(db)
    db.exec("PRAGMA foreign_keys=OFF; INSERT INTO membership_epochs VALUES('missing',1)")
  } finally { db.close() }
  assert.throws(() => new Store(path).close(), /foreign key/i)
  checkDatabase(path, 7, 1)
  checkDatabase(path + '.v7.bak', 7, 1)
})

test('v4 idempotency survives reassignment without extending the original 30-day window', t => {
  const path = fixture(t)
  let now = sentAt + 29 * day
  const store = new Store(path, { nodeId: randomUUID(), now: () => now })
  try {
    const senderAddress = store.getSessionByShortcode('@3BYXD').address
    const request = { senderAddress, target: 'lead', body: 'PING', requestId: messageId }
    const retry = store.acceptMessage(request)
    assert.deepEqual(retry.resolution.targets, [store.getSessionByShortcode('@KBCPJ').address])
    assert.equal(retry.resolution.version, 1)
    assert.throws(() => store.acceptMessage({ ...request, body: 'changed' }), { code: 'request-id-conflict' })
    const refused = { ...request, requestId: 'refused' }
    assert.throws(() => store.acceptMessage(refused), { code: 'recipient-left' })
    const newLead = store.getSessionByShortcode('@8KZ4R')
    assert.deepEqual(store.pendingFor(newLead.address), [])
    now = sentAt + 30 * day
    const next = store.acceptMessage(refused)
    assert.deepEqual(store.getMessageOrigin(next.messageId), { originNodeId: store.nodeId, originMessageId: next.messageId })
    assert.equal(next.resolution.version, 2)
    assert.deepEqual(next.resolution.targets, [newLead.address])
  } finally { store.close() }
})

test('a broken v4 foreign key leaves both the original and backup at v4', t => {
  const path = fixture(t,
    "PRAGMA foreign_keys=OFF; UPDATE deliveries SET recipient_address='missing' WHERE state='pending';")
  assert.throws(() => new Store(path, { nodeId: randomUUID() }).close(), /foreign key/i)
  checkDatabase(path, 4, 1)
  checkDatabase(path + '.v4.bak', 4, 1)
  assert.throws(() => new Store(path).close(), /foreign key/i)
  assert.deepEqual(readdirSync(dirname(path)).filter(name => name.includes('.bak')), ['router.sqlite.v4.bak'])
})

test('migration backs up committed WAL data without overwriting an earlier backup', t => {
  const path = fixture(t)
  const existing = path + '.v4.bak'
  writeFileSync(existing, 'earlier backup')
  // Keep the writer open so copying the .sqlite file alone would miss the change.
  const writer = new DatabaseSync(path)
  try {
    writer.exec(`
      PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
      UPDATE sessions SET display_name='Latest name' WHERE product='codex';
    `)
    const store = new Store(path, { nodeId: randomUUID() })
    try { assert.equal(store.getSessionByShortcode('@3BYXD').displayName, 'Latest name') } finally { store.close() }
  } finally { writer.close() }
  assert.equal(readFileSync(existing, 'utf8'), 'earlier backup')
  const others = readdirSync(dirname(path)).map(name => join(dirname(path), name))
    .filter(file => ![path, existing, path + '-wal', path + '-shm'].includes(file))
  assert.equal(others.length, 1)
  const backup = new DatabaseSync(others[0], { readOnly: true })
  try {
    assert.equal(backup.prepare('SELECT version FROM schema_meta').get().version, 4)
    assert.equal(backup.prepare("SELECT display_name FROM sessions WHERE product='codex'").get().display_name, 'Latest name')
  } finally { backup.close() }
})

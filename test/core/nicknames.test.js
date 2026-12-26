import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { Store } from '../../src/core/store.js'

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sesswire-nicknames-'))
  const path = join(dir, 'router.sqlite')
  const open = () => new Store(path, { nicknameSuffix: () => 9527, ...options })
  let store = open()
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  function restart() { store.close(); store = open(); return store }
  function audit() {
    const db = new DatabaseSync(path, { readOnly: true })
    try { return db.prepare('SELECT * FROM nickname_audit ORDER BY id').all() } finally { db.close() }
  }
  const observe = (nativeId, extra) => store.observeSession({ product: 'codex', namespace: 'main', nativeId, runtimeId: nativeId, ...extra })
  const a = observe('a', { displayName: 'Codex' })
  const b = observe('b', { product: 'copilot' })
  return { store, path, restart, audit, observe, a, b }
}

test('nicknames preserve spelling and collide across products and namespaces before joining', t => {
  let next = 1000
  const { store, observe, a, b } = fixture(t, { nicknameSuffix: () => next++ })
  const c = observe('a', { namespace: 'other' })
  assert.deepEqual(store.renameSession(a, '始皇Ａ'), {
    requestedName: '始皇Ａ', nickname: '始皇Ａ', shortcode: a.shortcode, adjusted: false
  })
  assert.deepEqual(store.renameSession(b, '始皇a'), {
    requestedName: '始皇a', nickname: '始皇a1000', shortcode: b.shortcode, adjusted: true
  })
  assert.equal(store.renameSession(c, '始皇A').nickname, '始皇A1001')
  assert.equal(store.getSessionByAddress(a.address).nickname, '始皇Ａ')
  assert.equal(store.getSessionByAddress(a.address).displayName, 'Codex')
  assert.equal(store.getSessionByAddress(a.address).joined, false)
})

test('a retried rename keeps its suffix until the original becomes available, and clear releases it', t => {
  let next = 9527
  const { store, a, b, audit } = fixture(t, { nicknameSuffix: () => next++ })
  store.renameSession(a, '始皇')
  const first = store.renameSession(b, '始皇')
  assert.equal(first.nickname, '始皇9527')
  const before = audit()
  assert.deepEqual(store.renameSession(b, '始皇'), first)
  assert.deepEqual(audit(), before)
  store.renameSession(a, '秦王')
  assert.equal(store.renameSession(b, '始皇').nickname, '始皇')
  assert.equal(store.renameSession(a, '始皇9527').adjusted, false)
  assert.deepEqual(store.renameSession(b, null), { requestedName: null, nickname: null, shortcode: b.shortcode, adjusted: false })
  assert.equal(store.getSessionByAddress(b.address).nickname, null)
  assert.equal(store.renameSession(a, '始皇').adjusted, false)
})

test('invalid names do not replace an existing nickname, and truncation counts Unicode code points', t => {
  const { store, a, b } = fixture(t)
  const name = '𠮷'.repeat(64)
  store.renameSession(a, name)
  assert.equal(store.renameSession(b, name).nickname, '𠮷'.repeat(60) + '9527')
  for (const invalid of ['', 'a b', 'a/b', '@ABCDE', name + '字', 'a\u0000b']) {
    assert.throws(() => store.renameSession(a, invalid), { code: 'invalid-name' })
  }
  assert.equal(store.getSessionByAddress(a.address).nickname, name)
  const expanded = 'ﬃ'.repeat(21) + 'A'
  store.renameSession(a, expanded)
  assert.equal(store.renameSession(b, expanded).nickname.normalize('NFKC'), 'ffi'.repeat(20) + '9527')
})

test('all roles, groups, deleted names and other sessions’ public cards reserve their names', t => {
  const { store, a, b } = fixture(t)
  store.setScope({ scope: 'private', expectedVersion: 0, members: [b.address], defaults: [] })
  for (const [name, mode] of [['主管', 'unicast'], ['开发组', 'group'], ['旧名', 'unicast']]) {
    store.setName({ scope: 'private', name, mode, targets: [b.address], expectedVersion: 0 })
  }
  store.deleteName({ scope: 'private', name: '旧名', expectedVersion: 1 })
  store.setCardReader(() => ({
    sharing: [{ address: b.address, name: '本地' }, { address: a.address, name: '自己' }],
    remote: [{ address: a.address, name: '远端', online: false }]
  }))
  for (const name of ['主管', '开发组', '旧名', '本地', '远端']) {
    assert.equal(store.renameSession(a, name).nickname, name + '9527')
  }
  assert.equal(store.renameSession(a, '自己').adjusted, false)
})

test('20 conflicting suffixes leave the previous nickname and audit intact', t => {
  let attempts = 0
  const { store, a, b, observe, audit } = fixture(t, { nicknameSuffix: () => { attempts++; return 1234 } })
  store.renameSession(a, '始皇')
  store.renameSession(b, '始皇1234')
  const c = observe('c')
  store.renameSession(c, '秦王')
  const before = audit()
  assert.throws(() => store.renameSession(c, '始皇'), { code: 'nickname-unavailable' })
  assert.equal(attempts, 20)
  assert.equal(store.getSessionByAddress(c.address).nickname, '秦王')
  assert.deepEqual(audit(), before)
})

test('offline and departed holders retain ownership across restart and adapter metadata updates', t => {
  const { store, a, b, restart, observe } = fixture(t)
  store.setJoined(a.address, true)
  store.renameSession(a, '始皇')
  store.setOffline(a.address, a.bindingId, a.generation)
  assert.equal(store.renameSession(b, '始皇').nickname, '始皇9527')
  const reopened = restart()
  const restored = observe('a', { runtimeId: 'replacement', displayName: 'Updated Codex' })
  assert.equal(restored.address, a.address)
  assert.equal(restored.shortcode, a.shortcode)
  assert.equal(restored.nickname, '始皇')
  assert.equal(restored.displayName, 'Updated Codex')
  reopened.setJoined(a.address, false)
  assert.equal(reopened.renameSession(b, '始皇').nickname, '始皇9527')
  assert.equal(reopened.getSessionByAddress(a.address).nickname, '始皇')
})

test('renaming and giving away a nickname require an exact live runtime binding', t => {
  let now = Date.now()
  const { store, a, b, observe } = fixture(t, { now: () => now, leaseMs: 1000 })
  store.renameSession(a, '始皇')
  const reject = caller => {
    assert.throws(() => store.renameSession(caller, null), { code: 'stale-runtime-binding' })
    assert.throws(() => store.transferNickname(caller, b.shortcode), { code: 'stale-runtime-binding' })
  }
  for (const field of ['runtimeId', 'bindingId', 'generation']) {
    reject({ ...a, [field]: field === 'generation' ? a.generation + 1 : b[field] })
  }
  now += 1000
  reject(a)
  const current = observe('a')
  reject(a)
  assert.equal(current.nickname, '始皇')
  store.setOffline(current.address, current.bindingId, current.generation)
  reject(current)
  assert.equal(store.getSessionByAddress(a.address).nickname, '始皇')
  assert.equal(store.getSessionByAddress(b.address).nickname, null)
})

test('only a holder can give their name to another local session without a nickname', t => {
  const { store, a, b, observe, audit } = fixture(t)
  const c = observe('c')
  store.renameSession(a, '始皇')
  assert.throws(() => store.transferNickname(b, c.shortcode), { code: 'nickname-not-held' })
  store.renameSession(c, '秦王')
  const before = audit()
  assert.throws(() => store.transferNickname(a, a.shortcode), { code: 'invalid-recipient' })
  assert.throws(() => store.transferNickname(a, 'peer:' + b.shortcode), { code: 'invalid-shortcode' })
  assert.throws(() => store.transferNickname(a, c.shortcode), { code: 'recipient-has-nickname' })
  assert.deepEqual(audit(), before)
  assert.deepEqual(store.transferNickname(a, b.shortcode), {
    nickname: '始皇', holder: a.shortcode, recipient: b.shortcode, releasedNickname: null
  })
  assert.equal(store.getSessionByAddress(a.address).nickname, null)
  assert.equal(store.getSessionByAddress(b.address).nickname, '始皇')
  assert.equal(store.getSessionByAddress(c.address).nickname, '秦王')
  assert.throws(() => store.transferNickname(a, c.shortcode), { code: 'nickname-not-held' })
})

test('admin transfer checks the current holder even offline, releases the displaced name and records ownership', t => {
  const { store, a, b, observe, audit } = fixture(t)
  const c = observe('c')
  store.renameSession(a, '始皇')
  store.renameSession(c, '秦王')
  const stale = { nickname: '始皇', holder: a.shortcode, recipient: c.shortcode }
  store.transferNickname(a, b.shortcode)
  store.setOffline(b.address, b.bindingId, b.generation)
  const before = audit()
  assert.throws(() => store.adminTransferNickname(stale), { code: 'nickname-holder-changed' })
  assert.deepEqual(audit(), before)
  assert.equal(store.getSessionByAddress(c.address).nickname, '秦王')
  const transfer = { ...stale, holder: b.shortcode }
  assert.deepEqual(store.adminTransferNickname(transfer), { ...transfer, releasedNickname: '秦王' })
  assert.equal(store.getSessionByAddress(b.address).nickname, null)
  assert.equal(store.getSessionByAddress(c.address).nickname, '始皇')
  assert.equal(store.renameSession(a, '秦王').adjusted, false)

  const log = audit()
  const history = log.filter(row => row.name === '始皇')
  assert.deepEqual(history.map(row => [row.from_address, row.to_address]), [
    [null, a.address], [a.address, b.address], [b.address, c.address]
  ])
  assert.deepEqual(history.map(row => [row.action, row.actor]), [
    ['rename', 'session'], ['transfer', 'session'], ['transfer', 'local-admin']
  ])
  const release = log.find(row => row.action === 'clear' && row.name === '秦王')
  assert.equal(release.from_address, c.address)
  assert.equal(release.to_address, null)
  assert.equal(release.actor, 'local-admin')
  assert.ok(log.every(row => Number.isFinite(Date.parse(row.changed_at))))
})

test('two products competing through independent connections get exactly one unsuffixed name', async t => {
  const { store, path, a, b } = fixture(t)
  const modulePath = fileURLToPath(new URL('../../src/core/store.js', import.meta.url))
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads')
    const { Store } = require(workerData.modulePath)
    const store = new Store(workerData.path, { nicknameSuffix: () => 9527 })
    parentPort.once('message', name => {
      try { parentPort.postMessage(store.renameSession(workerData.b, name)) } finally { store.close() }
    })
    parentPort.postMessage('ready')
  `, { eval: true, workerData: { modulePath, path, b } })
  try {
    await once(worker, 'message')
    worker.postMessage('始皇')
    const first = store.renameSession(a, '始皇')
    const [second] = await once(worker, 'message')
    assert.deepEqual([first.nickname, second.nickname].sort(), ['始皇', '始皇9527'])
    assert.equal(store.getSessionByAddress(a.address).nickname, first.nickname)
    assert.equal(store.getSessionByAddress(b.address).nickname, second.nickname)
  } finally { await worker.terminate() }
})

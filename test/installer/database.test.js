import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { SCHEMA_VERSION } from '../../src/core/schema.js'
import { Store } from '../../src/core/store.js'
import { inspect, rehearse, restore, snapshot, verify } from '../../src/installer/database.js'
import { acquireInstanceLock, acquireSupervisorLock } from '../../src/runtime/instance-lock.js'

const release = resolve(import.meta.dirname, '../..')
const legacy = await readFile(new URL('../fixtures/router-v4.sql', import.meta.url), 'utf8')

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'sesswire database-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  return root
}

async function rollback(root, saved) {
  const path = join(root, 'router.sqlite')
  const supervisor = acquireSupervisorLock(path)
  try {
    const router = acquireInstanceLock(path)
    try { await restore(root, saved) } finally { router.close() }
  } finally { supervisor.close() }
}

test('a fresh installation rehearses the actual release and rollback restores missing files', async t => {
  const root = await fixture(t)
  const saved = await snapshot(root)
  assert.ok(isAbsolute(saved))
  const empty = await inspect(root)
  assert.equal(empty.version, 0)
  assert.equal(empty.messages, 0)
  const migrated = await rehearse(saved, release)
  assert.equal(migrated.version, SCHEMA_VERSION)
  assert.equal(migrated.sessions, 0)
  assert.deepEqual(await inspect(root), empty)
  await assert.rejects(rehearse(saved, join(root, 'missing-release')))
  new Store(join(root, 'router.sqlite')).close()
  await writeFile(join(root, 'router.token'), 'generated')
  await writeFile(join(root, 'integrations.json'), 'keep')
  await rollback(root, saved)
  for (const name of ['router.sqlite', 'router.token']) await assert.rejects(stat(join(root, name)), { code: 'ENOENT' })
  assert.equal(await readFile(join(root, 'integrations.json'), 'utf8'), 'keep')
})

test('v4 rehearsal includes committed WAL changes, keeps the original snapshot, and checks every old address and short code', async t => {
  const root = await fixture(t)
  const path = join(root, 'router.sqlite')
  const nodeId = randomUUID()
  await writeFile(join(root, 'node.id'), nodeId)
  const db = new DatabaseSync(path)
  let saved
  try {
    db.exec(legacy)
    db.exec("PRAGMA journal_mode=WAL; UPDATE sessions SET shortcode='@A7KMC' WHERE product='claude'")
    assert.ok((await stat(path + '-wal')).size > 0)
    saved = await snapshot(root)
  } finally { db.close() }
  const before = await inspect(root)
  assert.equal(before.version, 4)
  assert.equal(before.messages, 2)
  assert.equal(before.sessions, 3)
  assert.deepEqual(await inspect(saved), before)
  const after = await rehearse(saved, release)
  assert.deepEqual(after, { ...before, version: SCHEMA_VERSION })
  assert.deepEqual(await inspect(root), before)
  assert.deepEqual(await inspect(saved), before)

  const store = new Store(path, { nodeId })
  try { store.observeSession({ product: 'codex', namespace: 'test', nativeId: 'new', runtimeId: 'runtime' }) }
  finally { store.close() }
  assert.equal((await verify(root, saved)).sessions, 4)
  const changed = new DatabaseSync(path)
  try {
    changed.exec("UPDATE sessions SET shortcode='@XXXXX' WHERE product='claude'")
    await assert.rejects(verify(root, saved), /session/i)
    changed.exec("UPDATE sessions SET shortcode='@A7KMC' WHERE product='claude'; PRAGMA foreign_keys=OFF; DELETE FROM messages")
    await assert.rejects(verify(root, saved), /message/i)
  } finally { changed.close() }
  await rollback(root, saved)
  assert.deepEqual(await inspect(root), before)
  assert.equal(await readFile(join(root, 'node.id'), 'utf8'), nodeId)
})

test('rollback rejects a damaged backup before replacing live files and can be retried without stale sidecars', async t => {
  const root = await fixture(t)
  const router = join(root, 'router.sqlite')
  const network = join(root, 'network.sqlite')
  new Store(router).close()
  const db = new DatabaseSync(network)
  try { db.exec('CREATE TABLE peers(id TEXT); INSERT INTO peers VALUES (1)') } finally { db.close() }
  const secrets = ['router.token', 'admin.token', 'console.token', 'network.identity']
  const token = randomBytes(32).toString('hex')
  for (const name of secrets) await writeFile(join(root, name), token)
  const saved = await snapshot(root)
  if (process.platform !== 'win32') {
    assert.equal((await stat(saved)).mode & 0o077, 0)
    for (const name of await readdir(saved)) assert.equal((await stat(join(saved, name))).mode & 0o077, 0)
  }
  assert.equal((await readFile(join(saved, 'manifest.json'), 'utf8')).includes(token), false)
  await writeFile(join(saved, 'admin.token'), 'damaged')
  await writeFile(router, 'new database')
  await assert.rejects(rollback(root, saved), /backup/i)
  assert.equal(await readFile(router, 'utf8'), 'new database')
  await writeFile(join(saved, 'admin.token'), token)
  for (const name of secrets) await writeFile(join(root, name), 'new')
  await writeFile(network, 'new network')
  const sidecars = [router, network].flatMap(path => ['-shm', '-wal', '-journal'].map(suffix => path + suffix))
  for (const path of sidecars) await writeFile(path, 'stale')
  // Simulate a failed replacement after the databases have already been restored.
  const blocked = join(root, 'network.identity')
  await rm(blocked)
  await mkdir(blocked)
  await assert.rejects(rollback(root, saved))
  assert.equal((await inspect(root)).version, SCHEMA_VERSION)
  await rm(blocked, { recursive: true })
  await rollback(root, saved)
  for (const path of sidecars) await assert.rejects(stat(path), { code: 'ENOENT' })
  for (const name of secrets) assert.equal(await readFile(join(root, name), 'utf8'), token)
  const restored = new DatabaseSync(network, { readOnly: true })
  try { assert.equal(restored.prepare('SELECT id FROM peers').get().id, '1') } finally { restored.close() }
  assert.equal((await inspect(root)).version, SCHEMA_VERSION)
  await rollback(root, saved)
})

test('rehearsal rejects mismatched node identities without modifying the live database', async t => {
  const root = await fixture(t)
  new Store(join(root, 'router.sqlite')).close()
  await writeFile(join(root, 'node.id'), randomUUID())
  const before = await inspect(root)
  const saved = await snapshot(root)
  await assert.rejects(rehearse(saved, release), /node ID/i)
  assert.deepEqual(await inspect(root), before)
})

test('an empty SQLite file can be initialized and a missing original cannot pass verification', async t => {
  const root = await fixture(t)
  const db = join(root, 'router.sqlite')
  await writeFile(db, '')
  const saved = await snapshot(root)
  assert.equal((await rehearse(saved, release)).version, SCHEMA_VERSION)
  assert.equal((await inspect(root)).version, 0)
  new Store(db).close()
  await rm(join(saved, 'router.sqlite'))
  await assert.rejects(verify(root, saved), /backup/i)
})

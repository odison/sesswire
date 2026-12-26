import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { withInstallation } from '../../src/installer/releases.js'
import { acquireSupervisorLock } from '../../src/runtime/instance-lock.js'
import { inspect, snapshot } from '../../src/installer/database.js'
import { recoverDatabase, upgrade } from '../../src/installer/upgrade.js'

const one = '1.0.0-123456789abc'
const two = '2.0.0-123456789abc'

async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sesswire-upgrade-')))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  const db = new DatabaseSync(join(root, 'router.sqlite'))
  try { db.exec(await readFile(new URL('../fixtures/router-v4.sql', import.meta.url), 'utf8')) } finally { db.close() }
  await withInstallation(root, async paths => {
    for (const id of [one, two]) {
      const dir = join(paths.versions, id)
      await mkdir(dir)
      await writeFile(join(dir, '.installed'), id)
      await writeFile(join(dir, 'package.json'), '{"type":"module"}')
      await cp(resolve(import.meta.dirname, '../../src/core'), join(dir, 'src/core'), { recursive: true })
    }
  })
  const run = (id, values, extra) => withInstallation(root, (paths, state) => upgrade({
    root, paths, state, id, values, port, namespace: 'test', apply: async () => {}, ...extra
  }))
  return { root, run, port }
}

test('an upgrade needs consent, preserves the final snapshot, and restores the old schema after failed startup', async t => {
  const { root, run } = await setup(t)
  const before = await inspect(root)
  await assert.rejects(run(one, {}), /confirm-upgrade/)
  let undone = false
  await assert.rejects(run(one, { 'confirm-upgrade': true }, {
    apply: async () => () => { undone = true }, service: () => { throw new Error('startup failed') }
  }), /startup failed/)
  assert.equal(undone, true)
  assert.deepEqual(await inspect(root), before)
  await withInstallation(root, (paths, state) => assert.equal(state.current, null))
  await run(one, { 'confirm-upgrade': true })
  assert.equal((await inspect(root)).sessionDigest, before.sessionDigest)
})

test('rollback counts new message IDs even when the total is unchanged and requires exact confirmation', async t => {
  const { root, run } = await setup(t)
  await run(one, { 'confirm-upgrade': true })
  const before = await inspect(root)
  await run(two, { 'confirm-upgrade': true })
  const db = new DatabaseSync(join(root, 'router.sqlite'))
  try { db.exec("PRAGMA foreign_keys=OFF; UPDATE messages SET id='new-message' WHERE reply_to IS NOT NULL") } finally { db.close() }
  for (const count of [undefined, '2']) await assert.rejects(run(one, { rollback: true, 'confirm-message-loss': count }), /discard 1 messages/)
  await withInstallation(root, (paths, state) => assert.equal(state.current, two))
  await run(one, { rollback: true, 'confirm-message-loss': '1' })
  assert.deepEqual(await inspect(root), before)
  const restored = new DatabaseSync(join(root, 'router.sqlite'), { readOnly: true })
  try { assert.equal(restored.prepare("SELECT 1 FROM messages WHERE id='new-message'").get(), undefined) }
  finally { restored.close() }
})

test('recovery stops the uncommitted supervisor before reverting its link and restarting the old release', async t => {
  const { root, run, port } = await setup(t)
  await run(one, { 'confirm-upgrade': true })
  const saved = await snapshot(root)
  const before = await inspect(root)
  const app = join(root, 'app')
  const link = join(app, 'current')
  const marker = join(app, 'restore.json')
  await rename(link, join(app, 'current.old'))
  await symlink(join(app, 'versions', two), link, process.platform === 'win32' ? 'junction' : 'dir')
  await writeFile(marker, JSON.stringify({ backup: basename(saved), release: two, restart: true, port }))
  const db = new DatabaseSync(join(root, 'router.sqlite'))
  try { db.exec('UPDATE sessions SET shortcode = lower(shortcode)') } finally { db.close() }
  assert.notDeepEqual(await inspect(root), before)
  const candidate = acquireSupervisorLock(join(root, 'router.sqlite'))
  const recover = service => withInstallation(root, async () => {},
    (paths, state, current) => recoverDatabase(root, paths, state, current, service))
  const calls = []
  try {
    await assert.rejects(recover(() => { throw new Error('refused stop') }), /refused stop/)
    assert.equal(basename(await realpath(link)), two)
    assert.ok(await readFile(marker))
    await recover(async (action, actualPort) => {
      calls.push([action, actualPort, basename(await realpath(link))])
      if (action === 'stop') candidate.close()
    })
  } finally { candidate.close() }
  assert.deepEqual(calls, [['stop', port, two], ['start', port, one]])
  assert.deepEqual(await inspect(root), before)
  await assert.rejects(readFile(marker), { code: 'ENOENT' })
  await recover(() => assert.fail('must not restart twice'))
})

test('recovery after the release commit keeps the live process and newer database', async t => {
  const { root, run, port } = await setup(t)
  await run(one, { 'confirm-upgrade': true })
  const state = await run(two, { 'confirm-upgrade': true })
  const marker = join(root, 'app', 'restore.json')
  await writeFile(marker, JSON.stringify({ backup: state.backup, release: two, restart: true, port, namespace: 'test' }))
  const live = acquireSupervisorLock(join(root, 'router.sqlite'))
  try {
    await withInstallation(root, async paths => assert.equal(basename(await realpath(paths.current)), two),
      (paths, state, current) => recoverDatabase(root, paths, state, current, () => assert.fail('already committed')))
  } finally { live.close() }
  await assert.rejects(readFile(marker), { code: 'ENOENT' })
})

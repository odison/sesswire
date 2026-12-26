import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { withInstallation } from '../../src/installer/releases.js'
import { inspect } from '../../src/installer/database.js'
import { upgrade } from '../../src/installer/upgrade.js'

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
  return { root, run }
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

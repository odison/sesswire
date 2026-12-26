import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { inspect } from '../../src/installer/database.js'
import { verifyPrevious } from '../../src/installer/legacy.js'
import { Store } from '../../src/core/store.js'

const release = resolve(import.meta.dirname, '../..')
const main = pathToFileURL(join(release, 'src/runtime/main.js')).href

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'sesswire previous-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  const path = join(root, 'router.sqlite')
  const db = new DatabaseSync(path)
  try { db.exec(await readFile(new URL('../fixtures/router-v4.sql', import.meta.url), 'utf8')) } finally { db.close() }
  const id = randomUUID()
  await writeFile(join(root, 'node.id'), id)
  return { root, path, id }
}

async function stub(root, body) {
  const dir = join(root, 'release')
  await mkdir(join(dir, 'src/runtime'), { recursive: true })
  await writeFile(join(dir, 'package.json'), '{"type":"module"}')
  await writeFile(join(dir, 'src/runtime/main.js'), body)
  return dir
}

test('a previous release must open the exact schema without migration or identity changes', async t => {
  const { root, path, id } = await fixture(t)
  const before = await inspect(root)
  await assert.rejects(verifyPrevious(root, release), /schema/i)
  assert.deepEqual(await inspect(root), before)
  new Store(path, { nodeId: id }).close()
  const current = await inspect(root)
  assert.deepEqual(await verifyPrevious(root, release), current)
  await writeFile(join(root, 'node.id'), randomUUID())
  await assert.rejects(verifyPrevious(root, release), /previous release/i)
  assert.deepEqual(await inspect(root), current)
})

test('the previous router sees only a disposable profile without saved LAN settings or credentials', async t => {
  const { root, path, id } = await fixture(t)
  new Store(path, { nodeId: id }).close()
  for (const name of ['router.token', 'console.token', 'admin.token', 'network.identity', 'network.sqlite']) {
    await writeFile(join(root, name), 'do not use')
  }
  const dir = await stub(root, `
    import assert from 'node:assert/strict'
    import { join } from 'node:path'
    import { readdir, writeFile } from 'node:fs/promises'
    import { startSesswire as start } from ${JSON.stringify(main)}
    export async function startSesswire({ env, port }) {
      assert.equal(port, 0)
      assert.equal(env.LOCALAPPDATA, process.env.HOME)
      for (const name of ['HOME', 'USERPROFILE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'COPILOT_HOME']) {
        assert.ok(process.env[name].startsWith(env.LOCALAPPDATA))
      }
      assert.equal(process.env.SESSWIRE_TOKEN, undefined)
      assert.deepEqual((await readdir(join(env.LOCALAPPDATA, 'Sesswire'))).sort(), ['node.id', 'router.sqlite'])
      await writeFile(new URL('../../home', import.meta.url), env.LOCALAPPDATA)
      return start({ env, port })
    }
  `)
  const expected = await inspect(root)
  const before = await readdir(root)
  assert.deepEqual(await verifyPrevious(root, dir), expected)
  assert.deepEqual(await readdir(root), before)
  const home = await readFile(join(dir, 'home'), 'utf8')
  await assert.rejects(stat(home), { code: 'ENOENT' })
})

for (const [label, sql] of [
  ['short code', "UPDATE sessions SET shortcode='@A7KMC' WHERE product='claude'"],
  ['address', "UPDATE sessions SET address='changed' WHERE product='claude'"],
  ['messages', 'DELETE FROM messages'],
  ['sessions', 'DELETE FROM sessions']
]) {
  test('the previous release cannot change ' + label + ' on the copy', async t => {
    const { root, path, id } = await fixture(t)
    new Store(path, { nodeId: id }).close()
    const before = await inspect(root)
    const dir = await stub(root, `
      import { DatabaseSync } from 'node:sqlite'
      import { startSesswire as start } from ${JSON.stringify(main)}
      export async function startSesswire(options) {
        const app = await start(options)
        const db = new DatabaseSync(app.databasePath)
        try { db.exec(${JSON.stringify('PRAGMA foreign_keys=OFF; ' + sql)}) } finally { db.close() }
        return app
      }
    `)
    await assert.rejects(verifyPrevious(root, dir), /changed/i)
    assert.deepEqual(await inspect(root), before)
  })
}

test('a failed authenticated health check closes the previous router and rejects the release', async t => {
  const { root, path, id } = await fixture(t)
  new Store(path, { nodeId: id }).close()
  const dir = await stub(root, `
    import { writeFile } from 'node:fs/promises'
    import { startSesswire as start } from ${JSON.stringify(main)}
    export async function startSesswire(options) {
      const app = await start(options)
      await writeFile(app.tokenPath, 'wrong')
      return { ...app, async close() {
        await app.close()
        await writeFile(new URL('../../closed', import.meta.url), 'closed')
      } }
    }
  `)
  await assert.rejects(verifyPrevious(root, dir), /health check/i)
  assert.equal(await readFile(join(dir, 'closed'), 'utf8'), 'closed')
})

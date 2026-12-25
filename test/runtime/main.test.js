import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadLocalConfig, localPaths } from '../../src/runtime/config.js'
import { startSesswire } from '../../src/runtime/main.js'

test('Windows local startup reuses its local token and reopens persisted SQLite state', async t => {
  const local = await mkdtemp(join(tmpdir(), 'sesswire-main-'))
  t.after(() => rm(local, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const env = { LOCALAPPDATA: local }
  const app = await startSesswire({ env, port: 0 })
  t.after(() => app.close())
  assert.match(app.endpoint, /^http:\/\/127\.0\.0\.1:\d+$/)
  const firstToken = (await readFile(app.tokenPath, 'utf8')).trim()
  assert.match(firstToken, /^[0-9a-f]{64}$/)
  const consoleToken = (await readFile(app.observerTokenPath, 'utf8')).trim()
  assert.notEqual(consoleToken, firstToken)
  assert.match(app.nodeId, /^[0-9a-f-]{36}$/)
  const nodeId = app.nodeId
  assert.equal(app.consoleUrl, app.endpoint + '/console/')
  await app.close()
  const reopened = await startSesswire({ env, port: 0 })
  assert.equal((await readFile(reopened.tokenPath, 'utf8')).trim(), firstToken)
  assert.equal((await readFile(reopened.observerTokenPath, 'utf8')).trim(), consoleToken)
  assert.equal(reopened.nodeId, nodeId)
  await reopened.close()
})

test('startup adopts a provisioned ID and restores a missing node.id from the database', async t => {
  const env = { LOCALAPPDATA: await mkdtemp(join(tmpdir(), 'sesswire-identity-')) }
  const { root, nodeIdPath } = localPaths(env)
  t.after(() => rm(env.LOCALAPPDATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  await mkdir(root)
  const expected = randomUUID()
  await writeFile(nodeIdPath, expected.toUpperCase() + '\n')
  const first = await startSesswire({ env, port: 0 })
  await first.close()
  assert.equal(first.nodeId, expected)
  assert.equal((await readFile(nodeIdPath, 'utf8')).trim(), expected.toUpperCase())

  await rm(nodeIdPath)
  // The installer and supervisor load credentials before the router owns its lock.
  await loadLocalConfig(env)
  await assert.rejects(readFile(nodeIdPath), { code: 'ENOENT' })
  const second = await startSesswire({ env, port: 0 })
  await second.close()
  assert.equal(second.nodeId, expected)
  assert.equal((await readFile(nodeIdPath, 'utf8')).trim(), expected)
})

test('a conflicting or malformed node.id stops startup without replacing either identity', async t => {
  const env = { LOCALAPPDATA: await mkdtemp(join(tmpdir(), 'sesswire-conflict-')) }
  const { nodeIdPath } = localPaths(env)
  const apps = []
  t.after(async () => {
    for (const app of apps) await app.close()
    await rm(env.LOCALAPPDATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const first = await startSesswire({ env, port: 0 })
  await first.close()
  for (const [bad, error] of [[randomUUID(), /node ID does not match/i], ['corrupt', /invalid .*identity|invalid node ID/i]]) {
    await writeFile(nodeIdPath, bad)
    await assert.rejects(async () => { apps.push(await startSesswire({ env, port: 0 })) }, error)
    assert.equal(await readFile(nodeIdPath, 'utf8'), bad)
  }
  await writeFile(nodeIdPath, first.nodeId)
  const recovered = await startSesswire({ env, port: 0 })
  await recovered.close()
  assert.equal(recovered.nodeId, first.nodeId)
})

test('a router owns its data directory across ports and releases it after close', async t => {
  const local = await mkdtemp(join(tmpdir(), 'sesswire-owner-'))
  const env = { LOCALAPPDATA: local }
  const first = await startSesswire({ env, port: 0 })
  const applications = [first]
  t.after(async () => {
    for (const application of applications) await application.close()
    await rm(local, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  assert.equal(first.lockPath, join(local, 'Sesswire', 'router.lock.sqlite'))
  await assert.rejects(async () => { const duplicate = await startSesswire({ env, port: 0 }); applications.push(duplicate) }, { code: 'SESSWIRE_INSTANCE_RUNNING' })
  await first.close()
  const next = await startSesswire({ env, port: 0 })
  await next.close()
})

test('startup listen failure releases the data directory lock', async t => {
  const local = await mkdtemp(join(tmpdir(), 'sesswire-owner-failed-'))
  const first = await startSesswire({ env: { LOCALAPPDATA: join(local, 'first') }, port: 0 })
  t.after(async () => { await first.close(); await rm(local, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  const env = { LOCALAPPDATA: join(local, 'second') }
  await assert.rejects(startSesswire({ env, port: Number(new URL(first.endpoint).port) }), { code: 'EADDRINUSE' })
  const retry = await startSesswire({ env, port: 0 })
  await retry.close()
})

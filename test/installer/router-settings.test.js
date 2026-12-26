import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { routerSettings, writeRouterSettings } from '../../src/installer/router-settings.js'

async function fixture(t) {
  const local = await mkdtemp(join(tmpdir(), 'sesswire settings '))
  t.after(() => rm(local, { recursive: true, force: true }))
  const root = join(local, 'Sesswire')
  await mkdir(root)
  return { local, root, path: join(root, 'router.json'), port: randomInt(49152, 65530) }
}

test('router settings resolve each field independently and never contact the router', async t => {
  const { root, path, port } = await fixture(t)
  const defaults = { port: 43129, namespace: 'local' }
  assert.deepEqual(await routerSettings(root, {}), defaults)
  assert.deepEqual(await readdir(root), [])
  await writeFile(path, JSON.stringify({ port }))
  assert.deepEqual(await routerSettings(root, {}), { ...defaults, port })
  await writeFile(path, JSON.stringify({ namespace: '会议' }))
  assert.deepEqual(await routerSettings(root, {}), { ...defaults, namespace: '会议' })
  const file = { port, namespace: '会议' }
  await writeRouterSettings(root, file)
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), file)
  assert.deepEqual(await routerSettings(root, { SESSWIRE_NAMESPACE: 'new' }), { ...file, namespace: 'new' })
  const env = { SESSWIRE_PORT: String(port + 1) }
  assert.deepEqual(await routerSettings(root, env), { ...file, port: port + 1 })
  env.SESSWIRE_URL = 'http://127.0.0.1:' + (port + 2) + '/'
  assert.deepEqual(await routerSettings(root, env), { ...file, port: port + 2 })
})

test('invalid router settings and malformed files fail without leaking values or changing a good file', async t => {
  const { root, path, port } = await fixture(t)
  const original = { port, namespace: 'local' }
  await writeRouterSettings(root, original)
  const bad = [...[null, true, -1, 0, 80, 65536, 123.5, String(port)].map(port => ({ port })),
    ...[null, 5, '', '   ', 'a'.repeat(129), 'x\0y', '\ud800'].map(namespace => ({ namespace }))]
  for (const invalid of bad) await assert.rejects(writeRouterSettings(root, { ...original, ...invalid }), /Invalid/)
  assert.deepEqual(await routerSettings(root, {}), original)
  assert.deepEqual(await readdir(root), ['router.json'])
  for (const text of ['', '{"broken":"private-value"', 'null', '[]', 'true', '{"host":"private-value"}', ...bad.map(item => JSON.stringify(item))]) {
    await writeFile(path, text)
    await assert.rejects(routerSettings(root, {}), error => /Invalid/.test(error.message) && !error.message.includes('private-value'))
  }
})

test('invalid explicit overrides never fall back to a valid router.json endpoint', async t => {
  const { root, port } = await fixture(t)
  await writeRouterSettings(root, { port, namespace: 'local' })
  for (const url of ['', 'http://localhost:1234', 'http://127.0.0.1', 'http://127.0.0.1:80', 'http://127.0.0.1:65536',
    'https://127.0.0.1:1234', 'http://user@127.0.0.1:1234', 'http://127.0.0.1:1234/path', 'http://127.0.0.1:1234?x']) {
    await assert.rejects(routerSettings(root, { SESSWIRE_URL: url, SESSWIRE_PORT: String(port) }), /Invalid/)
  }
  for (const value of ['', '01234', '80', '0', '65536', '1e4', ' 1234']) {
    await assert.rejects(routerSettings(root, { SESSWIRE_PORT: value }), /Invalid/)
  }
  await assert.rejects(routerSettings(root, { SESSWIRE_NAMESPACE: '' }), /Invalid/)
})

test('Windows URL lookup uses router.json, honors overrides and rejects invalid settings', { skip: process.platform !== 'win32' }, async t => {
  const { local, root, path, port } = await fixture(t)
  const script = join(import.meta.dirname, '../../scripts/resolve-install.ps1')
  const env = { ...process.env, LOCALAPPDATA: local, TEST_RESOLVER: script }
  for (const key of Object.keys(env)) if (/^SESSWIRE_/i.test(key)) delete env[key]
  const resolve = () => execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
    '$ErrorActionPreference="Stop"; . $env:TEST_RESOLVER; Get-SesswireUrl'], {
    env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8'
  }).trim()
  await writeRouterSettings(root, { port, namespace: 'test' })
  assert.equal(resolve(), 'http://127.0.0.1:' + port)
  env.SESSWIRE_PORT = String(port + 1)
  assert.equal(resolve(), 'http://127.0.0.1:' + (port + 1))
  delete env.SESSWIRE_PORT
  await writeFile(path, '{"port":0}')
  assert.throws(resolve, { status: 1 })
})

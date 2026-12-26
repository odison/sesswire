import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { install } from '../../src/installer/index.js'

async function profile(t) {
  const local = await mkdtemp(join(tmpdir(), 'sesswire-entry-'))
  const port = randomInt(49152, 65535)
  const root = join(local, 'Sesswire')
  const startupDirectory = join(local, 'Startup')
  const options = { readUser: () => ({}), startupDirectory }
  const original = { ...process.env }
  for (const key of Object.keys(process.env)) if (/^SESSWIRE_/i.test(key)) delete process.env[key]
  Object.assign(process.env, { LOCALAPPDATA: local, CODEX_HOME: join(local, 'codex'), COPILOT_HOME: join(local, 'copilot'),
    CLAUDE_CONFIG_DIR: join(local, 'claude'), SESSWIRE_PORT: String(port) })
  t.after(async () => {
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(original, key)) delete process.env[key]
    Object.assign(process.env, original)
    await rm(local, { recursive: true, force: true, maxRetries: 3 })
  })
  return { root, port, options }
}

test('conflicting environment settings stop installation before creating the data directory or selecting products', async t => {
  const { root, port, options } = await profile(t)
  const args = ['--products', 'invalid', '--port', String(port), '--namespace', 'wanted']
  process.env.SESSWIRE_URL = 'http://127.0.0.1:' + (port + 1)
  await assert.rejects(install(args, options), /process SESSWIRE_URL/)
  delete process.env.SESSWIRE_URL
  options.readUser = () => ({ SESSWIRE_NAMESPACE: 'old' })
  await assert.rejects(install(args, options), /user SESSWIRE_NAMESPACE/)
  await assert.rejects(readdir(root), { code: 'ENOENT' })
})

test('rollback checks the previous endpoint before changing the installation', async t => {
  const { root, port, options } = await profile(t)
  const app = join(root, 'app')
  await mkdir(app, { recursive: true })
  await writeFile(join(app, 'release.json'), JSON.stringify({ current: null, previous: null, previousPort: port + 1 }))
  await assert.rejects(install(['--rollback'], options), /process SESSWIRE_PORT/)
  assert.deepEqual(await readdir(app), ['release.json'])
})

test('only a complete uninstall removes the matching startup shortcut', { skip: process.platform !== 'win32' }, async t => {
  const { root, options } = await profile(t)
  await mkdir(options.startupDirectory)
  const shortcut = join(options.startupDirectory, 'Sesswire.lnk')
  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    join(import.meta.dirname, '../../scripts/startup.ps1'), '-DataRoot', root, '-StartupDirectory', options.startupDirectory], { windowsHide: true })
  const original = await readFile(shortcut)
  await install(['--uninstall', 'qoder'], options)
  assert.deepEqual(await readFile(shortcut), original)
  await install(['--uninstall', 'all'], options)
  await assert.rejects(readFile(shortcut), { code: 'ENOENT' })
})

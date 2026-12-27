import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { install } from '../../src/installer/index.js'
import { activate, withInstallation } from '../../src/installer/releases.js'
import { installLaunchers } from '../../src/installer/startup.js'
import { acquireSupervisorLock } from '../../src/runtime/instance-lock.js'

const { scripts } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url)))

test('service commands route macOS actions to the installed profile and preserve Windows PowerShell scripts', async () => {
  assert.equal(scripts['start:background'], 'node scripts/service.js start')
  assert.equal(scripts.stop, 'node scripts/service.js stop')
  assert.equal(scripts.service, 'node scripts/service.js')
  const { service } = await import('../../scripts/service.js')
  for (const action of ['start', 'stop']) {
    const calls = []
    await service([action], { platform: 'win32', run: (...args) => calls.push(args) })
    assert.equal(calls.length, 1)
    assert.equal(calls[0][0], 'powershell.exe')
    assert.deepEqual(calls[0][1].slice(0, 4), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'])
    assert.equal(calls[0][1][4], join(import.meta.dirname, '../../scripts/' + action + '.ps1'))
    assert.deepEqual(calls[0][1].slice(5), action === 'start' ? ['-Wait'] : [])
  }
  await assert.rejects(service(['stop', 'extra']), /Usage/)
  await assert.rejects(service(['enable'], { platform: 'linux' }), /macOS/)
})

async function profile(t) {
  const local = await realpath(await mkdtemp(join(tmpdir(), 'sesswire cli & ')))
  const root = join(local, 'Sesswire')
  const original = { ...process.env }
  for (const key of Object.keys(process.env)) if (/^SESSWIRE_/i.test(key)) delete process.env[key]
  Object.assign(process.env, { LOCALAPPDATA: local, CODEX_HOME: join(local, 'codex'), COPILOT_HOME: join(local, 'copilot'),
    CLAUDE_CONFIG_DIR: join(local, 'claude'), OPENCODE_CONFIG_DIR: join(local, 'opencode') })
  t.after(async () => {
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(original, key)) delete process.env[key]
    Object.assign(process.env, original)
    await rm(local, { recursive: true, force: true, maxRetries: 5 })
  })
  const calls = []
  const options = { platform: 'darwin', startupDirectory: join(local, 'LaunchAgents'), readUser: () => ({}),
    manageMac: async (dir, action) => { assert.equal(dir, root); calls.push(action) } }
  return { root, calls, options }
}

test('macOS service CLI refuses an absent, busy or interrupted installation and dispatches valid commands', async t => {
  const { root, calls, options } = await profile(t)
  const { service } = await import('../../scripts/service.js')
  await assert.rejects(service(['enable'], options), /install/i)
  await withInstallation(root, async (paths, state) => {
    const id = '1.0.0-0123456789ab'
    await mkdir(join(paths.versions, id))
    await writeFile(join(paths.versions, id, '.installed'), id)
    await activate(paths, state, id)
    await installLaunchers(root, 'darwin')
    await assert.rejects(service(['enable'], options), /busy|locked/i)
  })
  const marker = join(root, 'app/restore.json')
  await writeFile(marker, '{}')
  await assert.rejects(service(['enable'], options), /recover/i)
  await rm(marker)
  for (const command of ['enable', 'start', 'stop', 'disable']) await service([command], options)
  assert.deepEqual(calls, ['enable', 'start', 'stop', 'disable'])
})

test('macOS installer keeps partial removal separate and disables only on complete uninstall', async t => {
  const { calls, options } = await profile(t)
  await assert.rejects(install(['--startup', '--no-startup'], options), /--startup.*--no-startup/)
  await install(['--uninstall', 'qoder'], options)
  assert.deepEqual(calls, [])
  await install(['--uninstall', 'all'], options)
  assert.deepEqual(calls, ['disable'])
})

test('a running Mac service blocks release changes with actionable stop instructions', async t => {
  const { root, options, calls } = await profile(t)
  await withInstallation(root, async (paths, state) => {
    for (const id of ['1.0.0-0123456789ab', '2.0.0-0123456789ab']) {
      await mkdir(join(paths.versions, id))
      await writeFile(join(paths.versions, id, '.installed'), id)
      state = await activate(paths, state, id)
    }
  })
  const lock = acquireSupervisorLock(join(root, 'router.sqlite'))
  try {
    await assert.rejects(install(['--rollback'], options), /Ctrl\+C.*npm run stop/)
    assert.deepEqual(calls, [])
  } finally { lock.close() }
})

test('Mac login choices take effect only after a successful install, reinstall, upgrade or rollback', async t => {
  const { root, options, calls } = await profile(t)
  let id = '1.0.0-0123456789ab'
  options.buildVersion = async paths => {
    const dir = join(paths.versions, id)
    await mkdir(dir, { recursive: true })
    await cp(join(import.meta.dirname, '../../src/core'), join(dir, 'src/core'), { recursive: true })
    await writeFile(join(dir, 'package.json'), '{"type":"module"}')
    await writeFile(join(dir, '.installed'), id)
    return id
  }
  options.manageMac = async (dir, action) => {
    assert.equal(dir, root)
    await assert.rejects(readFile(join(dir, 'app/restore.json')), { code: 'ENOENT' })
    assert.equal(JSON.parse(await readFile(join(dir, 'app/release.json'))).current, id)
    assert.equal(await readFile(join(dir, 'app/current/.installed'), 'utf8'), id)
    assert.ok(await readFile(join(dir, 'bin/mac-supervisor.mjs')))
    calls.push(action)
    return action === 'enable'
  }
  const args = ['--non-interactive', '--port', '59871']
  await install([...args, '--startup'], options)
  await install(args, options)
  await install([...args, '--no-startup'], options)
  id = '2.0.0-0123456789ab'
  await assert.rejects(install([...args, '--startup'], options), /confirm-upgrade/)
  await install([...args, '--confirm-upgrade', '--startup'], options)
  id = '1.0.0-0123456789ab'
  await install(['--rollback'], options)
  assert.deepEqual(calls, ['enable', 'refresh', 'disable', 'enable', 'refresh'])
})

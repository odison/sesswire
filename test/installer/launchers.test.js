import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { install } from '../../src/installer/index.js'
import { activate, withInstallation } from '../../src/installer/releases.js'
import { migrate, snapshot } from '../../src/installer/database.js'
import { offline } from '../../src/installer/upgrade.js'

const source = join(import.meta.dirname, '../..')
const previous = 'previous-' + 'a'.repeat(40)
const modern = '1.0.0-123456789abc'
const shell = (...args) => execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], {
  windowsHide: true, stdio: 'ignore', timeout: 30000
})

async function freePort(port = 0) {
  const server = createServer().listen(port, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  await new Promise(resolve => server.close(resolve))
  assert.notEqual(address.port, 43129)
  return address.port
}

// No Git checkout or old npm install is available in the installer's self-test.
// Model the old argv comparison and omit the installer and versioned launchers.
async function fixture(root, port) {
  await withInstallation(root, async (paths, state) => {
    for (const id of [previous, modern]) {
      const dir = join(paths.versions, id)
      await mkdir(join(dir, 'scripts'), { recursive: true })
      await copyFile(join(source, 'scripts/check-start.js'), join(dir, 'scripts/check-start.js'))
      await cp(join(source, 'src'), join(dir, 'src'), { recursive: true, filter: path => basename(path) !== 'installer' })
      if (id === previous) await writeFile(join(dir, 'src/runtime/is-main.js'),
        'export const isMain = meta => meta.filename === process.argv[1]\n')
      await writeFile(join(dir, 'package.json'), '{"type":"module"}')
      await writeFile(join(dir, '.installed'), id)
    }
    await migrate(root, join(paths.versions, previous))
    const metadata = { port, previousPort: port, namespace: 'isolated', previousNamespace: 'isolated', backup: basename(await snapshot(root)) }
    const old = await activate(paths, state, previous, { metadata })
    await activate(paths, old, modern, { metadata })
  })
}

async function healthy(root, port) {
  const token = (await readFile(join(root, 'router.token'), 'utf8')).trim()
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    const response = await fetch('http://127.0.0.1:' + port + '/v1/health', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: '{}', redirect: 'error', signal: AbortSignal.timeout(2000)
    }).catch(() => null)
    if (response?.ok && (await response.json()).ready) return
    await delay(100)
  }
  assert.fail('The login shortcut did not start a healthy router')
}

test('Windows login and stop work after rollback to an argv-sensitive release and switching back',
  { skip: process.platform !== 'win32' }, async () => {
    const local = await realpath(await mkdtemp(join(tmpdir(), 'sesswire bin & ')))
    const root = join(local, 'Sesswire')
    const port = await freePort()
    const startupDirectory = join(local, 'Startup')
    const options = { startupDirectory, readUser: () => ({}) }
    const marker = join(root, 'app', 'restore.json')
    const stop = join(root, 'bin', 'stop.ps1')
    const original = { ...process.env }
    try {
      for (const key of Object.keys(process.env)) if (/^SESSWIRE_/i.test(key)) delete process.env[key]
      Object.assign(process.env, { LOCALAPPDATA: local, CODEX_HOME: join(local, 'codex'), COPILOT_HOME: join(local, 'copilot'),
        CLAUDE_CONFIG_DIR: join(local, 'claude'), TEST_SHORTCUT: join(startupDirectory, 'Sesswire.lnk') })
      await mkdir(startupDirectory)
      await fixture(root, port)
      process.env.SESSWIRE_PORT = String(port)
      const record = join(root, 'app/release.json')
      const saved = await readFile(record)
      await writeFile(record, JSON.stringify({ ...JSON.parse(saved), backup: null }))
      await assert.rejects(install(['--rollback'], options), /Missing rollback snapshot/)
      await assert.rejects(readFile(stop), { code: 'ENOENT' })
      await writeFile(record, saved)
      for (const id of [previous, modern]) {
        process.env.SESSWIRE_PORT = String(port)
        await install(id === previous ? ['--rollback', '--startup'] : ['--rollback'], options)
        delete process.env.SESSWIRE_PORT
        assert.equal(JSON.parse(await readFile(join(root, 'router.json'))).port, port)
        assert.equal(basename(await realpath(join(root, 'app/current'))), id)
        shell('-File', stop)
        await freePort(port)
        await writeFile(marker, '{}')
        try {
          for (const script of ['start', 'stop']) assert.throws(() => shell('-File', join(root, 'bin', script + '.ps1')), { status: 1 })
        } finally { await rm(marker) }
        // Execute the actual saved command line, including its hidden window and working directory.
        shell('-Command', '$ErrorActionPreference="Stop"; $s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:TEST_SHORTCUT); ' +
          '$p=Start-Process -FilePath $s.TargetPath -ArgumentList $s.Arguments -WorkingDirectory $s.WorkingDirectory -WindowStyle Hidden -PassThru; ' +
          '$p.WaitForExit(); exit $p.ExitCode')
        await healthy(root, port)
        shell('-File', join(root, 'bin', 'start.ps1'), '-Wait')
        shell('-File', stop)
        await assert.rejects(readFile(join(root, 'supervisor.pid')), { code: 'ENOENT' })
        await offline(root, () => freePort(port))
      }
      await install(['--rollback', '--no-startup'], options)
      await assert.rejects(readFile(process.env.TEST_SHORTCUT), { code: 'ENOENT' })
      await healthy(root, port)
    } finally {
      try { shell('-File', join(source, 'scripts/stop.ps1')) } finally {
        for (const key of Object.keys(process.env)) if (!Object.hasOwn(original, key)) delete process.env[key]
        Object.assign(process.env, original)
        await rm(local, { recursive: true, force: true, maxRetries: 3 })
      }
    }
  })

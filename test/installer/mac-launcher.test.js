import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { activate, withInstallation } from '../../src/installer/releases.js'
import { installLaunchers } from '../../src/installer/startup.js'
import { healthy, offline } from '../../src/installer/upgrade.js'

const source = join(import.meta.dirname, '../..')

test('login launcher follows a linked data directory, honors saved settings and refuses interrupted switches', async t => {
  const local = await realpath(await mkdtemp(join(tmpdir(), 'sesswire mac 工具 & ')))
  t.after(() => rm(local, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const root = join(local, 'Sesswire')
  const physical = join(local, 'data', 'moved')
  await mkdir(physical, { recursive: true })
  await symlink(physical, root, process.platform === 'win32' ? 'junction' : 'dir')
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  assert.notEqual(port, 43129)
  const id = '1.0.0-0123456789ab'
  await withInstallation(root, async (paths, state) => {
    const release = join(paths.versions, id)
    await mkdir(release)
    await cp(join(source, 'src'), join(release, 'src'), { recursive: true })
    await writeFile(join(release, 'package.json'), '{"type":"module"}')
    await writeFile(join(release, '.installed'), id)
    await activate(paths, state, id, { metadata: { port, namespace: 'local' } })
  })
  await writeFile(join(root, 'router.json'), JSON.stringify({ port, namespace: 'local' }))
  await installLaunchers(root, 'darwin')
  const script = join(root, 'bin/mac-supervisor.mjs')
  assert.ok(await readFile(script, 'utf8'))
  const marker = join(root, 'app/restore.json')
  const options = { env: { ...process.env, LOCALAPPDATA: join(local, 'wrong'), SESSWIRE_PORT: 'bad' }, windowsHide: true }
  await writeFile(marker, '{}')
  const blocked = spawnSync(process.execPath, [script], { ...options, timeout: 10000, encoding: 'utf8' })
  assert.equal(blocked.status, 1)
  assert.match(blocked.stderr, /recover/i)
  await rm(marker)
  const child = spawn(process.execPath, [script], { ...options, stdio: 'ignore' })
  const done = once(child, 'exit')
  try {
    const deadline = Date.now() + 15000
    while (!(await healthy(root, port))) {
      await assert.rejects(readFile(join(local, 'data/Sesswire/router.token')), { code: 'ENOENT' })
      assert.equal(child.exitCode, null)
      assert.ok(Date.now() < deadline, 'Launcher failed to reach the saved port')
      await delay(100)
    }
  } finally { child.kill('SIGTERM'); await done }
  // On Windows SIGTERM kills the launcher immediately. Its child exits on IPC disconnect.
  for (let i = 0; ; i++) {
    try { await offline(root, () => {}); break }
    catch (error) { if (i > 60 || error.code !== 'SESSWIRE_INSTANCE_RUNNING') throw error; await delay(100) }
  }
  await assert.rejects(readFile(join(local, 'wrong/Sesswire/router.token')), { code: 'ENOENT' })
  await assert.rejects(readFile(join(local, 'data/Sesswire/router.token')), { code: 'ENOENT' })
})

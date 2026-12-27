import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { macService } from '../../src/installer/mac-service.js'

async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'sesswire 登录 & ')))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }))
  const root = join(home, 'Library/Application Support/Sesswire')
  const startupDirectory = join(home, 'Library/LaunchAgents')
  const file = join(startupDirectory, 'io.github.odison.sesswire.plist')
  await mkdir(join(root, 'bin'), { recursive: true })
  await mkdir(startupDirectory, { recursive: true })
  await writeFile(join(root, 'router.json'), JSON.stringify({ port: 58941, namespace: 'private' }))
  let loaded, ready = true
  const calls = []
  function launchctl(command, target, path) {
    calls.push([command, target, path])
    if (command === 'print') {
      assert.equal(target, 'gui/501/io.github.odison.sesswire')
      return loaded ? 'gui/501/io.github.odison.sesswire = {\n\tpath = ' + loaded + '\n\tpid = 699\n}' : null
    }
    if (command === 'bootstrap') {
      assert.equal(target, 'gui/501')
      assert.equal(loaded, undefined)
      loaded = path
    } else {
      assert.equal(command, 'bootout')
      assert.equal(target, 'gui/501/io.github.odison.sesswire')
      assert.ok(loaded)
      loaded = undefined
    }
  }
  const options = { startupDirectory, uid: 501, launchctl, timeout: 0,
    healthy: async (dir, port) => ready && dir === root && port === 58941 && !!loaded }
  return { root, file, calls, options, setReady: value => { ready = value }, setLoaded: value => { loaded = value },
    get loaded() { return loaded }, run: action => macService(root, action, options) }
}

test('macOS login uses a private launch agent, stable launcher and absolute Node path, without shell or tokens', async t => {
  const f = await fixture(t)
  await f.run('enable')
  const text = await readFile(f.file, 'utf8')
  assert.match(text, /<key>RunAtLoad<\/key>\s*<true\/>/)
  assert.ok(text.includes('<string>' + process.execPath.replaceAll('&', '&amp;') + '</string>'))
  assert.ok(text.includes(join(f.root, 'bin', 'mac-supervisor.mjs').replaceAll('&', '&amp;')))
  assert.doesNotMatch(text, /token|43129|<string>private<|\/bin\/sh|app[\\/]versions/i)
  if (process.platform !== 'win32') assert.equal((await lstat(f.file)).mode & 0o777, 0o600)
  if (process.platform === 'darwin') execFileSync('/usr/bin/plutil', ['-lint', f.file])
  assert.equal(f.loaded, f.file)
  await f.run('enable')
  await f.run('start')
  assert.equal(f.calls.filter(([op]) => op === 'bootstrap').length, 1)
  assert.deepEqual(await f.run('status'), { enabled: true, running: true })
  await f.run('stop')
  assert.deepEqual(await f.run('status'), { enabled: true, running: false })
  await f.run('start')
  await f.run('disable')
  await f.run('disable')
  assert.equal(f.loaded, undefined)
  await assert.rejects(readFile(f.file), { code: 'ENOENT' })
})

test('one-login background start is independent from login startup and can switch to it', async t => {
  const f = await fixture(t)
  await f.run('start')
  await assert.rejects(readFile(f.file), { code: 'ENOENT' })
  assert.deepEqual(await f.run('status'), { enabled: false, running: true })
  await f.run('enable')
  assert.equal(f.loaded, f.file)
  f.options.node = join(f.root, 'new node & tools', 'node')
  await f.run('enable')
  assert.match(await readFile(f.file, 'utf8'), /new node &amp; tools/)
  await f.run('disable')
})

test('foreign jobs and edited agent files cannot be replaced, unloaded or removed', async t => {
  const f = await fixture(t)
  f.setLoaded(join(f.root, 'other.plist'))
  await assert.rejects(f.run('enable'), /another|unrecognized/i)
  await f.run('stop')
  await f.run('disable')
  assert.ok(f.calls.every(([op]) => op === 'print'))
  f.setLoaded(undefined)
  await writeFile(f.file, 'user managed')
  for (const action of ['enable', 'disable']) await assert.rejects(f.run(action), /preserved|unrecognized/i)
  assert.equal(await readFile(f.file, 'utf8'), 'user managed')
})

test('stop and disable leave a profile with no Sesswire launch item untouched', async t => {
  const f = await fixture(t)
  f.options.launchctl = () => assert.fail('no launch item should be queried or unloaded')
  await f.run('stop')
  await f.run('disable')
})

test('failed bootstrap or failed readiness does not leave a new login item, old login choice survives', async t => {
  const f = await fixture(t)
  f.setReady(false)
  await assert.rejects(f.run('enable'), /healthy|health check/i)
  assert.equal(f.loaded, undefined)
  await assert.rejects(readFile(f.file), { code: 'ENOENT' })
  f.setReady(true)
  await f.run('enable')
  await f.run('stop')
  const old = await readFile(f.file, 'utf8')
  f.options.node = join(f.root, 'new', 'node')
  const invoke = f.options.launchctl
  f.options.launchctl = (...args) => { if (args[0] === 'bootstrap') throw new Error('bootstrap failed'); return invoke(...args) }
  await assert.rejects(f.run('enable'), /bootstrap failed/)
  assert.equal(await readFile(f.file, 'utf8'), old)
})

for (const failure of ['bootstrap', 'health check', 'write']) {
  test('a failed ' + failure + ' restores the previous healthy job and login preference', async t => {
    const f = await fixture(t)
    const enabled = failure === 'health check'
    await f.run(enabled ? 'enable' : 'start')
    const path = f.loaded
    const old = await readFile(path, 'utf8')
    f.options.node = join(f.root, 'new', 'node')
    const invoke = f.options.launchctl
    let attempted = false
    f.options.launchctl = (...args) => {
      if (args[0] === 'bootstrap' && !attempted) {
        attempted = true
        if (failure === 'bootstrap') throw new Error('bootstrap failed')
        if (failure === 'health check') f.setReady(false)
      } else if (args[0] === 'bootout') f.setReady(true)
      return invoke(...args)
    }
    if (failure === 'write') {
      const write = f.options.write ?? (await import('../../src/installer/files.js')).atomicWrite
      f.options.write = async (...args) => { await write(...args); throw new Error('write failed after replacing plist') }
    }
    await assert.rejects(f.run('enable'), new RegExp(failure))
    assert.equal(f.loaded, path)
    assert.equal(await readFile(path, 'utf8'), old)
    assert.deepEqual(await f.run('status'), { enabled, running: true })
  })
}

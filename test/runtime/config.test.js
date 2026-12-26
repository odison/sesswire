import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadLocalConfig, localPaths } from '../../src/runtime/config.js'

const home = '/home/test user'
const legacy = home + '/AppData/Local/Sesswire'
const mac = home + '/Library/Application Support/Sesswire'
const linux = home + '/.local/share/Sesswire'

function paths(platform, env = {}, directories = []) {
  return localPaths(env, {
    platform, home: platform === 'win32' ? 'C:/Users/test' : home,
    stat: path => directories.includes(path) ? { isDirectory: () => true } : undefined
  })
}

test('local data paths honor LOCALAPPDATA on every platform and retain the Windows fallback', () => {
  assert.equal(paths('win32').root, 'C:\\Users\\test\\AppData\\Local\\Sesswire')
  assert.equal(paths('win32', { LOCALAPPDATA: 'D:/data' }).root, 'D:\\data\\Sesswire')
  for (const platform of ['darwin', 'linux']) {
    assert.equal(paths(platform, { LOCALAPPDATA: '/isolated', XDG_DATA_HOME: '/xdg' }, [legacy]).root, '/isolated/Sesswire')
  }
})

test('macOS uses Application Support and Linux requires an absolute XDG_DATA_HOME', () => {
  assert.deepEqual(paths('darwin', { XDG_DATA_HOME: '/ignored' }), {
    root: mac, tokenPath: mac + '/router.token', observerTokenPath: mac + '/console.token',
    adminTokenPath: mac + '/admin.token', databasePath: mac + '/router.sqlite', nodeIdPath: mac + '/node.id'
  })
  for (const value of [undefined, '', './relative', '~/data', 'C:/data']) {
    assert.equal(paths('linux', { XDG_DATA_HOME: value }).root, linux)
  }
  assert.equal(paths('linux', { XDG_DATA_HOME: '/var/data/' }).root, '/var/data/Sesswire')
})

test('an existing legacy data directory wins only if the selected directory is absent', () => {
  for (const [platform, env, preferred] of [
    ['darwin', {}, mac], ['linux', {}, linux], ['linux', { XDG_DATA_HOME: '/data' }, '/data/Sesswire']
  ]) {
    assert.equal(paths(platform, env, [legacy]).root, legacy)
    assert.equal(paths(platform, env, [preferred, legacy]).root, preferred)
  }
})

async function fixture(t) {
  const local = await mkdtemp(join(tmpdir(), 'sesswire-config-'))
  t.after(() => rm(local, { recursive: true, force: true }))
  return { ...process.env, LOCALAPPDATA: local }
}

function printToken(env) {
  const main = fileURLToPath(new URL('../../src/runtime/main.js', import.meta.url))
  const result = spawnSync(process.execPath, [main, '--print-token'], {
    env, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', timeout: 5000
  })
  assert.equal(result.status, 0, result.stderr)
  return result.stderr
}

const posixOnly = { skip: process.platform === 'win32' }
const mode = async path => (await stat(path)).mode & 0o777

test('POSIX initializes private data directories and credentials, including token-only startup', posixOnly, async t => {
  const config = await loadLocalConfig(await fixture(t))
  assert.equal(await mode(config.root), 0o700)
  for (const path of [config.tokenPath, config.observerTokenPath, config.adminTokenPath]) {
    assert.equal(await mode(path), 0o600)
  }
  const env = await fixture(t)
  printToken(env)
  const { root, tokenPath } = localPaths(env)
  assert.equal(await mode(root), 0o700)
  assert.equal(await mode(tokenPath), 0o600)
})

test('POSIX warns about existing group or other access without changing permissions or exposing local data', posixOnly, async t => {
  const env = await fixture(t)
  const { root } = localPaths(env)
  await mkdir(root)
  for (const permissions of [0o750, 0o701, 0o700]) {
    await chmod(root, permissions)
    const output = printToken(env)
    assert.equal(/group or other/i.test(output), permissions !== 0o700)
    assert.ok(!output.includes(env.LOCALAPPDATA) && !/[a-f0-9]{64}/i.test(output))
    assert.equal(await mode(root), permissions)
  }
})

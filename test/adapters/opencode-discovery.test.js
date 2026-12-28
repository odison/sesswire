import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { chmod, link, mkdtemp, readFile, readdir, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { publishEndpoint, readEndpoint } from '../../src/adapters/opencode/discovery.js'

const windows = process.platform === 'win32'
const endpoint = () => ({ instance: randomUUID(), port: 41111, secret: randomBytes(32).toString('hex') })
const file = (dir, value) => join(dir, value.instance + '.json')

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "sesswire-oc [test]' "))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  return join(root, 'Sesswire', 'opencode')
}

function safeError(value) {
  return error => error instanceof Error && !String(error.stack).includes(value.secret)
}

async function widen(path, mode) {
  if (windows) execFileSync('icacls.exe', [path, '/grant', '*S-1-1-0:R'], { windowsHide: true })
  else await chmod(path, mode)
}

test('private OpenCode endpoints coexist and cleanup only removes the published instance', async t => {
  const dir = await fixture(t)
  const a = endpoint(), b = endpoint()
  const [closeA, closeB] = await Promise.all([publishEndpoint(dir, a), publishEndpoint(dir, b)])
  if (!windows) {
    assert.equal((await stat(dir)).mode & 0o777, 0o700)
    assert.equal((await stat(file(dir, a))).mode & 0o777, 0o600)
  }
  await assert.rejects(publishEndpoint(dir, { ...b, instance: a.instance }), safeError(b))
  assert.deepEqual(await readEndpoint(dir, a.instance), a)
  await closeA()
  await closeA()
  assert.deepEqual(await readdir(dir), [b.instance + '.json'])
  assert.deepEqual(await readEndpoint(dir, b.instance), b)
  await unlink(file(dir, b))
  const replacement = { ...endpoint(), instance: b.instance }
  const closeReplacement = await publishEndpoint(dir, replacement)
  await closeB()
  assert.deepEqual(await readEndpoint(dir, b.instance), replacement)
  await closeReplacement()
  assert.deepEqual(await readdir(dir), [])
})

test('a new publisher removes only valid dead-process records and preserves unrelated files', async t => {
  const dir = await fixture(t)
  const live = endpoint(), stale = endpoint(), next = endpoint()
  const closeLive = await publishEndpoint(dir, live)
  // A recently exited child's PID can be reused between readEndpoint and publication.
  const pid = 0x7fffffff
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  const record = JSON.stringify({ ...stale, pid })
  await writeFile(file(dir, stale), record, { mode: 0o600 })
  const foreign = join(dir, 'other.json')
  await writeFile(foreign, record, { mode: 0o600 })
  const malformed = file(dir, endpoint())
  await writeFile(malformed, '{', { mode: 0o600 })
  await assert.rejects(readEndpoint(dir, stale.instance), safeError(stale))
  const closeNext = await publishEndpoint(dir, next)
  await assert.rejects(stat(file(dir, stale)), { code: 'ENOENT' })
  assert.deepEqual(await readEndpoint(dir, live.instance), live)
  await closeNext()
  await closeLive()
  assert.equal((await readdir(dir)).length, 2)
  assert.equal(await readFile(malformed, 'utf8'), '{')
  await stat(foreign)
})

test('OpenCode discovery rejects invalid IDs and malformed records without exposing a secret', async t => {
  const dir = await fixture(t)
  const value = endpoint()
  for (const bad of [{ instance: '../escape' }, { port: 0 }, { port: 65536 }, { secret: 'bad' }]) {
    await assert.rejects(publishEndpoint(dir, { ...value, ...bad }), safeError(value))
  }
  await assert.rejects(readEndpoint(dir, '../escape'), safeError(value))
  await publishEndpoint(dir, value)
  const data = { ...value, pid: process.pid }
  for (const body of [value.secret + '{', JSON.stringify({ ...data, instance: randomUUID() }),
    JSON.stringify({ ...data, pid: -1 }), JSON.stringify({ ...data, port: '12345' }),
    JSON.stringify({ ...data, secret: value.secret + 'x' }), JSON.stringify(data) + ' '.repeat(8192)]) {
    await writeFile(file(dir, value), body)
    await assert.rejects(readEndpoint(dir, value.instance), safeError(value))
  }
})

test('OpenCode discovery refuses broad permissions on either directory or file', async t => {
  const dir = await fixture(t)
  const a = endpoint(), b = endpoint()
  await publishEndpoint(dir, a)
  await publishEndpoint(dir, b)
  await widen(file(dir, a), 0o640)
  await assert.rejects(readEndpoint(dir, a.instance), safeError(a))
  await widen(dir, 0o750)
  await assert.rejects(readEndpoint(dir, b.instance), safeError(b))
  await assert.rejects(publishEndpoint(dir, endpoint()))
})

test('OpenCode discovery never follows a directory link or accepts a hard-linked endpoint', async t => {
  const dir = await fixture(t)
  const value = endpoint()
  await publishEndpoint(dir, value)
  const alias = dir + '-alias'
  await symlink(dir, alias, windows ? 'junction' : 'dir')
  await assert.rejects(readEndpoint(alias, value.instance), safeError(value))
  await assert.rejects(publishEndpoint(alias, endpoint()))
  const target = file(dir, value)
  await link(target, join(dir, 'linked'))
  await assert.rejects(readEndpoint(dir, value.instance), safeError(value))
  if (!windows) {
    await unlink(target)
    await symlink(join(dir, 'linked'), target)
    await assert.rejects(readEndpoint(dir, value.instance), safeError(value))
  }
})

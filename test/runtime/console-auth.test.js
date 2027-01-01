import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createConsoleAuth, writeAtomic } from '../../src/runtime/console-auth.js'

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'sesswire-console-auth-'))
  let time = 0
  const auth = createConsoleAuth({ root, now: () => time, ...options })
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  return { root, auth, advance: amount => { time += amount }, now: () => time }
}

test('first startup initializes 9527 once with a salted scrypt hash and a separate install marker', async t => {
  const { root, auth } = await fixture(t)
  assert.deepEqual(await auth.initialize(), { available: true, defaultPasswordInUse: true })
  const state = JSON.parse(await readFile(join(root, 'app', 'console-auth', 'console-auth.json'), 'utf8'))
  assert.equal(state.schemaVersion, 1)
  assert.equal(state.kdf.algorithm, 'scrypt')
  assert.equal(state.kdf.N, 32768)
  assert.notEqual(state.salt, state.passwordHash)
  assert.equal(JSON.stringify(state).includes('9527'), false)
  assert.equal(await readFile(join(root, 'app', 'console-auth', 'console-auth.initialized'), 'utf8'), 'sesswire-console-auth-v1\n')
  assert.equal(await readFile(join(root, 'console-auth.initialized'), 'utf8'), 'sesswire-console-auth-v1\n')
  if (process.platform !== 'win32') assert.equal((await stat(join(root, 'app', 'console-auth'))).mode & 0o777, 0o700)
  assert.deepEqual(await auth.initialize(), { available: true, defaultPasswordInUse: true })
})

test('a valid state repairs a missing marker, but an installed 0.6 release never silently initializes missing state', async t => {
  const { root, auth } = await fixture(t)
  await auth.initialize()
  await rm(join(root, 'app', 'console-auth', 'console-auth.initialized'))
  const restarted = createConsoleAuth({ root, now: () => 1 })
  assert.deepEqual(await restarted.initialize(), { available: true, defaultPasswordInUse: true })
  await rm(join(root, 'console-auth.initialized'))
  const repairedGuard = createConsoleAuth({ root, now: () => 2 })
  assert.deepEqual(await repairedGuard.initialize(), { available: true, defaultPasswordInUse: true })

  await writeFile(join(root, 'app', 'release.json'), JSON.stringify({ current: '0.6.0-a1b2c3d4e5f6', previous: '0.6.0-b2c3d4e5f6a1' }))
  await rm(join(root, 'app', 'console-auth', 'console-auth.json'))
  await rm(join(root, 'app', 'console-auth', 'console-auth.initialized'))
  const missing = createConsoleAuth({ root })
  assert.deepEqual(await missing.initialize(), { available: false, defaultPasswordInUse: null })
  await assert.rejects(missing.unlock('9527'), { code: 'console-auth-unavailable' })
})

test('a release record written before first startup still initializes the default password', async t => {
  const { root, auth } = await fixture(t)
  await mkdir(join(root, 'app'), { recursive: true })
  await writeFile(join(root, 'app', 'release.json'), JSON.stringify({ current: '0.6.0-a1b2c3d4e5f6', previous: null }))
  assert.deepEqual(await auth.initialize(), { available: true, defaultPasswordInUse: true })
  assert.ok((await auth.unlock('9527')).session)
})

test('losing the complete auth directory after the first 0.5-to-0.6 upgrade fails closed', async t => {
  const { root, auth } = await fixture(t)
  await mkdir(join(root, 'app'), { recursive: true })
  await writeFile(join(root, 'app', 'release.json'), JSON.stringify({ current: '0.6.0-a1b2c3d4e5f6', previous: '0.5.0-c3d4e5f6a1b2' }))
  assert.deepEqual(await auth.initialize(), { available: true, defaultPasswordInUse: true })
  await rm(join(root, 'app', 'console-auth'), { recursive: true })
  const restarted = createConsoleAuth({ root })
  assert.deepEqual(await restarted.initialize(), { available: false, defaultPasswordInUse: null })
  await assert.rejects(restarted.unlock('9527'), { code: 'console-auth-unavailable' })
})

test('an existing marker plus missing, unreadable or malformed auth state fails closed without default fallback', async t => {
  const { root, auth } = await fixture(t)
  await auth.initialize()
  const statePath = join(root, 'app', 'console-auth', 'console-auth.json')
  for (const contents of [null, '{broken', JSON.stringify({ schemaVersion: 1, kdf: { algorithm: 'scrypt', N: 1 }, salt: 'x', passwordHash: 'x' })]) {
    if (contents === null) await rm(statePath)
    else await writeFile(statePath, contents)
    const restarted = createConsoleAuth({ root })
    assert.deepEqual(await restarted.initialize(), { available: false, defaultPasswordInUse: null })
    await assert.rejects(restarted.unlock('9527'), { code: 'console-auth-unavailable' })
    await restarted.resetPassword()
  }
})

test('an insecure state directory fails closed until its owner-only permissions are restored', { skip: process.platform === 'win32' }, async t => {
  const { root, auth } = await fixture(t)
  await auth.initialize()
  const directory = join(root, 'app', 'console-auth')
  await chmod(directory, 0o755)
  const restarted = createConsoleAuth({ root })
  assert.deepEqual(await restarted.initialize(), { available: false, defaultPasswordInUse: null })
  await assert.rejects(restarted.unlock('9527'), { code: 'console-auth-unavailable' })
  await assert.rejects(restarted.resetPassword(), { code: 'console-auth-unavailable' })
  await chmod(directory, 0o700)
  await restarted.resetPassword()
  assert.ok((await restarted.unlock('9527')).session)
})

test('grants expire after ten minutes of user inactivity and status checks do not renew them', async t => {
  const { auth, advance } = await fixture(t)
  await auth.initialize()
  const grant = await auth.unlock('9527')
  advance(9 * 60_000)
  assert.deepEqual(auth.status(grant.session), { locked: false, defaultPasswordInUse: true, expiresInSeconds: 60 })
  advance(60_000)
  assert.deepEqual(auth.status(grant.session), { locked: true, defaultPasswordInUse: true })
  assert.equal(auth.authorize(grant.session, { userAction: true }), false)
})

test('an accepted management operation renews only its own grant and manual lock revokes it', async t => {
  const { auth, advance } = await fixture(t)
  await auth.initialize()
  const a = await auth.unlock('9527')
  const b = await auth.unlock('9527')
  advance(9 * 60_000)
  assert.equal(auth.authorize(a.session, { userAction: true }), true)
  assert.equal(auth.authorize(b.session, { userAction: false }), true)
  assert.equal(auth.status(a.session).expiresInSeconds, 600)
  assert.equal(auth.status(b.session).expiresInSeconds, 60)
  auth.lock(a.session)
  assert.equal(auth.authorize(a.session), false)
  assert.equal(auth.authorize(b.session), true)
})

test('same-profile grants share idle activity and locking prevents an old token from reviving', async t => {
  const { auth, advance } = await fixture(t)
  await auth.initialize()
  const profile = '11111111-1111-4111-8111-111111111111'
  const first = await auth.unlock('9527', profile)
  const second = await auth.unlock('9527', profile)
  assert.notEqual(first.session, second.session)
  advance(9 * 60_000)
  assert.equal(auth.authorize(first.session, { userAction: true }), true)
  advance(60_000)
  assert.equal(auth.authorize(second.session), true)
  auth.lock(first.session)
  assert.equal(auth.authorize(second.session), false)
  const next = await auth.unlock('9527', profile)
  assert.notEqual(next.session, first.session)
  assert.notEqual(next.session, second.session)
})

test('changing or resetting a password atomically revokes all old grants and rotates the hash generation', async t => {
  const { root, auth } = await fixture(t)
  await auth.initialize()
  const a = await auth.unlock('9527')
  const b = await auth.unlock('9527')
  await auth.changePassword(a.session, '9527', 'a-private-test-passphrase')
  assert.equal(auth.authorize(a.session), false)
  assert.equal(auth.authorize(b.session), false)
  assert.equal(auth.status().defaultPasswordInUse, false)
  await assert.rejects(auth.unlock('9527'), { code: 'invalid-password' })
  const custom = await auth.unlock('a-private-test-passphrase')
  const state = JSON.parse(await readFile(join(root, 'app', 'console-auth', 'console-auth.json'), 'utf8'))
  assert.equal(state.passwordGeneration, 2)
  await auth.resetPassword()
  assert.equal(auth.authorize(custom.session), false)
  assert.equal(auth.status().defaultPasswordInUse, true)
  assert.ok((await auth.unlock('9527')).session)
})

test('failed atomic password replacement leaves the previous password and grants usable', async t => {
  let failWrite = false
  const { auth } = await fixture(t, { writeAtomic: async (...args) => {
    if (failWrite) throw new Error('injected write failure')
    const { writeAtomic } = await import('../../src/runtime/console-auth.js')
    return writeAtomic(...args)
  } })
  await auth.initialize()
  const grant = await auth.unlock('9527')
  failWrite = true
  await assert.rejects(auth.changePassword(grant.session, '9527', 'a-private-test-passphrase'), { code: 'console-auth-unavailable' })
  assert.equal(auth.authorize(grant.session), true)
  failWrite = false
  assert.ok((await auth.unlock('9527')).session)
})

test('failed reset marker write leaves the existing custom password and grants usable', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sesswire-console-auth-reset-'))
  let failGuard = false
  const auth = createConsoleAuth({ root, writeAtomic: async (path, contents) => {
    if (failGuard && path === join(root, 'console-auth.initialized')) throw new Error('injected guard failure')
    return writeAtomic(path, contents)
  } })
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  await auth.initialize()
  const initial = await auth.unlock('9527')
  await auth.changePassword(initial.session, '9527', 'custom-reset-passphrase')
  const current = await auth.unlock('custom-reset-passphrase')
  failGuard = true
  await assert.rejects(auth.resetPassword(), { code: 'console-auth-unavailable' })
  assert.equal(auth.authorize(current.session), true)
  assert.equal(auth.status().defaultPasswordInUse, false)
  await assert.rejects(auth.unlock('9527'), { code: 'invalid-password' })
  const restarted = createConsoleAuth({ root })
  assert.deepEqual(await restarted.initialize(), { available: true, defaultPasswordInUse: false })
  assert.ok((await restarted.unlock('custom-reset-passphrase')).session)
  await assert.rejects(restarted.unlock('9527'), { code: 'invalid-password' })
  failGuard = false
  assert.ok((await auth.unlock('custom-reset-passphrase')).session)
})

test('shared cooldown applies across callers and reset clears it', async t => {
  const { auth, advance } = await fixture(t)
  await auth.initialize()
  for (let index = 0; index < 4; index++) await assert.rejects(auth.unlock('wrong'), { code: 'invalid-password' })
  await assert.rejects(auth.unlock('wrong'), error => error.code === 'console-auth-cooldown' && error.retryAfterSeconds === 60)
  await assert.rejects(auth.unlock('9527'), { code: 'console-auth-cooldown' })
  advance(60_000)
  assert.ok((await auth.unlock('9527')).session)
  await auth.resetPassword()
  assert.ok((await auth.unlock('9527')).session)
})

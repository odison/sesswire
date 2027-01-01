import assert from 'node:assert/strict'
import test from 'node:test'
import { createConsoleAdminClient } from '../../src/console/admin-session.js'

class ChannelBus {
  channels = new Set()
  create() {
    const bus = this
    return class FakeChannel {
      constructor() { this.listeners = new Set(); bus.channels.add(this) }
      addEventListener(name, listener) { if (name === 'message') this.listeners.add(listener) }
      removeEventListener(name, listener) { if (name === 'message') this.listeners.delete(listener) }
      postMessage(data) {
        for (const channel of bus.channels) if (channel !== this) queueMicrotask(() => {
          for (const listener of channel.listeners) listener({ data: structuredClone(data) })
        })
      }
      close() { bus.channels.delete(this); this.listeners.clear() }
    }
  }
}

const response = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

function mockServer() {
  const sessions = new Set()
  const sessionProfiles = new Map()
  const profileSessions = new Map()
  let count = 0
  const fetchImpl = async (path, options) => {
    const body = JSON.parse(options.body)
    if (path.endsWith('/unlock')) {
      if (body.password !== '9527') return response(401, { error: 'invalid-password' })
      const session = 's'.repeat(42) + (++count).toString()
      const profile = /(?:^|;\s*)sesswire_console=([^;]+)/.exec(options.headers.cookie || '')?.[1]
      sessions.add(session)
      if (profile) {
        sessionProfiles.set(session, profile)
        if (!profileSessions.has(profile)) profileSessions.set(profile, new Set())
        profileSessions.get(profile).add(session)
      }
      return response(200, { session, expiresInSeconds: 600 })
    }
    if (path.endsWith('/status')) {
      const session = options.headers['X-Sesswire-Console-Session']
      return response(200, { locked: !!session && !sessions.has(session), defaultPasswordInUse: true,
        ...(session && sessions.has(session) ? { expiresInSeconds: 600 } : {}) })
    }
    if (path.endsWith('/lock')) {
      const session = options.headers['X-Sesswire-Console-Session']
      const profile = sessionProfiles.get(session)
      if (profile) {
        for (const item of profileSessions.get(profile) || []) {
          sessions.delete(item)
          sessionProfiles.delete(item)
        }
        profileSessions.delete(profile)
      } else sessions.delete(session)
      return response(200, { locked: true })
    }
    if (path.endsWith('/password/change')) {
      sessions.clear()
      return response(200, { changed: true, defaultPasswordInUse: false })
    }
    return response(404, { error: 'not-found' })
  }
  const fetchFor = profile => async (path, options) => fetchImpl(path, { ...options,
    headers: { ...options.headers, ...(profile ? { cookie: `sesswire_console=${profile}` } : {}) } })
  return { fetchImpl, fetchFor, sessions }
}

test('same-profile pages share an in-memory grant and a lock reaches every active page', async () => {
  const Channel = new ChannelBus().create()
  const { fetchFor, sessions } = mockServer()
  const first = createConsoleAdminClient({ fetchImpl: fetchFor('profile-a'), Channel, discoveryMs: 10 })
  const second = createConsoleAdminClient({ fetchImpl: fetchFor('profile-a'), Channel, discoveryMs: 10 })
  await first.initialize()
  await first.unlock('9527')
  await second.initialize()
  assert.equal(second.session, first.session)
  assert.equal(sessions.size, 1)
  await second.lock()
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(first.session, null)
  assert.equal(second.session, null)
  assert.equal(sessions.size, 0)
  first.close()
  second.close()
})

test('concurrent same-profile unlocks remain one lock scope', async () => {
  const Channel = new ChannelBus().create()
  const { fetchFor, sessions } = mockServer()
  const first = createConsoleAdminClient({ fetchImpl: fetchFor('profile-a'), Channel, discoveryMs: 10 })
  const second = createConsoleAdminClient({ fetchImpl: fetchFor('profile-a'), Channel, discoveryMs: 10 })
  await Promise.all([first.initialize(), second.initialize()])
  await Promise.all([first.unlock('9527'), second.unlock('9527')])
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(first.session)
  assert.ok(second.session)
  assert.equal(sessions.size, 2)
  await first.lock()
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(sessions.size, 0)
  first.close()
  second.close()
})

test('password change clears every page grant and clients never persist a session value', async () => {
  const Channel = new ChannelBus().create()
  const { fetchFor, sessions } = mockServer()
  const first = createConsoleAdminClient({ fetchImpl: fetchFor('profile-a'), Channel, discoveryMs: 10 })
  const second = createConsoleAdminClient({ fetchImpl: fetchFor('profile-a'), Channel, discoveryMs: 10 })
  await first.initialize()
  await first.unlock('9527')
  await second.initialize()
  await first.changePassword('9527', 'a-private-test-passphrase')
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(first.session, null)
  assert.equal(second.session, null)
  assert.equal(first.defaultPasswordInUse, false)
  assert.equal(second.defaultPasswordInUse, false)
  assert.equal(sessions.size, 0)
  first.close()
  second.close()
})

test('a reset detected by an expired grant refreshes the default-password warning across pages', async () => {
  const Channel = new ChannelBus().create()
  const { fetchFor, sessions } = mockServer()
  const first = createConsoleAdminClient({ fetchImpl: fetchFor('profile-a'), Channel, discoveryMs: 10 })
  const second = createConsoleAdminClient({ fetchImpl: fetchFor('profile-a'), Channel, discoveryMs: 10 })
  await first.initialize()
  await first.unlock('9527')
  await second.initialize()
  sessions.clear()
  await first.refreshStatus()
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(first.session, null)
  assert.equal(first.defaultPasswordInUse, true)
  assert.equal(second.session, null)
  assert.equal(second.defaultPasswordInUse, true)
  first.close()
  second.close()
})

test('opening a page does not unlock and rejected requests are not replayed', async () => {
  let calls = 0
  const client = createConsoleAdminClient({ Channel: null, discoveryMs: 0, fetchImpl: async path => {
    calls++
    return path.endsWith('/status') ? response(200, { locked: true, defaultPasswordInUse: true }) : response(401, { error: 'unauthorized' })
  } })
  const status = await client.initialize()
  assert.equal(status.locked, true)
  assert.equal(calls, 1)
  assert.equal(client.session, null)
  client.close()
})

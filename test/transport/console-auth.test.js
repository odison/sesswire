import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Router } from '../../src/core/router.js'
import { Store } from '../../src/core/store.js'
import { createConsoleAuth } from '../../src/runtime/console-auth.js'
import { createRouterServer } from '../../src/transport/server.js'

const token = 'adapter-test-token-012345678901234567890123456789'
const adminToken = 'admin-test-token-012345678901234567890123456789'
const observerToken = 'observer-test-token-01234567890123456789'

async function fixture(t, { now = () => 0, serverNow = () => Date.now(), unavailable = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'sesswire-console-http-'))
  const store = new Store(join(root, 'router.sqlite'))
  const router = new Router(store)
  const operations = []
  const network = { execute: async (action, body) => {
    operations.push({ action, body })
    if (action === 'status') return { listening: false, enabled: false, pending: [] }
    return { action, accepted: true }
  } }
  let consoleAuth = createConsoleAuth({ root, now })
  if (unavailable) {
    await consoleAuth.initialize()
    await rm(join(root, 'app', 'console-auth', 'console-auth.json'))
    consoleAuth = createConsoleAuth({ root, now })
    await consoleAuth.initialize()
  } else await consoleAuth.initialize()
  const service = createRouterServer({ router, store, token, observerToken, adminToken, network, consoleAuth, now: serverNow })
  await service.listen(0)
  const origin = `http://127.0.0.1:${service.address().port}`
  t.after(async () => {
    await service.close()
    store.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const call = (path, body = {}, options = {}) => new Promise((resolve, reject) => {
    const headers = { host: `127.0.0.1:${service.address().port}`, 'content-type': 'application/json' }
    if (options.origin !== undefined) headers.origin = options.origin
    if (options.authorization !== undefined) headers.authorization = options.authorization
    else if (options.tokenValue !== null) headers.authorization = `Bearer ${options.tokenValue ?? token}`
    if (options.session !== undefined) headers['x-sesswire-console-session'] = options.session
    if (options.cookie !== undefined) headers.cookie = options.cookie
    Object.assign(headers, options.headers)
    const req = request({ hostname: '127.0.0.1', port: service.address().port, method: 'POST', path, headers }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        ...(options.captureHeaders ? { headers: res.headers } : {}) }))
    })
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
  const get = (path, options = {}) => fetch(origin + path, { redirect: 'error', cache: 'no-store', ...options })
  return { root, service, consoleAuth, store, router, network, operations, origin, call, get }
}

test('browser unlock requires exact same-origin and provides a no-cookie password grant', async t => {
  const { call, origin, consoleAuth } = await fixture(t)
  assert.deepEqual(await call('/v1/console/admin/unlock', { password: '9527' }, { origin: 'http://localhost' }),
    { status: 403, body: { error: 'local-origin-required' } })
  assert.deepEqual(await call('/v1/console/admin/unlock', { password: '9527' }),
    { status: 403, body: { error: 'local-origin-required' } })
  const unlocked = await call('/v1/console/admin/unlock', { password: '9527' }, { origin })
  assert.equal(unlocked.status, 200)
  assert.match(unlocked.body.session, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(unlocked.body.expiresInSeconds, 600)
  assert.equal(consoleAuth.status(unlocked.body.session).locked, false)
})

test('one browser grant covers nickname and network actions but never CLI-only administration', async t => {
  const { call, origin, router, operations } = await fixture(t)
  const session = (await call('/v1/console/admin/unlock', { password: '9527' }, { origin })).body.session
  const observed = router.observe({ product: 'codex', namespace: 'local', nativeId: 'nickname', runtimeId: 'test' })
  const renamed = await call('/v1/admin/session/rename', { address: observed.address, nickname: '本机解锁' }, { origin, session })
  assert.equal(renamed.status, 200)
  assert.equal(renamed.body.nickname, '本机解锁')
  assert.equal(renamed.body.shortcode, observed.shortcode)
  assert.deepEqual(await call('/v1/network/enable', { host: '127.0.0.1', port: 43130 }, { origin, session }),
    { status: 200, body: { action: 'enable', accepted: true } })
  assert.equal((await call('/v1/network/exchange', { ticket: 'not-a-cli-ticket' }, { origin, session })).status, 401)
  const ticket = await call('/v1/admin/network/ticket', {}, { authorization: `Bearer ${adminToken}` })
  assert.equal(ticket.status, 200)
  const networkOnly = await call('/v1/network/exchange', { ticket: ticket.body.ticket }, { origin })
  assert.equal(networkOnly.status, 200)
  assert.deepEqual(await call('/v1/network/enable', { host: '127.0.0.1', port: 43131 }, {
    origin, authorization: `Bearer ${networkOnly.body.session}`
  }), { status: 200, body: { action: 'enable', accepted: true } })
  assert.equal((await call('/v1/admin/session/rename', { address: observed.address, nickname: 'ticket' }, {
    origin, authorization: `Bearer ${networkOnly.body.session}`
  })).status, 401)
  assert.deepEqual(operations.map(item => item.action), ['enable', 'enable'])
  assert.equal((await call('/v1/admin/scope/show', { scope: 'lead' }, { session })).status, 401)
  assert.equal((await call('/v1/admin/nickname/transfer', { nickname: 'x', holder: '@AAAAA', recipient: '@BBBBB' }, { session })).status, 401)
})

test('status polling does not extend the idle lease and user actions do', async t => {
  let time = 0
  const { call, origin, consoleAuth } = await fixture(t, { now: () => time })
  const session = (await call('/v1/console/admin/unlock', { password: '9527' }, { origin })).body.session
  time = 9 * 60_000
  assert.deepEqual(await call('/v1/console/admin/status', {}, { origin, session }), {
    status: 200, body: { locked: false, defaultPasswordInUse: true, expiresInSeconds: 60 }
  })
  assert.deepEqual(await call('/v1/network/status', {}, { origin, session }), {
    status: 200, body: { listening: false, enabled: false, pending: [] }
  })
  time += 60_000
  assert.equal(consoleAuth.status(session).locked, true)
})

test('manual lock clears the grant and password change revokes every management grant and ticket bearer', async t => {
  const { call, get, origin, consoleAuth } = await fixture(t)
  const page = await get('/console/')
  const cookieHeader = page.headers.get('set-cookie')
  assert.ok(cookieHeader)
  const cookie = cookieHeader.split(';', 1)[0]
  const observation = { sessionLimit: 20, messageLimit: 50, messageId: null, beforeMessageId: null }
  assert.equal((await call('/v1/observe', observation, { tokenValue: observerToken })).status, 200)
  const cookieCheck = await call('/v1/observe', observation, { tokenValue: null, headers: { cookie } })
  assert.equal(cookieCheck.status, 200, JSON.stringify({ page: page.status, cookie, cookieCheck }))
  const first = (await call('/v1/console/admin/unlock', { password: '9527' }, { origin })).body.session
  const second = (await call('/v1/console/admin/unlock', { password: '9527' }, { origin })).body.session
  assert.deepEqual(await call('/v1/console/admin/lock', {}, { origin, session: first }), { status: 200, body: { locked: true } })
  assert.equal(consoleAuth.authorize(first), false)
  assert.equal(consoleAuth.authorize(second), true)

  const ticket = await call('/v1/admin/network/ticket', {}, { authorization: `Bearer ${adminToken}` })
  assert.equal(ticket.status, 200)
  const unusedTicket = ticket.body.ticket
  const exchange = await call('/v1/network/exchange', { ticket: ticket.body.ticket }, { origin })
  assert.equal(exchange.status, 200)
  const changed = await call('/v1/console/admin/password/change', {
    currentPassword: '9527', newPassword: 'custom-test-passphrase'
  }, { origin, session: second })
  assert.equal(changed.status, 200)
  assert.equal(consoleAuth.authorize(second), false)
  assert.equal((await call('/v1/network/status', {}, { origin, authorization: `Bearer ${exchange.body.session}` })).status, 401)
  assert.equal((await call('/v1/network/exchange', { ticket: unusedTicket }, { origin })).status, 401)
  assert.equal((await call('/v1/observe', observation, { tokenValue: null, headers: { cookie } })).status, 200)
  assert.equal((await call('/v1/console/admin/unlock', { password: '9527' }, { origin })).status, 401)
  assert.equal((await call('/v1/console/admin/unlock', { password: 'custom-test-passphrase' }, { origin })).status, 200)
})

test('same-browser grants are revoked together while a separate browser remains unlocked', async t => {
  const { call, get, origin, consoleAuth } = await fixture(t)
  const firstPage = await get('/console/')
  const firstCookie = firstPage.headers.get('set-cookie').split(';', 1)[0]
  const secondPage = await get('/console/network', { headers: { cookie: firstCookie } })
  assert.equal(secondPage.headers.get('set-cookie').split(';', 1)[0], firstCookie)
  const otherCookie = (await get('/console/')).headers.get('set-cookie').split(';', 1)[0]
  const first = (await call('/v1/console/admin/unlock', { password: '9527' }, { origin, cookie: firstCookie })).body.session
  const second = (await call('/v1/console/admin/unlock', { password: '9527' }, { origin, cookie: firstCookie })).body.session
  const other = (await call('/v1/console/admin/unlock', { password: '9527' }, { origin, cookie: otherCookie })).body.session
  assert.equal(consoleAuth.authorize(first), true)
  assert.equal(consoleAuth.authorize(second), true)
  assert.equal(consoleAuth.authorize(other), true)
  assert.deepEqual(await call('/v1/console/admin/lock', {}, { origin, session: first }), {
    status: 200, body: { locked: true }
  })
  assert.equal(consoleAuth.authorize(first), false)
  assert.equal(consoleAuth.authorize(second), false)
  assert.equal(consoleAuth.authorize(other), true)
})

test('accepted browser requests renew the same read-only cookie before it expires', async t => {
  let time = 0
  const { call, get } = await fixture(t, { serverNow: () => time })
  const page = await get('/console/')
  const cookie = page.headers.get('set-cookie').split(';', 1)[0]
  const observation = { sessionLimit: 20, messageLimit: 50, messageId: null, beforeMessageId: null }

  time = 29 * 60_000
  const renewed = await call('/v1/observe', observation, {
    tokenValue: null, headers: { cookie }, captureHeaders: true
  })
  assert.equal(renewed.status, 200)
  const renewedCookie = Array.isArray(renewed.headers['set-cookie'])
    ? renewed.headers['set-cookie'][0]
    : renewed.headers['set-cookie']
  assert.equal(renewedCookie.split(';', 1)[0], cookie)
  assert.match(renewedCookie, /Max-Age=1800/)

  time = 31 * 60_000
  const stillValid = await call('/v1/observe', observation, { tokenValue: null, headers: { cookie } })
  assert.equal(stillValid.status, 200)
  const nextPage = await get('/console/network', { headers: { cookie } })
  assert.equal(nextPage.status, 200)
  assert.equal(nextPage.headers.get('set-cookie').split(';', 1)[0], cookie)
})

test('rejected requests do not renew a read-only browser cookie', async t => {
  let time = 0
  const { call, get } = await fixture(t, { serverNow: () => time })
  const page = await get('/console/')
  const cookie = page.headers.get('set-cookie').split(';', 1)[0]

  time = 29 * 60_000
  const rejected = await call('/v1/admin/scope/show', { scope: 'lead' }, {
    cookie, tokenValue: null, captureHeaders: true
  })
  assert.equal(rejected.status, 401)
  assert.equal(rejected.headers['set-cookie'], undefined)

  time = 31 * 60_000
  const expired = await get('/console/network', { headers: { cookie } })
  assert.equal(expired.status, 200)
  assert.notEqual(expired.headers.get('set-cookie').split(';', 1)[0], cookie)
})

test('both console pages use the shared password grant and contain no admin-token entry form', async t => {
  const { get } = await fixture(t)
  for (const path of ['/console/', '/console/network']) {
    const response = await get(path)
    assert.equal(response.status, 200)
    const html = await response.text()
    assert.match(html, /9527/)
    assert.match(html, /console-password-change-form/)
    assert.match(html, /console-admin-password/)
    assert.doesNotMatch(html, /id="nickname-admin-token"|id="admin-token"/)
    assert.match(html, /target="_blank" rel="noopener"/)
  }
  const client = await get('/console/admin-session.js')
  assert.equal(client.status, 200)
  assert.match(await client.text(), /password\/change/)
  for (const path of ['/console/app.js', '/console/network.js']) {
    const script = await get(path)
    assert.match(await script.text(), /createConsoleAdminClient/)
  }
})

test('CLI reset requires admin.token without Origin and cannot be called with browser grant alone', async t => {
  const { call, origin } = await fixture(t)
  const session = (await call('/v1/console/admin/unlock', { password: '9527' }, { origin })).body.session
  await call('/v1/console/admin/password/change', { currentPassword: '9527', newPassword: 'custom-test-passphrase' }, { origin, session })
  assert.equal((await call('/v1/admin/console/password/reset', {}, { origin, session })).status, 403)
  const reset = await call('/v1/admin/console/password/reset', {}, { authorization: `Bearer ${adminToken}` })
  assert.deepEqual(reset, { status: 200, body: { reset: true, defaultPasswordInUse: true } })
  assert.equal((await call('/v1/console/admin/unlock', { password: '9527' }, { origin })).status, 200)
})

test('unavailable auth state keeps read-only status but refuses browser management and supports only admin-token reset', async t => {
  const { call, origin } = await fixture(t, { unavailable: true })
  const status = await call('/v1/console/admin/status', {}, { origin })
  assert.deepEqual(status, { status: 503, body: { error: 'console-auth-unavailable' } })
  assert.equal((await call('/v1/console/admin/unlock', { password: '9527' }, { origin })).status, 503)
  assert.deepEqual(await call('/v1/admin/console/password/reset', {}, { authorization: `Bearer ${adminToken}` }), {
    status: 200, body: { reset: true, defaultPasswordInUse: true }
  })
  assert.equal((await call('/v1/console/admin/unlock', { password: '9527' }, { origin })).status, 200)
})

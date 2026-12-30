import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRouterServer } from '../../src/transport/server.js'
import { Store } from '../../src/core/store.js'
import { Router } from '../../src/core/router.js'
import { createSessionClient } from '../../src/adapters/shared/session-client.js'
import { runNetwork } from '../../src/cli/network.js'
import { localPaths } from '../../src/runtime/config.js'

const token = 'local-test-token-with-enough-entropy-0123456789'
function fixture(t, { adminToken, observerToken, nicknameSuffix } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sesswire-server-'))
  const store = new Store(join(dir, 'router.db'), { nicknameSuffix })
  const router = new Router(store)
  const service = createRouterServer({ router, store, token, adminToken, observerToken })
  t.after(async () => { await service.close(); store.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  return { store, router, service, dir }
}
async function listen(service) { return service.listen(0) }
function call(service, method, path, body, { tokenValue = token, headers = {} } = {}) {
  const address = service.address()
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: address.port, method, path,
      headers: { host: `127.0.0.1:${address.port}`, authorization: `Bearer ${tokenValue}`, 'content-type': 'application/json', ...headers } }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
    })
    req.on('error', reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}
const identity = (product, namespace, nativeId, runtimeId) => ({ product, namespace, nativeId, runtimeId })

test('resume binds only a current member and never creates or rejoins a session', async t => {
  const { service, store, router } = fixture(t)
  await listen(service)
  const who = identity('codex', 'local', 'returning', 'new')
  const resume = (extra = {}, options) => call(service, 'POST', '/v1/session/resume', { ...who, ...extra }, options)
  const current = () => store.getSessionByNative('codex', 'local', 'returning')
  const skipped = { status: 200, body: { session: null } }
  assert.equal((await resume({}, { tokenValue: 'wrong' })).status, 401)
  for (const extra of [{ nativeId: '' }, { runtimeId: null }, { automatic: true }, { displayName: 'App' }]) {
    assert.equal((await resume(extra)).status, 400)
  }
  assert.deepEqual(await resume(), skipped)
  assert.equal(current(), null)
  const old = router.observe({ ...who, runtimeId: 'old', displayName: 'Original' })
  assert.deepEqual(await resume(), skipped)
  assert.deepEqual(current(), old)
  router.join(old.address)
  assert.deepEqual(await resume(), { status: 409, body: { error: 'active-runtime-binding' } })
  assert.equal(current().bindingId, old.bindingId)
  assert.ok(store.setOffline(old.address, old.bindingId, old.generation))
  for (const extra of [{ namespace: 'other' }, { product: 'claude' }, { nativeId: 'different' }]) {
    assert.deepEqual(await resume(extra), skipped)
  }
  const { status, body: { session } } = await resume()
  assert.equal(status, 200)
  assert.deepEqual(session, { ...old, joined: true, runtimeId: 'new', generation: old.generation + 1, bindingId: session.bindingId })
  assert.notEqual(session.bindingId, old.bindingId)
  assert.deepEqual((await resume()).body.session, session)
  router.leave(session.address)
  assert.ok(store.setOffline(session.address, session.bindingId, session.generation))
  const left = current()
  assert.equal(left.left, true)
  assert.deepEqual(await resume(), skipped)
  assert.deepEqual(current(), left)
})

test('automatic joining never overrides an explicit leave, even before joining or during a race', async t => {
  const { service, store } = fixture(t)
  await listen(service)
  const who = identity('copilot', 'local', 'first', 'extension')
  const post = (path, extra = {}) => call(service, 'POST', '/v1/session/' + path, { ...who, ...extra })
  const observe = async () => (await post('observe', { displayName: null, projectPath: null })).body.session
  const fresh = await observe()
  assert.equal(fresh.left, false)
  assert.equal((await post('leave')).body.session.left, true)
  const automatic = { automatic: true }
  const skipped = (await post('join', automatic)).body.session
  assert.equal(skipped.joined, false)
  assert.equal(skipped.left, true)
  assert.equal(store.membershipEpoch(fresh.address), 0)
  for (const value of [false, null, 'true', 1]) assert.equal((await post('join', { automatic: value })).status, 400)
  assert.equal((await post('leave', automatic)).status, 400)
  assert.equal((await post('join', { ...automatic, extra: true })).status, 400)
  assert.equal((await post('join', { ...automatic, runtimeId: 'stale' })).status, 409)
  assert.equal((await observe()).left, true)
  const explicit = (await post('join')).body.session
  assert.equal(explicit.joined, true)
  assert.equal(explicit.left, false)
  for (const result of await Promise.all([post('join', automatic), post('leave'), post('join', automatic)])) {
    assert.equal(result.status, 200)
  }
  const left = await observe()
  assert.equal(left.joined, false)
  assert.equal(left.left, true)
  assert.equal(store.membershipEpoch(fresh.address), 1)
  who.nativeId = 'another'
  await observe()
  assert.equal((await post('join', automatic)).body.session.joined, true)
})

test('nickname endpoints use the live caller, reject extra fields, and only explicit null clears', async t => {
  const { service } = fixture(t)
  await listen(service)
  const a = identity('codex', 'local', 'alice', 'runtime-a')
  const b = identity('claude', 'local', 'bob', 'runtime-b')
  const post = (path, data) => call(service, 'POST', '/v1/session/' + path, data)
  const observe = async who => (await post('observe', { ...who, displayName: 'App', projectPath: null })).body.session
  assert.equal((await post('rename', { ...a, nickname: 'x' })).status, 409)
  const owner = await observe(a)
  const recipient = (await observe(b)).shortcode
  assert.deepEqual(await post('rename', { ...a, nickname: '始皇' }), { status: 200, body: {
    nickname: '始皇', requestedName: '始皇', adjusted: false, shortcode: owner.shortcode
  } })
  for (const extra of [{}, { nickname: '' }, { nickname: 0 }, { nickname: null, holder: recipient }]) {
    assert.equal((await post('rename', { ...a, ...extra })).status, 400)
  }
  assert.equal((await post('rename', { ...a, runtimeId: 'stale', nickname: null })).body.error, 'stale-runtime-binding')
  assert.equal((await observe(a)).nickname, '始皇')
  const transfer = 'nickname/transfer'
  assert.equal((await post(transfer, { ...b, holder: owner.shortcode, recipient })).status, 400)
  assert.equal((await post(transfer, { ...b, recipient: owner.shortcode })).body.error, 'nickname-not-held')
  assert.equal((await post(transfer, { ...a, runtimeId: 'stale', recipient })).body.error, 'stale-runtime-binding')
  assert.equal((await post(transfer, { ...a, recipient })).body.nickname, '始皇')
  assert.equal((await observe(a)).nickname, null)
  assert.equal((await observe(b)).nickname, '始皇')
  // Legacy requests retain their exact shape and can still reach a renamed session by short code.
  await post('join', a)
  await post('join', b)
  const directory = await call(service, 'POST', '/v1/sessions/list', { ...a, shortcode: recipient })
  assert.equal(directory.body.sessions[0].nickname, '始皇')
  for (const target of [recipient, '始皇']) {
    const sent = await call(service, 'POST', '/v1/message/send', { ...a, requestId: randomUUID(), target, body: 'hello' })
    assert.equal(sent.status, 202)
    assert.equal(sent.body.resolution.kind, target === recipient ? 'shortcode' : 'nickname')
  }
  assert.equal((await post('rename', { ...b, nickname: null })).body.nickname, null)
  assert.equal((await observe(b)).nickname, null)
})

test('only admin.token can transfer by expected holder and replace an existing name', async t => {
  const { store, router } = fixture(t)
  const adminToken = 'admin-test-only-'.repeat(3), observerToken = 'observer-test-only-'.repeat(3)
  const service = createRouterServer({ router, store, token, adminToken, observerToken })
  await listen(service)
  t.after(() => service.close())
  const a = router.observe(identity('codex', 'main', 'a', 'a'))
  const b = router.observe(identity('copilot', 'main', 'b', 'b'))
  store.renameSession(a, '始皇')
  store.renameSession(b, '秦王')
  const body = { nickname: '始皇', holder: a.shortcode, recipient: b.shortcode }
  const transfer = (tokenValue, data = body) => call(service, 'POST', '/v1/admin/nickname/transfer', data, { tokenValue })
  for (const credential of [token, observerToken]) assert.equal((await transfer(credential)).status, 401)
  assert.equal((await transfer(adminToken, { ...body, force: true })).status, 400)
  assert.equal((await transfer(adminToken, { nickname: '始皇', recipient: b.shortcode })).status, 400)
  assert.deepEqual(await transfer(adminToken), { status: 200, body: { ...body, releasedNickname: '秦王' } })
  assert.equal((await transfer(adminToken)).body.error, 'nickname-holder-changed')
})

test('admin session rename is local-only, works for offline sessions, and clears explicitly', async t => {
  const adminToken = 'admin-session-rename-'.repeat(3), observerToken = 'observer-session-rename-'.repeat(3)
  const { service: managed, store, router } = fixture(t, { adminToken, observerToken })
  await listen(managed)
  const observed = router.observe(identity('codex', 'admin-rename', 'alice', 'runtime-a'))
  store.setOffline(observed.address, observed.bindingId, observed.generation)
  const rename = (tokenValue, body) => call(managed, 'POST', '/v1/admin/session/rename', body, { tokenValue })
  const sameOrigin = `http://127.0.0.1:${managed.address().port}`
  assert.equal((await call(managed, 'POST', '/v1/admin/session/rename', { address: observed.address, nickname: '同源改名' }, {
    tokenValue: adminToken, headers: { origin: sameOrigin }
  })).status, 200)
  assert.equal((await call(managed, 'POST', '/v1/admin/session/rename', { address: observed.address, nickname: '普通令牌' }, {
    tokenValue: token, headers: { origin: sameOrigin }
  })).status, 401)
  assert.equal((await call(managed, 'POST', '/v1/admin/nickname/transfer', {}, {
    tokenValue: adminToken, headers: { origin: sameOrigin }
  })).status, 403)
  assert.equal((await call(managed, 'POST', '/v1/admin/session/rename', { address: observed.address, nickname: '异源改名' }, {
    tokenValue: adminToken, headers: { origin: 'https://example.invalid' }
  })).status, 403)
  for (const credential of [token, observerToken]) assert.equal((await rename(credential, { address: observed.address, nickname: '桌面A' })).status, 401)
  assert.equal((await rename(adminToken, { address: observed.address, nickname: '桌面A', extra: true })).status, 400)
  assert.deepEqual((await rename(adminToken, { address: observed.address, nickname: '桌面A' })).body, {
    requestedName: '桌面A', nickname: '桌面A', shortcode: observed.shortcode, adjusted: false
  })
  assert.equal(store.getSessionByAddress(observed.address).nickname, '桌面A')
  assert.equal((await rename(adminToken, { address: observed.address, nickname: null })).body.nickname, null)
  assert.equal(store.getSessionByAddress(observed.address).nickname, null)
  assert.equal((await rename(adminToken, { address: randomUUID(), nickname: 'missing' })).body.error, 'session-not-found')
})

test('admin rename enforces normalized Unicode limits and preserves the previous nickname on errors', async t => {
  const adminToken = 'admin-session-rename-'.repeat(3)
  const { service, store, router } = fixture(t, { adminToken })
  await listen(service)
  const { address } = router.observe(identity('codex', 'admin-rename', 'a', 'a'))
  const rename = nickname => call(service, 'POST', '/v1/admin/session/rename', { address, nickname }, { tokenValue: adminToken })
  const limit = '𠮷'.repeat(64)
  assert.equal((await rename(limit)).body.nickname, limit)
  for (const invalid of ['', 'a b', '@ABCDE', limit + '字', 'ﬃ'.repeat(22)]) {
    assert.deepEqual(await rename(invalid), { status: 400, body: { error: 'invalid-name' } })
  }
  for (const malformed of [1, 'a\u0000b', '\ud800', 'a'.repeat(257)]) {
    assert.deepEqual(await rename(malformed), { status: 400, body: { error: 'invalid-session-nickname' } })
  }
  assert.equal(store.getSessionByAddress(address).nickname, limit)
})

test('admin rename returns the assigned suffix and audits only actual changes', async t => {
  const adminToken = 'admin-session-rename-'.repeat(3)
  const { service, store, router, dir } = fixture(t, { adminToken, nicknameSuffix: () => 1234 })
  await listen(service)
  const first = router.observe(identity('codex', 'admin-rename', 'a', 'a'))
  const second = router.observe(identity('claude', 'admin-rename', 'b', 'b'))
  const rename = (address, nickname) => call(service, 'POST', '/v1/admin/session/rename', { address, nickname }, { tokenValue: adminToken })
  assert.equal((await rename(first.address, '桌面Ａ')).body.nickname, '桌面Ａ')
  const assigned = await rename(second.address, '桌面a')
  assert.equal(assigned.status, 200)
  assert.match(assigned.body.nickname, /^桌面a[1-9][0-9]{3}$/)
  assert.equal(assigned.body.adjusted, true)
  assert.equal(assigned.body.shortcode, second.shortcode)
  assert.equal(assigned.body.requestedName, '桌面a')
  assert.deepEqual(await rename(second.address, '桌面a'), assigned)
  assert.equal(store.getSessionByAddress(second.address).nickname, assigned.body.nickname)
  assert.equal((await rename(second.address, null)).body.nickname, null)
  assert.equal((await rename(second.address, null)).body.nickname, null)
  assert.equal(store.getSessionByAddress(first.address).nickname, '桌面Ａ')
  const db = new DatabaseSync(join(dir, 'router.db'), { readOnly: true })
  try {
    const rows = db.prepare('SELECT action, name, actor FROM nickname_audit ORDER BY id').all()
    assert.deepEqual(rows.map(row => Object.values(row)), [
      ['rename', '桌面a', 'local-admin'],
      ['rename', assigned.body.nickname, 'local-admin'],
      ['clear', assigned.body.nickname, 'local-admin']
    ])
  } finally { db.close() }
})

test('loopback API handles 48 concurrent health requests without resetting connections', async t => {
  const { service } = fixture(t)
  await listen(service)
  const responses = await Promise.all(Array.from({ length: 48 }, () => call(service, 'POST', '/v1/health', {})))
  for (const response of responses) assert.deepEqual(response, { status: 200, body: { ready: true } })
})

test('authenticated loopback API joins, durably accepts exact shortcode sends, and authorizes replies', async t => {
  const { service } = fixture(t)
  await listen(service)
  const a = identity('codex', 'codex-profile', 'thread-a', 'codex-process-1')
  const b = identity('claude', 'claude-profile', 'session-b', 'claude-process-1')
  const observedA = await call(service, 'POST', '/v1/session/observe', { ...a, displayName: null, projectPath: null })
  const observedB = await call(service, 'POST', '/v1/session/observe', { ...b, displayName: null, projectPath: null })
  assert.equal(observedA.status, 200)
  assert.equal(observedB.status, 200)
  await call(service, 'POST', '/v1/session/join', a)
  await call(service, 'POST', '/v1/session/join', b)
  const directory = await call(service, 'POST', '/v1/sessions/list', { ...a, shortcode: null })
  assert.equal(directory.status, 200)
  assert.equal(directory.body.sessions.length, 2)
  assert.deepEqual(Object.keys(directory.body.sessions[0]).sort(), ['address', 'displayName', 'nickname', 'online', 'product', 'projectPath', 'shortcode'])
  const exactDirectory = await call(service, 'POST', '/v1/sessions/list', { ...a, shortcode: observedB.body.session.shortcode })
  assert.deepEqual(exactDirectory.body.sessions.map(session => session.address), [observedB.body.session.address])
  const messageId = randomUUID()
  const sent = await call(service, 'POST', '/v1/message/send', { ...a, requestId: messageId, target: observedB.body.session.shortcode, body: 'hello' })
  assert.equal(sent.status, 202)
  assert.equal(sent.body.accepted, true)
  assert.equal(sent.body.delivery.state, 'pending')
  const replay = await call(service, 'POST', '/v1/message/send', { ...a, requestId: messageId, target: observedB.body.session.shortcode, body: 'hello' })
  assert.equal(replay.status, 202)
  assert.equal(replay.body.messageId, messageId)
  const conflict = await call(service, 'POST', '/v1/message/send', { ...a, requestId: messageId, target: observedB.body.session.shortcode, body: 'different' })
  assert.equal(conflict.status, 409)
  const replyId = randomUUID()
  const reply = await call(service, 'POST', '/v1/message/reply', { ...b, requestId: replyId, replyTo: messageId, body: 'answer' })
  assert.equal(reply.status, 202)
  assert.equal(reply.body.delivery.recipientAddress, observedA.body.session.address)
  const status = await call(service, 'POST', '/v1/message/status', { ...a, messageId })
  assert.equal(status.status, 200)
  assert.equal(status.body.deliveries[0].recipientAddress, observedB.body.session.address)
})

test('send and reply distinguish UTF-8 overflow from malformed text before acceptance', async t => {
  const { service, store, router } = fixture(t)
  await listen(service)
  const a = identity('codex', 'size', 'a', 'a')
  const b = identity('copilot', 'size', 'b', 'b')
  const sender = router.observe(a)
  const recipient = router.observe(b)
  router.join(sender.address)
  router.join(recipient.address)
  const exact = '中'.repeat(5461) + 'a'
  const send = body => call(service, 'POST', '/v1/message/send', { ...a, requestId: randomUUID(), target: recipient.shortcode, body })
  const first = await send(exact)
  assert.equal(first.status, 202)
  const reply = body => call(service, 'POST', '/v1/message/reply', { ...b, requestId: randomUUID(), replyTo: first.body.messageId, body })
  assert.equal((await reply(exact)).status, 202)
  for (const post of [send, reply]) {
    assert.deepEqual(await post(exact + 'b'), { status: 413, body: { error: 'message-too-large' } })
    for (const suffix of ['\0', '\ud800']) {
      assert.deepEqual(await post(exact + suffix), { status: 400, body: { error: 'invalid-message' } })
    }
    assert.deepEqual(await post('x'.repeat(128 * 1024)), { status: 413, body: { error: 'request-too-large' } })
  }
  assert.equal(store.observe({ sessionLimit: 1, messageLimit: 1, messageId: null }).counts.messages, 2)
})

test('a fully escaped maximum body survives send and claim without blocking the next message', async t => {
  const { service, router } = fixture(t)
  const { port } = await listen(service)
  const prompts = []
  const nativeIds = []
  const client = createSessionClient({ product: 'copilot', pollIntervalMs: 10,
    env: { SESSWIRE_URL: 'http://127.0.0.1:' + port, SESSWIRE_TOKEN: token, SESSWIRE_NAMESPACE: 'test' },
    enqueue: async (_, prompt, signal, messageId) => {
      assert.ok(signal instanceof AbortSignal)
      nativeIds.push(messageId)
      prompts.push(prompt)
      return { outcome: 'accepted', evidence: 'test' }
    } })
  try {
    const { shortcode } = await client.callTool('receiver', 'sesswire_join')
    const sender = router.observe(identity('codex', 'test', 'sender', 'runtime'))
    router.join(sender.address)
    const bodies = ['\u0001'.repeat(16_384), 'next']
    const ids = []
    for (const body of bodies) {
      const sent = await call(service, 'POST', '/v1/message/send', {
        ...identity('codex', 'test', 'sender', 'runtime'), requestId: randomUUID(), target: shortcode, body
      })
      assert.equal(sent.status, 202)
      ids.push(sent.body.messageId)
    }
    const deadline = Date.now() + 5000
    while (prompts.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(prompts.length, 2)
    assert.deepEqual(nativeIds, ids)
    for (const [i, id] of ids.entries()) {
      assert.equal(prompts[i], '[Sesswire message ' + id + ' from ' + sender.shortcode + ']\n' + bodies[i] +
        '\n\nTo reply, call sesswire_reply with message_id "' + id + '".')
    }
  } finally { await client.close() }
})

test('the adapter can read a 500-session directory and a complete 256-member group receipt', async t => {
  const { service, store, router } = fixture(t)
  const { port } = await listen(service)
  const metadata = { displayName: '\u0001'.repeat(256), projectPath: '\u0002'.repeat(1024) }
  const client = createSessionClient({ product: 'codex', pollIntervalMs: 60000, ...metadata,
    env: { SESSWIRE_URL: 'http://127.0.0.1:' + port, SESSWIRE_TOKEN: token, SESSWIRE_NAMESPACE: 'test' } })
  try {
    // Seed peers before joining. Synchronous SQLite writes can otherwise
    // block the event loop past the first heartbeat's HTTP deadline.
    const codes = []
    for (let i = 1; i < 500; i++) {
      const peer = router.observe({ ...identity('copilot', 'test', 'peer-' + i, 'runtime-' + i), ...metadata })
      router.join(peer.address)
      codes.push(peer.shortcode)
      // Synchronous setup must not starve the client's own request deadline.
      if (i % 20 === 0) await new Promise(resolve => setImmediate(resolve))
    }
    const sender = await client.callTool('sender', 'sesswire_join')
    codes.unshift(sender.shortcode)
    const directory = await client.callTool('sender', 'sesswire_directory')
    assert.equal(directory.sessions.length, 500)
    assert.ok(directory.sessions.every(s => s.displayName === metadata.displayName && s.projectPath === metadata.projectPath))
    const members = codes.slice(0, 256)
    assert.throws(() => store.setScope({ scope: 'team', members: codes.slice(0, 257), defaults: [], expectedVersion: 0 }),
      { code: 'invalid-members' })
    store.setScope({ scope: 'team', members, defaults: [], expectedVersion: 0 })
    assert.throws(() => store.setName({ scope: 'team', name: 'everyone', targets: codes.slice(0, 257), mode: 'group', expectedVersion: 0 }),
      { code: 'invalid-members' })
    store.setName({ scope: 'team', name: 'everyone', targets: members, mode: 'group', expectedVersion: 0 })
    const receipt = await client.callTool('sender', 'sesswire_send', { target: 'team/everyone', body: 'one' })
    assert.equal(receipt.queuedCount, members.length)
    assert.equal(receipt.deliveries.length, members.length)
    const addresses = directory.sessions.filter(s => members.includes(s.shortcode)).map(s => s.address)
    assert.deepEqual(receipt.deliveries.map(d => d.recipientAddress).sort(), addresses.sort())
    assert.equal(store.observe({ sessionLimit: 1, messageLimit: 1, messageId: null }).counts.messages, 1)
  } finally { await client.close() }
})

test('a slow first network activation outlives the idle limit for both the router and the CLI', async t => {
  const { router, store, dir } = fixture(t)
  const adminToken = 'a'.repeat(64)
  const view = { nodeId: randomUUID(), interfaces: [], pending: [], peers: [] }
  const service = createRouterServer({ router, store, token, adminToken, network: {
    execute: async () => { await new Promise(resolve => setTimeout(resolve, 6000)); return view }
  } })
  t.after(() => service.close())
  const { port } = await listen(service)
  const env = { LOCALAPPDATA: dir, SESSWIRE_URL: 'http://127.0.0.1:' + port }
  const { adminTokenPath } = localPaths(env)
  mkdirSync(dirname(adminTokenPath), { recursive: true })
  writeFileSync(adminTokenPath, adminToken)
  let output = ''
  await runNetwork(['enable', '127.0.0.1', '--json'], { env, stdout: { write: text => { output += text } } })
  assert.deepEqual(JSON.parse(output), view)
})

test('unauthorized or malformed requests do not observe sessions or mutate data', async t => {
  const { service, store } = fixture(t)
  await listen(service)
  const root = await fetch(`http://127.0.0.1:${service.address().port}/`, { redirect: 'manual' })
  assert.equal(root.status, 401, 'no console redirect when observation is disabled')
  assert.equal(root.headers.get('location'), null)
  assert.deepEqual(await root.json(), { error: 'unauthorized' })
  const a = identity('codex', 'space', 'thread-a', 'runtime-a')
  assert.equal((await call(service, 'POST', '/v1/session/observe', a, { tokenValue: 'wrong' })).status, 401)
  assert.equal((await call(service, 'POST', '/v1/session/observe', { ...a, extra: 'no' })).status, 400)
  assert.equal((await call(service, 'POST', '/v1/session/observe', a, { headers: { origin: 'https://example.invalid' } })).status, 403)
  assert.equal((await call(service, 'POST', '/v1/session/observe', a, { headers: { 'content-type': 'text/plain' } })).status, 415)
  assert.equal(store.getSessionByNative('codex', 'space', 'thread-a'), null)
})

test('poll persists one attempt before handoff and does not repeat after uncertain result or stale generation', async t => {
  const { service, store } = fixture(t)
  await listen(service)
  const a = identity('codex', 'space', 'thread-a', 'runtime-a')
  const b = identity('claude', 'space', 'session-b', 'runtime-b1')
  const aObserved = (await call(service, 'POST', '/v1/session/observe', { ...a, displayName: null, projectPath: null })).body.session
  const bObserved = (await call(service, 'POST', '/v1/session/observe', { ...b, displayName: null, projectPath: null })).body.session
  await call(service, 'POST', '/v1/session/join', a)
  await call(service, 'POST', '/v1/session/join', b)
  const messageId = randomUUID()
  await call(service, 'POST', '/v1/message/send', { ...a, requestId: messageId, target: bObserved.shortcode, body: 'one delivery' })
  const poll = await call(service, 'POST', '/v1/adapter/poll', b)
  assert.equal(poll.status, 200)
  assert.equal(poll.body.message.id, messageId)
  assert.ok(poll.body.attempt.id)
  assert.equal(poll.body.message.senderShortcode, aObserved.shortcode)
  const repeated = await call(service, 'POST', '/v1/adapter/poll', b)
  assert.deepEqual(repeated.body, { message: null })
  const b2 = identity('claude', 'space', 'session-b', 'runtime-b2')
  const blocked = await call(service, 'POST', '/v1/session/observe', { ...b2, displayName: null, projectPath: null })
  assert.equal(blocked.status, 409)
  const offline = await call(service, 'POST', '/v1/session/offline', { ...b, bindingId: bObserved.bindingId, generation: bObserved.generation })
  assert.equal(offline.status, 200)
  const b2Observed = (await call(service, 'POST', '/v1/session/observe', { ...b2, displayName: null, projectPath: null })).body.session
  assert.equal(b2Observed.generation, bObserved.generation + 1)
  const wrongGeneration = await call(service, 'POST', '/v1/adapter/result', { ...b2, attemptId: poll.body.attempt.id,
    bindingId: b2Observed.bindingId, generation: b2Observed.generation, outcome: 'accepted', evidence: 'wrong-current-generation' })
  assert.equal(wrongGeneration.status, 409)
  const lateResult = await call(service, 'POST', '/v1/adapter/result', { ...b, attemptId: poll.body.attempt.id,
    bindingId: poll.body.attempt.bindingId, generation: poll.body.attempt.generation, outcome: 'unknown', evidence: 'late-result-for-exact-attempt' })
  assert.equal(lateResult.status, 200)
  assert.equal(lateResult.body.recorded, true)
  const noRepeat = await call(service, 'POST', '/v1/adapter/poll', b2)
  assert.deepEqual(noRepeat.body, { message: null })
  const status = await call(service, 'POST', '/v1/message/status', { ...a, messageId })
  assert.equal(status.body.deliveries[0].state, 'unknown')
})

test('wrong host, path, method, oversized body, and invalid identity are rejected', async t => {
  const { service } = fixture(t)
  await listen(service)
  const address = service.address()
  const sendRaw = (path, method, headers, raw) => new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: address.port, path, method, headers }, res => {
      res.resume(); res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.end(raw)
  })
  const base = { host: `127.0.0.1:${address.port}`, authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  assert.equal(await sendRaw('/v1/session/observe', 'POST', { ...base, host: 'localhost' }, '{}'), 403)
  assert.equal(await sendRaw('/nope', 'POST', base, '{}'), 404)
  assert.equal(await sendRaw('/v1/session/observe', 'GET', base, ''), 404)
  assert.equal(await sendRaw('/v1/session/observe', 'POST', base, 'x'.repeat(25_000)), 413)
  assert.equal((await call(service, 'POST', '/v1/session/observe', identity('other', 'space', 'x', 'r'))).status, 400)
})

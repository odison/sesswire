import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createQoderSdkSession } from '../../src/adapters/qoder/sdk.js'
import { createPairingInvite, parsePairingInvite } from '../../src/console/pairing-invite.js'
import { NetworkService } from '../../src/network/service.js'
import { startSesswire } from '../../src/runtime/main.js'
import { networkAccess } from '../../src/transport/network-access.js'
import { available, fixture, host, joinSession, pair, qoderHarness, waitFor } from '../fixtures/network.js'

test('two routers require mutual approval, survive restart and move only with the pinned identity', async t => {
  const a = await fixture(t), b = await fixture(t)
  const initial = await a.run('status')
  assert.equal(initial.enabled, false)
  assert.equal(initial.fingerprint, null)
  assert.equal(existsSync(join(a.root, 'network.sqlite')), false)
  assert.equal(existsSync(join(a.root, 'network.identity')), false)
  for (const addr of ['0.0.0.0', '::', 'localhost', '192.0.2.1']) {
    assert.equal((await a.run('enable', { host: addr, port: 43130 }, 400)).error, 'invalid-endpoint')
  }
  const aEnabled = await a.run('enable', await available())
  const original = await available()
  const bEnabled = await b.run('enable', original)
  assert.equal((await a.run('pair', original, 409)).error, 'invite-closed')
  const oldRequestId = await pair(a, b)
  await a.restart()
  await b.restart()
  const reopened = await a.run('status')
  assert.equal(reopened.fingerprint, aEnabled.fingerprint)
  assert.equal(reopened.listening, true)
  assert.equal(reopened.peers[0].lastSeenAt, null)
  const probe = { nodeId: b.app.nodeId }
  assert.ok((await a.run('probe', probe)).peers[0].lastSeenAt)
  await b.run('disable')
  const c = await fixture(t)
  await c.run('enable', original)
  assert.equal((await a.run('probe', probe, 409)).error, 'peer-identity-mismatch')
  const moved = await available()
  assert.equal((await b.run('enable', moved)).fingerprint, bEnabled.fingerprint)
  assert.equal((await a.run('probe', { ...probe, ...moved })).peers[0].port, moved.port)
  assert.equal((await a.run('probe', { ...probe, ...original }, 409)).error, 'peer-identity-mismatch')
  assert.equal((await a.run('status')).peers[0].port, moved.port)
  await b.run('revoke', { nodeId: a.app.nodeId })
  assert.equal((await a.run('probe', probe, 409)).error, 'peer-not-trusted')
  await a.run('revoke', probe)
  assert.notEqual(await pair(a, b), oldRequestId)
  await a.run('disable')
  await a.restart()
  const disabled = await a.run('status')
  assert.ok(!disabled.listening && !disabled.enabled)
  assert.equal(disabled.peers.length, 1)
})

test('pairing invite pins the expected TLS peer before creating a request', async t => {
  const a = await fixture(t), b = await fixture(t)
  await a.run('enable', await available())
  const endpoint = await b.run('enable', await available())
  await b.run('invite')

  const mismatch = await a.run('pair', {
    host: endpoint.host, port: endpoint.port,
    expectedNodeId: randomUUID(), expectedFingerprint: endpoint.fingerprint
  }, 409)
  assert.equal(mismatch.error, 'peer-identity-mismatch')
  assert.deepEqual((await a.run('status')).pending, [])
  assert.deepEqual((await b.run('status')).pending, [])

  const sent = await a.run('pair', {
    host: endpoint.host, port: endpoint.port,
    expectedNodeId: b.app.nodeId, expectedFingerprint: endpoint.fingerprint
  })
  assert.equal(sent.pending[0].nodeId, b.app.nodeId)
  assert.equal(sent.pending[0].fingerprint, endpoint.fingerprint)
  assert.equal((await b.run('status')).pending[0].nodeId, a.app.nodeId)
})

test('a web invite accepts one pinned request and still requires two separate approvals', async t => {
  async function manager(node) {
    const origin = node.app.endpoint
    const ticket = await node.post('admin/network/ticket')
    const { session } = await node.post('network/exchange', ticket, null, { origin })
    return (action, body = {}, status = 200) => node.post('network/' + action, body, session, { origin }, status)
  }
  const a = await fixture(t), b = await fixture(t)
  const send = await manager(a), receive = await manager(b)
  const sender = await send('enable', await available())
  await receive('enable', await available())
  await joinSession(b)
  const { host, port, nodeId, fingerprint, inviteUntil } = await receive('invite')
  const text = createPairingInvite({ host, port, nodeId, fingerprint, expiresAt: inviteUntil })
  const invite = parsePairingInvite(text)
  const request = { host: invite.host, port: invite.port, expectedNodeId: invite.nodeId, expectedFingerprint: invite.fingerprint }
  for (const fields of [{ expectedNodeId: nodeId }, { expectedFingerprint: fingerprint },
    { expectedNodeId: nodeId, expectedFingerprint: null }, { expectedNodeId: 'invalid', expectedFingerprint: fingerprint }]) {
    assert.equal((await send('pair', { host, port, ...fields }, 400)).error, 'invalid-fields')
  }
  const changed = await send('pair', { ...request, expectedFingerprint: sender.fingerprint }, 409)
  assert.equal(changed.error, 'peer-identity-mismatch')
  for (const endpoint of [send, receive]) {
    const state = await endpoint('status')
    assert.deepEqual(state.pending, [])
    assert.deepEqual(state.peers, [])
  }
  const { pending: [{ requestId }] } = await send('pair', request)
  assert.equal((await receive('status')).inviteUntil, null)
  assert.equal((await send('pair', request, 409)).error, 'invite-closed')
  assert.deepEqual((await receive('confirm', { requestId, alias: 'desk' })).peers, [])
  assert.deepEqual((await send('status')).peers, [])
  assert.equal((await send('confirm', { requestId, alias: 'lab' })).peers[0].nodeId, nodeId)
  assert.equal((await receive('status')).peers[0].nodeId, sender.nodeId)
  assert.deepEqual((await send('sync')).remoteSessions, [])
})

test('the network page shows current local nicknames independently of public card names', async t => {
  const node = await fixture(t)
  const { identity, session } = await joinSession(node)
  const origin = node.app.endpoint
  const ticket = await node.post('admin/network/ticket')
  const grant = await node.post('network/exchange', ticket, null, { origin })
  const local = async () => (await node.post('network/status', {}, grant.session, { origin })).localSessions[0]
  const rename = nickname => node.post('session/rename', { ...identity, nickname }, node.adapter)

  await rename('测试互通')
  const privateCard = await local()
  assert.equal(privateCard.shortcode, session.shortcode)
  assert.equal(privateCard.nickname, '测试互通')
  assert.equal(privateCard.shared, false)
  assert.equal(privateCard.name, null)
  for (const field of ['projectPath', 'displayName', 'nativeId', 'runtimeId', 'bindingId', 'epoch']) {
    assert.equal(Object.hasOwn(privateCard, field), false)
  }

  await node.run('share', { address: session.address, shared: true, name: 'reviewer' })
  for (const nickname of ['改名后', null]) {
    await rename(nickname)
    const card = await local()
    assert.equal(card.nickname, nickname)
    assert.equal(card.name, 'reviewer')
    assert.equal(card.shared, true)
  }
})

test('paired routers exchange only explicitly shared session cards and converge after unshare', async t => {
  const a = await fixture(t), b = await fixture(t)
  await a.run('enable', await available())
  await b.run('enable', await available())
  await pair(a, b)

  const local = await joinSession(a, { product: 'claude', nativeId: 'directory-source' })
  const renamed = await a.post('session/rename', { ...local.identity, nickname: '仅本机可见' }, a.adapter)
  assert.equal(renamed.nickname, '仅本机可见')
  const caller = await joinSession(b, { product: 'codex', nativeId: 'directory-caller' })

  const before = await b.run('status')
  assert.deepEqual(before.remoteSessions, [])

  const shared = await a.run('share', { address: local.session.address, shared: true, name: 'reviewer' })
  const sharedCard = shared.localSessions.find(item => item.address === local.session.address)
  assert.equal(sharedCard.shared, true)
  assert.equal(sharedCard.nickname, renamed.nickname)

  const synced = await b.run('sync')
  const remote = synced.remoteSessions.find(item => item.homeNodeId === a.app.nodeId)
  assert.ok(remote, 'B should see A\'s shared session after an explicit sync')
  assert.equal(remote.product, 'claude')
  assert.equal(remote.name, 'reviewer')
  assert.equal(remote.remote, true)
  assert.equal(remote.sendable, true)
  assert.equal(remote.reachable, true)
  assert.equal(remote.online, true)
  for (const privateField of ['nativeId', 'runtimeId', 'bindingId', 'projectPath', 'grantId', 'peerGrantId']) assert.equal(Object.hasOwn(remote, privateField), false)

  const directory = await b.post('sessions/list', { ...caller.identity, shortcode: null }, b.adapter)
  const listed = directory.sessions.find(item => item.homeNodeId === a.app.nodeId)
  for (const card of [remote, listed]) {
    assert.equal(Object.hasOwn(card, 'nickname'), false)
    assert.ok(!JSON.stringify(card).includes(renamed.nickname))
  }
  assert.ok(listed, 'the adapter directory should expose the remote card')
  assert.equal(listed.target, remote.target)
  assert.equal(Object.hasOwn(listed, 'grantId'), false)
  assert.equal(listed.sendable, true)
  for (const privateField of ['nativeId', 'runtimeId', 'bindingId', 'projectPath']) assert.equal(Object.hasOwn(listed, privateField), false)

  const unshared = await a.run('share', { address: local.session.address, shared: false, name: null })
  assert.equal(unshared.localSessions.find(item => item.address === local.session.address).shared, false)
  const after = await b.run('sync')
  assert.equal(after.remoteSessions.some(item => item.homeNodeId === a.app.nodeId), false)
})

test('the default observer response includes only already shared neighbor sessions', async t => {
  const a = await fixture(t), b = await fixture(t)
  await a.run('enable', await available())
  await b.run('enable', await available())
  await pair(a, b)
  const local = await joinSession(a)
  const remote = await joinSession(b, { product: 'opencode' })
  await joinSession(b, { product: 'claude' })
  await b.post('session/rename', { ...remote.identity, nickname: '本机专用' }, b.adapter)
  await b.run('share', { address: remote.session.address, shared: true, name: 'reviewer' })
  await a.run('sync')

  const observed = await a.post('observe', { sessionLimit: 100, messageLimit: 50, messageId: null }, a.observer)
  assert.deepEqual(observed.sessions.map(item => item.address), [local.session.address])
  assert.equal(observed.remoteSessions.length, 1)
  assert.equal(observed.remoteSessions[0].qualifiedTarget, `lab:${remote.session.shortcode}`)
  assert.equal(observed.remoteSessions[0].product, 'opencode')
  assert.equal(observed.remoteSessions[0].name, 'reviewer')
  assert.equal(observed.remoteSessions[0].online, true)
  assert.equal(observed.remoteSessions[0].reachable, true)
  for (const field of ['projectPath', 'nativeId', 'runtimeId', 'bindingId', 'nickname', 'grantId', 'peerGrantId']) {
    assert.equal(Object.hasOwn(observed.remoteSessions[0], field), false)
  }
  assert.ok(!JSON.stringify(observed.remoteSessions).includes('本机专用'))
  await b.run('share', { address: remote.session.address, shared: false, name: null })
  await a.run('sync')
  const cookie = (await fetch(a.app.endpoint + '/console/')).headers.get('set-cookie')
  const refreshed = await a.post('observe', { sessionLimit: 1, messageLimit: 1, messageId: null }, null, { origin: a.app.endpoint, cookie })
  assert.deepEqual(refreshed.remoteSessions, [])
})

test('paired routers deliver a remote message and its reply through native queues', async t => {
  const a = await fixture(t), b = await fixture(t)
  await a.run('enable', await available())
  await b.run('enable', await available())
  await pair(a, b)
  const sender = await joinSession(a, { product: 'codex', nativeId: 'remote-sender' })
  const recipient = await joinSession(b, { product: 'claude', nativeId: 'remote-recipient' })
  await b.run('share', { address: recipient.session.address, shared: true, name: 'reviewer' })
  const directory = await a.run('sync')
  const card = directory.remoteSessions.find(item => item.address === recipient.session.address)
  assert.ok(card && card.sendable && card.reachable)
  await roundTrip(a, b, sender.identity, recipient.identity, card.shortcode)
})

test('paired routers automatically reconnect and exchange messages when the original windows reopen', async t => {
  const a = await fixture(t), b = await fixture(t)
  await a.run('enable', await available())
  await b.run('enable', await available())
  await pair(a, b)
  const sender = await joinSession(a)
  const recipient = await joinSession(b, { product: 'claude' })
  const { address, shortcode } = recipient.session
  await b.run('share', { address, shared: true, name: 'reviewer' })
  for (const [node, { identity, session }] of [[a, sender], [b, recipient]]) {
    const { bindingId, generation } = session
    await node.post('session/offline', { ...identity, bindingId, generation }, node.adapter)
  }
  await Promise.all([a.restart(), b.restart()])
  for (const node of [a, b]) assert.equal((await node.run('status')).listening, true)

  // Read status only. A manual sync or probe would mask a broken automatic exchange.
  const target = 'lab:' + shortcode
  const waitForCard = online => waitFor(async () => {
    await new Promise(resolve => setTimeout(resolve, 100))
    const card = (await a.run('status')).remoteSessions.find(item => item.address === address)
    return card?.reachable && card.qualifiedTarget === target && card.name === 'reviewer' &&
      card.online === online && card.sendable === online
  }, 'shared card did not automatically reflect online=' + online, 15_000)
  await waitForCard(false)
  async function reopen(node, original) {
    const identity = { ...original.identity, runtimeId: randomUUID() }
    const { session } = await node.post('session/observe', { ...identity, displayName: null, projectPath: null }, node.adapter)
    assert.equal(session.address, original.session.address)
    assert.equal(session.shortcode, original.session.shortcode)
    assert.equal(session.joined, true)
    return identity
  }
  const from = await reopen(a, sender), to = await reopen(b, recipient)
  await waitForCard(true)
  await roundTrip(a, b, from, to, target)
})

async function roundTrip(a, b, sender, recipient, target) {
  const messageId = randomUUID()
  const sent = await a.post('message/send', { ...sender, requestId: messageId, target, body: 'PING remote round trip' }, a.adapter, {}, 202)
  assert.equal(sent.queuedCount, 1)
  let incoming
  await waitFor(async () => {
    incoming = await b.post('adapter/poll', recipient, b.adapter)
    return incoming.message
  }, 'PING did not reach the shared session')
  assert.equal(incoming.message.body, 'PING remote round trip')
  assert.notEqual(incoming.message.id, messageId)
  const reply = await b.post('message/reply', { ...recipient, requestId: randomUUID(), replyTo: incoming.message.id, body: 'PONG remote round trip' }, b.adapter, {}, 202)
  assert.equal(reply.queuedCount, 1)
  let returned
  await waitFor(async () => {
    returned = await a.post('adapter/poll', sender, a.adapter)
    return returned.message
  }, 'PONG did not return to the original session')
  assert.equal(returned.message.body, 'PONG remote round trip')
  assert.equal(returned.message.replyTo, messageId)
}

function inCommitOrder(node) {
  const db = new DatabaseSync(node.app.databasePath, { readOnly: true })
  try {
    return db.prepare(`SELECT m.body, o.origin_message_id AS origin, d.state
      FROM messages m JOIN message_origins o ON m.id=o.local_message_id
      JOIN deliveries d ON d.message_id=m.id ORDER BY m.rowid`).all()
  } finally { db.close() }
}

test('a remote burst is persisted once per origin, in source commit order', async t => {
  const a = await fixture(t), b = await fixture(t)
  await a.run('enable', await available())
  await b.run('enable', await available())
  await pair(a, b)
  const sender = await joinSession(a, { product: 'codex', nativeId: 'transport-load-source' })
  const recipient = await joinSession(b, { product: 'claude', nativeId: 'transport-load-target' })
  await b.run('share', { shortcode: recipient.session.shortcode, shared: true, name: 'transport-load' })
  const directory = await a.run('sync')
  const card = directory.remoteSessions.find(item => item.shortcode === recipient.session.shortcode)
  assert.ok(card?.sendable && card?.reachable)

  const count = 48
  const receipts = await Promise.all(Array.from({ length: count }, (_, i) => a.post('message/send', {
    ...sender.identity, requestId: randomUUID(), target: card.shortcode, body: 'transport load ' + i
  }, a.adapter, {}, 202)))
  assert.ok(receipts.every(receipt => receipt.queuedCount === 1))
  await waitFor(() => inCommitOrder(a).filter(item => item.state === 'accepted').length === count,
    'remote router did not durably accept the transport burst', 15_000)
  const source = inCommitOrder(a), target = inCommitOrder(b)
  assert.equal(source.length, count)
  assert.deepEqual(target.map(item => item.origin), source.map(item => item.origin))
  assert.deepEqual(target.map(item => item.body), source.map(item => item.body))
})

test('paired routers deliver and return a burst through the Qoder SDK input stream', async t => {
  const a = await fixture(t), b = await fixture(t)
  await a.run('enable', await available())
  await b.run('enable', await available())
  await pair(a, b)
  const sender = await joinSession(a, { product: 'codex', nativeId: 'qoder-load-source' })
  const nativeId = randomUUID()
  const harness = qoderHarness(nativeId)
  const qoder = createQoderSdkSession({
    env: { SESSWIRE_URL: b.app.endpoint + '/', SESSWIRE_TOKEN: b.adapter, SESSWIRE_NAMESPACE: 'qoder-network-test' },
    sdk: harness.sdk, autoJoin: true
  })
  t.after(() => qoder.close())
  const completion = qoder.run()
  const ready = await qoder.ready
  assert.equal(ready.product, 'qoder')
  assert.equal(ready.joined, true)
  await b.run('share', { shortcode: ready.shortcode, shared: true, name: 'qoder-test' })
  const directory = await a.run('sync')
  const card = directory.remoteSessions.find(item => item.shortcode === ready.shortcode)
  assert.ok(card?.sendable && card?.reachable)

  const idleBody = 'Qoder immediate wake latency'
  const bodyOf = item => item.message.content[0].text.split('\n')[1]
  await a.post('message/send', {
    ...sender.identity, requestId: randomUUID(), target: card.shortcode, body: idleBody
  }, a.adapter, {}, 202)
  await waitFor(() => harness.received.length === 1,
    'Qoder did not receive an idle message promptly', 5_000)
  assert.equal(bodyOf(harness.received[0]), idleBody)

  const count = 32
  const bodies = Array.from({ length: count }, (_, i) => `Qoder cross-node load ${i}`)
  const receipts = await Promise.all(bodies.map(body => a.post('message/send', {
    ...sender.identity, requestId: randomUUID(), target: card.shortcode, body
  }, a.adapter, {}, 202)))
  assert.ok(receipts.every(receipt => receipt.queuedCount === 1))
  await waitFor(() => harness.received.length >= count + 1,
    `Qoder did not receive all ${count} burst messages`, 15_000)
  const source = inCommitOrder(a)
  assert.equal(source.length, count + 1)
  assert.deepEqual(harness.received.map(bodyOf), source.map(item => item.body))
  assert.equal(new Set(harness.received.map(item => item.uuid)).size, count + 1)
  const response = await harness.tools.get('sesswire_reply').handler({ message_id: harness.received.at(-1).uuid, body: 'Qoder cross-node reply' }, {})
  assert.equal(JSON.parse(response.content[0].text).queuedCount, 1)
  let returned
  await waitFor(async () => {
    returned = await a.post('adapter/poll', sender.identity, a.adapter)
    return returned.message?.body === 'Qoder cross-node reply'
  }, 'Qoder reply did not return to the original node', 10_000)
  assert.equal(returned.message.replyTo, source.at(-1).origin)
  assert.equal(harness.received.length, count + 1)
  await qoder.close()
  await completion
})

test('network management guides users to direct agent sends and explains saved LAN settings', async t => {
  const { app } = await fixture(t)
  const html = await (await fetch(app.endpoint + '/console/network')).text()
  const script = await fetch(app.endpoint + '/console/network.js')
  assert.equal(script.status, 200)
  for (const id of ['invite-create', 'invite-text', 'invite-copy', 'invite-import-text', 'invite-import']) {
    assert.ok(html.includes('id="' + id + '"'), 'missing invite control: ' + id)
  }
  assert.match(html, /<script type="module" src="\/console\/network\.js">/)
  assert.match(html, /<textarea id="invite-text"[^>]*readonly/)
  assert.match(html, /手动输入地址/)
  const codec = await fetch(app.endpoint + '/console/pairing-invite.js')
  assert.equal(codec.status, 200)
  assert.match(codec.headers.get('content-type'), /javascript/)
  assert.match(await codec.text(), /export function parsePairingInvite/)
  assert.match(html, /Agent.*sesswire_send/)
  assert.match(html, /Claude Code.*mcp__sesswire__send/)
  assert.match(html, /已共享/)
  assert.match(html, /昵称仅在本机显示.*公开名称/)
  assert.match(html, /别名:@短码.*lab:@ABCDE/)
  assert.match(html, /不支持多跳中继/)
  assert.match(html, /保留配对/)
  assert.match(html, /启用.*下次启动.*恢复监听/)
  assert.match(html, /手动更新.*检查连接/)
  assert.doesNotMatch(html + await script.text(), /仅发现|不可发送|只用于发现|跨机.*尚未/)
})

test('the default console separates local sessions from shared neighbor sessions', async t => {
  const { app } = await fixture(t)
  const html = await (await fetch(app.endpoint + '/console/')).text()
  const script = await (await fetch(app.endpoint + '/console/app.js')).text()
  assert.match(html, /role="tablist"[\s\S]*本机[\s\S]*邻居共享/)
  assert.match(html, /id="remote-session-list"/)
  assert.match(script, /remoteSessions/)
  assert.match(script, /qualifiedTarget/)
  assert.match(script, /reachable/)
  assert.match(script, /nameConflict/)
})

test('the observation console serves independent message and session filters', async t => {
  const { app } = await fixture(t)
  const html = await (await fetch(app.endpoint + '/console/')).text()
  const helper = await fetch(app.endpoint + '/console/filters.js')
  assert.equal(helper.status, 200)
  assert.match(helper.headers.get('content-type'), /javascript/)
  for (const id of ['message-from', 'message-to', 'session-search', 'session-product-filter', 'session-state-filter']) {
    assert.ok(html.includes('for="' + id + '"') && html.includes('id="' + id + '"'))
  }
  assert.match(html, /今天[\s\S]*昨天[\s\S]*近 7 天[\s\S]*近 30 天[\s\S]*自定义/)
  assert.doesNotMatch(html, /搜索已载入消息/)
})

test('the network page opens in read-only mode and requires password or CLI ticket for management', async t => {
  const { post, app, observer, adapter } = await fixture(t)
  const origin = app.endpoint
  const landing = await fetch(origin + '/console/network')
  assert.equal(landing.status, 200)
  assert.match(landing.headers.get('content-security-policy'), /frame-ancestors 'none'/)
  const cookie = landing.headers.get('set-cookie')
  assert.match(cookie, /^sesswire_console=[^;]+; HttpOnly; SameSite=Strict; Path=\//)
  assert.match(await landing.text(), /解锁管理操作/)
  for (const token of [null, observer, adapter, 'incorrect']) {
    await post('admin/network/ticket', {}, token, { cookie }, 401)
    await post('admin/network/ticket', {}, token, { origin, cookie }, 401)
  }
  assert.equal((await post('network/status', {}, null, { origin, cookie })).nodeId, app.nodeId)
  await post('network/status', { action: 'enable' }, null, { origin, cookie }, 400)
  await post('network/status', {}, null, { origin }, 401)
  await post('network/status', {}, null, { cookie }, 403)
  await post('network/status', {}, null, { origin: 'https://example.invalid', cookie }, 403)
  for (const action of ['enable', 'disable', 'invite', 'pair', 'confirm', 'share', 'revoke', 'sync']) {
    await post('network/' + action, {}, null, { origin, cookie }, 401)
  }
  await post('admin/network/ticket', {}, undefined, { origin: 'https://example.invalid', cookie }, 403)
  await post('admin/network/enable', await available(), undefined, { origin, cookie }, 403)
  await post('admin/scope/show', { scope: 'sample' }, undefined, { origin, cookie }, 403)
  const ticket = await post('admin/network/ticket', {}, undefined, { origin, cookie })
  await post('network/exchange', ticket, null, { origin: 'https://example.invalid' }, 403)
  const { session } = await post('network/exchange', ticket, null, { origin })
  await post('network/exchange', ticket, null, { origin }, 401)
  assert.equal((await post('network/status', {}, session, { origin })).nodeId, app.nodeId)
  await post('network/status', {}, session, {}, 403)
  await post('network/status', {}, session, { origin: 'null' }, 403)
  await post('admin/network/enable', await available(), session, {}, 401)
  await post('admin/scope/show', { scope: 'sample' }, session, {}, 401)
  await post('observe', {}, session, { origin }, 401)
  await post('network/logout', {}, session, { origin })
  await post('network/status', {}, session, { origin }, 401)
  await post('network/status', {}, session, { origin, cookie }, 401)
  assert.equal((await post('network/status', {}, null, { origin, cookie })).nodeId, app.nodeId)
})

test('a read-only network snapshot counts pending requests without disclosing pairing grants', async t => {
  const a = await fixture(t), b = await fixture(t)
  await a.run('enable', await available())
  const { host, port } = await b.run('enable', await available())
  await b.run('invite')
  const { pending: [{ requestId }] } = await a.run('pair', { host, port })
  const origin = b.app.endpoint
  const cookie = (await fetch(origin + '/console/network')).headers.get('set-cookie')
  const view = await b.post('network/status', {}, null, { origin, cookie })
  assert.equal(view.pendingCount, 1)
  assert.deepEqual(view.pending, [])
  assert.ok(!JSON.stringify(view).includes(requestId))
  const ticket = await b.post('admin/network/ticket')
  const { session } = await b.post('network/exchange', ticket, null, { origin, cookie })
  const unlocked = await b.post('network/status', {}, session, { origin, cookie })
  assert.equal(unlocked.pending[0].requestId, requestId)
})

test('browser tickets and network-only grants expire independently', () => {
  let now = 1
  const auth = networkAccess({ execute: action => action }, () => now)
  const ticket = auth.admin('ticket', {})
  now += 60_000
  assert.throws(() => auth.browser('exchange', ticket), { status: 401 })
  const { session } = auth.browser('exchange', auth.admin('ticket', {}))
  const header = 'Bearer ' + session
  now += 599_999
  assert.equal(auth.browser('status', {}, header), 'status')
  now++
  assert.throws(() => auth.browser('status', {}, header), { status: 401 })
})

test('unavailable LAN port or lost identity cannot stop local routing or silently create another key', async t => {
  const a = await fixture(t)
  const config = await a.run('enable', await available())
  await a.app.close()
  const local = await startSesswire({ env: { LOCALAPPDATA: join(a.root, '..') }, port: config.port })
  try {
    const token = (await readFile(local.adminTokenPath, 'utf8')).trim()
    const res = await fetch(local.endpoint + '/v1/admin/network/status', { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: '{}' })
    const state = await res.json()
    assert.equal(state.enabled, true)
    assert.equal(state.listening, false)
    assert.equal(state.error, 'network-bind-failed')
  } finally { await local.close() }
  const keyPath = join(a.root, 'network.identity')
  await rm(keyPath)
  await a.restart()
  const status = await a.run('status')
  assert.equal(status.error, 'network-identity-unavailable')
  assert.equal(status.listening, false)
  assert.equal(existsSync(keyPath), false)
  assert.deepEqual(await a.post('health', {}, a.adapter), { ready: true })
  await a.app.close()
  await writeFile(join(a.root, 'network.sqlite'), 'invalid optional database')
  await a.restart()
  assert.equal((await a.run('status')).error, 'network-store-unavailable')
  assert.equal((await a.run('disable', {}, 503)).error, 'network-store-unavailable')
  assert.deepEqual(await a.post('health', {}, a.adapter), { ready: true })
})

test('invitation and approval timeouts are independent; rejection cancels the matching request', async t => {
  let now = Date.now()
  async function instance() {
    const root = await mkdtemp(join(tmpdir(), 'sesswire-grants-'))
    const service = new NetworkService(root, randomUUID(), () => now)
    t.after(async () => {
      await service.close()
      await rm(root, { recursive: true, force: true, maxRetries: 5 })
    })
    await service.execute('enable', await available())
    return service
  }
  const a = await instance(), b = await instance()
  const start = () => a.execute('pair', { host, port: b.status().port })
  await b.execute('invite', {})
  now += 120_000
  await assert.rejects(start, { code: 'invite-closed' })
  await b.execute('invite', {})
  const { requestId } = (await start()).pending[0]
  await a.execute('confirm', { requestId, alias: 'dev' })
  now += 120_000
  await assert.rejects(b.execute('confirm', { requestId, alias: 'desk' }), { code: 'request-expired' })
  assert.deepEqual(a.status().pending, [])
  await b.execute('invite', {})
  const fresh = (await start()).pending[0]
  await b.execute('reject', { requestId: fresh.requestId })
  assert.deepEqual(a.status().pending, [])
  assert.deepEqual(a.status().peers, [])
  assert.deepEqual(b.status().peers, [])
})

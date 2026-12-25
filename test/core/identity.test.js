import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Store } from '../../src/core/store.js'
import { canonicalTarget, parseTarget } from '../../src/core/addressing.js'

function fixture(t) {
  const nodeId = randomUUID()
  const store = new Store(':memory:', { nodeId: nodeId.toUpperCase() })
  t.after(() => store.close())
  const join = nativeId => {
    const session = store.observeSession({ product: 'codex', namespace: 'test', nativeId, runtimeId: randomUUID() })
    return store.setJoined(session.address, true)
  }
  return { store, nodeId, join }
}

test('a short code and an address are unique within a home node, not across peers', t => {
  const { store, nodeId, join } = fixture(t)
  assert.equal(store.nodeId, nodeId)
  const local = join('local')
  const { address, shortcode } = local
  const peer = { homeNodeId: randomUUID(), address, shortcode }
  const other = { ...peer, homeNodeId: randomUUID() }
  const key = store.rememberRemoteEndpoint(peer)
  const otherKey = store.rememberRemoteEndpoint(other)
  assert.equal(new Set([address, key, otherKey]).size, 3)
  assert.equal(store.rememberRemoteEndpoint({ ...peer, shortcode: shortcode.toLowerCase() }), key)
  assert.deepEqual(store.getEndpoint(address), { homeNodeId: nodeId, address, shortcode: store.getSessionByAddress(address).shortcode })
  assert.deepEqual(store.getEndpoint(key), { homeNodeId: peer.homeNodeId, address, shortcode })
  assert.equal(store.getEndpointKey(other), otherKey)
  assert.equal(store.getEndpointKey({ homeNodeId: randomUUID(), address }), null)
  assert.equal(store.getEndpoint('missing'), null)
  assert.throws(() => store.rememberRemoteEndpoint({ ...peer, homeNodeId: nodeId.toUpperCase() }), /local/i)
  assert.throws(() => store.rememberRemoteEndpoint({ ...peer, address: randomUUID() }), /conflict/i)
  assert.equal(store.getSessionByShortcode(shortcode).address, address)
  assert.equal(store.getSessionByAddress(key), null)
  assert.throws(() => store.acceptMessage({ senderAddress: key, target: shortcode, body: 'not local', requestId: randomUUID() }),
    { code: 'session-not-joined' })
  assert.deepEqual(store.listSessions().map(item => item.address), [address])
  assert.throws(() => store.setJoined(key, true), /Session not found/)
  for (const [senderAddress, recipientAddress] of [[key, address], [address, key]]) {
    const message = { id: randomUUID(), senderAddress, recipientAddress, target: shortcode, body: 'local only' }
    assert.throws(() => store.createMessage(message), /local endpoints/i)
    assert.equal(store.getMessageOrigin(message.id), null)
  }
  assert.deepEqual(store.pendingFor(address), [])
  assert.throws(() => store.claimDelivery({ ...local, recipientAddress: key, requestId: randomUUID() }), /Stale runtime binding/)
})

test('qualified targets cannot accidentally deliver to a local short code or role', t => {
  const { store, join } = fixture(t)
  const sender = join('sender')
  const local = join('recipient')
  const target = 'Lab:' + local.shortcode.toLowerCase()
  assert.equal(canonicalTarget(parseTarget(target)), 'lab:' + local.shortcode)
  for (const invalid of ['lab:lead', ':@ABCDE', 'a:b:@ABCDE', 'lab:＠ABCDE', 'lab:@AB1CD', 'lab:@ABCDE/other']) {
    assert.throws(() => parseTarget(invalid))
  }
  const input = { senderAddress: sender.address, requestId: randomUUID(), target, body: 'never fall back' }
  assert.throws(() => store.acceptMessage(input), { code: 'target-not-found' })
  assert.throws(() => store.acceptMessage({ ...input, target: local.shortcode }), { code: 'request-id-conflict' })
  assert.deepEqual(store.pendingFor(local.address), [])
})

test('message origins use the committed ID, even when different senders reuse a request ID', t => {
  const { store, nodeId, join } = fixture(t)
  const a = join('a')
  const b = join('b')
  const requestId = randomUUID()
  const input = { senderAddress: a.address, target: b.shortcode, requestId, body: 'original' }
  const original = store.acceptMessage(input)
  const reply = store.acceptMessage({ requestId, senderAddress: b.address, replyTo: original.id, body: 'reply' })
  assert.notEqual(reply.id, original.id)
  assert.equal(store.acceptMessage(input).id, original.id)
  const direct = store.createMessage({ id: 'legacy-id', senderAddress: b.address, recipientAddress: a.address, target: a.shortcode, body: 'direct' })
  for (const { id } of [original, reply, direct]) {
    const origin = { originNodeId: nodeId, originMessageId: id }
    assert.deepEqual(store.getMessageOrigin(id), origin)
    assert.equal(store.getLocalMessageId(origin), id)
    assert.equal(store.getLocalMessageId({ ...origin, originNodeId: randomUUID() }), null)
  }
  assert.equal(store.getMessageOrigin('missing'), null)
})

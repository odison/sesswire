import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Store } from '../../src/core/store.js'
import { Router } from '../../src/core/router.js'

function setup(t) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const router = new Router(store)
  const [sender, owner, other] = ['codex', 'copilot', 'claude'].map(product => {
    const session = router.observe({ product, namespace: product, nativeId: randomUUID(), runtimeId: randomUUID() })
    return router.join(session.address)
  })
  const send = (target, requestId = randomUUID()) => router.send({ senderAddress: sender.address, target, requestId, body: 'test' })
  return { store, router, sender, owner, other, send }
}

test('resolution is fixed at acceptance across transfer, retry, replies and subsequent rename', t => {
  const { store, router, sender, owner, other, send } = setup(t)
  store.renameSession(owner, '始皇Ａ')
  const first = send('始皇a')
  assert.equal(first.resolution.kind, 'nickname')
  assert.deepEqual(first.resolution.targets, [owner.address])
  store.transferNickname(owner, other.shortcode)
  assert.deepEqual(send('始皇Ａ', first.id), first)
  assert.deepEqual(send('始皇a').resolution.targets, [other.address])
  assert.deepEqual(store.pendingFor(owner.address).map(m => m.id), [first.id])
  const reply = who => router.reply({ senderAddress: who.address, replyTo: first.id, body: 'done' })
  assert.throws(() => reply(other), { code: 'reply-not-authorized' })
  const answer = reply(owner)
  assert.deepEqual(answer.resolution.targets, [sender.address])
  store.renameSession(other, null)
  assert.throws(() => send('始皇a'), { code: 'target-not-found' })
  for (const receipt of [first, answer, send(owner.shortcode)]) {
    const status = store.getStatus(receipt.id, sender.address)
    assert.equal(status.resolution.kind, receipt.resolution.kind)
    assert.deepEqual(store.observe({ sessionLimit: 3, messageLimit: 10, messageId: receipt.id }).selectedMessage.resolution, status.resolution)
  }
  assert.ok(store.publicationSessions().every(item => !('nickname' in item)))
})

test('offline nickname queues a single handoff, leave reserves it and rejects new mail', t => {
  const { store, router, owner, send } = setup(t)
  store.renameSession(owner, '始皇')
  store.setOffline(owner.address, owner.bindingId, owner.generation)
  const receipt = send('始皇')
  assert.equal(receipt.delivery.state, 'pending')
  const active = router.observe({ ...owner, runtimeId: randomUUID(), displayName: 'new label' })
  const binding = { ...active, recipientAddress: owner.address }
  const claim = store.claimDelivery({ ...binding, requestId: randomUUID() })
  assert.equal(claim.message.id, receipt.id)
  const attempt = { ...binding, attemptId: claim.attempt.id }
  assert.ok(store.startClaim(attempt))
  assert.ok(store.recordAttemptResult({ ...attempt, outcome: 'accepted', evidence: 'ok' }))
  assert.equal(store.claimDelivery({ ...binding, requestId: randomUUID() }), null)
  router.leave(owner.address)
  assert.throws(() => send('始皇'), { code: 'recipient-left' })
  router.join(owner.address)
  assert.equal(send('始皇').delivery.recipientAddress, owner.address)
})

test('bare nickname conflicts with visible roles, groups and tombstones only in the sender’s scopes', t => {
  const { store, sender, owner, other, send } = setup(t)
  store.renameSession(owner, '始皇')
  const scope = 'project'
  const name = '始皇'
  store.setScope({ scope, expectedVersion: 0, members: [other.shortcode], defaults: [] })
  store.setName({ scope, name, expectedVersion: 0, mode: 'unicast', targets: [other.shortcode] })
  assert.equal(send(name).delivery.recipientAddress, owner.address)
  store.setScope({ scope, expectedVersion: 1, members: [other.shortcode, sender.shortcode], defaults: [] })
  assert.throws(() => send(name), { code: 'ambiguous-target' })
  assert.equal(send('project/始皇').delivery.recipientAddress, other.address)
  store.setName({ scope, name, expectedVersion: 1, mode: 'group', targets: [other.shortcode, sender.shortcode] })
  assert.throws(() => send(name), { code: 'ambiguous-target' })
  store.deleteName({ scope, name, expectedVersion: 2 })
  assert.throws(() => send(name), { code: 'ambiguous-target' })
  assert.equal(send('.:' + owner.shortcode).delivery.recipientAddress, owner.address)
  store.renameSession(owner, null)
  assert.throws(() => send(name), { code: 'target-not-found' })
})

test('card aliases coalesce only for the same local owner and never reroute to a peer', t => {
  const { store, owner, other, send } = setup(t)
  const name = '始皇'
  const sharing = [{ name, address: owner.address }]
  const remote = []
  store.setCardReader(() => ({ sharing, remote }))
  const card = send(name)
  store.renameSession(owner, name)
  assert.equal(send(name).resolution.kind, 'nickname')
  sharing[0].address = other.address
  assert.throws(() => send(name), { code: 'ambiguous-target' })
  sharing.length = 0
  remote.push({ name, address: owner.address, shortcode: owner.shortcode, node: 'peer', homeNodeId: randomUUID() })
  assert.throws(() => send(name), { code: 'ambiguous-target' })
  assert.equal(send('.:' + owner.shortcode).resolution.kind, 'shortcode')
  assert.equal(store.observe({ sessionLimit: 3, messageLimit: 5, messageId: card.id }).selectedMessage.resolution.kind, 'public-name')
})

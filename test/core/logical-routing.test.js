import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Router } from '../../src/core/router.js'
import { Store } from '../../src/core/store.js'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sesswire-logical-'))
  const store = new Store(join(dir, 'router.sqlite'))
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const router = new Router(store)
  const a = router.observe({ product: 'codex', namespace: 'main', nativeId: 'a', runtimeId: 'a-runtime' })
  const b = router.observe({ product: 'claude', namespace: 'main', nativeId: 'b', runtimeId: 'b-runtime' })
  const c = router.observe({ product: 'qoder', namespace: 'main', nativeId: 'c', runtimeId: 'c-runtime' })
  for (const session of [a, b, c]) router.join(session.address)
  const configure = (name, target, expectedVersion = 0, mode = 'unicast') => {
    store.setScope({ scope: 'project', expectedVersion: 0, members: [a.shortcode, b.shortcode, c.shortcode], defaults: [a.shortcode] })
    return store.setName({ scope: 'project', name, expectedVersion, mode, targets: Array.isArray(target) ? target : [target] })
  }
  return { store, router, a, b, c, configure }
}

test('logical name resolves atomically and an accepted request stays fixed after reassignment', t => {
  const { store, router, a, b, c, configure } = fixture(t)
  configure('总负责人', b.shortcode)
  const first = router.send({ senderAddress: a.address, target: '总负责人', body: 'report', requestId: 'req-1' })
  assert.equal(first.recipientCount, 1)
  assert.equal(first.queuedCount, 1)
  assert.equal(first.resolution.version, 1)
  assert.deepEqual(first.resolution.targets, [b.address])
  store.setName({ scope: 'project', name: '总负责人', expectedVersion: 1, mode: 'unicast', targets: [c.shortcode] })
  assert.deepEqual(router.send({ senderAddress: a.address, target: '总负责人', body: 'report', requestId: 'req-1' }), first)
  const second = router.send({ senderAddress: a.address, target: '总负责人', body: 'next', requestId: 'req-2' })
  assert.deepEqual(second.resolution.targets, [c.address])
  assert.deepEqual(store.pendingFor(b.address).map(row => row.id), ['req-1'])
  assert.deepEqual(store.pendingFor(c.address).map(row => row.id), ['req-2'])
})

test('scope isolation and normalized names do not fall back or reveal inaccessible mappings', t => {
  const { store, router, a, b } = fixture(t)
  store.setScope({ scope: 'project', expectedVersion: 0, members: [a.shortcode, b.shortcode], defaults: [a.shortcode] })
  store.setScope({ scope: 'private', expectedVersion: 0, members: [b.shortcode], defaults: [] })
  store.setName({ scope: 'project', name: 'ＲＯＬＥ', expectedVersion: 0, mode: 'unicast', targets: [b.shortcode] })
  assert.equal(router.send({ senderAddress: a.address, target: 'role', body: 'works', requestId: 'n-1' }).queuedCount, 1)
  assert.throws(() => router.send({ senderAddress: a.address, target: 'private/secret', body: 'probe', requestId: 'n-2' }), error => error.code === 'target-not-found' && error.status === 404)
  assert.throws(() => router.send({ senderAddress: a.address, target: 'missing', body: 'probe', requestId: 'n-3' }), error => error.code === 'target-not-found' && error.status === 404)
})

test('groups deliver to joined members, report departed members, and do not grant skipped participation', t => {
  const { store, router, a, b, c } = fixture(t)
  store.setScope({ scope: 'project', expectedVersion: 0, members: [a.shortcode, b.shortcode, c.shortcode], defaults: [a.shortcode] })
  router.leave(c.address)
  store.setName({ scope: 'project', name: '开发组', expectedVersion: 0, mode: 'group', targets: [b.shortcode, c.shortcode, b.shortcode] })
  const receipt = router.send({ senderAddress: a.address, target: '开发组', body: 'review', requestId: 'g-1' })
  assert.equal(receipt.recipientCount, 2)
  assert.equal(receipt.queuedCount, 1)
  assert.equal(receipt.failedCount, 1)
  assert.equal(receipt.deliveries.find(item => item.recipientAddress === c.address).detail, 'recipient-left')
  assert.throws(() => router.status({ senderAddress: c.address, messageId: receipt.messageId }), /Not a message participant/)
  assert.throws(() => router.reply({ senderAddress: c.address, replyTo: receipt.messageId, body: 'skip', requestId: 'g-2' }), error => error.code === 'session-not-joined')
  router.leave(b.address)
  assert.throws(() => router.send({ senderAddress: a.address, target: '开发组', body: 'none', requestId: 'g-3' }), error => error.code === 'empty-group')
  router.join(b.address)
  assert.throws(() => router.send({ senderAddress: a.address, target: '开发组', body: 'none', requestId: 'g-3' }), error => error.code === 'empty-group', 'deterministic refusal remains fixed after membership changes')
})

test('leave cancels pending and prepared work, preserves history, and rejoins only for new traffic', t => {
  const { store, router, a, b } = fixture(t)
  const accepted = router.send({ senderAddress: a.address, target: b.shortcode, body: 'pending', requestId: 'l-1' })
  router.leave(b.address)
  assert.equal(store.getStatus(accepted.messageId, a.address).deliveries[0].detail, 'recipient-left')
  assert.throws(() => router.reply({ senderAddress: b.address, replyTo: accepted.messageId, body: 'not received', requestId: 'l-1-reply' }), error => error.code === 'session-not-joined')
  router.join(b.address)
  assert.equal(store.pendingFor(b.address).length, 0)
  const next = router.send({ senderAddress: a.address, target: b.shortcode, body: 'new', requestId: 'l-2' })
  assert.equal(next.queuedCount, 1)
  const claim = store.claimDelivery({ recipientAddress: b.address, runtimeId: b.runtimeId, bindingId: b.bindingId, generation: b.generation, requestId: 'handoff-1' })
  assert.ok(claim)
  router.leave(b.address)
  assert.equal(store.startClaim({ attemptId: claim.attempt.id, recipientAddress: b.address, runtimeId: b.runtimeId, bindingId: b.bindingId, generation: b.generation }), false)
  router.join(b.address)
  assert.equal(store.pendingFor(b.address).length, 0)
})

test('reply is fixed to its original participant and an exited sender rejects new replies', t => {
  const { router, a, b } = fixture(t)
  const original = router.send({ senderAddress: a.address, target: b.shortcode, body: 'question', requestId: 'r-1' })
  router.leave(a.address)
  assert.throws(() => router.reply({ senderAddress: b.address, replyTo: original.messageId, body: 'answer', requestId: 'r-2' }), error => error.code === 'recipient-left')
  router.join(a.address)
  assert.throws(() => router.reply({ senderAddress: b.address, replyTo: original.messageId, body: 'answer', requestId: 'r-2' }), error => error.code === 'recipient-left')
  assert.equal(router.reply({ senderAddress: b.address, replyTo: original.messageId, body: 'answer', requestId: 'r-3' }).queuedCount, 1)
})

test('compare-and-set tombstones keep versions across delete and recreate', t => {
  const { store, a, b } = fixture(t)
  store.setScope({ scope: 'project', expectedVersion: 0, members: [a.shortcode, b.shortcode], defaults: [a.shortcode] })
  store.setName({ scope: 'project', name: 'owner', expectedVersion: 0, mode: 'unicast', targets: [b.shortcode] })
  assert.throws(() => store.setName({ scope: 'project', name: 'owner', expectedVersion: 0, mode: 'unicast', targets: [a.shortcode] }), error => error.code === 'version-conflict')
  assert.equal(store.deleteName({ scope: 'project', name: 'owner', expectedVersion: 1 }).version, 2)
  assert.equal(store.setName({ scope: 'project', name: 'owner', expectedVersion: 2, mode: 'unicast', targets: [a.shortcode] }).version, 3)
})

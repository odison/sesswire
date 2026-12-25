import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Router } from '../../src/core/router.js'
import { Store } from '../../src/core/store.js'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sesswire-router-'))
  const store = new Store(join(dir, 'router.db'))
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const router = new Router(store)
  const a = router.observe({ product: 'codex', namespace: 'default', nativeId: 'thread-a', runtimeId: 'codex-mcp' })
  const b = router.observe({ product: 'claude', namespace: 'main', nativeId: 'session-b', runtimeId: 'claude-mod' })
  router.join(a.address)
  router.join(b.address)
  return { router, store, a, b }
}

test('send resolves exact shortcodes and fixes one recipient across retries and leave', t => {
  const { router, a, b, store } = setup(t)
  const result = router.send({ senderAddress: a.address, target: b.shortcode.toLowerCase(), body: 'hello', id: 'm-1' })
  assert.equal(result.delivery.recipientAddress, b.address)
  router.leave(b.address)
  assert.equal(router.send({ senderAddress: a.address, target: b.shortcode.toLowerCase(), body: 'hello', id: 'm-1' }).id, 'm-1', 'lost local response retry returns prior acceptance after recipient leaves')
  router.leave(a.address)
  assert.equal(router.send({ senderAddress: a.address, target: b.shortcode.toLowerCase(), body: 'hello', id: 'm-1' }).id, 'm-1', 'same sender retry remains idempotent after sender leaves')
  router.join(a.address)
  assert.throws(() => router.send({ senderAddress: a.address, target: b.shortcode, body: 'again' }), /recipient-left/)
  assert.throws(() => router.send({ senderAddress: a.address, target: 'claude', body: 'no implicit lookup' }), /target-not-found/)
  assert.equal(store.getDelivery('m-1', b.address).delivery.state, 'failed')
})

test('reply is authorized only for an actual recipient and targets the stored sender', t => {
  const { router, a, b, store } = setup(t)
  const original = router.send({ senderAddress: a.address, target: b.shortcode, body: 'question', id: 'm-2' })
  assert.throws(() => router.reply({ senderAddress: a.address, replyTo: original.id, body: 'unauthorized' }), /reply-not-authorized/)
  router.leave(a.address)
  router.join(a.address)
  const reply = router.reply({ senderAddress: b.address, replyTo: original.id, body: 'answer', id: 'm-3' })
  assert.equal(reply.delivery.recipientAddress, a.address)
  assert.equal(reply.replyTo, original.id)
  assert.equal(reply.target, a.shortcode)
  assert.throws(() => router.status({ senderAddress: 'unknown', messageId: original.id }), /Not a message participant/)
  router.leave(a.address)
  assert.throws(() => router.reply({ senderAddress: b.address, replyTo: original.id, body: 'late reply', id: 'm-4' }), /recipient-left/)
})

test('send and reply reject text that cannot round-trip and preserve the full UTF-8 byte limit', t => {
  const { router, store, a, b } = setup(t)
  const send = body => router.send({ senderAddress: a.address, target: b.shortcode, body, id: 'question' })
  const reply = body => router.reply({ senderAddress: b.address, replyTo: 'question', body, id: 'answer' })
  const atLimit = '\u{1F642}'.repeat(4096)
  const invalid = ['before\0after', 'before\ud800after', 'before\udc00after', atLimit + 'x', null]

  for (const body of invalid) assert.throws(() => send(body), /Invalid message body/)
  assert.deepEqual(store.pendingFor(b.address), [])
  assert.equal(send(atLimit).body, atLimit)
  for (const body of invalid) assert.throws(() => reply(body), /Invalid message body/)
  assert.deepEqual(store.pendingFor(a.address), [])
  assert.equal(reply(atLimit).body, atLimit)
})

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import test from 'node:test'
import { Store } from '../../src/core/store.js'
import { available, fixture, joinSession, pair, waitFor } from '../fixtures/network.js'

async function sharedSession(node) {
  const { identity, session } = await joinSession(node)
  await node.run('share', { address: session.address, shared: true, name: null })
  return { identity, session }
}

function send(node, sender, target, body) {
  return node.post('message/send', { ...sender.identity, requestId: randomUUID(), target, body }, node.adapter, {}, 202)
}

async function receive(node, recipient) {
  let incoming
  await waitFor(async () => {
    incoming = await node.post('adapter/poll', recipient.identity, node.adapter)
    return incoming.message
  }, 'expected a message in the local adapter queue', 10_000)
  return incoming.message
}

// Accept TCP and drain the ClientHello without ever completing TLS. Read the
// socket so a timeout at the sender also becomes observable at this end.
async function stallHandshake(endpoint) {
  const sockets = new Set()
  let first
  const server = createServer(socket => {
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.on('close', () => sockets.delete(socket))
    socket.on('data', () => { first ??= socket })
  })
  server.listen(endpoint)
  await once(server, 'listening')
  return {
    get first() { return first },
    async close() {
      const closed = new Promise(resolve => server.close(resolve))
      for (const socket of sockets) socket.destroy()
      await closed
    }
  }
}

test('a stalled peer cannot delay a later send to another peer, and recovers in order', async t => {
  const a = await fixture(t), b = await fixture(t), c = await fixture(t)
  await a.run('enable', await available())
  const endpointB = await available()
  await b.run('enable', endpointB)
  await pair(a, b)
  const endpointC = await available()
  await c.run('enable', endpointC)
  await c.run('invite')
  const { pending } = await a.run('pair', endpointC)
  const { requestId } = pending[0]
  await c.run('confirm', { requestId, alias: 'desk' })
  await a.run('confirm', { requestId, alias: 'other' })

  const sender = await joinSession(a)
  const slow = await sharedSession(b), fast = await sharedSession(c)
  const { remoteSessions } = await a.run('sync')
  assert.equal(remoteSessions.length, 2)
  const targetB = 'lab:' + slow.session.shortcode
  const targetC = 'other:' + fast.session.shortcode
  await b.run('disable')
  const stalled = await stallHandshake(endpointB)
  try {
    await send(a, sender, targetB, 'first for B')
    await waitFor(() => stalled.first, 'A never tried to reach B')
    await send(a, sender, targetB, 'second for B')
    await send(a, sender, targetC, 'only for C')
    assert.equal((await receive(c, fast)).body, 'only for C')
    assert.ok(!stalled.first.destroyed && !stalled.first.readableEnded, 'C waited for the first B connection to time out')
  } finally { await stalled.close() }

  await b.run('enable', endpointB)
  assert.equal((await receive(b, slow)).body, 'first for B')
  assert.equal((await receive(b, slow)).body, 'second for B')
})

test('retry after losing the first ACK at the sender produces one destination message and one handoff', async t => {
  const a = await fixture(t), b = await fixture(t)
  await a.run('enable', await available())
  await b.run('enable', await available())
  await pair(a, b)
  const sender = await joinSession(a), recipient = await sharedSession(b)
  await a.run('sync')

  // The peer really commits and acknowledges every attempt. Lose only the
  // first local ACK write, leaving the original outbox entry pending.
  const arrivals = t.mock.method(Store.prototype, 'receiveRemoteMessage')
  t.mock.method(Store.prototype, 'markRemoteAccepted', () => { throw new Error('lost ACK write') }, { times: 1 })
  const { messageId } = await send(a, sender, 'lab:' + recipient.session.shortcode, 'once only')
  const received = await receive(b, recipient)
  assert.equal(received.body, 'once only')
  await waitFor(async () => {
    if (arrivals.mock.callCount() < 2) return false
    const { deliveries } = await a.post('message/status', { ...sender.identity, messageId }, a.adapter)
    return deliveries[0].state === 'accepted'
  }, 'sender did not retry and persist the ACK', 10_000)
  const { messages } = await b.post('observe', { sessionLimit: 1, messageLimit: 10, messageId: null }, b.observer)
  assert.deepEqual(messages.map(message => message.id), [received.id])
  assert.equal(messages[0].deliveries.length, 1)
  assert.equal((await b.post('adapter/poll', recipient.identity, b.adapter)).message, null)
})

test('a queued message cannot borrow a new sharing grant, or block later authorized sends', async t => {
  const a = await fixture(t), b = await fixture(t)
  const endpoint = await available()
  await a.run('enable', endpoint)
  await b.run('enable', await available())
  await pair(a, b)
  const sender = await joinSession(a), recipient = await sharedSession(b)
  const target = 'lab:' + recipient.session.shortcode
  await a.run('sync')
  await a.run('disable')
  const old = await send(a, sender, target, 'old grant')
  for (const shared of [false, true]) {
    await b.run('share', { address: recipient.session.address, shared, name: null })
  }
  await a.run('enable', endpoint)
  await a.run('sync')
  await send(a, sender, target, 'new grant')
  assert.equal((await receive(b, recipient)).body, 'new grant')
  const { deliveries } = await a.post('message/status', { ...sender.identity, messageId: old.messageId }, a.adapter)
  assert.equal(deliveries[0].state, 'unknown')
  assert.equal(deliveries[0].detail, 'remote-grant-expired')
  assert.equal((await b.post('adapter/poll', recipient.identity, b.adapter)).message, null)
})

test('old replies stop at leave/rejoin and conflicting replays never get a successful ACK', async t => {
  const a = await fixture(t), b = await fixture(t)
  await a.run('enable', await available())
  await b.run('enable', await available())
  await pair(a, b)
  const sender = await joinSession(a), recipient = await sharedSession(b)
  await a.run('sync')
  const arrivals = t.mock.method(Store.prototype, 'receiveRemoteMessage')
  await send(a, sender, 'lab:' + recipient.session.shortcode, 'before leave')
  const original = await receive(b, recipient)
  const first = arrivals.mock.calls[0]
  assert.throws(() => first.this.receiveRemoteMessage({ ...first.arguments[0], body: 'changed' }), { code: 'remote-message-conflict' })
  await a.post('session/leave', sender.identity, a.adapter)
  await a.post('session/join', sender.identity, a.adapter)
  const { messageId } = await b.post('message/reply', { ...recipient.identity, requestId: randomUUID(),
    replyTo: original.id, body: 'stale' }, b.adapter, {}, 202)
  await waitFor(async () => {
    const status = await b.post('message/status', { ...recipient.identity, messageId }, b.adapter)
    return status.deliveries[0].detail === 'remote-grant-expired'
  }, 'reply from a previous membership must stop retrying')
  assert.equal((await a.post('adapter/poll', sender.identity, a.adapter)).message, null)
})

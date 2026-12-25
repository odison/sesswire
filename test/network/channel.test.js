import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createServer as createTlsServer } from 'node:tls'
import { listen } from '../../src/network/channel.js'
import { loadIdentity } from '../../src/network/identity.js'

const host = '127.0.0.1'
const ack = ({ originNodeId, originMessageId }) => ({ type: 'message-ack', originNodeId, originMessageId, accepted: true })

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'sesswire-lan-channel-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sender = await loadIdentity(join(dir, 'sender'), randomUUID())
  const receiver = await loadIdentity(join(dir, 'receiver'), randomUUID())
  const channel = await listen({ host, port: 0, identity: sender, onFailure: assert.fail })
  t.after(() => channel.close())
  const peer = { nodeId: receiver.nodeId, fingerprint: receiver.fingerprint, grantId: randomUUID() }
  const frame = () => ({ type: 'message', originNodeId: sender.nodeId, originMessageId: randomUUID() })
  return { channel, peer, receiver, frame }
}

test('message connections are exclusive, bounded and reauthorize each frame', async t => {
  const { channel, peer, frame, receiver } = await fixture(t)
  const reservation = createServer().listen(0, host)
  await once(reservation, 'listening')
  const endpoint = { host, port: reservation.address().port }
  await new Promise(resolve => reservation.close(resolve))
  const handled = []
  let authorized = true
  const target = await listen({ ...endpoint, identity: receiver, onFailure: assert.fail,
    allowDirectory: () => authorized,
    handle(remote, address, message) {
      handled.push(message.originMessageId)
      return ack(message)
    } })
  t.after(() => target.close())
  const send = async message => (await channel.request(endpoint, message, peer)).reply
  const batch = Array.from({ length: 4 }, frame)
  const replies = await Promise.all(batch.map(send))
  assert.equal(replies.filter(reply => reply.keepAlive).length, 2)
  assert.deepEqual(replies.map(reply => reply.originMessageId), batch.map(message => message.originMessageId))
  for (let i = 0; i < 12; i++) {
    const message = { ...frame(), body: 'x'.repeat(32_768) }
    assert.equal((await send(message)).originMessageId, message.originMessageId)
  }
  authorized = false
  await assert.rejects(send(frame()), { code: 'peer-not-trusted' })
  assert.equal(handled.length, batch.length + 12)
})

test('only matching ACKs from a pinned peer opt in; legacy and stale ACKs never pollute the pool', async t => {
  const { channel, peer, frame, receiver } = await fixture(t)
  const sockets = new Set()
  let latest, handshakes = 0, mode = 'legacy'
  const server = createTlsServer({ key: receiver.key, cert: receiver.cert, requestCert: true,
    minVersion: 'TLSv1.3', ALPNProtocols: ['sesswire-peer/1'], rejectUnauthorized: false }, socket => {
    handshakes++
    latest = socket
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => sockets.delete(socket))
    let buffered = ''
    socket.on('data', chunk => {
      buffered += chunk.toString()
      if (!buffered.endsWith('\n')) return
      const reply = ack(JSON.parse(buffered))
      buffered = ''
      if (mode === 'legacy') return socket.end(JSON.stringify(reply) + '\n')
      if (mode === 'stale') reply.originMessageId = randomUUID()
      socket.write(JSON.stringify({ ...reply, keepAlive: true }) + '\n')
    })
  }).listen(0, host)
  await once(server, 'listening')
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    return new Promise(resolve => server.close(resolve))
  })
  const endpoint = { host, port: server.address().port }
  const send = () => channel.request(endpoint, frame(), peer)
  await send()
  await send()
  assert.equal(handshakes, 2)
  mode = 'modern'
  for (let i = 0; i < 16; i++) await send()
  assert.equal(handshakes, 3)
  peer.grantId = randomUUID()
  await send()
  assert.equal(handshakes, 4)
  mode = 'stale'
  await assert.rejects(send(), { code: 'peer-unreachable' })
  mode = 'modern'
  await send()
  assert.equal(handshakes, 5)
  const idleClosed = once(latest, 'close', { signal: AbortSignal.timeout(5000) })
  await assert.rejects(channel.request(endpoint, frame(), { ...peer, fingerprint: 'wrong' }), { code: 'peer-identity-mismatch' })
  await idleClosed
})

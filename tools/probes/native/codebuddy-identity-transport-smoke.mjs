import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Writable } from 'node:stream'
import test from 'node:test'
import { IdentityPeer } from './codebuddy-identity.mjs'

const secret = 'private-native-details'
const reply = (socket, frame) => socket.emit('data', Buffer.from(JSON.stringify(frame) + '\n'))

function transport(write) {
  const socket = new EventEmitter()
  socket.destroyed = false
  socket.writes = []
  socket.write = (text, done) => { const frame = JSON.parse(text); socket.writes.push(frame); write(socket, frame, done); return true }
  socket.destroy = () => { socket.destroyed = true; socket.emit('close') }
  return socket
}

test('identity peer correlates split replies and native notifications without exposing native error bodies', async () => {
  const updates = []
  const socket = transport((socket, frame, done) => {
    done()
    const bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { value: 1 } }) + '\n')
    socket.emit('data', bytes.subarray(0, 9)); socket.emit('data', bytes.subarray(9))
  })
  const peer = new IdentityPeer(socket, (...args) => updates.push(args))
  assert.deepEqual(await peer.request('bridge/initialize', {}), { value: 1 })
  reply(socket, { jsonrpc: '2.0', method: 'conversation/state', params: { safe: true } })
  assert.deepEqual(updates, [['conversation/state', { safe: true }]])
  peer.close()
  assert.equal(socket.destroyed, true)
  socket.emit('error', new Error(secret))
})

test('response success waits for write callback and write return, and callback error cannot become success', async () => {
  let complete
  const socket = transport((socket, frame, done) => { complete = done; reply(socket, { jsonrpc: '2.0', id: frame.id, result: {} }) })
  const peer = new IdentityPeer(socket, () => {})
  let settled = false
  const pending = peer.request('prompt/submit', {}).finally(() => { settled = true })
  await Promise.resolve()
  assert.equal(settled, false)
  complete(new Error(secret))
  await assert.rejects(pending, { code: 'native-write-failed' })
  assert.equal(socket.writes.length, 1)
  socket.emit('error', new Error(secret))
})

test('identity request timeout never retries and ignores a late success after close', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const socket = transport((_socket, _frame, done) => done())
  const peer = new IdentityPeer(socket, () => {})
  const pending = assert.rejects(peer.request('prompt/submit', {}), { code: 'native-request-timeout' })
  t.mock.timers.tick(2000)
  await pending
  peer.close()
  reply(socket, { jsonrpc: '2.0', id: '1', result: {} })
  assert.equal(socket.writes.length, 1)
})

test('malformed, unsolicited and oversized native frames close the peer with fixed errors', async () => {
  for (const [data, code] of [
    ['{bad}\n', 'native-invalid-frame'],
    [JSON.stringify({ jsonrpc: '2.0', id: 'wrong', result: secret }) + '\n', 'native-invalid-frame'],
    [JSON.stringify({ jsonrpc: '2.0', method: 'permission/respond', params: secret }) + '\n', 'native-invalid-frame'],
    [Buffer.from([255, 10]), 'native-invalid-frame'],
    ['x'.repeat(65537), 'native-frame-limit'],
  ]) {
    const socket = transport((_socket, _frame, done) => done())
    const peer = new IdentityPeer(socket, () => {})
    const pending = assert.rejects(peer.request('bridge/initialize', {}), error => error.code === code && !error.message.includes(secret))
    socket.emit('data', Buffer.from(data))
    await pending
    assert.equal(socket.destroyed, true)
  }
})

test('native JSON-RPC errors are reduced to a fixed local failure', async () => {
  const socket = transport((socket, frame, done) => {
    done(); reply(socket, { jsonrpc: '2.0', id: frame.id, error: { message: secret, data: { token: secret } } })
  })
  const peer = new IdentityPeer(socket, () => {})
  await assert.rejects(peer.request('conversation/attach', {}), error => error.code === 'native-request-error' && !String(error).includes(secret))
  peer.close()
})

test('real Writable callback plus emitted EPIPE and late errors cannot escape cleanup', async () => {
  const socket = new Writable({ write(_chunk, _encoding, done) { done(Object.assign(new Error(secret), { code: 'EPIPE' })) } })
  const peer = new IdentityPeer(socket, () => {})
  await assert.rejects(peer.request('prompt/submit', {}), { code: 'native-write-failed' })
  await new Promise(resolve => setImmediate(resolve))
  socket.emit('error', new Error(secret))
  assert.equal(socket.destroyed, true)
})

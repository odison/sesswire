import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import test from 'node:test'
import { AcpPeer } from './codebuddy-acp.mjs'

function fakeChild(onFrame) {
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stdin = new Writable({ write(chunk, _encoding, done) {
    onFrame(JSON.parse(chunk.toString()), child)
    done()
  } })
  return child
}

test('ACP correlates split responses and forwards only session updates', async () => {
  const updates = []
  const child = fakeChild((frame, host) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { sessionId: 'native-test' } }) + '\n'
    host.stdout.write(body.slice(0, 13))
    host.stdout.write(body.slice(13))
    host.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'native-test' } }) + '\n')
  })
  const peer = new AcpPeer(child, { onUpdate: update => updates.push(update) })
  assert.deepEqual(await peer.request('session/new', {}), { sessionId: 'native-test' })
  assert.deepEqual(updates, [{ sessionId: 'native-test' }])
  peer.close()
  await assert.rejects(peer.request('session/new', {}), /acp-closed/)
})

test('ACP timeout never resends a possibly handed off request', async () => {
  let count = 0
  const child = fakeChild(() => count++)
  const peer = new AcpPeer(child, { timeoutMs: 15 })
  await assert.rejects(peer.request('session/prompt', {}), /acp-response-timeout/)
  assert.equal(count, 1)
  assert.equal(peer.pending.size, 0)
  peer.close()
})

test('ACP native errors are redacted and process exit rejects pending work', async () => {
  const child = fakeChild((frame, host) => {
    if (frame.method === 'first') host.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: frame.id, error: { code: -32603, message: 'private-native-content' } }) + '\n')
  })
  const peer = new AcpPeer(child)
  await assert.rejects(peer.request('first', {}), error => error.message === 'acp-native-error')
  const pending = peer.request('second', {})
  child.emit('exit', 1)
  await assert.rejects(pending, /acp-process-exited/)
  assert.equal(peer.pending.size, 0)
})

test('ACP Writable EPIPE rejects once, contains the error event, and never resends', async () => {
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  let writes = 0
  child.stdin = new Writable({ write(_chunk, _encoding, done) {
    writes++
    const error = Object.assign(new Error('private-native-pipe-details'), { code: 'EPIPE' })
    done(error) // Real Writable invokes the callback AND emits error.
  } })
  const peer = new AcpPeer(child)
  await assert.rejects(peer.request('session/prompt', {}), error => error.message === 'acp-write-failed')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(peer.closed, true)
  assert.equal(peer.pending.size, 0)
  await assert.rejects(peer.request('session/prompt', {}), /acp-closed/)
  peer.close()
  child.stdin.emit('error', Object.assign(new Error('late-private-error'), { code: 'EPIPE' }))
  assert.equal(writes, 1)
})

test('ACP stream close and read errors release pending work without native details', async () => {
  for (const [stream, event, expected] of [['stdin', 'close', 'acp-write-closed'], ['stdout', 'close', 'acp-read-closed'], ['stdout', 'error', 'acp-read-failed']]) {
    const child = fakeChild(() => {})
    const peer = new AcpPeer(child)
    const pending = peer.request('initialize', {})
    child[stream].emit(event, new Error('private-stream-details'))
    await assert.rejects(pending, error => error.message === expected)
    assert.equal(peer.pending.size, 0)
    peer.close()
  }
})

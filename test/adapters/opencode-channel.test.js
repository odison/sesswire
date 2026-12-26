import assert from 'node:assert/strict'
import { once } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import { connect } from 'node:net'
import test from 'node:test'
import { connectWindow, listenForWindows } from '../../src/adapters/opencode/channel.js'

const binding = (generation = 1) => ({ nativeId: 'ses_A', bindingId: randomUUID(), generation })
async function fixture(t, options) {
  const endpoint = { instance: randomUUID(), secret: randomBytes(32).toString('hex') }
  const server = await listenForWindows({ ...endpoint, ...options })
  t.after(() => server.close())
  endpoint.port = server.port
  const open = async handler => {
    const window = await connectWindow(endpoint, handler)
    t.after(() => window.close())
    return window
  }
  return { server, endpoint, open }
}

test('unbound sessions report startup problems and arbitrary tool errors stay private', async t => {
  const { server, open } = await fixture(t)
  const w = await open(async () => { throw new Error('a'.repeat(64)) })
  w.problem('ses_A', 'router-upgrade-required')
  await w.bind({ ...binding(), nativeId: 'ses_B' })
  await assert.rejects(server.invoke('ses_A', 'sesswire_join', {}), /router-upgrade-required/)
  await assert.rejects(server.invoke('ses_B', 'sesswire_join', {}), /opencode-tool-failed/)
})

test('both sides must prove the same instance and private key before registration', async t => {
  const { server, endpoint } = await fixture(t)
  for (const wrong of [{ instance: randomUUID() }, { secret: randomBytes(32).toString('hex') }]) {
    await assert.rejects(connectWindow({ ...endpoint, ...wrong }, assert.fail), error => {
      assert.ok(!error.message.includes(endpoint.secret))
      return /channel/.test(error.message)
    })
  }
  await assert.rejects(server.invoke('ses_A', 'sesswire_join', {}), /no-open-window/)
})

test('tool calls follow the current owner and generation, with independent registrations', async t => {
  const { server, open } = await fixture(t)
  const a = binding(), b = { ...binding(), nativeId: 'ses_B' }
  const w1 = await open(async ({ nativeId, bindingId, generation, name, args }) => ({ nativeId, bindingId, generation, name, args }))
  const w2 = await open(async () => 'second')
  await w1.bind(a)
  await w1.bind(b)
  const args = { body: '中文\n' + '\x01'.repeat(16000), message_id: randomUUID() }
  assert.deepEqual(await server.invoke('ses_A', 'sesswire_reply', args), { ...a, name: 'sesswire_reply', args })
  await assert.rejects(server.invoke('ses_child', 'sesswire_join', {}), /no-open-window/)
  await assert.rejects(w2.bind(binding(1)), /binding/)
  const newer = binding(2)
  await w2.bind(newer)
  w1.release(a)
  assert.equal(await server.invoke('ses_A', 'sesswire_join', {}), 'second')
  assert.equal((await server.invoke('ses_B', 'sesswire_join', {})).nativeId, 'ses_B')
  w2.release(newer)
  await w2.bind({ ...binding(), nativeId: 'ses_C' })
  await assert.rejects(server.invoke('ses_A', 'sesswire_join', {}), /no-open-window/)
})

test('disconnect during a call is unknown and never forwarded to another window', async t => {
  const { server, open } = await fixture(t)
  const started = Promise.withResolvers()
  const w = await open(async () => { started.resolve(); return new Promise(() => {}) })
  await w.bind(binding())
  const result = server.invoke('ses_A', 'sesswire_send', {})
  await started.promise
  w.close()
  await assert.rejects(result, /unknown/)
  await assert.rejects(server.invoke('ses_A', 'sesswire_send', {}), /no-open-window/)
})

test('rejects excess connections, oversized frames and idle unauthenticated peers', { timeout: 5000 }, async t => {
  const { server, open } = await fixture(t, { maxConnections: 1, handshakeMs: 500 })
  const raw = () => connect({ host: '127.0.0.1', port: server.port }).on('error', () => {}).resume()
  const first = raw()
  await once(first, 'connect')
  await assert.rejects(open(assert.fail), /channel/)
  first.write('a'.repeat(2048))
  await once(first, 'close')
  await once(raw(), 'close')
  const w = await open(async () => 'ok')
  await w.bind(binding())
  await assert.rejects(server.invoke('ses_A', 'sesswire_send', { body: 'x'.repeat(256 * 1024) }), /too-large/)
  assert.equal(await server.invoke('ses_A', 'sesswire_join', {}), 'ok')
})

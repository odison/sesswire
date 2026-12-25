import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { Writable } from 'node:stream'
import test from 'node:test'
import { discoverExactEndpoint, initializeEndpoint, runAttachProbe } from './codebuddy-attach.mjs'

const pipe = String.raw`\\.\pipe\codebuddy-cli-bridge-` + randomUUID()
const secret = 'private-ipc-capability'
const waitTurn = () => new Promise(resolveWait => setImmediate(resolveWait))

async function fixture(t) {
  const prefix = 'sesswire-codebuddy-attach-smoke-'
  const root = await mkdtemp(join(tmpdir(), prefix))
  t.after(async () => {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()))
    assert.ok(basename(root).startsWith(prefix))
    await rm(root, { recursive: true, force: true })
  })
  const workspace = join(root, 'workspace')
  const other = join(root, 'other')
  const endpointDirectory = join(root, 'registry')
  await Promise.all([mkdir(workspace), mkdir(other), mkdir(endpointDirectory)])
  const record = (pid, overrides = {}) => ({ socket: pipe, token: secret, cwd: workspace, pid, updatedAt: 1, ...overrides })
  const put = (pid, overrides) => writeFile(join(endpointDirectory, `${pid}.json`), JSON.stringify(record(pid, overrides)))
  return { root, workspace, other, endpointDirectory, record, put }
}

function fakeConnection(onWrite = () => {}) {
  const socket = new EventEmitter()
  socket.writes = []
  socket.destroyCount = 0
  socket.write = (body, done) => {
    socket.writes.push(JSON.parse(body))
    onWrite(socket, done)
    return true
  }
  socket.destroy = () => { socket.destroyCount++; socket.emit('close') }
  const connect = endpoint => {
    assert.equal(endpoint, pipe)
    queueMicrotask(() => socket.emit('connect'))
    return socket
  }
  return { socket, connect }
}

function respond(socket, result) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 'init-1', result }) + '\n')
  socket.emit('data', body.subarray(0, 11))
  socket.emit('data', body.subarray(11))
}

const rejectedWith = code => error => error.message === code && error.code === code

test('discovery requires an exact cwd and never falls back to another live endpoint', async t => {
  const f = await fixture(t)
  await f.put(101, { cwd: f.other })
  await assert.rejects(discoverExactEndpoint({ ...f, isAlive: () => true }), rejectedWith('endpoint-not-found'))
  await assert.rejects(discoverExactEndpoint({ ...f, workspace: '.' }), rejectedWith('workspace-invalid'))
})

test('discovery rejects duplicate live endpoints but ignores dead PIDs, including old updatedAt', async t => {
  const f = await fixture(t)
  await f.put(101)
  await f.put(102, { updatedAt: 0 })
  await assert.rejects(discoverExactEndpoint({ ...f, isAlive: () => true }), rejectedWith('endpoint-ambiguous'))
  const endpoint = await discoverExactEndpoint({ ...f, isAlive: pid => pid === 102 })
  assert.equal(endpoint.pid, 102)
  assert.equal(endpoint.cwd, await realpath(f.workspace))
  await assert.rejects(discoverExactEndpoint({ ...f, isAlive: () => false }), rejectedWith('endpoint-not-found'))
  await f.put(101, { cwd: join(f.root, 'deleted-workspace') })
  assert.equal((await discoverExactEndpoint({ ...f, isAlive: pid => pid === 102 })).pid, 102)
})

test('discovery cannot ignore a possibly live PID when liveness is uncertain', async t => {
  const f = await fixture(t)
  await f.put(101)
  await f.put(102)
  await assert.rejects(discoverExactEndpoint({ ...f, isAlive: pid => pid === 101 ? true : undefined }), rejectedWith('registry-process-unverified'))
  const originalKill = process.kill
  try {
    process.kill = () => { throw Object.assign(new Error('private-denied-details'), { code: 'EPERM' }) }
    await assert.rejects(discoverExactEndpoint(f), rejectedWith('endpoint-ambiguous'))
    process.kill = () => { throw Object.assign(new Error('private-unknown-details'), { code: 'EINVAL' }) }
    await assert.rejects(discoverExactEndpoint(f), rejectedWith('registry-process-unverified'))
  } finally { process.kill = originalKill }
})

test('discovery canonicalizes a workspace junction alias', async t => {
  const f = await fixture(t)
  const alias = join(f.root, 'workspace-alias')
  await symlink(f.workspace, alias, process.platform === 'win32' ? 'junction' : 'dir')
  await f.put(101, { cwd: alias })
  assert.equal((await discoverExactEndpoint({ ...f, isAlive: () => true })).cwd, await realpath(f.workspace))
  assert.equal((await discoverExactEndpoint({ ...f, workspace: alias, isAlive: () => true })).cwd, await realpath(f.workspace))
})

test('discovery rejects non-local pipes and invalid schema before connecting', async t => {
  const f = await fixture(t)
  for (const socket of ['tcp://127.0.0.1:1234', String.raw`\\remote\pipe\codebuddy-cli-bridge-` + randomUUID(), pipe + '-suffix', ...['\n', '\r', '\r\n', '\u2028', '\u2029'].map(suffix => pipe + suffix)]) {
    await f.put(101, { socket })
    await assert.rejects(discoverExactEndpoint({ ...f, isAlive: () => true }), rejectedWith('registry-invalid-socket'))
  }
  for (const patch of [{ pid: 102 }, { pid: 0 }, { token: '' }, { updatedAt: '1' }, { updatedAt: null }, { cwd: '.' }]) {
    await f.put(101, patch)
    await assert.rejects(discoverExactEndpoint({ ...f, isAlive: () => true }), rejectedWith('registry-invalid-record'))
  }
})

test('discovery bounds registry files, entry counts, and its total deadline', async t => {
  const f = await fixture(t)
  await writeFile(join(f.endpointDirectory, '101.json'), ' '.repeat(16 * 1024 + 1))
  await assert.rejects(discoverExactEndpoint({ ...f, isAlive: () => true }), rejectedWith('registry-file-limit'))
  await f.put(101)
  await assert.rejects(discoverExactEndpoint({ ...f, timeoutMs: 10, isAlive: () => new Promise(resolveAlive => setTimeout(() => resolveAlive(true), 40)) }), rejectedWith('discovery-timeout'))
  await Promise.all(Array.from({ length: 128 }, (_, i) => f.put(102 + i)))
  await assert.rejects(discoverExactEndpoint({ ...f, isAlive: () => true }), rejectedWith('registry-entry-limit'))
})

test('discovery rejects a junction registry entry', async t => {
  const f = await fixture(t)
  await symlink(f.other, join(f.endpointDirectory, '101.json'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(discoverExactEndpoint({ ...f, isAlive: () => true }), rejectedWith('registry-invalid-entry'))
})

test('discovery rejects a symlink registry file', async t => {
  const f = await fixture(t)
  const target = join(f.root, 'record.json')
  await writeFile(target, JSON.stringify(f.record(101)))
  try { await symlink(target, join(f.endpointDirectory, '101.json'), 'file') } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') return t.skip('Windows file symlink privilege is unavailable')
    throw error
  }
  await assert.rejects(discoverExactEndpoint({ ...f, isAlive: () => true }), rejectedWith('registry-invalid-entry'))
})

test('attach sends exactly one initialize request, verifies the folder, and closes only its connection', async t => {
  const f = await fixture(t)
  const transport = fakeConnection((socket, done) => { done(); respond(socket, { protocolVersion: 1, workspace: { productName: 'CodeBuddy', folder: f.workspace } }) })
  const result = await initializeEndpoint(f.record(101), { workspace: f.workspace, connect: transport.connect })
  assert.deepEqual(result, { workspaceVerified: true })
  assert.deepEqual(transport.socket.writes, [{ jsonrpc: '2.0', id: 'init-1', method: 'bridge/initialize', params: { token: secret, protocolVersion: 1, client: { name: 'sesswire-disposable-probe', kind: 'standalone' } } }])
  assert.equal(transport.socket.destroyCount, 1)
  transport.socket.emit('error', new Error('late-private-error'))
})

test('attach fails closed for a missing, wrong, relative, or incompatible workspace response', async t => {
  const f = await fixture(t)
  const cases = [
    [{ protocolVersion: 1, workspace: { productName: 'CodeBuddy' } }, 'initialize-workspace-unverified'],
    [{ protocolVersion: 1, workspace: { productName: 'CodeBuddy', folder: f.other } }, 'initialize-workspace-mismatch'],
    [{ protocolVersion: 1, workspace: { productName: 'CodeBuddy', folder: '.' } }, 'initialize-workspace-unverified'],
    [{ protocolVersion: 2, workspace: { productName: 'CodeBuddy', folder: f.workspace } }, 'initialize-protocol-mismatch'],
  ]
  for (const [result, code] of cases) {
    const transport = fakeConnection((socket, done) => { done(); respond(socket, result) })
    await assert.rejects(initializeEndpoint(f.record(101), { workspace: f.workspace, connect: transport.connect }), rejectedWith(code))
    assert.equal(transport.socket.destroyCount, 1)
  }
})

test('connect and handshake share one timeout and never resend after late events', async t => {
  const f = await fixture(t)
  for (const connected of [false, true]) {
    const transport = fakeConnection((_socket, done) => done())
    const connect = connected ? transport.connect : () => transport.socket
    await assert.rejects(initializeEndpoint(f.record(101), { workspace: f.workspace, connect, timeoutMs: 15 }), rejectedWith('initialize-timeout'))
    transport.socket.emit('connect')
    transport.socket.emit('error', new Error('late-private-error'))
    assert.equal(transport.socket.writes.length, connected ? 1 : 0)
    assert.equal(transport.socket.destroyCount, 1)
  }
})

test('a discovery deadline prevents connecting after late liveness checks finish', async t => {
  const f = await fixture(t)
  await f.put(101)
  let connects = 0
  let release
  let started
  const checking = new Promise(resolveStarted => { started = resolveStarted })
  const pending = runAttachProbe({ ...f, timeoutMs: 50, isAlive: () => { started(); return new Promise(resolveAlive => { release = resolveAlive }) }, connect: () => { connects++ } })
  await checking
  assert.equal((await pending).failure, 'discovery-timeout')
  release(true)
  await waitTurn()
  assert.equal(connects, 0)
})

test('attach rejects responses received before its initialize write', async t => {
  const f = await fixture(t)
  const transport = fakeConnection()
  const connect = () => {
    queueMicrotask(() => { respond(transport.socket, { protocolVersion: 1, workspace: { productName: 'CodeBuddy', folder: f.workspace } }); transport.socket.emit('connect') })
    return transport.socket
  }
  await assert.rejects(initializeEndpoint(f.record(101), { workspace: f.workspace, connect }), rejectedWith('initialize-invalid-frame'))
  assert.equal(transport.socket.writes.length, 0)
})

test('attach contains real Writable callback EPIPE plus emitted and late errors', async t => {
  const f = await fixture(t)
  let writes = 0
  let destroys = 0
  const socket = new Writable({ write(_chunk, _encoding, done) { writes++; done(Object.assign(new Error('private-write-details'), { code: 'EPIPE' })) } })
  const originalDestroy = socket.destroy.bind(socket)
  socket.destroy = (...args) => { destroys++; return originalDestroy(...args) }
  const connect = () => { queueMicrotask(() => socket.emit('connect')); return socket }
  await assert.rejects(initializeEndpoint(f.record(101), { workspace: f.workspace, connect }), rejectedWith('initialize-write-failed'))
  await waitTurn()
  socket.emit('error', new Error('late-private-error'))
  assert.equal(writes, 1)
  assert.equal(destroys, 1)
})

test('attach handles synchronous write/connect throws, socket errors, and premature close', async t => {
  const f = await fixture(t)
  const thrown = fakeConnection()
  thrown.socket.write = () => { throw new Error('private-write-details') }
  await assert.rejects(initializeEndpoint(f.record(101), { workspace: f.workspace, connect: thrown.connect }), rejectedWith('initialize-write-failed'))
  await assert.rejects(initializeEndpoint(f.record(101), { workspace: f.workspace, connect: () => { throw new Error('private-connect-details') } }), rejectedWith('connect-failed'))
  for (const [event, code] of [['error', 'connect-failed'], ['close', 'connection-closed']]) {
    const transport = fakeConnection((socket, done) => { done(); socket.emit(event, new Error('private-transport-details')) })
    await assert.rejects(initializeEndpoint(f.record(101), { workspace: f.workspace, connect: transport.connect }), rejectedWith(code))
    assert.equal(transport.socket.destroyCount, 1)
  }
})

test('attach bounds frames and rejects malformed or unsolicited responses', async t => {
  const f = await fixture(t)
  for (const [data, code] of [
    ['x'.repeat(64 * 1024 + 1), 'initialize-frame-limit'],
    ['{broken-json}\n', 'initialize-invalid-frame'],
    [JSON.stringify({ jsonrpc: '2.0', id: 'wrong-id', result: {} }) + '\n', 'initialize-invalid-frame'],
    [JSON.stringify({ jsonrpc: '2.0', id: 'init-1', method: 'session/list' }) + '\n', 'initialize-invalid-frame'],
  ]) {
    const transport = fakeConnection((socket, done) => { done(); socket.emit('data', Buffer.from(data)) })
    await assert.rejects(initializeEndpoint(f.record(101), { workspace: f.workspace, connect: transport.connect }), rejectedWith(code))
    assert.equal(transport.socket.writes.length, 1)
  }
})

test('evidence redacts token, pipe, paths, and native error message/data', async t => {
  const f = await fixture(t)
  await f.put(101)
  for (const nativeError of [false, true]) {
    const transport = fakeConnection((socket, done) => {
      done()
      if (nativeError) socket.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 'init-1', error: { code: -32603, message: secret, data: { socket: pipe, path: f.workspace } } }) + '\n'))
      else respond(socket, { protocolVersion: 1, workspace: { productName: secret, folder: f.workspace } })
    })
    const evidence = await runAttachProbe({ ...f, isAlive: () => true, connect: transport.connect })
    assert.deepEqual(evidence, { product: 'codebuddy', interface: 'local-ipc-bridge-initialize', outcome: nativeError ? 'blocked' : 'attached', workspaceVerified: !nativeError, nativeProcessesStarted: 0, modelCalled: false, existingSessionsRead: false, ...(nativeError ? { failure: 'initialize-native-error' } : {}) })
    const text = JSON.stringify(evidence)
    for (const privateValue of [secret, pipe, f.workspace, 'message', 'data']) assert.equal(text.includes(privateValue), false)
  }
  const blocked = await runAttachProbe({ ...f, workspace: '.', isAlive: () => { throw new Error(secret) } })
  assert.equal(blocked.failure, 'workspace-invalid')
})

test('real Windows named pipe transport performs one initialize and disconnects', { skip: process.platform !== 'win32', timeout: 3000 }, async t => {
  const f = await fixture(t)
  await f.put(process.pid)
  const frames = []
  const clients = new Set()
  let sawClose
  const closed = new Promise(resolveClosed => { sawClose = resolveClosed })
  const server = createServer(socket => {
    clients.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => { clients.delete(socket); sawClose() })
    let buffer = ''
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8')
      const newline = buffer.indexOf('\n')
      if (newline === -1) return
      frames.push(JSON.parse(buffer.slice(0, newline)))
      buffer = buffer.slice(newline + 1)
      socket.write(JSON.stringify({ jsonrpc: '2.0', id: 'init-1', result: { protocolVersion: 1, workspace: { productName: 'CodeBuddy fake transport', folder: f.workspace } } }) + '\n')
    })
  })
  server.on('error', () => {})
  t.after(async () => {
    for (const socket of clients) socket.destroy()
    await new Promise(resolveClosed => server.close(resolveClosed))
  })
  await new Promise((resolveListening, reject) => {
    server.once('error', reject)
    server.listen(pipe, () => { server.removeListener('error', reject); resolveListening() })
  })
  assert.equal((await runAttachProbe(f)).outcome, 'attached')
  await closed
  assert.equal(frames.length, 1)
  assert.deepEqual(frames[0], { jsonrpc: '2.0', id: 'init-1', method: 'bridge/initialize', params: { token: secret, protocolVersion: 1, client: { name: 'sesswire-disposable-probe', kind: 'standalone' } } })
})

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { Writable } from 'node:stream'
import test from 'node:test'
import { runNewSessionProbe } from './codebuddy-session.mjs'

const pipe = String.raw`\\.\pipe\codebuddy-cli-bridge-` + randomUUID()
const secret = 'private-session-capability'
const waitTurn = () => new Promise(resolveWait => setImmediate(resolveWait))

async function fixture(t) {
  const prefix = 'sesswire-codebuddy-session-smoke-'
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
  const put = (pid, patch = {}) => writeFile(join(endpointDirectory, `${pid}.json`), JSON.stringify({
    socket: pipe, token: secret, cwd: workspace, pid, updatedAt: 1, ...patch,
  }))
  await put(101)
  const probe = patch => runNewSessionProbe({ workspace, endpointDirectory, isAlive: () => true, ...patch })
  return { root, workspace, other, endpointDirectory, put, probe }
}

function fakeConnection(onWrite = (_socket, _frame, done) => done()) {
  const socket = new EventEmitter()
  socket.writes = []
  socket.destroyCount = 0
  socket.write = (body, done) => {
    const frame = JSON.parse(body)
    socket.writes.push(frame)
    onWrite(socket, frame, done)
    return true
  }
  socket.destroy = () => { socket.destroyed = true; socket.destroyCount++; socket.emit('close') }
  const connect = endpoint => {
    assert.equal(endpoint, pipe)
    queueMicrotask(() => socket.emit('connect'))
    return socket
  }
  return { socket, connect }
}

function response(socket, id, result) {
  const frame = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
  socket.emit('data', frame.subarray(0, 11))
  socket.emit('data', frame.subarray(11))
}
const initialized = (socket, f) => response(socket, 'init-1', { protocolVersion: 1, workspace: { folder: f.workspace } })
const created = (socket, conversationId = randomUUID()) => response(socket, 'create-1', { conversationId })
const assertPrivate = (evidence, f) => {
  const output = JSON.stringify(evidence)
  for (const value of [secret, pipe, f.workspace, f.other, 'private-error-details', 'message', 'stack']) {
    assert.equal(output.includes(value), false, value)
  }
}

test('creates exactly once with empty params after verified initialize on its one socket', async t => {
  const f = await fixture(t)
  const conversationId = randomUUID()
  const transport = fakeConnection((socket, frame, done) => {
    done()
    if (frame.method === 'bridge/initialize') initialized(socket, f)
    else created(socket, conversationId)
  })
  const result = await f.probe({ connect: transport.connect })
  assert.deepEqual(result, {
    product: 'codebuddy', interface: 'local-ipc-bridge-new-session', outcome: 'created',
    workspaceVerified: true, creationAttempted: true, nativeProcessesStarted: 0, productLaunchInvoked: false,
    modelCalled: false, existingSessionsRead: false, nativeHookIdentityVerified: false, conversationId,
  })
  assert.deepEqual(transport.socket.writes, [
    { jsonrpc: '2.0', id: 'init-1', method: 'bridge/initialize', params: { token: secret, protocolVersion: 1, client: { name: 'sesswire-disposable-probe', kind: 'standalone' } } },
    { jsonrpc: '2.0', id: 'create-1', method: 'conversation/create', params: {} },
  ])
  assert.equal(transport.socket.destroyCount, 1)
  transport.socket.emit('connect')
  transport.socket.emit('error', new Error(secret))
  created(transport.socket)
  assert.equal(transport.socket.writes.length, 2)
  assertPrivate(result, f)
})

test('no create is written for unverified, mismatched, incompatible, or missing workspace folders', async t => {
  const f = await fixture(t)
  for (const [result, failure] of [
    [{ protocolVersion: 2, workspace: { folder: f.workspace } }, 'initialize-protocol-mismatch'],
    [{ protocolVersion: 1 }, 'initialize-workspace-unverified'],
    [{ protocolVersion: 1, workspace: {} }, 'initialize-workspace-unverified'],
    [{ protocolVersion: 1, workspace: { folder: '.' } }, 'initialize-workspace-unverified'],
    [{ protocolVersion: 1, workspace: { folder: f.other } }, 'initialize-workspace-mismatch'],
    [{ protocolVersion: 1, workspace: { folder: join(f.root, 'missing') } }, 'initialize-workspace-unverified'],
  ]) {
    const transport = fakeConnection((socket, _frame, done) => { done(); response(socket, 'init-1', result) })
    const evidence = await f.probe({ connect: transport.connect })
    assert.equal(evidence.outcome, 'blocked')
    assert.equal(evidence.failure, failure)
    assert.equal(evidence.creationAttempted, false)
    assert.equal(transport.socket.writes.length, 1)
    assert.equal(transport.socket.destroyCount, 1)
    assertPrivate(evidence, f)
  }
})

test('canonical workspace junction equality is required before create', async t => {
  const f = await fixture(t)
  const alias = join(f.root, 'workspace-alias')
  await symlink(f.workspace, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const transport = fakeConnection((socket, frame, done) => {
    done()
    if (frame.id === 'init-1') response(socket, frame.id, { protocolVersion: 1, workspace: { folder: alias } })
    else created(socket)
  })
  assert.equal((await f.probe({ workspace: alias, connect: transport.connect })).outcome, 'created')
})

test('discovery requires one exact live workspace and a local named pipe before connecting', async t => {
  const f = await fixture(t)
  let connects = 0
  const connect = () => { connects++; throw new Error(secret) }
  await f.put(101, { cwd: f.other })
  assert.equal((await f.probe({ connect })).failure, 'endpoint-not-found')
  await f.put(101)
  await f.put(102)
  assert.equal((await f.probe({ connect })).failure, 'endpoint-ambiguous')
  assert.equal((await f.probe({ connect, isAlive: () => false })).failure, 'endpoint-not-found')
  await f.put(101, { socket: 'tcp://127.0.0.1:1' })
  assert.equal((await f.probe({ connect })).failure, 'registry-invalid-socket')
  assert.equal(connects, 0)
})

test('a response cannot advance initialize before its write callback succeeds', async t => {
  const f = await fixture(t)
  let completeWrite
  let sawWrite
  const writing = new Promise(resolveWrite => { sawWrite = resolveWrite })
  const transport = fakeConnection((socket, _frame, done) => { completeWrite = done; initialized(socket, f); sawWrite() })
  const pending = f.probe({ connect: transport.connect })
  await writing
  await waitTurn()
  assert.equal(transport.socket.writes.length, 1)
  completeWrite(Object.assign(new Error(secret), { code: 'EPIPE' }))
  const result = await pending
  assert.equal(result.failure, 'initialize-write-failed')
  assert.equal(result.creationAttempted, false)
  transport.socket.emit('error', new Error(secret))
  assert.equal(transport.socket.writes.length, 1)
})

test('initialize timeout closes the owned socket and late callbacks cannot create', async t => {
  const f = await fixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let completeWrite
  let sawWrite
  const writing = new Promise(resolveWrite => { sawWrite = resolveWrite })
  const transport = fakeConnection((socket, _frame, done) => { completeWrite = done; initialized(socket, f); sawWrite() })
  const pending = f.probe({ connect: transport.connect })
  await writing
  t.mock.timers.tick(2000)
  const result = await pending
  assert.equal(result.failure, 'initialize-timeout')
  assert.equal(result.creationAttempted, false)
  completeWrite()
  initialized(transport.socket, f)
  transport.socket.emit('connect')
  transport.socket.emit('error', new Error(secret))
  await waitTurn()
  assert.equal(transport.socket.writes.length, 1)
  assert.equal(transport.socket.destroyCount, 1)
})

test('a missing create response is unknown, never resends, and closes its socket', async t => {
  const f = await fixture(t)
  const transport = fakeConnection((socket, frame, done) => { done(); if (frame.id === 'init-1') initialized(socket, f) })
  const result = await f.probe({ connect: transport.connect, createTimeoutMs: 20 })
  assert.equal(result.outcome, 'unknown')
  assert.equal(result.failure, 'create-timeout')
  assert.equal(result.creationAttempted, true)
  assert.equal(result.workspaceVerified, true)
  assert.equal(Object.hasOwn(result, 'conversationId'), false)
  created(transport.socket)
  transport.socket.emit('connect')
  transport.socket.emit('error', new Error(secret))
  await waitTurn()
  assert.equal(transport.socket.writes.length, 2)
  assert.equal(transport.socket.destroyCount, 1)
})

test('create write callback failure remains unknown even after a valid response', async t => {
  const f = await fixture(t)
  let completeWrite
  let sawCreate
  const writing = new Promise(resolveWrite => { sawCreate = resolveWrite })
  const transport = fakeConnection((socket, frame, done) => {
    if (frame.id === 'init-1') { done(); initialized(socket, f) }
    else { completeWrite = done; created(socket); sawCreate() }
  })
  let completed = false
  const pending = f.probe({ connect: transport.connect }).then(result => { completed = true; return result })
  await writing
  await waitTurn()
  assert.equal(completed, false)
  completeWrite(Object.assign(new Error(secret), { code: 'EPIPE' }))
  const result = await pending
  assert.equal(result.outcome, 'unknown')
  assert.equal(result.failure, 'create-write-failed')
  assert.equal(result.creationAttempted, true)
  assert.equal(Object.hasOwn(result, 'conversationId'), false)
  transport.socket.emit('error', new Error(secret))
  assert.equal(transport.socket.destroyCount, 1)
})

test('real Writable EPIPE callback and subsequent emitted errors are contained after create starts', async t => {
  const f = await fixture(t)
  const frames = []
  let destroys = 0
  const socket = new Writable({
    write(chunk, _encoding, done) {
      const frame = JSON.parse(chunk)
      frames.push(frame)
      if (frame.id === 'init-1') { done(); initialized(socket, f) }
      else done(Object.assign(new Error('private-error-details'), { code: 'EPIPE' }))
    },
  })
  const originalDestroy = socket.destroy.bind(socket)
  socket.destroy = (...args) => { destroys++; return originalDestroy(...args) }
  const connect = () => { queueMicrotask(() => socket.emit('connect')); return socket }
  const result = await f.probe({ connect })
  await waitTurn()
  socket.emit('error', new Error(secret))
  assert.equal(result.outcome, 'unknown')
  assert.equal(result.failure, 'create-write-failed')
  assert.equal(result.creationAttempted, true)
  assert.equal(frames.length, 2)
  assert.equal(destroys, 1)
  assertPrivate(result, f)
})

test('responses before initialize or during workspace verification cannot trigger create', async t => {
  const f = await fixture(t)
  const early = fakeConnection()
  const connect = () => { queueMicrotask(() => { initialized(early.socket, f); early.socket.emit('connect') }); return early.socket }
  assert.equal((await f.probe({ connect })).failure, 'initialize-invalid-frame')
  assert.equal(early.socket.writes.length, 0)
  for (const combined of [false, true]) {
    const transport = fakeConnection((socket, _frame, done) => {
      done()
      if (combined) socket.emit('data', Buffer.from(
        JSON.stringify({ jsonrpc: '2.0', id: 'init-1', result: { protocolVersion: 1, workspace: { folder: f.workspace } } }) + '\n' +
        JSON.stringify({ jsonrpc: '2.0', id: 'create-1', result: { conversationId: randomUUID() } }) + '\n'))
      else { initialized(socket, f); created(socket) }
    })
    const result = await f.probe({ connect: transport.connect })
    assert.equal(result.failure, 'initialize-invalid-frame')
    assert.equal(result.creationAttempted, false)
    await waitTurn()
    assert.equal(transport.socket.writes.length, 1)
  }
})

test('invalid conversation UUIDs produce sanitized unknown results', async t => {
  const f = await fixture(t)
  for (const conversationId of [undefined, null, 4, '', secret, randomUUID() + '\n', '{' + randomUUID() + '}']) {
    const transport = fakeConnection((socket, frame, done) => {
      done()
      if (frame.id === 'init-1') initialized(socket, f)
      else response(socket, frame.id, { conversationId, extraPrivateOutput: secret })
    })
    const result = await f.probe({ connect: transport.connect })
    assert.equal(result.failure, 'create-invalid-conversation-id')
    assert.equal(result.outcome, 'unknown')
    assert.equal(result.creationAttempted, true)
    assert.equal(Object.hasOwn(result, 'conversationId'), false)
    assert.equal(transport.socket.writes.length, 2)
    assertPrivate(result, f)
  }
})

test('native errors, malformed frames, unsolicited methods, and frame limits use fixed failures', async t => {
  const f = await fixture(t)
  for (const stage of ['initialize', 'create']) {
    const id = stage === 'create' ? 'create-1' : 'init-1'
    const json = value => JSON.stringify(value) + '\n'
    for (const [data, suffix] of [
      [json({ jsonrpc: '2.0', id, error: { code: -32603, message: secret, data: { path: f.workspace } } }), 'native-error'],
      ['x'.repeat(64 * 1024 + 1), 'frame-limit'],
      ['{broken-json}\n', 'invalid-frame'],
      [Buffer.from([0xff, 0x0a]), 'invalid-frame'],
      [json({ jsonrpc: '2.0', id: 'private-error-details', result: {} }), 'invalid-frame'],
      [json({ jsonrpc: '2.0', id, method: 'session/list' }), 'invalid-frame'],
      [json({ jsonrpc: '2.0', id, result: {}, error: {} }), 'invalid-frame'],
      [json({ jsonrpc: '2.0', id }), 'invalid-frame'],
    ]) {
      const transport = fakeConnection((socket, frame, done) => {
        done()
        if (stage === 'create' && frame.id === 'init-1') initialized(socket, f)
        else socket.emit('data', Buffer.from(data))
      })
      const result = await f.probe({ connect: transport.connect })
      assert.equal(result.failure, `${stage}-${suffix}`)
      assert.equal(result.outcome, stage === 'create' ? 'unknown' : 'blocked')
      assert.equal(result.creationAttempted, stage === 'create')
      assert.equal(transport.socket.writes.length, stage === 'create' ? 2 : 1)
      assert.equal(transport.socket.destroyCount, 1)
      assertPrivate(result, f)
    }
  }
})

test('connect, close, emitted errors, and thrown writes preserve attempted status', async t => {
  const f = await fixture(t)
  const failedConnect = await f.probe({ connect: () => { throw new Error(secret) } })
  assert.equal(failedConnect.failure, 'connect-failed')
  assert.equal(failedConnect.creationAttempted, false)
  for (const stage of ['initialize', 'create']) {
    for (const event of ['throw', 'error', 'close']) {
      const transport = fakeConnection((socket, frame, done) => {
        if (stage === 'create' && frame.id === 'init-1') { done(); initialized(socket, f); return }
        if (event === 'throw') throw new Error(secret)
        socket.emit(event, new Error(secret))
      })
      const result = await f.probe({ connect: transport.connect })
      const failure = event === 'throw' ? `${stage}-write-failed` : event === 'error'
        ? stage === 'create' ? 'create-transport-failed' : 'connect-failed'
        : stage === 'create' ? 'create-connection-closed' : 'connection-closed'
      assert.equal(result.failure, failure)
      assert.equal(result.creationAttempted, stage === 'create')
      assert.equal(result.outcome, stage === 'create' ? 'unknown' : 'blocked')
      assert.equal(transport.socket.destroyCount, 1)
      assertPrivate(result, f)
    }
  }
})

test('invalid timeouts, arbitrary commands, IDs, or prompt options fail before any write', async t => {
  const f = await fixture(t)
  let connects = 0
  const connect = () => { connects++; throw new Error(secret) }
  for (const timeout of [0, -1, NaN, Infinity, 2_147_483_648, '15']) {
    for (const key of ['timeoutMs', 'createTimeoutMs']) {
      const result = await f.probe({ connect, [key]: timeout })
      assert.equal(result.failure, 'timeout-invalid')
      assert.equal(result.creationAttempted, false)
    }
  }
  for (const patch of [{ conversationId: randomUUID() }, { sessionId: randomUUID() }, { method: 'conversation/submit' }, { prompt: secret }, { command: secret }, { params: {} }]) {
    assert.equal((await f.probe({ connect, ...patch })).failure, 'invalid-arguments')
  }
  assert.equal((await f.probe({ workspace: '.', connect })).failure, 'workspace-invalid')
  assert.equal((await runNewSessionProbe(null)).failure, 'invalid-arguments')
  assert.equal(connects, 0)
})

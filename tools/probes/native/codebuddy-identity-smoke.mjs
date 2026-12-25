import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { collectIdentityObservation } from './codebuddy-identity.mjs'

function fixture() {
  return {
    conversationId: randomUUID(),
    subscriptionId: randomUUID(),
    markerFile: resolve(tmpdir(), 'sesswire-observer-only', 'marker.txt'),
    ack: 'SESSWIRE-ACK-' + randomUUID(),
    toolUseIds: new Set(),
  }
}

function message(content, messageType = 'assistant', type = 'upsert') {
  return { type, message: { messageType, content } }
}

function readTool(state, patch = {}) {
  return { type: 'tool-call', tool: { name: 'Read', id: 'native-read-1', args: { file_path: state.markerFile }, ...patch } }
}

function notification(state, patch = {}) {
  return { conversationId: state.conversationId, subscriptionId: state.subscriptionId, ...patch }
}

function observe(state, patch) {
  collectIdentityObservation(state, notification(state, patch))
}

function assertNoPositiveObservation(state) {
  assert.equal(state.assistantAckObserved, undefined)
  assert.equal(state.sawRunning, undefined)
  assert.equal(state.turnSettled, undefined)
  assert.equal(state.permissionPending, undefined)
  assert.equal(state.questionPending, undefined)
  assert.equal(state.nativeError, undefined)
  assert.deepEqual([...state.toolUseIds], [])
}

test('only the exact attached conversation and subscription contribute observations', () => {
  const state = fixture()
  const payload = {
    state: { hasInflight: true, pendingPermissions: [{}], pendingQuestion: {}, error: {} },
    ops: [message([{ type: 'text', text: state.ack }, readTool(state)])],
  }
  for (const patch of [
    { conversationId: randomUUID() }, { conversationId: undefined }, { conversationId: null },
    { subscriptionId: randomUUID() }, { subscriptionId: undefined }, { subscriptionId: null },
  ]) {
    collectIdentityObservation(state, notification(state, { ...payload, ...patch }))
  }
  assertNoPositiveObservation(state)
  observe(state, payload)
  assert.equal(state.assistantAckObserved, true)
  assert.deepEqual([...state.toolUseIds], ['native-read-1'])
  assert.equal(state.sawRunning, true)
  assert.equal(state.permissionPending, true)
  assert.equal(state.questionPending, true)
  assert.equal(state.nativeError, true)
})

test('unbound subscriptions cannot seed observations before attach succeeds', () => {
  for (const subscriptionId of [null, undefined, '']) {
    const state = { ...fixture(), subscriptionId }
    observe(state, {
      state: { hasInflight: true, pendingPermissions: [{}] },
      ops: [message([{ type: 'text', text: state.ack }, readTool(state)])],
    })
    assertNoPositiveObservation(state)
  }
})

test('user, system, reasoning, and tool messages cannot provide ACK or Read identity', () => {
  const state = fixture()
  for (const messageType of ['user', 'system', 'reasoning', 'tool', 'Assistant', undefined, null]) {
    const op = message([{ type: 'text', text: state.ack }, readTool(state)])
    op.message.messageType = messageType
    observe(state, { ops: [op] })
  }
  assertNoPositiveObservation(state)
})

test('ACK must occur in assistant text rather than tool output or reasoning parts', () => {
  const state = fixture()
  observe(state, { ops: [message([
    { type: 'reasoning', text: state.ack },
    { type: 'thinking', text: state.ack },
    { type: 'tool-result', text: state.ack, content: [{ type: 'text', text: state.ack }] },
    { type: 'tool-output', text: state.ack },
    { type: 'tool-call', tool: { name: 'Read', id: 'unrelated', args: { file_path: join(tmpdir(), 'other.txt') }, result: state.ack, output: state.ack } },
    { type: 'image', text: state.ack },
    { type: 'text', text: 'The raw marker is different from the hidden acknowledgement.' },
  ])] })
  assertNoPositiveObservation(state)
  observe(state, { ops: [message([{ type: 'text', text: 'prefix ' + state.ack + ' suffix' }])] })
  assert.equal(state.assistantAckObserved, true)
  assert.deepEqual([...state.toolUseIds], [])
})

test('plain assistant content can acknowledge, while snapshots and remove ops cannot', () => {
  const state = fixture()
  observe(state, { messages: [{ messageType: 'assistant', content: state.ack }] })
  observe(state, { ops: [message(state.ack, 'assistant', 'remove')] })
  observe(state, { ops: [{ type: 'upsert', content: state.ack }, { type: 'upsert', message: null }] })
  assertNoPositiveObservation(state)
  observe(state, { ops: [message(state.ack)] })
  assert.equal(state.assistantAckObserved, true)
})

test('Read identity requires the exact native tool name, nonempty bounded ID, and absolute marker path', () => {
  const state = fixture()
  const tools = [
    readTool(state, { name: 'read' }),
    readTool(state, { name: 'Write' }),
    readTool(state, { id: '' }),
    readTool(state, { id: 'x'.repeat(257) }),
    readTool(state, { id: null }),
    readTool(state, { id: 1 }),
    readTool(state, { args: { file_path: 'marker.txt' } }),
    readTool(state, { args: { file_path: state.markerFile + '.other' } }),
    readTool(state, { args: { file_path: join(tmpdir(), 'different-observer-directory', 'marker.txt') } }),
    readTool(state, { args: { path: state.markerFile } }),
    readTool(state, { args: { file_path: null } }),
    readTool(state, { args: null }),
    { type: 'tool-call', tool: null },
    { type: 'tool-result', tool: { name: 'Read', id: 'not-a-call', args: { file_path: state.markerFile } } },
  ]
  observe(state, { ops: [message(tools)] })
  assertNoPositiveObservation(state)
  observe(state, { ops: [message([readTool(state)])] })
  observe(state, { ops: [message([readTool(state)])] })
  observe(state, { ops: [message([readTool(state, { id: 'x'.repeat(256) })])] })
  assert.deepEqual([...state.toolUseIds], ['native-read-1', 'x'.repeat(256)])
  assert.equal(state.assistantAckObserved, undefined)
})

test('lexically normalized absolute marker paths preserve the native Read ID', () => {
  const state = fixture()
  const lexical = join(state.markerFile, '..', 'marker.txt')
  observe(state, { ops: [message([readTool(state, { args: { file_path: lexical } })])] })
  assert.deepEqual([...state.toolUseIds], ['native-read-1'])
})

test('turn settlement requires observed running and the current inflight state', () => {
  const state = fixture()
  observe(state, { state: { hasInflight: false } })
  assert.notEqual(state.turnSettled, true)
  for (const hasInflight of ['true', 'false', 0, 1, null]) observe(state, { state: { hasInflight } })
  assert.notEqual(state.sawRunning, true)
  observe(state, { state: { hasInflight: true } })
  assert.equal(state.sawRunning, true)
  assert.notEqual(state.turnSettled, true)
  observe(state, { state: { hasInflight: false } })
  assert.equal(state.turnSettled, true)
  collectIdentityObservation(state, notification(state, { subscriptionId: randomUUID(), state: { hasInflight: true } }))
  assert.equal(state.turnSettled, true)
  observe(state, { state: { hasInflight: true } })
  assert.equal(state.turnSettled, false)
  observe(state, { state: { hasInflight: false } })
  assert.equal(state.turnSettled, true)
})

test('pending permission, question, and native error evidence is retained alongside positive evidence', () => {
  const state = fixture()
  observe(state, { state: { hasInflight: true } })
  observe(state, {
    state: { hasInflight: false, pendingPermissions: [{}], pendingQuestion: {}, error: {} },
    ops: [message([{ type: 'text', text: state.ack }, readTool(state)])],
  })
  assert.equal(state.assistantAckObserved, true)
  assert.deepEqual([...state.toolUseIds], ['native-read-1'])
  assert.equal(state.turnSettled, true)
  assert.equal(state.permissionPending, true)
  assert.equal(state.questionPending, true)
  assert.equal(state.nativeError, true)
  observe(state, { state: { pendingPermissions: [], pendingQuestion: null, error: null } })
  assert.equal(state.permissionPending, true)
  assert.equal(state.questionPending, true)
  assert.equal(state.nativeError, true)
})

test('empty pending fields and malformed observation envelopes do not create evidence', () => {
  const state = fixture()
  for (const params of [null, undefined, [], 'not-an-envelope', 4]) collectIdentityObservation(state, params)
  observe(state, { state: { pendingPermissions: [], pendingQuestion: null, error: null }, ops: null })
  observe(state, { state: { pendingPermissions: {}, pendingQuestion: [] }, ops: [{ type: 'upsert', message: { messageType: 'assistant', content: {} } }] })
  assertNoPositiveObservation(state)
})

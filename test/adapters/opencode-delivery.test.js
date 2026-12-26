import assert from 'node:assert/strict'
import test from 'node:test'
import { deliver, nativeMessageId } from '../../src/adapters/opencode/delivery.js'

const messageId = 'd648b0a1-0be8-415a-a338-9ed979fb0606'
const nativeId = 'ses_A'
const text = '[Sesswire message ' + messageId + ' from @ABCDE]\n保留正文\r\n🙂'
const id = 'msg_73b07721e5f2250b852716b65b'
const receipt = { id, sessionID: nativeId, type: 'user', delivery: 'queue', payload: { text } }

function fixture(handle = () => receipt) {
  const controller = new AbortController()
  const calls = []
  const client = { session: { prompt(...args) { calls.push(args); return handle(...args) } } }
  const options = { client, nativeId, text, messageId, signal: controller.signal, current: () => true }
  return { controller, calls, options }
}

test('OpenCode uses a stable native ID scoped to both the message and recipient', () => {
  assert.equal(nativeMessageId(messageId, nativeId), id)
  assert.match(id, /^msg_[0-9a-f]{26}$/)
  assert.notEqual(nativeMessageId(messageId, 'ses_B'), id)
  assert.notEqual(nativeMessageId('ffe0200f-1449-47e8-9d1c-87e999ad3299', nativeId), id)
})

test('OpenCode prompts the existing session once in queue mode and permits normal wakeup', async () => {
  const { options, calls } = fixture()
  const result = await deliver(options)
  assert.deepEqual(result, { outcome: 'accepted', evidence: 'opencode-queue-acknowledged' })
  assert.deepEqual(calls, [[{ sessionID: nativeId, id, text, delivery: 'queue' }, { signal: options.signal }]])
})

test('OpenCode fails closed before dispatch if the binding or native input is unavailable', async () => {
  for (const change of [
    () => ({ current: () => false }),
    () => ({ current: () => { throw new Error('private window detail') } }),
    () => ({ messageId: undefined }),
    () => ({ nativeId: '' }),
    controller => ({ current: () => { controller.abort(); return true } })
  ]) {
    const { options, controller, calls } = fixture()
    assert.deepEqual(await deliver({ ...options, ...change(controller) }),
      { outcome: 'failed', evidence: 'opencode-queue-not-started' })
    assert.equal(calls.length, 0)
  }
})

test('OpenCode uses the native receipt even if the window changes after submission', async () => {
  let open = true
  const { options, calls } = fixture(async () => { open = false; return receipt })
  assert.equal((await deliver({ ...options, current: () => open })).outcome, 'accepted')
  assert.equal(calls.length, 1)
})

test('OpenCode does not accept mismatched, missing or wrapped queue receipts or retry them', async () => {
  for (const value of [undefined, null, {}, { data: receipt }, { ...receipt, id: 'msg_wrong' },
    { ...receipt, sessionID: 'ses_B' }, { ...receipt, type: 'synthetic' }, { ...receipt, delivery: 'steer' },
    { ...receipt, payload: null }, { ...receipt, payload: { text: text + ' ' } }]) {
    const { options, calls } = fixture(() => value)
    assert.deepEqual(await deliver(options), { outcome: 'unknown', evidence: 'opencode-queue-invalid-receipt' })
    assert.equal(calls.length, 1)
  }
})

test('OpenCode reports declared prompt rejections without exposing native error details', async () => {
  for (const tag of ['InvalidRequestError', 'UnauthorizedError', 'SessionNotFoundError',
    'LocationNotFoundError', 'ConflictError', 'SkillLoadError']) {
    const error = Object.assign(new Error('private error detail'), { name: tag, _tag: tag })
    const { options, calls } = fixture(async () => { throw error })
    assert.deepEqual(await deliver(options), { outcome: 'failed', evidence: 'opencode-queue-rejected' })
    assert.equal(calls.length, 1)
  }
})

test('OpenCode never repeats a prompt after transport, timeout or unrecognized errors', async () => {
  for (const error of [new DOMException('timeout', 'AbortError'), new Error('SessionNotFoundError'), null,
    { name: 'ClientError', reason: 'Transport' }, { name: 'ClientError', reason: 'MalformedResponse' },
    { status: 409 }, { _tag: 'UnknownError' }]) {
    const { options, calls } = fixture(() => { throw error })
    assert.deepEqual(await deliver(options), { outcome: 'unknown', evidence: 'opencode-queue-result-unknown' })
    assert.equal(calls.length, 1)
  }
})

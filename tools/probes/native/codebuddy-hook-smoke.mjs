import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, mkdir, open, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { runHookRecorder } from './codebuddy-hook.mjs'

const secret = 'private-hook-input-output-transcript'
const script = fileURLToPath(new URL('./codebuddy-hook.mjs', import.meta.url))

async function fixture(t) {
  const prefix = 'sesswire-codebuddy-hook-smoke-'
  const root = await mkdtemp(join(tmpdir(), prefix))
  t.after(async () => {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()))
    assert.ok(basename(root).startsWith(prefix))
    await rm(root, { recursive: true, force: true })
  })
  const workspace = join(root, 'workspace')
  const evidenceRoot = join(root, 'evidence')
  await Promise.all([mkdir(workspace), mkdir(evidenceRoot)])
  const markerFile = join(workspace, 'SESSWIRE-DISPOSABLE-PROBE.txt')
  const otherFile = join(workspace, 'other.txt')
  await Promise.all([writeFile(markerFile, secret), writeFile(otherFile, secret)])
  const manifestFile = join(evidenceRoot, 'manifest.json')
  const observationFile = join(evidenceRoot, 'observation.json')
  const manifest = { version: 1, sessionId: randomUUID(), markerFile, observationFile, ack: 'SESSWIRE-CODEBUDDY-HOOK-ACK-' + randomUUID() }
  const putManifest = value => writeFile(manifestFile, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value))
  await putManifest(manifest)
  const event = {
    hook_event_name: 'PostToolUse', tool_name: 'Read', session_id: manifest.sessionId,
    tool_input: { file_path: markerFile, privateInput: secret }, tool_use_id: 'call-' + randomUUID(),
    tool_response: secret, transcript_path: join(workspace, secret), session: { id: manifest.sessionId, privateData: secret },
  }
  const run = input => runHookRecorder({ manifestFile, input: typeof input === 'object' && input !== null && !Buffer.isBuffer(input) && !input[Symbol.asyncIterator] ? JSON.stringify(input) : input })
  const absent = async () => assert.rejects(lstat(observationFile), error => error.code === 'ENOENT')
  return { root, workspace, evidenceRoot, markerFile, otherFile, manifestFile, observationFile, manifest, event, putManifest, run, absent }
}

function assertRedacted(result, f) {
  const text = JSON.stringify(result)
  for (const value of [secret, f.root, f.markerFile, f.observationFile, 'stack', 'transcript']) assert.equal(text.includes(value), false, value)
}

test('matching native root Read persists only the identity pair and returns the Hook acknowledgement', async t => {
  const f = await fixture(t)
  const result = await f.run(f.event)
  assert.equal(result.outcome, 'recorded')
  assert.deepEqual(JSON.parse(result.stdout), { suppressOutput: true, hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: f.manifest.ack } })
  assert.deepEqual(JSON.parse(await readFile(f.observationFile, 'utf8')), { sessionId: f.manifest.sessionId, toolUseId: f.event.tool_use_id })
  assertRedacted(result, f)
  assert.equal((await readFile(f.observationFile, 'utf8')).includes(secret), false)
})

test('exact duplicate receives the same acknowledgement while another tool call never overwrites evidence', async t => {
  const f = await fixture(t)
  const first = await f.run(f.event)
  const before = await readFile(f.observationFile)
  const duplicate = await f.run(f.event)
  assert.equal(duplicate.outcome, 'duplicate')
  assert.equal(duplicate.stdout, first.stdout)
  const conflict = await f.run({ ...f.event, tool_use_id: 'different-call' })
  assert.deepEqual(conflict, { outcome: 'blocked', stdout: '', failure: 'observation-conflict' })
  assert.deepEqual(await readFile(f.observationFile), before)
  assertRedacted(conflict, f)
})

test('every unrelated native event, ID, tool, path, or invalid tool-use ID is ignored without writing', async t => {
  const f = await fixture(t)
  for (const patch of [
    { hook_event_name: 'PreToolUse' }, { hook_event_name: 'PostToolUseFailure' }, { tool_name: 'read' }, { tool_name: 'Bash' },
    { session_id: randomUUID() }, { session_id: undefined },
    { tool_input: { file_path: f.otherFile } }, { tool_input: { file_path: '.' } }, { tool_input: {} }, { tool_input: null },
    { tool_input: { file_path: join(f.workspace, 'missing.txt') } },
    { tool_use_id: undefined }, { tool_use_id: '' }, { tool_use_id: 3 }, { tool_use_id: 'x'.repeat(257) },
    { tool_use_id: 'é'.repeat(129) }, { tool_use_id: 'call\nprivate' },
  ]) {
    const result = await f.run({ ...f.event, ...patch })
    assert.deepEqual(result, { outcome: 'ignored', stdout: '' })
    await f.absent()
  }
  // A parent/subagent-looking object never substitutes for the native session_id.
  assert.equal((await f.run({ ...f.event, session_id: randomUUID(), session: { id: f.manifest.sessionId, meta: { parentSessionId: f.manifest.sessionId } } })).outcome, 'ignored')
})

test('canonical marker aliases and Windows case differences still identify the exact marker', async t => {
  const f = await fixture(t)
  const alias = join(f.root, 'workspace-alias')
  await symlink(f.workspace, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const file_path = join(alias, basename(f.markerFile))
  const result = await f.run({ ...f.event, tool_input: { file_path: process.platform === 'win32' ? file_path.toUpperCase() : file_path } })
  assert.equal(result.outcome, 'recorded')
})

test('manifest validation is bounded, exact, and completed before consuming native input', async t => {
  const f = await fixture(t)
  const { ack: _omitted, ...withoutAck } = f.manifest
  for (const [manifest, failure] of [
    [{ ...f.manifest, version: 2 }, 'manifest-invalid'],
    [{ ...f.manifest, sessionId: randomUUID() + '\n' }, 'manifest-invalid'],
    [{ ...f.manifest, markerFile: '.' }, 'manifest-invalid'],
    [{ ...f.manifest, observationFile: '.' }, 'manifest-invalid'],
    [{ ...f.manifest, observationFile: join(f.workspace, 'observation.json') }, 'manifest-invalid'],
    [{ ...f.manifest, ack: secret }, 'manifest-invalid'],
    [{ ...f.manifest, ack: f.manifest.ack + '\n' }, 'manifest-invalid'],
    [{ ...f.manifest, privateData: secret }, 'manifest-invalid'],
    [withoutAck, 'manifest-invalid'], ['{broken-private-json}', 'manifest-invalid'],
    [Buffer.from([0xff]), 'manifest-invalid'], [' '.repeat(4097), 'manifest-limit'],
  ]) {
    await f.putManifest(manifest)
    let consumed = false
    async function* input() { consumed = true; yield JSON.stringify(f.event) }
    const result = await runHookRecorder({ manifestFile: f.manifestFile, input: input() })
    assert.equal(result.failure, failure)
    assert.equal(result.stdout, '')
    assert.equal(consumed, false)
    assertRedacted(result, f)
    await f.absent()
  }
  const manifestJson = JSON.stringify(f.manifest)
  await f.putManifest(manifestJson + ' '.repeat(4096 - Buffer.byteLength(manifestJson)))
  assert.equal((await f.run(f.event)).outcome, 'recorded')
})

test('stdin accepts the 64KiB byte boundary and rejects excess bytes or malformed JSON/UTF-8 without raw errors', async t => {
  const f = await fixture(t)
  const eventJson = JSON.stringify({ ...f.event, privateUnicode: 'é' })
  const exact = eventJson + ' '.repeat(65536 - Buffer.byteLength(eventJson))
  assert.equal((await f.run(exact)).outcome, 'recorded')
  await rm(f.observationFile)
  for (const [input, failure] of [
    [exact + ' ', 'input-limit'], [eventJson + 'é'.repeat(32768), 'input-limit'],
    ['{private-broken-json}', 'input-invalid'], [Buffer.from([0xff, 0x0a]), 'input-invalid'],
    ['[]', 'input-invalid'], ['null', 'input-invalid'],
  ]) {
    const result = await f.run(input)
    assert.equal(result.failure, failure)
    assert.equal(result.stdout, '')
    assertRedacted(result, f)
    await f.absent()
  }
})

test('bounded streaming stdin stops at excess input and contains stream errors', async t => {
  const f = await fixture(t)
  let chunks = 0
  let closed = false
  async function* tooMuch() {
    try {
      chunks++; yield Buffer.alloc(32768, 32)
      chunks++; yield Buffer.alloc(32769, 32)
      chunks++; yield Buffer.from(secret)
    } finally { closed = true }
  }
  const oversized = await f.run(tooMuch())
  assert.equal(oversized.failure, 'input-limit')
  assert.equal(chunks, 2)
  assert.equal(closed, true)
  async function* broken() { yield Buffer.from('{'); throw new Error(secret) }
  const failed = await f.run(broken())
  assert.equal(failed.failure, 'input-unavailable')
  assertRedacted(failed, f)
  await f.absent()
})

test('changed, oversized, malformed, and nonregular existing observations are never overwritten', async t => {
  const f = await fixture(t)
  for (const [content, failure] of [
    [JSON.stringify({ sessionId: randomUUID(), toolUseId: f.event.tool_use_id }), 'observation-conflict'],
    [JSON.stringify({ sessionId: f.manifest.sessionId, toolUseId: f.event.tool_use_id, privateData: secret }), 'observation-invalid'],
    ['{broken-private-json}', 'observation-invalid'],
    [' '.repeat(4097), 'observation-limit'],
  ]) {
    await writeFile(f.observationFile, content)
    const result = await f.run(f.event)
    assert.equal(result.failure, failure)
    assert.equal(result.stdout, '')
    assert.equal(await readFile(f.observationFile, 'utf8'), content)
    assertRedacted(result, f)
  }
  await rm(f.observationFile)
  await mkdir(f.observationFile)
  const directory = await f.run(f.event)
  assert.equal(directory.failure, 'observation-invalid')
  assert.equal(directory.stdout, '')
  assert.equal((await lstat(f.observationFile)).isDirectory(), true)
})

test('an existing observation symlink is rejected without changing its target', async t => {
  const f = await fixture(t)
  const target = join(f.evidenceRoot, 'linked-target.json')
  const contents = JSON.stringify({ sessionId: f.manifest.sessionId, toolUseId: f.event.tool_use_id })
  await writeFile(target, contents)
  try { await symlink(target, f.observationFile, 'file') } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') return t.skip('Windows file symlink privilege is unavailable')
    throw error
  }
  assert.equal((await f.run(f.event)).failure, 'observation-invalid')
  assert.equal(await readFile(target, 'utf8'), contents)
})

test('a missing marker blocks acknowledgement and exactly 256 bytes of tool-use ID remain supported', async t => {
  const f = await fixture(t)
  assert.equal((await f.run({ ...f.event, tool_use_id: 'x'.repeat(256) })).outcome, 'recorded')
  await rm(f.observationFile)
  await rm(f.markerFile)
  const result = await f.run(f.event)
  assert.deepEqual(result, { outcome: 'blocked', stdout: '', failure: 'marker-unavailable' })
  await f.absent()
})

test('concurrent distinct native tool calls cannot change the winning observation', async t => {
  const f = await fixture(t)
  const otherId = 'other-' + randomUUID()
  const results = await Promise.all([f.run(f.event), f.run({ ...f.event, tool_use_id: otherId })])
  assert.equal(results.filter(result => result.outcome === 'recorded').length, 1)
  assert.equal(results.filter(result => result.stdout !== '').length, 1)
  const persisted = JSON.parse(await readFile(f.observationFile, 'utf8'))
  assert.equal(persisted.sessionId, f.manifest.sessionId)
  assert.ok([f.event.tool_use_id, otherId].includes(persisted.toolUseId))
  assert.equal(Object.keys(persisted).length, 2)
})

test('a partial observation write cannot acknowledge or be overwritten by a retry', async t => {
  const f = await fixture(t)
  const handle = await open(f.markerFile, 'r')
  const prototype = Object.getPrototypeOf(handle)
  const originalWrite = prototype.writeFile
  await handle.close()
  t.mock.method(prototype, 'writeFile', async function () {
    await originalWrite.call(this, '{"sessionId":')
    throw new Error(secret)
  })
  let failed
  try { failed = await f.run(f.event) } finally { t.mock.restoreAll() }
  assert.deepEqual(failed, { outcome: 'blocked', stdout: '', failure: 'observation-unavailable' })
  const partial = await readFile(f.observationFile, 'utf8')
  assert.equal(partial, '{"sessionId":')
  const retried = await f.run(f.event)
  assert.deepEqual(retried, { outcome: 'blocked', stdout: '', failure: 'observation-invalid' })
  assert.equal(await readFile(f.observationFile, 'utf8'), partial)
  assertRedacted(failed, f)
  assertRedacted(retried, f)
})

test('CLI emits acknowledgement only for a match and fixed redacted failures otherwise', async t => {
  const f = await fixture(t)
  const invoke = (args, input) => spawnSync(process.execPath, [script, ...args], { input, encoding: 'utf8', windowsHide: true })
  const ignored = invoke([f.manifestFile], JSON.stringify({ ...f.event, session_id: randomUUID() }))
  assert.equal(ignored.status, 0)
  assert.equal(ignored.stdout, '')
  assert.equal(ignored.stderr, '')
  const matched = invoke([f.manifestFile], JSON.stringify(f.event))
  assert.equal(matched.status, 0)
  assert.equal(matched.stderr, '')
  assert.equal(JSON.parse(matched.stdout).hookSpecificOutput.updatedToolOutput, f.manifest.ack)
  const malformed = invoke([f.manifestFile], secret)
  assert.equal(malformed.status, 1)
  assert.equal(malformed.stdout, '')
  assert.equal(malformed.stderr, 'input-invalid\n')
  const invalidArgs = invoke(['.'], secret)
  assert.equal(invalidArgs.status, 1)
  assert.equal(invalidArgs.stdout, '')
  assert.equal(invalidArgs.stderr, 'invalid-arguments\n')
  for (const result of [ignored, matched, malformed, invalidArgs]) assertRedacted({ stdout: result.stdout, stderr: result.stderr }, f)
})

test('invalid API arguments are sanitized without a rejected promise', async () => {
  for (const options of [undefined, null, [], {}, { manifestFile: '.', input: secret }, { manifestFile: '.', input: secret, command: secret }]) {
    assert.deepEqual(await runHookRecorder(options), { outcome: 'blocked', stdout: '', failure: 'invalid-arguments' })
  }
})

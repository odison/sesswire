import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { runHookRecorder } from './codebuddy-hook.mjs'

const script = fileURLToPath(new URL('./codebuddy-hook.mjs', import.meta.url))
const privateText = 'unrelated-private-transcript'

async function fixture(t) {
  const prefix = 'sesswire-codebuddy-mcp-hook-'
  const root = await mkdtemp(join(tmpdir(), prefix))
  t.after(async () => {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()))
    assert.ok(basename(root).startsWith(prefix))
    await rm(root, { recursive: true, force: true })
  })
  const manifestFile = join(root, 'manifest.json')
  const observationFile = join(root, 'observation.json')
  const manifest = {
    version: 2, sessionId: randomUUID(), toolName: 'mcp__sesswireprobe123__ping',
    marker: 'SESSWIRE-MCP-INPUT-' + randomUUID(), rawOutput: 'SESSWIRE-MCP-RAW-' + randomUUID(),
    observationFile, ack: 'SESSWIRE-CODEBUDDY-HOOK-ACK-' + randomUUID(),
  }
  const putManifest = value => writeFile(manifestFile, JSON.stringify(value))
  await putManifest(manifest)
  const event = {
    hook_event_name: 'PostToolUse', session_id: manifest.sessionId,
    tool_name: manifest.toolName, tool_use_id: 'call_' + randomUUID(),
    tool_input: { marker: manifest.marker }, tool_response: [{ type: 'text', text: manifest.rawOutput }],
    transcript_path: privateText, session: { privateText },
  }
  const run = event => runHookRecorder({ manifestFile, input: typeof event === 'string' || Buffer.isBuffer(event) ? event : JSON.stringify(event) })
  const absent = () => assert.rejects(lstat(observationFile), error => error.code === 'ENOENT')
  return { root, manifestFile, observationFile, manifest, event, run, putManifest, absent }
}

test('MCP Hook matches native identity, exact arguments and raw content before acknowledging', async t => {
  const f = await fixture(t)
  const result = await f.run(f.event)
  assert.equal(result.outcome, 'recorded')
  assert.deepEqual(JSON.parse(result.stdout), { suppressOutput: true, hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: f.manifest.ack } })
  assert.deepEqual(JSON.parse(await readFile(f.observationFile, 'utf8')), { sessionId: f.manifest.sessionId, toolUseId: f.event.tool_use_id })
  assert.equal(JSON.stringify(result).includes(privateText), false)
  assert.equal((await readFile(f.observationFile, 'utf8')).includes(f.manifest.rawOutput), false)
})

test('MCP Hook rejects other sessions, tool projections, arguments and non-array response wrappers', async t => {
  const f = await fixture(t)
  for (const patch of [
    { hook_event_name: 'PreToolUse' }, { session_id: randomUUID() }, { session_id: undefined },
    { tool_name: 'mcp_call_tool' }, { tool_name: 'mcp__sesswireprobe123__ping_other' },
    { tool_input: { marker: randomUUID() } }, { tool_input: { marker: f.manifest.marker, extra: true } },
    { tool_input: { toolName: f.manifest.toolName, params: { marker: f.manifest.marker } } },
    { tool_response: f.manifest.rawOutput }, { tool_response: { content: f.event.tool_response } },
    { tool_response: [{ type: 'text', text: 'different-output' }] },
    { tool_response: [{ type: 'text', text: f.manifest.rawOutput, extra: true }] },
    { tool_response: [...f.event.tool_response, ...f.event.tool_response] },
    { tool_use_id: '' }, { tool_use_id: 'x'.repeat(257) }, { tool_use_id: 'é'.repeat(129) }, { tool_use_id: 'call\nprivate' },
  ]) {
    assert.deepEqual(await f.run({ ...f.event, ...patch }), { outcome: 'ignored', stdout: '' })
    await f.absent()
  }
})

test('MCP identity duplicates acknowledge the same pair and conflicting calls cannot overwrite it', async t => {
  const f = await fixture(t)
  const first = await f.run(f.event)
  const before = await readFile(f.observationFile)
  assert.deepEqual(await f.run(f.event), { ...first, outcome: 'duplicate' })
  assert.deepEqual(await f.run({ ...f.event, tool_use_id: 'another-call' }), { outcome: 'blocked', stdout: '', failure: 'observation-conflict' })
  assert.deepEqual(await readFile(f.observationFile), before)
})

test('MCP manifests do not allow arbitrary tool names, markers, ACKs or extra fields', async t => {
  const f = await fixture(t)
  for (const patch of [
    { version: 3 }, { toolName: 'Read' }, { toolName: 'mcp__server__other' }, { toolName: 'mcp__server__ping$' },
    { marker: 'arbitrary' }, { rawOutput: 'arbitrary' }, { ack: f.manifest.rawOutput },
    { extra: privateText }, { markerFile: f.root }, { observationFile: join(dirname(f.root), 'escape.json') },
  ]) {
    await f.putManifest({ ...f.manifest, ...patch })
    let consumed = false
    async function* input() { consumed = true; yield JSON.stringify(f.event) }
    const result = await runHookRecorder({ manifestFile: f.manifestFile, input: input() })
    assert.equal(result.failure, 'manifest-invalid')
    assert.equal(result.stdout, '')
    assert.equal(consumed, false)
    await f.absent()
  }
})

test('MCP malformed and oversized input never exposes private payloads or returns ACK', async t => {
  const f = await fixture(t)
  for (const [input, failure] of [[privateText, 'input-invalid'], [Buffer.from([0xff]), 'input-invalid'], [' '.repeat(65537), 'input-limit']]) {
    assert.deepEqual(await f.run(input), { outcome: 'blocked', stdout: '', failure })
    await f.absent()
  }
})

test('MCP native Hook CLI returns the independent ACK and persists only IDs', async t => {
  const f = await fixture(t)
  const result = spawnSync(process.execPath, [script, f.manifestFile], { input: JSON.stringify(f.event), encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 0)
  assert.equal(result.stderr, '')
  assert.equal(JSON.parse(result.stdout).hookSpecificOutput.updatedToolOutput, f.manifest.ack)
  assert.equal(result.stdout.includes(f.manifest.rawOutput), false)
})

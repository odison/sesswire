import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

const root = await mkdtemp(join(tmpdir(), 'sesswire-codex-smoke-'))
const log = join(root, 'events.jsonl')
const child = spawn(process.execPath, [fileURLToPath(new URL('./codex.mjs', import.meta.url)), log], {
  stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
})
const closed = once(child, 'close')
const responses = new Map()
const output = createInterface({ input: child.stdout })
let sequence = 0
let stderrBytes = 0
let forcedCleanup = false
child.stderr.on('data', chunk => { stderrBytes += chunk.length })
output.on('line', line => {
  const value = JSON.parse(line)
  const pending = responses.get(value.id)
  if (pending) {
    clearTimeout(pending.timer)
    responses.delete(value.id)
    pending.resolve(value)
  }
})
function raw(line, id) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      responses.delete(id)
      reject(new Error('Raw probe response timed out'))
    }, 7000)
    responses.set(id, { resolve, timer })
    child.stdin.write(line + '\n')
  })
}
function request(method, params, envelope = {}) {
  const id = ++sequence
  return raw(JSON.stringify({ jsonrpc: '2.0', id, method, params, ...envelope }), id)
}
const call = (name, args, rootMeta, paramsMeta) => request('tools/call', {
  name, arguments: args, ...(paramsMeta === undefined ? {} : { _meta: paramsMeta })
}, rootMeta === undefined ? {} : { _meta: rootMeta })
const identity = response => JSON.parse(response.result.content[0].text)

try {
  assert.equal((await request('initialize', { protocolVersion: '2025-11-25' })).result.serverInfo.name, 'sesswire-probe')
  assert.deepEqual((await request('ping')).result, {})
  const listed = (await request('tools/list')).result.tools
  assert.deepEqual(listed.map(value => value.name), ['sesswire_identity', 'sesswire_wait'])
  assert.equal(listed[1].inputSchema.properties.milliseconds.maximum, 5000)
  assert.equal((await request('unsupported')).error.code, -32601)
  assert.equal((await raw('{invalid-json', null)).error.code, -32700)
  assert.equal((await raw('null', null)).error.code, -32600)

  const first = await call('sesswire_identity', {}, { threadId: 'root-thread', sessionId: 'root-session', ignored: 'SYNTHETIC-DO-NOT-LOG' })
  assert.equal(first.result.isError, false)
  assert.equal(identity(first).threadId, 'root-thread')
  assert.equal(identity(first).sessionId, 'root-session')
  const params = await call('sesswire_identity', {}, undefined, { threadId: 'params-thread', windowId: 'params-window' })
  assert.equal(identity(params).threadId, 'params-thread')
  assert.equal(identity(params).windowId, 'params-window')
  const merged = identity(await call('sesswire_identity', {}, { threadId: 'same-thread', itemId: 'root-item' },
    { threadId: 'same-thread', sessionId: 'params-session' }))
  assert.equal(merged.itemId, 'root-item')
  assert.equal(merged.sessionId, 'params-session')
  const conflicted = await call('sesswire_identity', {}, { threadId: 'same-thread', itemId: 'item-a' },
    { threadId: 'same-thread', itemId: 'item-b', windowId: 'must-be-invalidated' })
  assert.equal(conflicted.result.isError, true)
  assert.equal(identity(conflicted).conflict, true)
  for (const key of ['threadId', 'sessionId', 'windowId', 'itemId']) assert.equal(key in identity(conflicted), false)
  const missing = await call('sesswire_identity', {}, { sessionId: 'session-without-thread', threadId: 17 })
  assert.equal(missing.result.isError, true)
  assert.equal('threadId' in identity(missing), false)

  for (const milliseconds of [-1, 5001, 0.5, '1', null]) {
    assert.equal((await call('sesswire_wait', { milliseconds }, { threadId: 'wait-thread' })).error.code, -32602)
  }
  assert.equal((await call('sesswire_wait', null, { threadId: 'wait-thread' })).error.code, -32602)
  const instantStart = performance.now()
  assert.equal((await call('sesswire_wait', { milliseconds: 0 }, { threadId: 'wait-thread' })).result.isError, false)
  assert.ok(performance.now() - instantStart < 1000, 'Zero delay was unexpectedly slow')
  const defaultStart = performance.now()
  await call('sesswire_wait', {}, { threadId: 'wait-thread' })
  const defaultMilliseconds = performance.now() - defaultStart
  assert.ok(defaultMilliseconds >= 900 && defaultMilliseconds < 3000, 'Default wait was not approximately one second')
  const boundedStart = performance.now()
  const bounded = call('sesswire_wait', { milliseconds: 5000 }, { threadId: 'wait-thread' })
  const pingStart = performance.now()
  assert.deepEqual((await request('ping')).result, {})
  assert.ok(performance.now() - pingStart < 1000, 'Bounded wait blocked unrelated requests')
  await bounded
  const boundedMilliseconds = performance.now() - boundedStart
  assert.ok(boundedMilliseconds >= 4900 && boundedMilliseconds < 6500, 'Maximum wait was outside its bound')

  const rawLog = await readFile(log, 'utf8')
  assert.ok(!rawLog.includes('SYNTHETIC-DO-NOT-LOG'))
  const events = rawLog.trim().split('\n').map(JSON.parse)
  assert.equal(events.length, 8)
  const allowed = new Set(['at', 'event', 'conflict', 'threadId', 'sessionId', 'windowId', 'itemId'])
  for (const event of events) {
    assert.ok(Object.keys(event).every(key => allowed.has(key)))
    assert.equal(typeof event.conflict, 'boolean')
    assert.ok(['sesswire_identity', 'sesswire_wait'].includes(event.event))
    for (const key of ['threadId', 'sessionId', 'windowId', 'itemId']) {
      if (key in event) assert.equal(typeof event[key], 'string')
    }
  }
  child.stdin.end()
  const [code, signal] = await Promise.race([closed, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('Raw probe did not exit on stdin EOF')), 1500)
    timer.unref()
  })])
  assert.equal(code, 0)
  assert.equal(signal, null)
  assert.equal(stderrBytes, 0)
  await writeFile(join(root, 'summary.json'), JSON.stringify({
    scope: 'synthetic-raw-protocol-only', pid: child.pid, events: events.length,
    defaultMilliseconds, boundedMilliseconds, naturalExit: true
  }, null, 2) + '\n')
  console.log('PASS: synthetic raw Codex identity, conflict, bounded waits, and natural EOF exit. Evidence: ' + root)
} finally {
  for (const pending of responses.values()) clearTimeout(pending.timer)
  if (child.exitCode === null && child.signalCode === null) {
    forcedCleanup = true
    child.kill('SIGKILL')
    await closed
  }
  output.close()
  if (forcedCleanup) console.error('Raw smoke required forced child cleanup')
}

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const root = await mkdtemp(join(tmpdir(), 'sesswire-channel-smoke-'))
const log = join(root, 'events.jsonl')
const ready = join(root, 'ready.json')
const client = new Client({ name: 'sesswire-smoke', version: '0.1.0' })
const notifications = []
client.fallbackNotificationHandler = value => { notifications.push(value) }
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('./channel.mjs', import.meta.url)), log, ready],
  stderr: 'pipe'
})
let stderrBytes = 0
transport.stderr.on('data', chunk => { stderrBytes += chunk.length })
let child
let closed
let endpoint
const forcedSignals = []
function send(body, headers = {}, method = 'POST', path = '/in') {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port: endpoint.port, path, method,
      headers: { 'content-type': 'application/json', ...headers }
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.setTimeout(2000, () => req.destroy(new Error('Local HTTP smoke timed out')))
    req.end(body)
  })
}

try {
  await client.connect(transport)
  // In the pinned SDK, close() can escalate to SIGTERM/SIGKILL. Record that
  // path so a forced exit cannot accidentally pass this lifecycle check.
  child = transport._process
  assert.ok(child?.pid)
  closed = once(child, 'close')
  const kill = child.kill.bind(child)
  child.kill = signal => { forcedSignals.push(signal); return kill(signal) }
  for (let i = 0; i < 50; i++) {
    try { endpoint = JSON.parse(await readFile(ready, 'utf8')); break } catch { await delay(50) }
  }
  assert.ok(Number.isInteger(endpoint?.port) && endpoint.port > 0, 'Probe did not produce readiness data')
  assert.deepEqual(Object.keys(endpoint).sort(), ['pid', 'port'])
  assert.equal(endpoint.pid, child.pid)
  assert.deepEqual(client.getServerCapabilities(), { experimental: { 'claude/channel': {} }, tools: {} })
  assert.deepEqual((await client.listTools()).tools.map(value => value.name), ['observe'])
  const payload = JSON.stringify({ message_id: 'sesswire-smoke-1', text: 'Disposable transport test' })
  assert.equal((await send(payload, { origin: 'https://example.invalid' })).status, 403)
  assert.equal((await send(payload, { host: 'example.invalid' })).status, 403)
  assert.equal((await send(payload, { host: '127.0.0.1:1' })).status, 403)
  assert.equal((await send('', {}, 'GET')).status, 404)
  assert.equal((await send(payload, {}, 'POST', '/elsewhere')).status, 404)
  assert.equal((await send('null')).status, 400)
  assert.equal((await send('{')).status, 400)
  assert.equal((await send(JSON.stringify({ message_id: 'invalid-marker', text: 'x' }))).status, 400)
  assert.equal((await send(JSON.stringify({ message_id: 'sesswire-too-long', text: 'x'.repeat(4097) }))).status, 400)
  assert.equal((await send('x'.repeat(8193))).status, 413)
  const result = await send(payload)
  assert.equal(result.status, 202)
  assert.deepEqual(result.value, { message_id: 'sesswire-smoke-1', evidence: 'transport-write', native_receipt: 'unknown' })
  for (let i = 0; i < 20 && notifications.length === 0; i++) await delay(10)
  assert.deepEqual(notifications, [{
    jsonrpc: '2.0',
    method: 'notifications/claude/channel',
    params: { content: 'Disposable transport test', meta: { message_id: 'sesswire-smoke-1' } }
  }])
  const events = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.deepEqual(events.map(value => value.event), ['http-ingress', 'channel-transport-write'])
  for (const event of events) {
    assert.deepEqual(Object.keys(event).sort(), ['at', 'event', 'messageId'])
    assert.equal(event.messageId, 'sesswire-smoke-1')
  }
  assert.ok(!events.some(value => value.event === 'model-observation-tool'))
  await client.close()
  const [code, signal] = await closed
  assert.deepEqual(forcedSignals, [], 'SDK forced process cleanup masked a lifecycle failure')
  assert.equal(code, 0)
  assert.equal(signal, null)
  assert.equal(stderrBytes, 0)
  assert.throws(() => process.kill(endpoint.pid, 0), { code: 'ESRCH' })
  await assert.rejects(send(payload), error => error.code === 'ECONNREFUSED')
  await writeFile(join(root, 'summary.json'), JSON.stringify({
    scope: 'sdk-http-transport-only', pid: endpoint.pid, events: events.length,
    modelObservation: false, nativeReceipt: 'unknown', naturalExit: true, forcedSignals
  }, null, 2) + '\n')
  console.log('PASS: MCP transport write only; Claude Code not involved; natural EOF exit. Evidence: ' + root)
} finally {
  await client.close()
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
    await closed
  }
}

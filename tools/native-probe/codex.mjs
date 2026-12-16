import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

const logPath = process.argv[2]
if (!logPath) throw new Error('JSONL output path is required')

const fields = ['threadId', 'sessionId', 'windowId', 'itemId']
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const tool = (name, properties = {}) => ({
  name,
  description: 'Disposable Sesswire native-interface observation tool',
  inputSchema: { type: 'object', properties, additionalProperties: false }
})
const tools = [
  tool('sesswire_identity'),
  tool('sesswire_wait', { milliseconds: { type: 'integer', minimum: 0, maximum: 5000, default: 1000 } })
]
let stopping = false
const waits = new AbortController()
const write = value => {
  if (!stopping) process.stdout.write(JSON.stringify(value) + '\n')
}
const reply = (id, result) => write({ jsonrpc: '2.0', id, result })
const fail = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } })

// Read the raw envelope: an SDK request schema may strip root-level _meta.
function origin(request) {
  const root = isObject(request._meta) ? request._meta : {}
  const params = isObject(request.params?._meta) ? request.params._meta : {}
  const conflict = fields.some(key => typeof root[key] === 'string' &&
    typeof params[key] === 'string' && root[key] !== params[key])
  const identity = { conflict }
  if (!conflict) {
    for (const key of fields) {
      const value = typeof root[key] === 'string' ? root[key] : params[key]
      if (typeof value === 'string') identity[key] = value
    }
  }
  return identity
}

async function handle(request) {
  if (!isObject(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
      (request.id !== undefined && request.id !== null &&
        typeof request.id !== 'string' && typeof request.id !== 'number')) {
    return fail(null, -32600, 'Invalid request')
  }
  if (request.id === undefined) return
  if (request.method === 'initialize') {
    if (typeof request.params?.protocolVersion !== 'string') {
      return fail(request.id, -32602, 'Protocol version is required')
    }
    return reply(request.id, {
      protocolVersion: request.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'sesswire-probe', version: '0.1.0' }
    })
  }
  if (request.method === 'ping') return reply(request.id, {})
  if (request.method === 'tools/list') return reply(request.id, { tools })
  if (request.method !== 'tools/call') return fail(request.id, -32601, 'Unsupported probe method')
  const name = request.params?.name
  if (!tools.some(value => value.name === name)) return fail(request.id, -32602, 'Unknown probe tool')
  const args = request.params.arguments === undefined ? {} : request.params.arguments
  if (!isObject(args) || Object.keys(args).some(key => name !== 'sesswire_wait' || key !== 'milliseconds')) {
    return fail(request.id, -32602, 'Invalid probe arguments')
  }
  const milliseconds = args.milliseconds === undefined ? 1000 : args.milliseconds
  if (name === 'sesswire_wait' && (!Number.isInteger(milliseconds) || milliseconds < 0 || milliseconds > 5000)) {
    return fail(request.id, -32602, 'Invalid bounded delay')
  }
  const identity = origin(request)
  const record = { at: new Date().toISOString(), event: name, ...identity }
  appendFileSync(logPath, JSON.stringify(record) + '\n', 'utf8')
  if (name === 'sesswire_wait') await delay(milliseconds, undefined, { signal: waits.signal })
  reply(request.id, {
    content: [{ type: 'text', text: JSON.stringify(record) }],
    isError: identity.conflict || !identity.threadId
  })
}

const input = createInterface({ input: process.stdin })
function stop() {
  if (stopping) return
  stopping = true
  waits.abort()
  input.close()
  process.stdin.pause()
}
process.stdin.on('end', stop)
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
for await (const line of input) {
  let request
  try { request = JSON.parse(line) } catch { fail(null, -32700, 'Invalid JSON'); continue }
  void handle(request).catch(() => {
    if (isObject(request) && request.id !== undefined) fail(request.id, -32603, 'Probe failed')
  })
}

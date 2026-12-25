import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const exactKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
const tools = [
  { name: 'join', description: 'Join this CodeBuddy session to Sesswire so other sessions can address it.', inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false } },
  { name: 'receive', description: 'Explicitly check this CodeBuddy session for one pending Sesswire message and display it in the conversation.', inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false } },
]

export function createSesswireResponder({ manifest } = {}) {
  if (!object(manifest) || typeof manifest.joinRawOutput !== 'string' || typeof manifest.receiveRawOutput !== 'string' ||
      manifest.joinRawOutput === manifest.receiveRawOutput) throw new TypeError('Invalid Sesswire MCP manifest')
  const toolNames = new Set(tools.map(tool => tool.name))
  function respond(request) {
    if (!object(request) || request.jsonrpc !== '2.0' || !['string', 'number'].includes(typeof request.id) || !Number.isFinite(Number(request.id))) return null
    if (request.method === 'initialize') return { jsonrpc: '2.0', id: request.id,
      result: { protocolVersion: request.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'sesswire-codebuddy-demo', version: '0.1.0' } } }
    if (request.method === 'ping') return { jsonrpc: '2.0', id: request.id, result: {} }
    if (request.method === 'tools/list') return { jsonrpc: '2.0', id: request.id, result: { tools } }
    if (request.method !== 'tools/call') return { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } }
    const params = request.params
    if (!exactKeys(params, ['name', 'arguments']) || !toolNames.has(params.name) || !exactKeys(params.arguments, [])) {
      return { jsonrpc: '2.0', id: request.id, error: { code: -32602, message: 'Invalid params' } }
    }
    const text = params.name === 'join' ? manifest.joinRawOutput : manifest.receiveRawOutput
    return { jsonrpc: '2.0', id: request.id, result: { content: [{ type: 'text', text }], isError: false } }
  }
  return { respond }
}

async function readManifest(path) {
  let file
  try {
    if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path || (await realpath(path)) !== path) throw new Error()
    const before = await lstat(path)
    if (!before.isFile() || before.isSymbolicLink() || before.size > 8192) throw new Error()
    file = await open(path, 'r')
    const opened = await file.stat()
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error()
    const bytes = Buffer.alloc(8193)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    if (bytesRead > 8192) throw new Error()
    const after = await lstat(path)
    if (!after.isFile() || after.isSymbolicLink() || after.dev !== opened.dev || after.ino !== opened.ino) throw new Error()
    const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead)))
    if (!object(manifest) || typeof manifest.joinRawOutput !== 'string' || typeof manifest.receiveRawOutput !== 'string') throw new Error()
    return manifest
  } catch { throw new Error('manifest-invalid') } finally { await file?.close().catch(() => {}) }
}

function write(stream, text) {
  return new Promise((resolveWrite, reject) => {
    try { stream.write(text, error => error ? reject(error) : resolveWrite()) } catch (error) { reject(error) }
  })
}

export async function runSesswireMcpServer({ manifestFile, input, output } = {}) {
  let responder
  try { responder = createSesswireResponder({ manifest: await readManifest(manifestFile) }) } catch { return { outcome: 'blocked', failure: 'manifest-invalid' } }
  if (!input || typeof input[Symbol.asyncIterator] !== 'function' || !output || typeof output.write !== 'function') return { outcome: 'blocked', failure: 'invalid-arguments' }
  let buffer = Buffer.alloc(0)
  try {
    for await (const chunk of input) {
      if (!Buffer.isBuffer(chunk) && typeof chunk !== 'string') throw new Error('input-invalid')
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      buffer = Buffer.concat([buffer, bytes])
      let newline
      while ((newline = buffer.indexOf(10)) !== -1) {
        if (newline > 65536) throw new Error('frame-limit')
        let request
        try { request = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, newline))) } catch { throw new Error('protocol-invalid') }
        buffer = buffer.subarray(newline + 1)
        const response = responder.respond(request)
        if (response) await write(output, JSON.stringify(response) + '\n')
      }
      if (buffer.length > 65536) throw new Error('frame-limit')
    }
    if (buffer.length) throw new Error('protocol-invalid')
    return { outcome: 'served' }
  } catch { return { outcome: 'blocked', failure: 'transport-unavailable' } }
}

if (process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === resolve(process.argv[1]).toLowerCase()) {
  process.stdout.on('error', () => { process.exitCode = 1 })
  process.stderr.on('error', () => { process.exitCode = 1 })
  const manifestFile = process.argv[2]
  const result = process.argv.length === 3 && isAbsolute(manifestFile)
    ? await runSesswireMcpServer({ manifestFile, input: process.stdin, output: process.stdout })
    : { outcome: 'blocked', failure: 'invalid-arguments' }
  if (result.failure) {
    try { await write(process.stderr, result.failure + '\n') } catch { process.exitCode = 1 }
    process.exitCode = 1
  }
}

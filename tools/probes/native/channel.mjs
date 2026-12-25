import { appendFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const [logPath, readyPath] = process.argv.slice(2)
if (!logPath || !readyPath) throw new Error('JSONL and readiness paths are required')

const markerPattern = /^sesswire-[a-z0-9-]{1,90}$/i
const validMarker = value => typeof value === 'string' && markerPattern.test(value)
const record = (event, messageId) => appendFileSync(logPath, JSON.stringify({
  at: new Date().toISOString(), event, messageId
}) + '\n', 'utf8')
const mcp = new Server({ name: 'sesswire-probe-channel', version: '0.1.0' }, {
  capabilities: { experimental: { 'claude/channel': {} }, tools: {} },
  instructions: 'Disposable interface test. For a sesswire probe event, call observe with its message_id. This is explicit model observation evidence, not task acceptance.'
})
mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{
  name: 'observe',
  description: 'Record explicit model observation of a disposable probe marker; this is not a native receipt or task acceptance',
  inputSchema: {
    type: 'object',
    properties: { message_id: { type: 'string', pattern: '^[sS][eE][sS][sS][wW][iI][rR][eE]-[a-zA-Z0-9-]{1,90}$', maxLength: 99 } },
    required: ['message_id'],
    additionalProperties: false
  }
}] }))
mcp.setRequestHandler(CallToolRequestSchema, async request => {
  const args = request.params.arguments
  const id = args?.message_id
  if (request.params.name !== 'observe' || !validMarker(id) || Object.keys(args).some(key => key !== 'message_id')) {
    return { isError: true, content: [{ type: 'text', text: 'Invalid observation marker' }] }
  }
  record('model-observation-tool', id)
  return { content: [{ type: 'text', text: 'Explicit model observation recorded; no native receipt or task acceptance is implied.' }] }
})

// Keep at most the bounded body in memory and drain rejected bodies.
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    let oversized = false
    req.on('data', chunk => {
      bytes += chunk.length
      if (bytes > 8192) {
        if (!oversized) {
          oversized = true
          chunks.length = 0
          reject(new RangeError('Request body is too large'))
        }
        return
      }
      if (!oversized) chunks.push(chunk)
    })
    req.on('end', () => { if (!oversized) resolve(Buffer.concat(chunks).toString('utf8')) })
    req.on('error', reject)
    req.on('aborted', () => reject(new Error('Request body was interrupted')))
  })
}

let stopping = false
const http = createServer(async (req, res) => {
  const finish = (status, value) => {
    if (res.destroyed || res.writableEnded) return
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(value))
  }
  if (req.headers.origin !== undefined || req.headers.host !== '127.0.0.1:' + http.address()?.port) {
    req.resume()
    return finish(403, { error: 'forbidden-origin-or-host' })
  }
  if (req.method !== 'POST' || req.url !== '/in') {
    req.resume()
    return finish(404, { error: 'not-found' })
  }
  if (stopping) {
    req.resume()
    return finish(503, { error: 'probe-stopping', retry: false })
  }
  let id
  let attempted = false
  try {
    const body = await readBody(req)
    const value = JSON.parse(body)
    if (value === null || typeof value !== 'object' || Array.isArray(value) ||
        !validMarker(value.message_id) || typeof value.text !== 'string' || value.text.length > 4096) {
      return finish(400, { error: 'invalid-probe' })
    }
    id = value.message_id
    record('http-ingress', id)
    attempted = true
    await mcp.notification({
      method: 'notifications/claude/channel',
      params: { content: value.text, meta: { message_id: id } }
    })
    record('channel-transport-write', id)
    finish(202, { message_id: id, evidence: 'transport-write', native_receipt: 'unknown' })
  } catch (error) {
    if (attempted) {
      // Even failure to record the transport result cannot justify an automatic retry.
      try { record('channel-outcome-unknown', id) } catch {}
      finish(503, { error: 'outcome-unknown', retry: false })
    } else {
      finish(error instanceof RangeError ? 413 : 400, { error: error instanceof RangeError ? 'too-large' : 'invalid-request' })
    }
  }
})
http.requestTimeout = 5000
http.headersTimeout = 5000

async function stop() {
  if (stopping) return
  stopping = true
  http.closeAllConnections()
  http.close()
  await mcp.close()
  process.stdin.pause()
}
const requestStop = () => { void stop().catch(() => { process.exitCode = 1 }) }
process.stdin.on('end', requestStop)
process.on('SIGINT', requestStop)
process.on('SIGTERM', requestStop)
mcp.onclose = requestStop

try {
  await mcp.connect(new StdioServerTransport())
  if (!stopping) {
    await new Promise((resolve, reject) => {
      http.once('error', reject)
      http.listen(0, '127.0.0.1', resolve)
    })
    if (!stopping) writeFileSync(readyPath, JSON.stringify({ port: http.address().port, pid: process.pid }), 'utf8')
  }
} catch {
  await stop()
  throw new Error('Probe startup failed')
}

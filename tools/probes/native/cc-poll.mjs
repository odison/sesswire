import { appendFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { resolve } from 'node:path'

const [logPath, readyPath, ...extra] = process.argv.slice(2)
if (!logPath || !readyPath || extra.length || resolve(logPath) === resolve(readyPath)) {
  throw new Error('Separate JSONL and readiness paths are required')
}

const markerPattern = /^sesswire-[a-z0-9-]{1,90}$/i
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const validMarker = value => typeof value === 'string' && markerPattern.test(value)
const validSession = value => typeof value === 'string' && uuidPattern.test(value)
const objectWith = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
const record = (event, fields = {}) => appendFileSync(logPath, JSON.stringify({
  at: new Date().toISOString(), event, ...fields
}) + '\n', 'utf8')
const entries = new Map()
const maxMarkers = 128
let registeredSessionId
let stopping = false

// Drain rejected bodies without retaining more than the bounded payload.
function readBody(req) {
  return new Promise((resolveBody, reject) => {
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
      } else if (!oversized) chunks.push(chunk)
    })
    req.on('end', () => { if (!oversized) resolveBody(Buffer.concat(chunks).toString('utf8')) })
    req.on('error', reject)
    req.on('aborted', () => reject(new Error('Request body was interrupted')))
  })
}

const server = createServer({ maxHeaderSize: 4096 }, (req, res) => {
  const finish = (status, value) => {
    if (res.destroyed || res.writableEnded) return
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(value))
  }
  const reject = (status, error) => { req.resume(); finish(status, { error, retry: false }) }
  const handle = async () => {
    const host = '127.0.0.1:' + server.address()?.port
    const hostCount = req.rawHeaders.filter((_, index) => index % 2 === 0 && req.rawHeaders[index].toLowerCase() === 'host').length
    if (req.headers.origin !== undefined || req.headers.host !== host || hostCount !== 1) {
      return reject(403, 'forbidden-origin-or-host')
    }
    if (stopping) return reject(503, 'probe-stopping')
    if (req.method === 'GET' && req.url?.startsWith('/poll?')) {
      const url = new URL(req.url, 'http://' + host)
      const sessionId = url.searchParams.get('sessionId')
      if (url.pathname !== '/poll' || url.hash || [...url.searchParams].length !== 1 || !validSession(sessionId)) {
        return reject(400, 'invalid-native-session')
      }
      req.resume()
      if (sessionId !== registeredSessionId) {
        record('native-session-registered', { sessionId })
        registeredSessionId = sessionId
      }
      const entry = [...entries.values()].find(value => value.state === 'pending' && value.sessionId === sessionId)
      if (!entry) return finish(200, { message: null })
      // Spend the only handoff before responding: a lost response stays uncertain.
      entry.state = 'handed-off'
      record('poll-handoff', { sessionId, messageId: entry.id, outcome: 'unknown' })
      return finish(200, { message_id: entry.id, target_session_id: sessionId, text: entry.text })
    }
    if (req.method !== 'POST' || !['/in', '/result', '/observe'].includes(req.url)) {
      return reject(404, 'not-found')
    }
    if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
      return reject(415, 'json-required')
    }
    const value = JSON.parse(await readBody(req))
    if (req.url === '/in') {
      if (!objectWith(value, ['message_id', 'target_session_id', 'text']) || !validMarker(value.message_id) ||
          !validSession(value.target_session_id) || typeof value.text !== 'string' || Buffer.byteLength(value.text, 'utf8') > 4096) {
        return finish(400, { error: 'invalid-probe', retry: false })
      }
      if (entries.has(value.message_id)) return finish(409, { error: 'marker-already-used', retry: false })
      if (!registeredSessionId || value.target_session_id !== registeredSessionId) {
        return finish(409, { error: 'native-session-mismatch', retry: false })
      }
      if (entries.size >= maxMarkers) return finish(429, { error: 'probe-marker-limit', retry: false })
      entries.set(value.message_id, { id: value.message_id, sessionId: value.target_session_id, text: value.text, state: 'pending' })
      record('http-ingress', { sessionId: value.target_session_id, messageId: value.message_id })
      return finish(202, { message_id: value.message_id, evidence: 'pending', native_receipt: 'unknown', retry: false })
    }
    if (req.url === '/result') {
      if (!objectWith(value, ['sessionId', 'message_id', 'outcome']) || !validSession(value.sessionId) ||
          !validMarker(value.message_id) || !['accepted', 'dropped', 'unknown'].includes(value.outcome)) {
        return finish(400, { error: 'invalid-result', retry: false })
      }
      const entry = entries.get(value.message_id)
      if (!entry || entry.sessionId !== value.sessionId || entry.state !== 'handed-off') {
        return finish(409, { error: 'result-without-handoff', retry: false })
      }
      entry.state = 'result'
      entry.text = ''
      record('native-submit-result', { sessionId: value.sessionId, messageId: value.message_id, outcome: value.outcome })
      return finish(200, { recorded: true })
    }
    if (!objectWith(value, ['sessionId', 'message_id']) || !validSession(value.sessionId) || !validMarker(value.message_id)) {
      return finish(400, { error: 'invalid-observation', retry: false })
    }
    const entry = entries.get(value.message_id)
    if (!entry || entry.sessionId !== value.sessionId || entry.state === 'pending' || entry.observed) {
      return finish(409, { error: 'observation-without-handoff', retry: false })
    }
    entry.observed = true
    record('model-observation-tool', { sessionId: value.sessionId, messageId: value.message_id })
    finish(200, { recorded: true })
  }
  void handle().catch(error => {
    finish(error instanceof RangeError ? 413 : error instanceof SyntaxError ? 400 : 503, {
      error: error instanceof RangeError ? 'too-large' : error instanceof SyntaxError ? 'invalid-request' : 'probe-request-failed', retry: false
    })
  })
})
server.requestTimeout = 5000
server.headersTimeout = 5000
server.timeout = 5000
server.keepAliveTimeout = 1000
server.maxConnections = 16
server.maxRequestsPerSocket = 16
server.maxHeadersCount = 20

async function stop() {
  if (stopping) return
  stopping = true
  server.closeAllConnections()
  await new Promise(resolveStop => server.close(resolveStop))
  process.stdin.pause()
}
const requestStop = () => { void stop().catch(() => { process.exitCode = 1 }) }
process.stdin.on('end', requestStop)
process.stdin.resume()
process.on('SIGINT', requestStop)
process.on('SIGTERM', requestStop)

try {
  await new Promise((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  if (!stopping) writeFileSync(readyPath, JSON.stringify({ pid: process.pid, port: server.address().port }), 'utf8')
} catch {
  await stop()
  throw new Error('Polling probe startup failed')
}

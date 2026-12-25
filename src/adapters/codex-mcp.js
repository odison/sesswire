import { randomUUID } from 'node:crypto'
import { spawn as nodeSpawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const sameMeta = (a, b) => a === undefined || b === undefined || a === b
const allowedKeys = {
  sesswire_identity: [], sesswire_join: [], sesswire_leave: [], sesswire_directory: ['shortcode'],
  sesswire_send: ['target', 'body'], sesswire_reply: ['message_id', 'body'], sesswire_status: ['message_id']
}
const tool = (name, description, properties = {}, required = []) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false }
})
const tools = [
  tool('sesswire_identity', 'Show this native Codex session’s Sesswire shortcode and join state.'),
  tool('sesswire_join', 'Explicitly join this native Codex session to Sesswire.'),
  tool('sesswire_leave', 'Leave Sesswire from this native Codex session.'),
  tool('sesswire_directory', 'List joined Sesswire sessions, optionally looking up one exact shortcode.', {
    shortcode: { type: 'string', minLength: 2, maxLength: 16 }
  }),
  tool('sesswire_send', 'Send text directly to an exact shortcode or logical name such as 总负责人 or project/总负责人, including explicit group names; a bare name uses this session’s configured default scope. No directory lookup is needed. Returns routing acceptance without waiting for a reply.', {
    target: { type: 'string', minLength: 1, maxLength: 256 }, body: { type: 'string', maxLength: 16384 }
  }, ['target', 'body']),
  tool('sesswire_reply', 'Reply to a message you received; the router sends it to that message’s original sender.', {
    message_id: { type: 'string', format: 'uuid' }, body: { type: 'string', maxLength: 16384 }
  }, ['message_id', 'body']),
  tool('sesswire_status', 'Read the delivery status of a message in which this session participates.', {
    message_id: { type: 'string', format: 'uuid' }
  }, ['message_id'])
]

function nativeThreadId(request) {
  const rootMeta = isObject(request?._meta) ? request._meta : {}
  const paramsMeta = isObject(request?.params?._meta) ? request.params._meta : {}
  if (!sameMeta(rootMeta.threadId, paramsMeta.threadId)) throw new Error('Conflicting native thread identity')
  const id = rootMeta.threadId ?? paramsMeta.threadId
  if (typeof id !== 'string' || !UUID.test(id)) throw new Error('Native thread identity is unavailable')
  return id
}

function normalizeBaseUrl(value) {
  let url
  try { url = new URL(value) } catch { throw new Error('SESSWIRE_URL must be a local HTTP URL') }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error('SESSWIRE_URL must use http://127.0.0.1:<port>')
  }
  return url.origin
}

export function createCodexMcp({ env = process.env, fetchImpl = fetch, spawnProcess = nodeSpawn, pollIntervalMs = 1000, heartbeatIntervalMs = 5000, queueTimeoutMs = 10000 } = {}) {
  const baseUrl = normalizeBaseUrl(env.SESSWIRE_URL)
  const token = env.SESSWIRE_TOKEN
  const namespace = env.SESSWIRE_NAMESPACE
  const command = env.CODEX_COMMAND || 'codex.exe'
  if (typeof token !== 'string' || token.length < 32) throw new Error('SESSWIRE_TOKEN must contain at least 32 characters')
  if (typeof namespace !== 'string' || namespace.trim().length === 0 || namespace.length > 128) throw new Error('SESSWIRE_NAMESPACE is required')
  if (![pollIntervalMs, heartbeatIntervalMs, queueTimeoutMs].every(value => Number.isSafeInteger(value) && value >= 0)) throw new TypeError('Adapter timer values must be non-negative integers')

  const runtimeId = randomUUID()
  const joined = new Set()
  const observed = new Map()
  const observing = new Map()
  const handoffs = new Map()
  let timer
  let heartbeatTimer
  let polling = false
  let heartbeating = false
  let closed = false
  let inFlightCalls = 0
  let closePromise
  const pendingQueues = new Set()

  const identity = nativeId => ({ product: 'codex', namespace, nativeId, runtimeId })

  async function post(path, body, { retryRequestId = false } = {}) {
    let lastError
    for (let attempt = 0; attempt < (retryRequestId ? 2 : 1); attempt++) {
      try {
        const response = await fetchImpl(baseUrl + path, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2500),
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify(body)
        })
        const text = await response.text()
        if (text.length > 32_768) throw new Error('Router response exceeded limit')
        let value
        try { value = JSON.parse(text) } catch { throw new Error('Router returned invalid JSON') }
        if (!response.ok) {
          const error = new Error(value?.error || 'Router request failed')
          error.status = response.status
          throw error
        }
        return value
      } catch (error) {
        lastError = error
        // Only a message request with the exact same request ID can be retried safely.
        if (!retryRequestId || error?.status || attempt === 1) throw error
      }
    }
    throw lastError
  }

  async function observe(nativeId) {
    if (observing.has(nativeId)) return observing.get(nativeId)
    const pending = (async () => {
      const value = await post('/v1/session/observe', {
        ...identity(nativeId), displayName: null, projectPath: null
      })
      observed.set(nativeId, value.session)
      if (value.session.joined) joined.add(nativeId)
      else joined.delete(nativeId)
      ensureHeartbeat()
      ensurePolling()
      return value.session
    })()
    observing.set(nativeId, pending)
    try { return await pending } finally { observing.delete(nativeId) }
  }

  async function setOffline(nativeId, session) {
    if (!session?.bindingId || !Number.isSafeInteger(session.generation)) return false
    try {
      await post('/v1/session/offline', {
        ...identity(nativeId), bindingId: session.bindingId, generation: session.generation
      })
      return true
    } catch {
      return false
    } finally {
      observed.delete(nativeId)
      joined.delete(nativeId)
    }
  }

  async function heartbeat(nativeId, session = observed.get(nativeId)) {
    if (!session?.bindingId || !Number.isSafeInteger(session.generation)) throw new Error('Observed binding is unavailable')
    try {
      const value = await post('/v1/session/heartbeat', {
        ...identity(nativeId), bindingId: session.bindingId, generation: session.generation
      })
      const next = value?.session
      if (!next || next.bindingId !== session.bindingId || next.generation !== session.generation) throw new Error('Heartbeat binding changed')
      // An observation or explicit membership change may finish while this request waits.
      if (observed.get(nativeId) === session) {
        observed.set(nativeId, next)
        if (next.joined) joined.add(nativeId)
        else joined.delete(nativeId)
      }
      return observed.get(nativeId)
    } catch (error) {
      if (error?.status === 409 && !closed) {
        if (observed.get(nativeId) !== session) return observed.get(nativeId)
        // Retain the proven native identity throughout an outage. observe preserves
        // persisted membership and refuses to replace another active runtime.
        return observe(nativeId)
      }
      throw error
    }
  }

  async function heartbeatPass() {
    if (heartbeating || closed) return
    heartbeating = true
    try {
      for (const [nativeId, session] of [...observed]) {
        if (closed) break
        try { await heartbeat(nativeId, session) } catch {}
      }
    } finally {
      heartbeating = false
      ensureHeartbeat()
    }
  }

  function ensureHeartbeat() {
    if (!closed && observed.size > 0 && !heartbeating && heartbeatTimer === undefined) {
      heartbeatTimer = setTimeout(() => { heartbeatTimer = undefined; void heartbeatPass() }, heartbeatIntervalMs)
    }
  }

  async function reportResult(nativeId, attempt, outcome, evidence) {
    const result = await post('/v1/adapter/result', {
      ...identity(nativeId), attemptId: attempt.id, bindingId: attempt.bindingId,
      generation: attempt.generation, outcome, evidence
    })
    if (result?.recorded !== true) throw new Error('Missing result acknowledgement')
  }

  async function advanceHandoff(nativeId) {
    let handoff = handoffs.get(nativeId)
    if (handoff?.outcome) {
      await reportResult(nativeId, handoff.attempt, handoff.outcome.outcome, handoff.outcome.evidence)
      handoffs.delete(nativeId)
      return
    }
    const session = observed.get(nativeId)
    if (!session?.joined) return
    const current = await heartbeat(nativeId, session)
    if (closed || !current?.joined) return
    if (!handoff) {
      handoff = { requestId: randomUUID() }
      handoffs.set(nativeId, handoff)
    }
    if (!handoff.attempt) {
      let claimed
      try {
        claimed = await post('/v1/adapter/claim', { ...identity(nativeId), requestId: handoff.requestId,
          bindingId: current.bindingId, generation: current.generation })
      } catch (error) {
        if (error?.status === 409 && error.message === 'claim-no-longer-active') handoffs.delete(nativeId)
        throw error
      }
      if (claimed?.message === null) { handoffs.delete(nativeId); return }
      const attempt = claimed?.attempt
      if (!UUID.test(attempt?.id) || attempt.requiresStart !== true || !UUID.test(claimed.message?.id) ||
          attempt.messageId !== claimed.message.id || attempt.recipientAddress !== current.address ||
          claimed.message.recipientAddress !== current.address || typeof claimed.message.body !== 'string' ||
          attempt.bindingId !== current.bindingId || attempt.generation !== current.generation) throw new Error('Invalid claim response')
      handoff.message = claimed.message
      handoff.attempt = claimed.attempt
    }
    if (closed) return
    if (current.bindingId !== handoff.attempt.bindingId || current.generation !== handoff.attempt.generation) {
      // Rebinding can recycle only a prepared attempt. A started attempt remains
      // unknown in the router and will never be returned as new work.
      handoffs.delete(nativeId)
      return
    }
    try {
      const result = await post('/v1/adapter/start', {
        ...identity(nativeId), attemptId: handoff.attempt.id, bindingId: handoff.attempt.bindingId,
        generation: handoff.attempt.generation
      })
      if (result?.started !== true) throw new Error('Missing start acknowledgement')
    } catch (error) {
      if (error?.status === 409) handoffs.delete(nativeId)
      throw error
    }
    // A start acknowledgement can arrive after a lease expired or the user left.
    const active = !closed && await heartbeat(nativeId)
    if (closed || !active?.joined || active.bindingId !== handoff.attempt.bindingId || active.generation !== handoff.attempt.generation) {
      handoff.outcome = { outcome: 'unknown', evidence: closed ? 'adapter-closed-before-queue' : 'binding-changed-before-queue' }
    } else {
      // Save the outcome before posting it. Lost result responses may be retried,
      // but this handoff can never invoke the native command a second time.
      handoff.outcome = await queueOnce(nativeId, handoff.message)
    }
    await reportResult(nativeId, handoff.attempt, handoff.outcome.outcome, handoff.outcome.evidence)
    handoffs.delete(nativeId)
  }

  function queueOnce(nativeId, message) {
    const text = `[Sesswire message ${message.id} from ${message.senderShortcode || 'unknown'}${message.replyTo ? ` replying to ${message.replyTo}` : ''}]\n${message.body}\n\nTo reply, call sesswire_reply with message_id "${message.id}".`
    return new Promise(resolve => {
      let started = false
      let settled = false
      let timeout
      const finish = value => {
        if (settled) return
        settled = true
        if (timeout !== undefined) clearTimeout(timeout)
        pendingQueues.delete(cancel)
        resolve(value)
      }
      let child
      const cancel = () => { child?.unref?.(); finish({ outcome: 'unknown', evidence: 'codex-queue-observation-ended' }) }
      pendingQueues.add(cancel)
      try {
        child = spawnProcess(command, ['queue', '--thread', nativeId, '--message', text], {
          windowsHide: true, shell: false, stdio: ['ignore', 'ignore', 'ignore']
        })
      } catch {
        return finish({ outcome: 'failed', evidence: 'queue-process-not-started' })
      }
      child.once('spawn', () => { started = true })
      child.once('error', () => finish(started
        ? { outcome: 'unknown', evidence: 'queue-process-error-after-start' }
        : { outcome: 'failed', evidence: 'queue-process-not-started' }))
      child.once('close', code => finish(code === 0
        ? { outcome: 'accepted', evidence: 'codex-queue-exit-zero' }
        : { outcome: 'unknown', evidence: 'codex-queue-result-unknown' }))
      timeout = setTimeout(() => { child.unref?.(); finish({ outcome: 'unknown', evidence: 'codex-queue-observation-timeout' }) }, queueTimeoutMs)
    })
  }

  async function pollPass() {
    if (polling || closed) return
    polling = true
    try {
      for (const nativeId of new Set([...joined, ...handoffs.keys()])) {
        if (closed) break
        try {
          await advanceHandoff(nativeId)
        } catch {
          // The in-memory handoff retains exact claim/start/result requests while
          // transport recovers. Native submissions are never retried.
        }
      }
    } finally {
      polling = false
      if (!closed && (joined.size > 0 || handoffs.size > 0)) timer = setTimeout(() => { timer = undefined; void pollPass() }, pollIntervalMs)
    }
  }

  function ensurePolling() {
    if (!closed && (joined.size > 0 || handoffs.size > 0) && !polling && timer === undefined) void pollPass()
  }

  const callTool = async request => {
    if (closed) throw new Error('Sesswire adapter is closed')
    const name = request?.params?.name
    if (!Object.hasOwn(allowedKeys, name)) throw new Error('Unknown Sesswire tool')
    const args = request.params.arguments === undefined ? {} : request.params.arguments
    if (!isObject(args) || Object.keys(args).some(key => !allowedKeys[name].includes(key))) throw new Error('Invalid tool arguments')
    const required = name === 'sesswire_send' ? ['target', 'body'] :
      name === 'sesswire_reply' ? ['message_id', 'body'] : name === 'sesswire_status' ? ['message_id'] : []
    if (required.some(key => !Object.hasOwn(args, key))) throw new Error('Missing required tool argument')
    if (name === 'sesswire_send' && (typeof args.target !== 'string' || args.target.length < 1 || args.target.length > 256 || typeof args.body !== 'string')) throw new Error('Invalid message')
    if (name === 'sesswire_reply' && (typeof args.message_id !== 'string' || !UUID.test(args.message_id) || typeof args.body !== 'string')) throw new Error('Invalid reply')
    if (name === 'sesswire_status' && (typeof args.message_id !== 'string' || !UUID.test(args.message_id))) throw new Error('Invalid message ID')

    const nativeId = nativeThreadId(request)
    const session = await observe(nativeId)
    if (closed && name !== 'sesswire_identity') throw new Error('Sesswire adapter is closed')
    if (session.joined) joined.add(nativeId)
    ensurePolling()
    let result
    if (name === 'sesswire_identity') result = { shortcode: session.shortcode, joined: session.joined, online: session.online }
    else if (name === 'sesswire_join') {
      const value = await post('/v1/session/join', identity(nativeId))
      observed.set(nativeId, value.session)
      joined.add(nativeId)
      ensurePolling()
      result = { shortcode: value.session.shortcode, joined: value.session.joined }
    } else if (name === 'sesswire_leave') {
      const value = await post('/v1/session/leave', identity(nativeId))
      observed.set(nativeId, value.session)
      joined.delete(nativeId)
      result = { shortcode: value.session.shortcode, joined: value.session.joined }
    } else if (name === 'sesswire_directory') {
      if (args.shortcode !== undefined && (typeof args.shortcode !== 'string' || args.shortcode.length > 16)) throw new Error('Invalid exact shortcode')
      result = await post('/v1/sessions/list', { ...identity(nativeId), shortcode: args.shortcode ?? null })
    } else if (name === 'sesswire_send') {
      result = await post('/v1/message/send', { ...identity(nativeId), requestId: randomUUID(), target: args.target, body: args.body }, { retryRequestId: true })
    } else if (name === 'sesswire_reply') {
      result = await post('/v1/message/reply', { ...identity(nativeId), requestId: randomUUID(), replyTo: args.message_id, body: args.body }, { retryRequestId: true })
    } else {
      result = await post('/v1/message/status', { ...identity(nativeId), messageId: args.message_id })
    }
    return result
  }

  async function handle(request) {
    if (!isObject(request) || request.jsonrpc !== '2.0' || (typeof request.id !== 'string' && typeof request.id !== 'number')) {
      return null
    }
    if (request.method === 'initialize') return {
      jsonrpc: '2.0', id: request.id,
      result: { protocolVersion: request.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'sesswire-codex', version: '0.1.0' } }
    }
    if (request.method === 'ping') return { jsonrpc: '2.0', id: request.id, result: {} }
    if (request.method === 'tools/list') return { jsonrpc: '2.0', id: request.id, result: { tools } }
    if (request.method !== 'tools/call') return { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } }
    if (closed) return { jsonrpc: '2.0', id: request.id, result: { isError: true, content: [{ type: 'text', text: 'Sesswire adapter is closed' }] } }
    inFlightCalls++
    try {
      const result = await callTool(request)
      return { jsonrpc: '2.0', id: request.id, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } }
    } catch (error) {
      return { jsonrpc: '2.0', id: request.id, result: { isError: true, content: [{ type: 'text', text: error?.message || 'Sesswire request failed' }] } }
    } finally {
      inFlightCalls--
    }
  }

  function close() {
    if (closePromise) return closePromise
    closed = true
    if (timer !== undefined) clearTimeout(timer)
    if (heartbeatTimer !== undefined) clearTimeout(heartbeatTimer)
    timer = undefined
    heartbeatTimer = undefined
    for (const cancel of [...pendingQueues]) cancel()
    closePromise = (async () => {
      while (inFlightCalls > 0 || polling || heartbeating) await new Promise(resolve => setTimeout(resolve, 5))
      await Promise.all([...observed].map(([nativeId, session]) => setOffline(nativeId, session)))
    })()
    return closePromise
  }

  return { handle, close }
}

if (process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === resolve(process.argv[1]).toLowerCase()) {
  let adapter
  try { adapter = createCodexMcp() } catch { process.exitCode = 1 }
  if (adapter) {
    const input = createInterface({ input: process.stdin })
    const pending = new Set()
    input.on('line', line => {
      let request
      try { request = JSON.parse(line) } catch { return }
      const task = adapter.handle(request).then(response => {
        if (response && !process.stdout.destroyed) process.stdout.write(JSON.stringify(response) + '\n')
      }).catch(() => {}).finally(() => pending.delete(task))
      pending.add(task)
    })
    input.on('close', () => { void adapter.close().then(() => Promise.allSettled([...pending])) })
  }
}

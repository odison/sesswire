import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { z } from 'zod/v4'
import { SHORTCODE } from '../core/addressing.js'
import {
  assertMessageBody, nicknameRequest, readRouterResponse,
  RENAME_DESCRIPTION, REPLY_DESCRIPTION, SEND_DESCRIPTION, TRANSFER_DESCRIPTION
} from './session-client.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function normalizeBaseUrl(value) {
  let url
  try { url = new URL(value) } catch { throw new Error('SESSWIRE_URL must be a local HTTP URL') }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error('SESSWIRE_URL must use http://127.0.0.1:<port>')
  }
  return url.origin
}

function validSessionId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
}

function sdkMessageFor(message, nativeId) {
  const sender = message.senderShortcode || 'unknown'
  const reply = message.replyTo ? ` replying to ${message.replyTo}` : ''
  const text = `[Sesswire message ${message.id} from ${sender}${reply}]\n${message.body}\n\nTo reply, call sesswire_reply with message_id "${message.id}".`
  return {
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
    session_id: nativeId,
    uuid: message.id
  }
}

function result(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] }
}

function toolError(error) {
  return { isError: true, content: [{ type: 'text', text: error?.message || 'Sesswire request failed' }] }
}

export function createQoderSdkSession({
  env = process.env,
  sdk,
  fetchImpl = fetch,
  cwd = process.cwd(),
  autoJoin = false,
  pollIntervalMs = 1000,
  heartbeatIntervalMs = 5000,
  onMessage = () => {},
  allowedTools
} = {}) {
  const baseUrl = normalizeBaseUrl(env.SESSWIRE_URL)
  const token = env.SESSWIRE_TOKEN
  const namespace = env.SESSWIRE_NAMESPACE
  if (typeof token !== 'string' || token.length < 32) throw new Error('SESSWIRE_TOKEN must contain at least 32 characters')
  if (typeof namespace !== 'string' || namespace.trim().length === 0 || namespace.length > 128) throw new Error('SESSWIRE_NAMESPACE is required')
  if (![pollIntervalMs, heartbeatIntervalMs].every(value => Number.isSafeInteger(value) && value >= 0)) throw new TypeError('Adapter timer values must be non-negative integers')
  if (allowedTools !== undefined && (!Array.isArray(allowedTools) || allowedTools.some(value => typeof value !== 'string' || value.trim().length === 0))) throw new TypeError('allowedTools must be an array of non-empty tool names')
  if (typeof cwd !== 'string' || !cwd || resolve(cwd) !== cwd) throw new TypeError('cwd must be an absolute path')

  const runtimeId = randomUUID()
  const identity = nativeId => ({ product: 'qoder', namespace, nativeId, runtimeId })
  const observed = new Map()
  const inputQueue = []
  const inputWaiters = []
  const pendingInputs = new Set()
  let activeSdk
  let qoderQuery
  let nativeId
  let handoff
  let pollTimer
  let heartbeatTimer
  let polling = false
  let heartbeating = false
  let closed = false
  let started = false
  let closePromise
  let runPromise
  let activeCalls = 0
  let readySettled = false
  let resolveReady
  let rejectReady
  const ready = new Promise((resolvePromise, rejectPromise) => {
    resolveReady = resolvePromise
    rejectReady = rejectPromise
  })

  const sessionIdentity = () => {
    if (!nativeId) throw new Error('Qoder SDK session identity is not ready')
    return identity(nativeId)
  }

  function settleReady(error, value) {
    if (readySettled) return
    readySettled = true
    if (error) rejectReady(error)
    else resolveReady(value)
  }

  async function post(path, body, { retryRequestId = false } = {}) {
    let lastError
    for (let attempt = 0; attempt < (retryRequestId ? 2 : 1); attempt++) {
      try {
        const response = await fetchImpl(baseUrl + path, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2500),
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify(body)
        })
        return await readRouterResponse(response)
      } catch (error) {
        lastError = error
        if (!retryRequestId || error?.status || attempt === 1) throw error
      }
    }
    throw lastError
  }

  async function observe(id) {
    const value = await post('/v1/session/observe', {
      ...identity(id), displayName: 'Qoder SDK', projectPath: cwd
    })
    observed.set(id, value.session)
    ensureHeartbeat()
    ensurePolling()
    return value.session
  }

  async function setOffline(id, session) {
    if (!session?.bindingId || !Number.isSafeInteger(session.generation)) return false
    try {
      await post('/v1/session/offline', {
        ...identity(id), bindingId: session.bindingId, generation: session.generation
      })
      return true
    } catch { return false } finally { observed.delete(id) }
  }

  async function heartbeat(id, session = observed.get(id)) {
    if (!session?.bindingId || !Number.isSafeInteger(session.generation)) throw new Error('Observed Qoder binding is unavailable')
    let value
    try {
      value = await post('/v1/session/heartbeat', {
        ...identity(id), bindingId: session.bindingId, generation: session.generation
      })
    } catch (error) {
      if (closed || error.status !== 409 || error.message !== 'stale-runtime-binding') throw error
      if (observed.get(id) !== session) return observed.get(id)
      return observe(id)
    }
    const next = value?.session
    if (!next || next.bindingId !== session.bindingId || next.generation !== session.generation) throw new Error('Heartbeat binding changed')
    if (observed.get(id) === session) observed.set(id, next)
    ensurePolling()
    return observed.get(id)
  }

  async function heartbeatPass() {
    if (heartbeating || closed) return
    heartbeating = true
    try {
      for (const [id, session] of [...observed]) {
        if (closed) break
        try {
          const next = await heartbeat(id, session)
          if (next?.joined) ensurePolling()
        } catch {
          // The next pass retries the heartbeat; the route lease decides liveness.
        }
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

  async function reportResult(id, attempt, outcome, evidence) {
    const response = await post('/v1/adapter/result', {
      ...identity(id), attemptId: attempt.id, bindingId: attempt.bindingId,
      generation: attempt.generation, outcome, evidence
    })
    if (response?.recorded !== true) throw new Error('Missing delivery result acknowledgement')
  }

  function settleInput(input, outcome) {
    if (!input || input.settled) return
    input.settled = true
    pendingInputs.delete(input)
    input.resolve?.(outcome)
  }

  function enqueueInput(value, waitForAcceptance = false) {
    if (closed) return Promise.resolve({ outcome: 'unknown', evidence: 'qoder-session-closed-before-input' })
    return new Promise(resolveInput => {
      const input = { value, resolve: waitForAcceptance ? resolveInput : null, settled: false }
      if (waitForAcceptance) pendingInputs.add(input)
      else resolveInput()
      const waiter = inputWaiters.shift()
      if (waiter) waiter(input)
      else inputQueue.push(input)
    })
  }

  async function nextInput() {
    if (inputQueue.length) return inputQueue.shift()
    if (closed) return null
    return new Promise(resolveInput => inputWaiters.push(resolveInput))
  }

  async function* inputStream() {
    while (!closed) {
      const input = await nextInput()
      if (!input) return
      let outcome = { outcome: 'unknown', evidence: 'qoder-sdk-input-outcome-unknown' }
      try {
        yield input.value
        outcome = { outcome: 'accepted', evidence: 'qoder-sdk-input-accepted' }
      } catch (error) {
        outcome = { outcome: 'unknown', evidence: 'qoder-sdk-input-stream-error' }
        throw error
      } finally {
        settleInput(input, outcome)
      }
    }
  }

  async function acceptNativeInput(message) {
    return enqueueInput(sdkMessageFor(message, nativeId), true)
  }

  function validateClaim(claimed, session) {
    const attempt = claimed?.attempt
    const message = claimed?.message
    if (claimed?.message === null) return false
    if (!UUID.test(attempt?.id) || attempt.requiresStart !== true || !UUID.test(message?.id) ||
        attempt.messageId !== message.id || attempt.recipientAddress !== session.address ||
        message.recipientAddress !== session.address || typeof message.body !== 'string' ||
        attempt.bindingId !== session.bindingId || attempt.generation !== session.generation) throw new Error('Invalid claim response')
    return true
  }

  async function advanceHandoff() {
    if (handoff?.outcome) {
      try {
        await reportResult(nativeId, handoff.attempt, handoff.outcome.outcome, handoff.outcome.evidence)
      } catch (error) {
        if (error.status !== 409 || !['claim-no-longer-active', 'stale-runtime-binding'].includes(error.message)) throw error
        handoff = undefined
        return
      }
      handoff = undefined
      return true
    }
    const session = observed.get(nativeId)
    if (!session?.joined) return
    const current = await heartbeat(nativeId, session)
    if (closed || !current?.joined) return
    if (!handoff) handoff = { requestId: randomUUID() }
    if (!handoff.attempt) {
      let claimed
      try {
        claimed = await post('/v1/adapter/claim', {
          ...identity(nativeId), requestId: handoff.requestId,
          bindingId: current.bindingId, generation: current.generation
        })
      } catch (error) {
        if (error?.status === 409 && error.message === 'claim-no-longer-active') handoff = undefined
        throw error
      }
      if (claimed?.message === null) { handoff = undefined; return }
      if (!validateClaim(claimed, current)) { handoff = undefined; return }
      handoff.message = claimed.message
      handoff.attempt = claimed.attempt
    }
    if (closed) return
    if (current.bindingId !== handoff.attempt.bindingId || current.generation !== handoff.attempt.generation) {
      handoff = undefined
      return
    }
    try {
      const startedResult = await post('/v1/adapter/start', {
        ...identity(nativeId), attemptId: handoff.attempt.id,
        bindingId: handoff.attempt.bindingId, generation: handoff.attempt.generation
      })
      if (startedResult?.started !== true) throw new Error('Missing delivery start acknowledgement')
    } catch (error) {
      if (error?.status === 409) handoff = undefined
      throw error
    }
    const active = !closed && await heartbeat(nativeId)
    if (closed || !active?.joined || active.bindingId !== handoff.attempt.bindingId || active.generation !== handoff.attempt.generation) {
      handoff.outcome = { outcome: 'unknown', evidence: closed ? 'qoder-closed-before-input' : 'qoder-binding-changed-before-input' }
    } else {
      handoff.outcome = await acceptNativeInput(handoff.message)
    }
    await reportResult(nativeId, handoff.attempt, handoff.outcome.outcome, handoff.outcome.evidence)
    handoff = undefined
    return true
  }

  async function pollPass() {
    if (polling || closed) return
    polling = true
    let acknowledged = false
    try {
      acknowledged = await advanceHandoff()
    } catch {
      // Keep the exact claim/start/result handoff for the next retry.
    } finally {
      polling = false
      // Drain one at a time while results are acknowledged. Idle and retry polls keep their normal delay.
      ensurePolling(acknowledged ? 0 : pollIntervalMs)
    }
  }

  function ensurePolling(delay = pollIntervalMs) {
    const session = nativeId ? observed.get(nativeId) : undefined
    if (closed || !session?.joined && !handoff) return
    if (polling || pollTimer !== undefined) return
    pollTimer = setTimeout(() => { pollTimer = undefined; void pollPass() }, delay)
  }

  async function activate(joined) {
    let session = await observe(nativeId)
    if (joined && !session.joined) {
      const value = await post('/v1/session/join', identity(nativeId))
      session = value.session
      observed.set(nativeId, session)
    }
    if (session.joined) ensurePolling()
    return session
  }

  async function callTool(name, args) {
    const id = nativeId
    if (!id) throw new Error('Qoder SDK session identity is not ready')
    if (!isObject(args)) throw new Error('Invalid Sesswire tool arguments')
    if (name === 'sesswire_send' || name === 'sesswire_reply') assertMessageBody(args.body)
    if (name === 'sesswire_identity') {
      // A transfer can change this session's nickname between heartbeats.
      const session = await observe(id)
      return { shortcode: session.shortcode, nickname: session.nickname ?? null, joined: session.joined, left: session.left ?? null, online: session.online }
    }
    if (!observed.has(id)) await observe(id)
    const address = identity(id)
    if (name === 'sesswire_rename' || name === 'sesswire_transfer_nickname') return nicknameRequest(post, address, name, args)
    if (name === 'sesswire_join') {
      const value = await post('/v1/session/join', address)
      observed.set(id, value.session)
      ensurePolling()
      return { shortcode: value.session.shortcode, nickname: value.session.nickname ?? null, joined: value.session.joined }
    }
    if (name === 'sesswire_leave') {
      const value = await post('/v1/session/leave', address)
      observed.set(id, value.session)
      return { shortcode: value.session.shortcode, joined: value.session.joined }
    }
    if (name === 'sesswire_directory') return post('/v1/sessions/list', { ...address, shortcode: args.shortcode ?? null })
    if (name === 'sesswire_send') return post('/v1/message/send', {
      ...address, requestId: randomUUID(), target: args.target, body: args.body
    }, { retryRequestId: true })
    if (name === 'sesswire_reply') return post('/v1/message/reply', {
      ...address, requestId: randomUUID(), replyTo: args.message_id, body: args.body
    }, { retryRequestId: true })
    if (name === 'sesswire_status') return post('/v1/message/status', { ...address, messageId: args.message_id })
    throw new Error('Unknown Sesswire tool')
  }

  function createMcpServer(client) {
    const tools = [
      client.tool('sesswire_identity', 'Show this Qoder SDK session’s Sesswire shortcode, nickname and join state.', {}, async () => {
        try { return result(await callTool('sesswire_identity', {})) } catch (error) { return toolError(error) }
      }),
      client.tool('sesswire_rename', RENAME_DESCRIPTION, {
        nickname: z.string().min(1).max(256).nullable()
      }, async args => {
        try { return result(await callTool('sesswire_rename', args)) } catch (error) { return toolError(error) }
      }),
      client.tool('sesswire_transfer_nickname', TRANSFER_DESCRIPTION, {
        recipient: z.string().regex(SHORTCODE)
      }, async args => {
        try { return result(await callTool('sesswire_transfer_nickname', args)) } catch (error) { return toolError(error) }
      }),
      client.tool('sesswire_join', 'Explicitly join this Qoder SDK session to Sesswire.', {}, async () => {
        try { return result(await callTool('sesswire_join', {})) } catch (error) { return toolError(error) }
      }),
      client.tool('sesswire_leave', 'Leave Sesswire from this Qoder SDK session.', {}, async () => {
        try { return result(await callTool('sesswire_leave', {})) } catch (error) { return toolError(error) }
      }),
      client.tool('sesswire_directory', 'List joined Sesswire sessions, optionally looking up one exact shortcode.', {
        shortcode: z.string().min(2).max(16).optional()
      }, async args => {
        try { return result(await callTool('sesswire_directory', args)) } catch (error) { return toolError(error) }
      }),
      client.tool('sesswire_send', SEND_DESCRIPTION, {
        target: z.string().min(1).max(256), body: z.string().min(1)
      }, async args => {
        try { return result(await callTool('sesswire_send', args)) } catch (error) { return toolError(error) }
      }),
      client.tool('sesswire_reply', REPLY_DESCRIPTION, {
        message_id: z.string().regex(UUID), body: z.string().min(1)
      }, async args => {
        try { return result(await callTool('sesswire_reply', args)) } catch (error) { return toolError(error) }
      }),
      client.tool('sesswire_status', 'Read the delivery status of a message in which this session participates.', {
        message_id: z.string().regex(UUID)
      }, async args => {
        try { return result(await callTool('sesswire_status', args)) } catch (error) { return toolError(error) }
      })
    ]
    return client.createSdkMcpServer({ name: 'sesswire', version: '0.1.0', tools })
  }

  async function run() {
    if (started) throw new Error('Qoder SDK session was already started')
    if (closed) throw new Error('Qoder SDK session is closed')
    started = true
    runPromise = (async () => {
      try {
        activeSdk = sdk || await import('@qoder-ai/qoder-agent-sdk')
        const mcpServer = createMcpServer(activeSdk)
        qoderQuery = activeSdk.query({
          prompt: inputStream(),
          options: {
            auth: activeSdk.qodercliAuth(),
            cwd,
            mcpServers: { sesswire: mcpServer },
            ...(allowedTools === undefined ? {} : { allowedTools })
          }
        })
        for await (const message of qoderQuery) {
          await onMessage(message)
          if (message?.type === 'system' && message.subtype === 'init') {
            if (!validSessionId(message.session_id)) throw new Error('Qoder SDK did not provide a valid session ID')
            if (nativeId === message.session_id) continue
            if (nativeId) throw new Error('Qoder SDK session identity changed')
            nativeId = message.session_id
            const session = await activate(autoJoin)
            settleReady(null, {
              product: 'qoder', nativeId, shortcode: session.shortcode, nickname: session.nickname ?? null,
              joined: session.joined, online: session.online
            })
          }
          if (message?.type === 'result' && message.is_error && !readySettled) {
            settleReady(new Error(message.error_message || message.errors?.[0] || 'Qoder SDK session failed'))
          }
        }
        if (!readySettled) settleReady(new Error('Qoder SDK session ended before initialization'))
      } catch (error) {
        settleReady(error)
        throw error
      } finally {
        await close()
      }
    })()
    return runPromise
  }

  function submit(text) {
    if (typeof text !== 'string' || text.length === 0 || text.length > 16384) throw new TypeError('Qoder input must contain 1 to 16384 characters')
    if (closed) return false
    const value = {
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text }] },
      parent_tool_use_id: null,
      ...(nativeId ? { session_id: nativeId } : {})
    }
    void enqueueInput(value, false)
    return true
  }

  function closeInput() {
    for (const input of [...pendingInputs]) settleInput(input, { outcome: 'unknown', evidence: 'qoder-session-closed-before-input' })
    for (const waiter of inputWaiters.splice(0)) waiter(null)
    inputQueue.length = 0
  }

  function close() {
    if (closePromise) return closePromise
    closed = true
    if (!readySettled) settleReady(new Error('Qoder SDK session closed before initialization'))
    if (pollTimer !== undefined) clearTimeout(pollTimer)
    if (heartbeatTimer !== undefined) clearTimeout(heartbeatTimer)
    pollTimer = undefined
    heartbeatTimer = undefined
    closeInput()
    closePromise = (async () => {
      await qoderQuery?.close?.().catch?.(() => {})
      while (polling || heartbeating) await new Promise(resolveDelay => setTimeout(resolveDelay, 5))
      await Promise.all([...observed].map(([id, session]) => setOffline(id, session)))
      await activeSdk?.shutdownDaemon?.().catch?.(() => {})
    })()
    return closePromise
  }

  return { ready, run, submit, close }
}

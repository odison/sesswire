import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SHORTCODE } from '../../core/addressing.js'
import { MAX_MESSAGE_BYTES, messageBodyError } from '../../core/text.js'
import { localPaths } from '../../runtime/config.js'
import { isRouterPort } from '../../runtime/port.js'
import { readRouterSettings, validNamespace } from './router-settings.js'

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
const BODY_HINT = 'The body limit is ' + MAX_MESSAGE_BYTES + ' UTF-8 bytes.'
const TOO_LARGE = 'message-too-large. ' + BODY_HINT
export const SEND_DESCRIPTION = 'Send text directly to an exact shortcode, a local nickname, or a logical name such as 总负责人 or project/总负责人, including explicit group names. If ambiguous, use an exact shortcode qualified by node if needed. No directory lookup is needed. Returns routing acceptance without waiting for a reply. ' + BODY_HINT
export const RENAME_DESCRIPTION = 'Set this session’s local Sesswire nickname, or pass null to clear it. Use the nickname returned by the router, which may add four digits if occupied.'
export const TRANSFER_DESCRIPTION = 'Only on explicit user request, give this session’s nickname to another local session by exact shortcode. The recipient must have no nickname.'
export const REPLY_DESCRIPTION = 'Reply to the original sender of a message you received. ' + BODY_HINT

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const allowedKeys = {
  sesswire_identity: [], sesswire_join: [], sesswire_leave: [], sesswire_directory: ['shortcode'],
  sesswire_rename: ['nickname'], sesswire_transfer_nickname: ['recipient'],
  sesswire_send: ['target', 'body'], sesswire_reply: ['message_id', 'body'], sesswire_status: ['message_id']
}
const tool = (name, description, properties = {}, required = []) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false }
})
export const sessionTools = [
  tool('sesswire_identity', 'Show this native session’s Sesswire shortcode, nickname and join state.'),
  tool('sesswire_rename', RENAME_DESCRIPTION, {
    nickname: { type: ['string', 'null'], minLength: 1, maxLength: 256 }
  }, ['nickname']),
  tool('sesswire_transfer_nickname', TRANSFER_DESCRIPTION, {
    recipient: { type: 'string', minLength: 6, maxLength: 6 }
  }, ['recipient']),
  tool('sesswire_join', 'Explicitly join this native session to Sesswire.'),
  tool('sesswire_leave', 'Leave Sesswire from this native session.'),
  tool('sesswire_directory', 'List joined Sesswire sessions, optionally looking up one exact shortcode.', {
    shortcode: { type: 'string', minLength: 2, maxLength: 16 }
  }),
  tool('sesswire_send', SEND_DESCRIPTION, {
    target: { type: 'string', minLength: 1, maxLength: 256 }, body: { type: 'string' }
  }, ['target', 'body']),
  tool('sesswire_reply', REPLY_DESCRIPTION, {
    message_id: { type: 'string', format: 'uuid' }, body: { type: 'string' }
  }, ['message_id', 'body']),
  tool('sesswire_status', 'Read the delivery status of a message in which this session participates.', {
    message_id: { type: 'string', format: 'uuid' }
  }, ['message_id'])
]

export async function nicknameRequest(post, identity, name, args) {
  if (!isObject(args) || Object.keys(args).length !== 1) throw new Error('Invalid nickname tool arguments')
  let path, payload
  if (name === 'sesswire_rename') {
    const { nickname } = args
    if (!Object.hasOwn(args, 'nickname') || (nickname !== null &&
        (typeof nickname !== 'string' || !nickname.length || nickname.length > 256))) throw new Error('Invalid nickname')
    path = '/v1/session/rename'
    payload = { ...identity, nickname }
  } else {
    if (name !== 'sesswire_transfer_nickname' || !Object.hasOwn(args, 'recipient') ||
        typeof args.recipient !== 'string' || !SHORTCODE.test(args.recipient)) throw new Error('Invalid recipient shortcode')
    path = '/v1/session/nickname/transfer'
    payload = { ...identity, recipient: args.recipient }
  }
  try {
    return await post(path, payload)
  } catch (error) {
    if (error.status === 404 && error.message === 'not-found') throw new Error('router-upgrade-required: 路由器需要升级')
    throw error
  }
}

export function assertMessageBody(body) {
  const code = messageBodyError(body)
  if (code) throw new Error(code === 'message-too-large' ? TOO_LARGE : code)
}

export async function readRouterResponse(response) {
  const text = await response.text()
  if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) throw new Error('Router response exceeded limit')
  let value
  try { value = JSON.parse(text) } catch { throw new Error('Router returned invalid JSON') }
  if (!response.ok) {
    const code = value?.error
    const error = new Error(response.status === 413 && code === 'message-too-large' ? TOO_LARGE : code || 'Router request failed')
    error.status = response.status
    throw error
  }
  return value
}

function normalizeBaseUrl(value) {
  let url
  try { url = new URL(value) } catch { throw new Error('SESSWIRE_URL must be a local HTTP URL') }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error('SESSWIRE_URL must use http://127.0.0.1:<port>')
  }
  return url.origin
}

function localRouterSettings(env) {
  const { SESSWIRE_URL: url, SESSWIRE_NAMESPACE: namespace } = env
  let contents
  if (url == null || namespace == null) {
    try { contents = readFileSync(join(localPaths(env).root, 'router.json'), 'utf8') }
    catch (error) { if (error.code !== 'ENOENT') return null }
  }
  return readRouterSettings(url, namespace, contents, isRouterPort)
}

export function readAutoJoin(env, product, { whenMissing = false } = {}) {
  try {
    const settings = JSON.parse(readFileSync(join(localPaths(env).root, 'integrations.json'), 'utf8'))
    return settings?.version === 1 && settings.products?.[product]?.autoJoin === true
  } catch (error) { return error.code === 'ENOENT' && whenMissing }
}

export function reconnectDelay(attempt, conflict, random = Math.random()) {
  const limit = conflict ? 30_000 : Math.min(30_000, 1000 * 2 ** attempt)
  return Math.round(limit * (0.9 + 0.1 * random))
}

// The host supplies the trusted native ID and the one irreversible enqueue operation.
export function createSessionClient({
  product, enqueue, streamInput, onObserved, canClaim, canAutoJoin, canResume, autoJoinOnTool = true,
  displayName = null, projectPath = null, watchDisconnect = false,
  retryDelay = reconnectDelay, onWarning = message => console.error('[Sesswire]', message),
  env = process.env, fetchImpl = fetch, pollIntervalMs = 1000, heartbeatIntervalMs = 5000, queueTimeoutMs = 10000
}) {
  const settings = localRouterSettings(env)
  if (!settings) {
    // A bad file must not disable the product or route credentials to a
    // different instance. Keep tool registration available for diagnostics.
    const message = 'router-config-invalid: check port and namespace in router.json and restart the adapter'
    onWarning(message)
    return { async start() { return null }, async resume() { throw new Error(message) }, async callTool() { throw new Error(message) }, async close() {} }
  }
  const baseUrl = normalizeBaseUrl(settings.baseUrl)
  const namespace = settings.namespace
  const configuredToken = env.SESSWIRE_TOKEN
  if (configuredToken !== undefined && (typeof configuredToken !== 'string' || configuredToken.length < 32)) throw new Error('SESSWIRE_TOKEN must contain at least 32 characters')
  if (!validNamespace(namespace)) throw new Error('SESSWIRE_NAMESPACE is required')
  if (![pollIntervalMs, heartbeatIntervalMs, queueTimeoutMs].every(value => Number.isSafeInteger(value) && value >= 0)) throw new TypeError('Adapter timer values must be non-negative integers')

  const runtimeId = randomUUID()
  const joined = new Set()
  const observed = new Map()
  const observing = new Map()
  const joinModes = new Map()
  const retries = new Map()
  let upgradeRequired = false
  const watches = new Map()
  const handoffs = new Map()
  let timer
  let heartbeatTimer
  let polling = false
  let heartbeating = false
  let closed = false
  let inFlightCalls = 0
  let closePromise
  const shutdown = new AbortController()

  const identity = nativeId => ({ product, namespace, nativeId, runtimeId })
  let headers

  function routerHeaders() {
    if (headers) return headers
    // Never create credentials. The router may not have started for the first time yet.
    const token = configuredToken ?? readFileSync(localPaths(env).tokenPath, 'utf8').trim()
    if (token.length < 32) throw new Error('router-unavailable')
    headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
    return headers
  }

  async function post(path, body, { retryRequestId = false } = {}) {
    let lastError
    for (let attempt = 0; attempt < (retryRequestId ? 2 : 1); attempt++) {
      try {
        const response = await fetchImpl(baseUrl + path, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2500),
          headers: routerHeaders(),
          body: JSON.stringify(body)
        })
        return await readRouterResponse(response)
      } catch (error) {
        lastError = error
        // Only a message request with the exact same request ID can be retried safely.
        if (!retryRequestId || error?.status || attempt === 1) throw error
      }
    }
    throw lastError
  }

  async function ensureWatch(nativeId, session) {
    if (!watchDisconnect || closed) return
    const previous = watches.get(nativeId)
    if (previous?.bindingId === session.bindingId) return
    previous?.controller.abort()
    const controller = new AbortController()
    const { bindingId, generation } = session
    const watch = { bindingId, controller }
    watches.set(nativeId, watch)
    const forget = () => {
      if (watches.get(nativeId) === watch) watches.delete(nativeId)
    }
    // Bound the handshake only. The router holds the response open until exit.
    const deadline = setTimeout(() => controller.abort(), 2500)
    try {
      const response = await fetchImpl(baseUrl + '/v1/session/watch', {
        method: 'POST', redirect: 'error', headers: routerHeaders(), signal: controller.signal,
        body: JSON.stringify({ ...identity(nativeId), bindingId, generation })
      })
      if (!response.ok) {
        await response.body?.cancel()
        forget()
        return
      }
      void response.body.pipeTo(new WritableStream()).then(forget, forget)
    } catch {
      // The lease still protects the binding. Retry on the next heartbeat.
      forget()
    } finally { clearTimeout(deadline) }
  }

  function scheduleRetry(nativeId, error, attempt = 0) {
    if (closed || retries.has(nativeId)) return
    const conflict = error?.status === 409 && error.message === 'active-runtime-binding'
    const timer = setTimeout(() => {
      if (!closed) void observe(nativeId, attempt + 1).catch(() => {})
    }, retryDelay(attempt, conflict))
    retries.set(nativeId, { timer, conflict })
  }

  // A lifecycle hook can request a binding but never create an identity. Keep
  // that restriction across retries and lease loss until a regular tool or
  // display supplies its own authority to observe the session.
  async function resume(nativeId) {
    if (closed || observing.has(nativeId) || retries.has(nativeId) || observed.has(nativeId)) return
    joinModes.set(nativeId, 'resume')
    await observe(nativeId)
  }

  async function endResumeMode(nativeId) {
    const pending = observing.get(nativeId)?.pending
    if (pending) await pending.catch(() => {})
    if (joinModes.get(nativeId) !== 'resume') return
    // A regular tool or display can try immediately. Don't let the hook's
    // timer fire later as an unconditional observation.
    const retry = retries.get(nativeId)
    if (retry) {
      clearTimeout(retry.timer)
      retries.delete(nativeId)
    }
    joinModes.delete(nativeId)
  }

  function resumeBlocked(nativeId) {
    return canResume && joinModes.get(nativeId) === 'resume' && !canResume(nativeId)
  }

  async function start(nativeId, { autoJoin = readAutoJoin(env, product), explicitJoin = false } = {}) {
    if (joinModes.get(nativeId) === 'resume') await endResumeMode(nativeId)
    // A tool may already be observing without permission to join. Wait for
    // that observation to finish so it cannot swallow a display request.
    if (!autoJoinOnTool && autoJoin && observing.has(nativeId)) await observing.get(nativeId).pending.catch(() => {})
    if (closed) return null
    if (explicitJoin === true) joinModes.set(nativeId, 'explicit')
    else if (autoJoin === true) joinModes.set(nativeId, 'automatic')
    // A failed first attempt leaves the native host and its tools available.
    try { return await observe(nativeId) } catch { return null }
  }

  async function observe(nativeId, attempt = 0, allowAutoJoin = true) {
    const retry = retries.get(nativeId)
    if (retry && !attempt) throw new Error(retry.conflict ? 'active-runtime-binding' : 'router-unavailable')
    if (retry) retries.delete(nativeId)
    if (observing.has(nativeId)) return observing.get(nativeId).pending
    const resuming = joinModes.get(nativeId) === 'resume'
    if (resumeBlocked(nativeId)) {
      await setOffline(nativeId, observed.get(nativeId))
      return null
    }
    const pending = (async () => {
      let { session } = resuming
        ? await post('/v1/session/resume', identity(nativeId))
        : await post('/v1/session/observe', { ...identity(nativeId), displayName, projectPath })
      if (resuming && session === null) {
        watches.get(nativeId)?.controller.abort()
        observed.delete(nativeId)
        joined.delete(nativeId)
        return null
      }
      if (resuming && (session?.nativeId !== nativeId || session.runtimeId !== runtimeId ||
          session.product !== product || session.namespace !== namespace || session.joined !== true ||
          session.online !== true || session.left !== false || !UUID.test(session.bindingId) ||
          !Number.isSafeInteger(session.generation))) throw new Error('Invalid resume response')
      const previous = observed.get(nativeId)
      observed.set(nativeId, session)
      const mode = joinModes.get(nativeId)
      if (!closed && mode === 'explicit') {
        // A startup --join survives an outage only until membership is confirmed.
        // After a lost response, respect a leave recorded since the first attempt.
        const leftSinceAttempt = session.left && previous?.left === false
        if (!session.joined && !leftSinceAttempt) {
          const value = await post('/v1/session/join', identity(nativeId))
          session = value.session
          observed.set(nativeId, session)
        }
        joinModes.delete(nativeId)
      } else if (!closed && allowAutoJoin && mode === 'automatic' && !upgradeRequired &&
          !session.joined && !session.left && (!canAutoJoin || canAutoJoin(nativeId))) {
        try {
          const value = await post('/v1/session/join', { ...identity(nativeId), automatic: true })
          session = value.session
          observed.set(nativeId, session)
        } catch (error) {
          if (error.status !== 400 || error.message !== 'invalid-fields') throw error
          // A legacy router cannot guard a previous leave. Never retry as a manual join.
          if (!upgradeRequired) onWarning('router-upgrade-required: 路由器需要升级，已停止自动加入')
          upgradeRequired = true
        }
      }
      // Child metadata may arrive during either the resume or the watch handshake.
      if (!resumeBlocked(nativeId)) await ensureWatch(nativeId, session)
      if (resumeBlocked(nativeId)) {
        await setOffline(nativeId, session)
        return null
      }
      if (session.joined) joined.add(nativeId)
      else joined.delete(nativeId)
      ensureHeartbeat()
      ensurePolling()
      if (!closed) onObserved?.(session)
      return session
    })().catch(error => {
      if (resuming && error?.status === 404) throw new Error('router-upgrade-required')
      scheduleRetry(nativeId, error, attempt)
      if (resuming && !(error?.status === 409 && error.message === 'active-runtime-binding')) {
        throw new Error('router-unavailable')
      }
      if (!error?.status || error.status >= 500) throw new Error('router-unavailable')
      throw error
    }).finally(() => observing.delete(nativeId))
    // Preserve the reason for retry until this observation actually completes.
    observing.set(nativeId, { pending, retry })
    return pending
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
      if (observed.get(nativeId) === session) {
        observed.delete(nativeId)
        joined.delete(nativeId)
      }
    }
  }

  async function heartbeat(nativeId, session = observed.get(nativeId)) {
    if (!session?.bindingId || !Number.isSafeInteger(session.generation)) throw new Error('Observed binding is unavailable')
    // A dropped watch handshake can release this binding. Renew afterwards so
    // the final ownership check still immediately precedes native submission.
    if (watchDisconnect) await ensureWatch(nativeId, session)
    try {
      const value = await post('/v1/session/heartbeat', {
        ...identity(nativeId), bindingId: session.bindingId, generation: session.generation
      })
      const next = value?.session
      if (!next || next.bindingId !== session.bindingId || next.generation !== session.generation) throw new Error('Heartbeat binding changed')
      if (resumeBlocked(nativeId) && observed.get(nativeId) === session) {
        await setOffline(nativeId, session)
        return null
      }
      // An observation or explicit membership change may finish while this request waits.
      if (observed.get(nativeId) === session) {
        observed.set(nativeId, next)
        if (next.joined) joined.add(nativeId)
        else joined.delete(nativeId)
        ensurePolling()
      }
      return observed.get(nativeId)
    } catch (error) {
      if (error?.status === 409 && !closed) {
        if (observed.get(nativeId) !== session) return observed.get(nativeId)
        // Retain the proven native identity throughout an outage. observe preserves
        // persisted membership and refuses to replace another active runtime.
        const pending = observe(nativeId)
        // A stale heartbeat starts recovery immediately, without a retry timer.
        // Keep the address visible but mark it offline until observation finishes.
        const recovery = observing.get(nativeId)
        if (recovery) recovery.retry ??= { conflict: false }
        return pending
      }
      if (observed.get(nativeId) === session) scheduleRetry(nativeId, error)
      throw error
    }
  }

  async function heartbeatPass() {
    if (heartbeating || closed) return
    heartbeating = true
    try {
      for (const [nativeId, session] of [...observed]) {
        if (closed) break
        if (retries.has(nativeId) || observing.has(nativeId)) continue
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
      try {
        await reportResult(nativeId, handoff.attempt, handoff.outcome.outcome, handoff.outcome.evidence)
      } catch (error) {
        if (error.status === 409 && ['claim-no-longer-active', 'stale-runtime-binding'].includes(error.message)) handoffs.delete(nativeId)
        throw error
      }
      handoffs.delete(nativeId)
      return true
    }
    const session = observed.get(nativeId)
    if (!session?.joined || (!handoff && canClaim && !canClaim(nativeId))) return
    const current = await heartbeat(nativeId, session)
    if (closed || !current?.joined || resumeBlocked(nativeId)) return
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
    if (resumeBlocked(nativeId)) {
      // Leave the claim prepared so the next eligible binding can recover it.
      handoffs.delete(nativeId)
      await setOffline(nativeId, current)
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
    const active = !shutdown.signal.aborted && await heartbeat(nativeId)
    if (shutdown.signal.aborted || !active?.joined || active.bindingId !== handoff.attempt.bindingId || active.generation !== handoff.attempt.generation) {
      handoff.outcome = { outcome: 'unknown', evidence: closed ? 'adapter-closed-before-queue' : 'binding-changed-before-queue' }
    } else {
      // Save the outcome before posting it. Lost result responses may be retried,
      // but this handoff can never invoke the native command a second time.
      handoff.outcome = await queueOnce(nativeId, handoff.message)
    }
    await reportResult(nativeId, handoff.attempt, handoff.outcome.outcome, handoff.outcome.evidence)
    handoffs.delete(nativeId)
    return true
  }

  async function queueOnce(nativeId, message) {
    const text = `[Sesswire message ${message.id} from ${message.senderShortcode || 'unknown'}${message.replyTo ? ` replying to ${message.replyTo}` : ''}]\n${message.body}\n\nTo reply, call sesswire_reply with message_id "${message.id}".`
    try {
      // The SDK input stream applies backpressure until it consumes this item
      // or closes. A command timeout would leave a queued input behind.
      if (streamInput) return await streamInput(nativeId, text, message.id)
      const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(queueTimeoutMs)])
      const interrupted = new Promise(resolve => signal.addEventListener('abort', () => {
        resolve({ outcome: 'unknown', evidence: product + (closed ? '-queue-observation-ended' : '-queue-observation-timeout') })
      }, { once: true }))
      return await Promise.race([enqueue(nativeId, text, signal, message.id), interrupted])
    } catch {
      // The native call may have completed even if its acknowledgement was lost.
      return { outcome: 'unknown', evidence: product + '-queue-result-unknown' }
    }
  }

  async function pollPass() {
    if (polling || closed) return
    polling = true
    let drain = false
    try {
      for (const nativeId of new Set([...joined, ...handoffs.keys()])) {
        if (closed) break
        if (retries.has(nativeId) || observing.has(nativeId)) continue
        try {
          if (await advanceHandoff(nativeId) && streamInput) drain = true
        } catch {
          // The in-memory handoff retains exact claim/start/result requests while
          // transport recovers. Native submissions are never retried.
        }
      }
    } finally {
      polling = false
      if (!closed && (joined.size > 0 || handoffs.size > 0)) timer = setTimeout(() => { timer = undefined; void pollPass() }, drain ? 0 : pollIntervalMs)
    }
  }

  function ensurePolling() {
    if (!closed && (joined.size > 0 || handoffs.size > 0) && !polling && timer === undefined) void pollPass()
  }

  async function callTool(nativeId, name, args = {}) {
    if (closed) throw new Error('Sesswire adapter is closed')
    inFlightCalls++
    try {
      return await executeTool(nativeId, name, args)
    } finally {
      inFlightCalls--
    }
  }

  async function executeTool(nativeId, name, args) {
    if (!Object.hasOwn(allowedKeys, name)) throw new Error('Unknown Sesswire tool')
    if (!isObject(args) || Object.keys(args).some(key => !allowedKeys[name].includes(key))) throw new Error('Invalid tool arguments')
    const required = name === 'sesswire_send' ? ['target', 'body'] :
      name === 'sesswire_reply' ? ['message_id', 'body'] : name === 'sesswire_status' ? ['message_id'] : []
    if (required.some(key => !Object.hasOwn(args, key))) throw new Error('Missing required tool argument')
    if (name === 'sesswire_send' && (typeof args.target !== 'string' || args.target.length < 1 || args.target.length > 256)) throw new Error('Invalid message')
    if (name === 'sesswire_reply' && (typeof args.message_id !== 'string' || !UUID.test(args.message_id))) throw new Error('Invalid reply')
    if (name === 'sesswire_send' || name === 'sesswire_reply') assertMessageBody(args.body)
    if (name === 'sesswire_status' && (typeof args.message_id !== 'string' || !UUID.test(args.message_id))) throw new Error('Invalid message ID')

    if (joinModes.get(nativeId) === 'resume') await endResumeMode(nativeId)
    if (closed) throw new Error('Sesswire adapter is closed')
    const session = await observe(nativeId, 0, autoJoinOnTool)
    if (closed && name !== 'sesswire_identity') throw new Error('Sesswire adapter is closed')
    if (session.joined) joined.add(nativeId)
    ensurePolling()
    let result
    if (name === 'sesswire_identity') result = { shortcode: session.shortcode, nickname: session.nickname ?? null, joined: session.joined, left: session.left ?? null, online: session.online }
    else if (name === 'sesswire_rename' || name === 'sesswire_transfer_nickname') {
      result = await nicknameRequest(post, identity(nativeId), name, args)
    } else if (name === 'sesswire_join') {
      const value = await post('/v1/session/join', identity(nativeId))
      observed.set(nativeId, value.session)
      joined.add(nativeId)
      ensurePolling()
      result = { shortcode: value.session.shortcode, nickname: value.session.nickname ?? null, joined: value.session.joined }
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

  function close({ drain = false } = {}) {
    if (closePromise) return closePromise
    closed = true
    if (timer !== undefined) clearTimeout(timer)
    if (heartbeatTimer !== undefined) clearTimeout(heartbeatTimer)
    for (const retry of retries.values()) clearTimeout(retry.timer)
    retries.clear()
    timer = undefined
    heartbeatTimer = undefined
    // A disappearing display can wait for the bounded native queue result.
    // Host shutdown still interrupts an unresponsive command immediately.
    if (!drain) shutdown.abort()
    closePromise = (async () => {
      while (inFlightCalls > 0 || observing.size || polling || heartbeating) await new Promise(resolve => setTimeout(resolve, 5))
      await Promise.all([...observed].map(([nativeId, session]) => setOffline(nativeId, session)))
      for (const watch of watches.values()) watch.controller.abort()
      watches.clear()
    })()
    return closePromise
  }

  function snapshot(nativeId) {
    const retry = retries.get(nativeId) ?? observing.get(nativeId)?.retry
    return { session: observed.get(nativeId), retrying: !!retry, conflict: !!retry?.conflict, upgradeRequired }
  }

  return { start, resume, callTool, close, snapshot }
}

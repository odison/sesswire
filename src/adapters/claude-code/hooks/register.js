import { readRouterSettings, validNamespace } from './router-settings.js'
import { SHORTCODE } from './address-line.js'
import { createStatusLine } from './statusline.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const BODY_LIMIT = 16_384
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
const BODY_HINT = 'The body limit is ' + BODY_LIMIT + ' UTF-8 bytes.'
const TOO_LARGE = 'message-too-large. ' + BODY_HINT

function newId() {
  if (!globalThis.crypto?.getRandomValues) throw new Error('secure-random-unavailable')
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

// The standalone hook cannot rely on Node's Buffer or a host-provided TextEncoder.
function fitsUtf8(value, limit) {
  if (value.length > limit) return false
  if (value.length * 3 <= limit) return true
  let bytes = 0
  for (const char of value) {
    const code = char.codePointAt(0)
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
    if (bytes > limit) return false
  }
  return true
}

function messageBodyError(value) {
  // In Unicode mode a valid surrogate pair matches a single non-surrogate code point.
  if (typeof value !== 'string' || /[\0\uD800-\uDFFF]/u.test(value)) return 'invalid-message'
  return fitsUtf8(value, BODY_LIMIT) ? null : TOO_LARGE
}

// Keep in sync with src/runtime/port.js. The standalone mod cannot import it.
const unusablePorts = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 80,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139,
  143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548,
  554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659,
  4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080
])
const isRouterPort = port => Number.isInteger(port) && port >= 1 && port <= 65535 && !unusablePorts.has(port)
const validBase = value => {
  if (typeof value !== 'string') return false
  const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(value)
  return Boolean(match && isRouterPort(Number(match[1])))
}
const validUuid = value => typeof value === 'string' && UUID.test(value)

// The standalone mod cannot import runtime/config.js. Resolve the same data root
// through Claude's read-only capabilities, never relative to the open project.
async function localRoot($) {
  const local = await $.env.get('LOCALAPPDATA')
  if (local) return /^(?:[a-z]:[\\/]|\/)/i.test(local) ? local + '/Sesswire' : undefined
  const { platform } = await $.session.info()
  if (platform === 'windows') {
    const profile = await $.env.get('USERPROFILE')
    return /^[a-z]:[\\/]/i.test(profile) ? profile + '/AppData/Local/Sesswire' : undefined
  }
  const home = await $.env.get('HOME')
  if (!home?.startsWith('/')) return
  const xdg = await $.env.get('XDG_DATA_HOME')
  const root = platform === 'macos' ? home + '/Library/Application Support/Sesswire'
    : (xdg?.startsWith('/') ? xdg : home + '/.local/share') + '/Sesswire'
  if (await $.fs.exists(root)) return root
  const legacy = home + '/AppData/Local/Sesswire'
  return await $.fs.exists(legacy) ? legacy : root
}

async function configure($, state, event) {
  const [base, token, namespace] = await Promise.all([
    $.env.get('SESSWIRE_URL'), $.env.get('SESSWIRE_TOKEN'), $.env.get('SESSWIRE_NAMESPACE')
  ])
  const interactive = event?.isInteractive === true && event.agentId == null
  const needsRouter = base == null || namespace == null
  let root, contents
  try {
    if (needsRouter || token == null || interactive) root = await localRoot($)
    if (needsRouter && !root) contents = null
    else if (needsRouter && await $.fs.exists(root + '/router.json')) contents = await $.fs.read(root + '/router.json') ?? null
  } catch { contents = null }
  const router = readRouterSettings(base, namespace, contents, isRouterPort)
  state.configInvalid = !router
  if (!router) {
    state.base = undefined
    if (interactive) {
      try { await $.ui.toast('Sesswire router-config-invalid: 请检查本机 router.json') } catch {}
    }
    return
  }
  state.base = validBase(router.baseUrl) ? router.baseUrl : undefined
  state.namespace = validNamespace(router.namespace) ? router.namespace : undefined
  state.token = typeof token === 'string' && token.length >= 32 ? token : undefined
  state.tokenPath = token == null && root ? root + '/router.token' : undefined
  state.autoJoin = false
  if (!interactive || !root) return
  try {
    const settings = JSON.parse(await $.fs.read(root + '/integrations.json'))
    state.autoJoin = settings?.version === 1 && settings.products?.claude?.autoJoin === true
  } catch { /* Missing or unreadable settings leave automatic joining disabled. */ }
}

async function request($, state, path, value, { retrySameRequest = false, timeoutMs = 2000 } = {}) {
  if (!state.base) throw new Error('router-not-configured')
  if (!state.token && state.tokenPath) {
    // A router started later can supply the file on the next attempt.
    const token = (await $.fs.read(state.tokenPath)).trim()
    if (token.length >= 32) state.token = token
  }
  if (!state.token) throw new Error('router-unavailable')
  const body = JSON.stringify(value)
  const send = async () => {
    const response = await $.http.fetch(state.base + path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + state.token, 'content-type': 'application/json' },
      body, timeoutMs, redirect: 'manual'
    })
    if (typeof response.text !== 'string' || !fitsUtf8(response.text, MAX_RESPONSE_BYTES)) throw new Error('invalid-router-response')
    let parsed
    try { parsed = JSON.parse(response.text) } catch { throw new Error('invalid-router-response') }
    if (!response.ok) {
      const error = new Error(typeof parsed?.error === 'string' ? parsed.error : 'router-request-failed')
      error.status = response.status
      throw error
    }
    return parsed
  }
  try { return await send() }
  catch (error) {
    if (!retrySameRequest || error?.status) throw error
    // The same request ID/body is used, so a lost local response cannot create a second message.
    return send()
  }
}

function identity(namespace, runtimeId, nativeId) {
  if (!validUuid(nativeId)) throw new Error('native-identity-unavailable')
  return { product: 'claude', namespace, nativeId, runtimeId }
}

// Claude restricts host capabilities to direct calls in the hook module.
// Refresh asynchronously only when the cached label changed.
async function updateStatus($, state, action, ...args) {
  try {
    const revision = state.status.revision
    state.status[action](...args)
    if (revision !== state.status.revision) await $.ui.invalidate('ui.render')
  } catch { /* A missing surface must not interrupt the session. */ }
}

function sameIdentity(session, caller) {
  return session?.product === caller.product && session.namespace === caller.namespace &&
    session.nativeId === caller.nativeId && session.runtimeId === caller.runtimeId
}

function sameBinding(session, caller, binding) {
  return sameIdentity(session, caller) && session.address === binding.address &&
    session.bindingId === binding.bindingId && session.generation === binding.generation && session.online === true
}

async function observe($, state, nativeId, generation = state.generation) {
  if (!live(state, nativeId, generation)) throw new Error('native-session-ending')
  const caller = identity(state.namespace, state.runtimeId, nativeId)
  state.seen.add(nativeId)
  state.activeNativeId = nativeId
  updateStatus($, state, 'select', nativeId)
  const result = await request($, state, '/v1/session/observe', {
    ...caller, displayName: null, projectPath: null
  })
  if (!sameIdentity(result?.session, caller)) {
    if (live(state, nativeId, generation)) state.invalid.add(nativeId)
    throw new Error('router-identity-mismatch')
  }
  let currentId
  try {
    currentId = await $.session.id()
  } catch (error) {
    try { await releaseBinding($, state, caller, result.session, 400) } catch {}
    throw error
  }
  if (!live(state, nativeId, generation) || currentId !== nativeId) {
    // The server may have received observe after the end hook released its
    // earlier binding. Release this exact late generation instead of caching it.
    try { await releaseBinding($, state, caller, result.session, 400) } catch {}
    throw new Error('native-session-ended')
  }
  state.bindings.set(nativeId, result.session)
  state.lost.delete(nativeId)
  state.invalid.delete(nativeId)
  updateStatus($, state, 'update', result.session)
  return { caller, session: result.session }
}

function loseBinding($, state, nativeId, binding) {
  const current = state.bindings.get(nativeId)
  if (current && (current.bindingId !== binding.bindingId || current.generation !== binding.generation || current.runtimeId !== binding.runtimeId)) return
  state.bindings.delete(nativeId)
  state.lost.add(nativeId)
  updateStatus($, state, 'fail', nativeId)
}

async function renewBinding($, state, caller, binding, generation) {
  const revision = state.status.revision
  try {
    const result = await request($, state, '/v1/session/heartbeat', {
      ...caller, bindingId: binding.bindingId, generation: binding.generation
    }, { timeoutMs: 1000 })
    if (!live(state, caller.nativeId, generation)) throw new Error('native-binding-changed')
    if (!sameBinding(result?.session, caller, binding)) {
      loseBinding($, state, caller.nativeId, binding)
      state.invalid.add(caller.nativeId)
      throw new Error('router-binding-mismatch')
    }
    if (!sameBinding(state.bindings.get(caller.nativeId), caller, binding)) {
      throw new Error('native-binding-changed')
    }
    state.bindings.set(caller.nativeId, result.session)
    // A delayed heartbeat must not undo a newer membership or nickname change.
    if (revision === state.status.revision) updateStatus($, state, 'update', result.session)
    return result.session
  } catch (error) {
    if (error?.status === 409 && live(state, caller.nativeId, generation)) loseBinding($, state, caller.nativeId, binding)
    else if (revision === state.status.revision && live(state, caller.nativeId, generation)) updateStatus($, state, 'fail', caller.nativeId)
    throw error
  }
}

// Polling, independent heartbeat and interactive tools share one retry window.
// A new native ID after /clear is free to start immediately.
async function deferRetry($, state, nativeId, generation, error) {
  const conflict = error?.status === 409 && error.message === 'active-runtime-binding'
  if (live(state, nativeId, generation)) updateStatus($, state, 'fail', nativeId, conflict)
  if (!conflict && error?.status && error.status < 500) return
  const now = await $.clock.now()
  const previous = state.retries.get(nativeId)
  if (!live(state, nativeId, generation) || previous?.until > now) return
  const limit = conflict ? 30_000 : Math.min(30_000, (previous?.limit ?? 500) * 2)
  const delay = Math.round(limit * (0.9 + 0.1 * Math.random()))
  state.retries.set(nativeId, { limit, until: now + delay, conflict })
}

async function joinAutomatically($, state, caller, session, generation) {
  const id = caller.nativeId
  if (await $.session.id() !== id || !live(state, id, generation) || state.bindings.get(id) !== session) return null
  let result
  try {
    result = await request($, state, '/v1/session/join', { ...caller, automatic: true })
  } catch (error) {
    if (!live(state, id, generation) || error.status !== 400 || error.message !== 'invalid-fields') throw error
    // A legacy router cannot enforce an earlier leave. Only an explicit tool
    // call may send the old form of join.
    state.autoJoin = false
    try { await $.ui.toast('Sesswire router-upgrade-required: 路由器需要升级，已停止自动加入') } catch {}
    return null
  }
  if (!live(state, id, generation) || state.bindings.get(id) !== session) return null
  if (!sameBinding(result?.session, caller, session)) {
    state.invalid.add(id)
    updateStatus($, state, 'fail', id)
    return null
  }
  state.bindings.set(id, result.session)
  updateStatus($, state, 'update', result.session)
  return { caller, session: result.session }
}

async function backgroundBinding($, state, nativeId, generation) {
  const retry = state.retries.get(nativeId)
  if (retry && await $.clock.now() < retry.until) return null
  if (!live(state, nativeId, generation) || state.invalid.has(nativeId)) return null
  const caller = identity(state.namespace, state.runtimeId, nativeId)
  state.activeNativeId = nativeId
  updateStatus($, state, 'select', nativeId)
  const cached = state.bindings.get(nativeId)
  try {
    let current = cached ? { caller, session: await renewBinding($, state, caller, cached, generation) }
      : await observe($, state, nativeId, generation)
    if (state.autoJoin && !current.session.joined && !current.session.left) {
      current = await joinAutomatically($, state, caller, current.session, generation)
    }
    if (live(state, nativeId, generation)) state.retries.delete(nativeId)
    return current
  } catch (error) {
    await deferRetry($, state, nativeId, generation, error)
    return null
  }
}

function live(state, nativeId, generation = state.generation) {
  return !state.closed && generation === state.generation && !state.ending.has(nativeId)
}

// Only a fresh host ID read at the entrance to a poll or tool can confirm a
// switch. During clear/resume Claude can still return the outgoing ID.
function confirmSession(state, nativeId, generation, resumePermit) {
  if (state.closed || generation !== state.generation || !validUuid(nativeId)) return false
  if (state.switchingFrom) {
    if (nativeId === state.switchingFrom) {
      if (!resumePermit || state.resumePermit !== resumePermit || resumePermit.generation !== generation ||
          resumePermit.nativeId !== nativeId) return false
    }
    state.resumePermit = undefined
    state.switchingFrom = undefined
    state.switchReason = undefined
    state.activeNativeId = nativeId
    state.ending.delete(nativeId)
    state.invalid.delete(nativeId)
  }
  return live(state, nativeId, generation)
}

async function releaseBinding($, state, caller, session, timeoutMs = 500) {
  if (!session?.bindingId || !Number.isSafeInteger(session.generation)) return false
  await request($, state, '/v1/session/offline', {
    ...caller,
    bindingId: session.bindingId, generation: session.generation
  }, { timeoutMs })
  return true
}

const obj = (properties = {}) => ({ type: 'object', properties, additionalProperties: false })
const tool = (name, description, inputSchema, isReadOnly = false) => ({
  name, description, inputSchema, isDeferred: false, ...(isReadOnly ? { isReadOnly: true } : {})
})

function sessionResult(session, includeNickname = true) {
  const { shortcode, joined, online, left = null, nickname = null } = session
  return { result: JSON.stringify({ shortcode, joined, online, left, ...(includeNickname ? { nickname } : {}) }) }
}

async function registerTool($, on, state, name, path, schema, { method, readOnly = false, validate, description } = {}) {
  const fullName = 'mcp__sesswire__' + name
  await $.tool.register(tool(name, description ?? 'Route an explicit Sesswire request using the current Claude Code session identity.', schema, readOnly))
  on('tool.call', { tool: fullName }, async ($call, event) => {
    const generation = state.generation
    let nativeId
    try {
      if (state.configInvalid) return { deny: 'router-config-invalid' }
      if (!state.base || (!state.token && !state.tokenPath) || !state.namespace || !state.runtimeId) return { deny: 'Sesswire router is not configured' }
      const resumePermit = state.resumePermit
      nativeId = await $call.session.id()
      if (!confirmSession(state, nativeId, generation, resumePermit)) throw new Error('native-session-ending')
      const retry = state.retries.get(nativeId)
      if (retry && await $call.clock.now() < retry.until) return { deny: retry.conflict ? 'active-runtime-binding' : 'router-unavailable' }
      let observed
      try {
        observed = await observe($call, state, nativeId, generation)
        if (live(state, nativeId, generation)) state.retries.delete(nativeId)
      } catch (error) {
        await deferRetry($call, state, nativeId, generation, error)
        if (state.retries.has(nativeId)) return { deny: state.retries.get(nativeId).conflict ? 'active-runtime-binding' : 'router-unavailable' }
        throw error
      }
      const { caller, session } = observed
      if (!live(state, nativeId, generation)) throw new Error('native-session-ending')
      // Native ToolCallInput spreads schema arguments beside these host fields.
      // The engine preserves argument collisions under $shadowed; none of this
      // adapter's schemas use reserved names, so reject those collisions.
      const { tool: eventTool, tool_use_id, agentId, requestMeta, consent, $shadowed, ...args } = event ?? {}
      if ($shadowed !== undefined || (eventTool !== undefined && eventTool !== fullName)) return { deny: 'Invalid Sesswire tool envelope' }
      const invalid = validate?.(args)
      if (invalid) return { deny: invalid }
      if (method === 'identity') return sessionResult(session)
      if (method === 'session') {
        const result = await request($call, state, path, caller)
        if (!live(state, nativeId, generation)) throw new Error('native-session-ending')
        if (result?.session?.address !== session.address) return { deny: 'Sesswire session response did not match this session' }
        state.bindings.set(nativeId, result.session)
        if (sameIdentity(result.session, caller)) updateStatus($call, state, 'update', result.session)
        else updateStatus($call, state, 'fail', nativeId)
        return sessionResult(result.session, name === 'join')
      }
      if (method === 'nickname') {
        const payload = name === 'rename' ? { ...caller, nickname: args.nickname } : { ...caller, recipient: args.recipient }
        try {
          const result = await request($call, state, path, payload)
          if (!live(state, nativeId, generation)) throw new Error('native-session-ending')
          const current = state.bindings.get(nativeId)
          const holder = name === 'rename' ? result?.shortcode : result?.holder
          if (current?.shortcode === holder && sameBinding(current, caller, session)) {
            updateStatus($call, state, 'update', { ...current, nickname: name === 'rename' ? result.nickname : null })
          }
          return { result: JSON.stringify(result) }
        } catch (error) {
          if (error.status === 404 && error.message === 'not-found') return { deny: 'router-upgrade-required: 路由器需要升级' }
          if (['invalid-name', 'invalid-recipient', 'nickname-unavailable', 'nickname-not-held', 'recipient-has-nickname', 'session-not-found'].includes(error.message)) {
            return { deny: error.message }
          }
          throw error
        }
      }
      if (method === 'message') {
        const requestId = newId()
        const payload = name === 'send'
          ? { ...caller, requestId, target: args.target, body: args.body }
          : { ...caller, requestId, replyTo: args.replyTo, body: args.body }
        const result = await request($call, state, path, payload, { retrySameRequest: true })
        if (!live(state, nativeId, generation)) throw new Error('native-session-ending')
        return { result: JSON.stringify(result) }
      }
      if (method === 'status') {
        const result = await request($call, state, path, { ...caller, messageId: args.messageId })
        if (!live(state, nativeId, generation)) throw new Error('native-session-ending')
        return { result: JSON.stringify(result) }
      }
      if (method === 'lookup') {
        const result = await request($call, state, path, { ...caller, shortcode: args.shortcode ?? null })
        if (!live(state, nativeId, generation)) throw new Error('native-session-ending')
        return { result: JSON.stringify(result) }
      }
      const result = await request($call, state, path, caller)
      if (!live(state, nativeId, generation)) throw new Error('native-session-ending')
      if (result?.session?.address !== session.address) return { deny: 'Sesswire session response did not match this session' }
      state.bindings.set(nativeId, result.session)
      return { result: JSON.stringify({ shortcode: result.session.shortcode, joined: result.session.joined }) }
    } catch (error) {
      const status = Number(error?.status)
      const code = typeof error?.message === 'string' ? error.message : ''
      if (status === 409 && ['stale-runtime-binding', 'session-not-observed'].includes(code) && live(state, nativeId, generation)) {
        updateStatus($call, state, 'fail', nativeId)
      }
      if (status === 413 && code === 'message-too-large') return { deny: TOO_LARGE }
      if (status === 400 && code === 'invalid-message') return { deny: code }
      if (status === 404) return { deny: 'Sesswire target or message was not found' }
      if (status === 409 && code === 'ambiguous-target') return { deny: 'ambiguous-target: Use an exact shortcode, qualified by node if needed.' }
      if (status === 409 && code === 'session-not-joined') return { deny: 'Join this native session before sending messages' }
      if (status === 409 && code === 'recipient-left') return { deny: 'Sesswire target has left; ask the local owner to update its logical mapping' }
      if (status === 409 && code === 'empty-group') return { deny: 'Sesswire group has no joined recipients' }
      if (status === 409 && code === 'reply-not-authorized') return { deny: 'This session cannot reply to that message' }
      if (status === 409 && code === 'request-id-conflict') return { deny: 'Sesswire request ID conflicts with a prior message' }
      return { deny: status ? 'Sesswire request failed (' + status + ')' : 'Sesswire request outcome is unknown' }
    }
  })
}

// A submitted prompt and its receipt may outlive a visit to a conversation.
// A later visit to the same ID must never pick up that visit's request.
function handoffKey(runtimeId, nativeId) {
  return runtimeId + '/' + nativeId
}

async function heartbeat($, state, generation) {
  if (state.heartbeatFlight || state.closed || generation !== state.generation || !state.base || !state.token || !state.namespace || !state.runtimeId) return
  const flight = {}
  state.heartbeatFlight = flight
  try {
    const nativeId = await $.session.id()
    const retry = state.retries.get(nativeId)
    // The poller owns normal reconnects. A native prompt can keep it suspended
    // indefinitely, so the independent heartbeat may still renew its lease.
    if (retry && (state.handoffs.get(handoffKey(state.runtimeId, nativeId))?.phase !== 'submitting' || await $.clock.now() < retry.until)) return
    const cached = state.bindings.get(nativeId)
    if (!cached || !live(state, nativeId, generation)) return
    const caller = identity(state.namespace, state.runtimeId, nativeId)
    try {
      await renewBinding($, state, caller, cached, generation)
      if (retry && state.retries.get(nativeId) === retry) state.retries.delete(nativeId)
    } catch (error) { await deferRetry($, state, nativeId, generation, error) }
  } catch {} finally { if (state.heartbeatFlight === flight) state.heartbeatFlight = undefined }
}

async function tick($, state, generation) {
  if (state.pollFlight || !state.base || (!state.token && !state.tokenPath)) return
  const flight = {}
  state.pollFlight = flight
  try {
    // Reporting does not revive a native identity and remains safe after end.
    for (const handoff of state.handoffs.values()) {
      if (handoff.result) { try { await report($, state, handoff) } catch {} }
    }
    if (state.closed || generation !== state.generation) return
    const resumePermit = state.resumePermit
    const nativeId = await $.session.id()
    if (!confirmSession(state, nativeId, generation, resumePermit)) return
    const key = handoffKey(state.runtimeId, nativeId)
    let handoff = state.handoffs.get(key)
    if (handoff?.phase === 'submitting' || handoff?.result) return
    const observed = await backgroundBinding($, state, nativeId, generation)
    if (!observed) return
    const caller = observed.caller
    if (!live(state, nativeId, generation) || !observed.session.joined) return
    if (handoff?.attempt && !sameBinding(observed.session, handoff.caller, handoff.session)) {
      if (handoff.started) {
        cacheResult($, state, handoff, 'unknown', 'binding-changed-before-submit')
        await report($, state, handoff)
        return
      }
      // Reclaim with the same ID so the router can cancel the exact old
      // prepared handoff before a new request is allowed to take its place.
      handoff.attempt = undefined
      handoff.message = undefined
      handoff.phase = 'claim'
    }
    if (!handoff) {
      handoff = { key, caller, requestId: newId(), phase: 'claim', session: observed.session }
      state.handoffs.set(key, handoff)
    }
    if (!handoff.attempt) {
      let result
      handoff.session = observed.session
      try {
        result = await request($, state, '/v1/adapter/claim', {
          ...handoff.caller, requestId: handoff.requestId,
          bindingId: observed.session.bindingId, generation: observed.session.generation
        }, { retrySameRequest: true })
      } catch (error) {
        if (error?.status === 409 && live(state, nativeId, generation)) {
          if (error.message === 'claim-no-longer-active') {
            if (state.handoffs.get(key) === handoff) state.handoffs.delete(key)
          }
          else loseBinding($, state, nativeId, observed.session)
        }
        throw error
      }
      if (!live(state, nativeId, generation) || state.handoffs.get(key) !== handoff) return
      if (result?.message === null) { state.handoffs.delete(key); return }
      const attempt = result?.attempt
      const message = result?.message
      if (!attempt || !validUuid(attempt.id) || !validUuid(attempt.bindingId) || !Number.isSafeInteger(attempt.generation) ||
          attempt.requiresStart !== true || attempt.bindingId !== observed.session.bindingId || attempt.generation !== observed.session.generation ||
          !message || !validUuid(message.id) || message.recipientAddress !== observed.session.address || messageBodyError(message.body)) {
        state.handoffs.delete(key)
        state.invalid.add(nativeId)
        updateStatus($, state, 'fail', nativeId)
        return
      }
      handoff.attempt = attempt
      handoff.message = message
      handoff.session = observed.session
      handoff.phase = 'prepared'
    }
    const stopBeforeSubmit = async evidence => {
      // The end hook can already have queued or drained this exact outcome.
      if (handoff.result) return
      if (handoff.started) {
        cacheResult($, state, handoff, 'unknown', evidence)
        await report($, state, handoff)
      } else if (state.handoffs.get(key) === handoff) state.handoffs.delete(key)
    }
    if (await $.session.id() !== nativeId || !live(state, nativeId, generation)) {
      await stopBeforeSubmit('native-identity-changed-before-submit')
      return
    }
    let renewed = await renewBinding($, state, caller, handoff.session, generation)
    if (!renewed.joined) {
      await stopBeforeSubmit('binding-changed-before-submit')
      return
    }
    if (await $.session.id() !== nativeId || !live(state, nativeId, generation)) {
      await stopBeforeSubmit('native-identity-changed-before-submit')
      return
    }
    if (!handoff.started) {
      handoff.phase = 'start'
      let started
      try {
        started = await request($, state, '/v1/adapter/start', {
          ...handoff.caller, attemptId: handoff.attempt.id, bindingId: handoff.attempt.bindingId, generation: handoff.attempt.generation
        }, { retrySameRequest: true })
      } catch (error) {
        if (error?.status === 409 && live(state, nativeId, generation)) {
          if (state.handoffs.get(key) === handoff) state.handoffs.delete(key)
          if (error.message === 'stale-runtime-binding' || error.message === 'session-not-observed') loseBinding($, state, nativeId, handoff.session)
        }
        throw error
      }
      if (started?.started !== true) throw new Error('invalid-start-response')
      handoff.started = true
      handoff.phase = 'started'
    }
    if (!live(state, nativeId, generation)) {
      await stopBeforeSubmit('native-identity-changed-before-submit')
      return
    }
    renewed = await renewBinding($, state, caller, handoff.session, generation)
    if (!renewed.joined || await $.session.id() !== nativeId || !live(state, nativeId, generation)) {
      await stopBeforeSubmit('native-identity-changed-before-submit')
      return
    }
    const message = handoff.message
    const source = typeof message.senderShortcode === 'string' ? message.senderShortcode : 'unknown'
    const replyHint = message.id
    let outcome = 'unknown'
    let evidence = 'native-submit-result-unknown'
    // This transition precedes the native call and is never reset by retries.
    handoff.phase = 'submitting'
    try {
      const submitted = await $.prompt.submit({ text: `[Sesswire ${replyHint} from ${source}]\n${message.body}` })
      if (submitted && typeof submitted === 'object' && typeof submitted.drop === 'string') {
        outcome = 'failed'
        evidence = 'native-submit-dropped'
      } else if (submitted && typeof submitted === 'object' && typeof submitted.text === 'string' && submitted.drop === undefined) {
        outcome = 'accepted'
        evidence = 'native-submit-accepted'
      }
    } catch {
      outcome = 'unknown'
      evidence = 'native-submit-outcome-unknown'
    }
    cacheResult($, state, handoff, outcome, evidence)
    await report($, state, handoff)
  } catch {
    // Exact claim/start/result state survives transport failures. A native
    // submission is only invoked by the transition into submitting above.
  } finally {
    if (state.pollFlight === flight) state.pollFlight = undefined
    if (state.closed && ![...state.handoffs.values()].some(item => item.phase === 'submitting' || item.result)) {
      state.timer?.cancel()
      state.timer = undefined
    }
  }
}

function resultPayload(handoff, outcome, evidence) {
  return { ...handoff.caller, attemptId: handoff.attempt.id, bindingId: handoff.attempt.bindingId,
    generation: handoff.attempt.generation, outcome, evidence }
}

function cacheResult($, state, handoff, outcome, evidence) {
  // This cache lasts for the adapter process. A process crash after native
  // invocation still leaves the durable started attempt unknown, never replayed.
  handoff.result ??= resultPayload(handoff, outcome, evidence)
  handoff.phase = 'result'
  state.handoffs.set(handoff.key, handoff)
  // End may have cancelled the normal timer while start acknowledgement was
  // in flight. Arm draining only once a concrete result exists.
  if (!state.timer) {
    state.timer = $.clock.every(1000, () => { void tick($, state, state.generation) })
  }
}

async function report($, state, handoff) {
  if (handoff.reporting) return handoff.reporting
  handoff.reporting = (async () => {
    const result = await request($, state, '/v1/adapter/result', handoff.result, { retrySameRequest: true })
    if (result?.recorded !== true) throw new Error('invalid-result-response')
    if (state.handoffs.get(handoff.key) === handoff) state.handoffs.delete(handoff.key)
  })()
  try { await handoff.reporting } finally { handoff.reporting = undefined }
}

export function register(on) {
  const state = { status: createStatusLine(), base: undefined, token: undefined, namespace: undefined, runtimeId: undefined,
    timer: undefined, heartbeatTimer: undefined, pollFlight: undefined, heartbeatFlight: undefined,
    closed: false, activeNativeId: undefined, switchingFrom: undefined, ending: new Set(), seen: new Set(), lost: new Set(), invalid: new Set(),
    generation: 0, switchReason: undefined, resumePermit: undefined, bindings: new Map(), handoffs: new Map(), retries: new Map() }

  on('ui.render', { component: 'StatusLine' }, ($, event, next) => next(state.status.render(event)))

  on('classic.SessionStart', ($, event, next) => {
    // A self-resume has no intermediate ID. Only a new host read started
    // after this event may confirm it, and only for this transition.
    if (!state.closed && state.switchReason === 'resume' && state.switchingFrom && event?.source === 'resume' &&
        event.session_id === state.switchingFrom && event.agent_id == null && event.agent_type == null) {
      state.resumePermit = { generation: state.generation, nativeId: state.switchingFrom }
    }
    return next(event)
  })

  on('session.end', async ($, event, next) => {
    const nativeId = event?.sessionId
    const alreadyEnding = state.ending.has(nativeId)
    const endsActive = !state.activeNativeId || state.activeNativeId === nativeId ||
      (state.switchingFrom && !alreadyEnding)
    const binding = state.bindings.get(nativeId)
    const key = handoffKey(state.runtimeId, nativeId)
    const switching = event?.reason === 'clear' || event?.reason === 'resume'
    // These guards must change before the first await: in-flight operations
    // cannot republish or use the ending identity while cleanup is pending.
    state.ending.add(nativeId)
    state.bindings.delete(nativeId)
    state.retries.delete(nativeId)
    // A second switch can supersede the first before any ID read finishes.
    // Even for the same outgoing ID it invalidates the previous generation.
    if (endsActive && !state.closed) {
      state.resumePermit = undefined
      state.generation++
      state.pollFlight = state.heartbeatFlight = undefined
      state.closed = !switching
      state.activeNativeId = nativeId
      state.switchingFrom = switching ? nativeId : undefined
      state.switchReason = switching ? event.reason : undefined
      // The router reuses an online lease for the same runtime. A delayed
      // observe or offline from this visit must not own the next visit's lease.
      if (switching) state.runtimeId = 'claude-' + newId()
      updateStatus($, state, 'reset', switching)
    }
    const handoff = state.handoffs.get(key)
    if (handoff?.phase === 'started') cacheResult($, state, handoff, 'unknown', 'native-identity-changed-before-submit')
    // A late start acknowledgement can still record unknown on its own key.
    if (handoff && handoff.phase !== 'submitting' && !handoff.result) state.handoffs.delete(key)
    if (state.closed) {
      if (![...state.handoffs.values()].some(item => item.phase === 'submitting' || item.result)) {
        state.timer?.cancel()
        state.timer = undefined
      }
      state.heartbeatTimer?.cancel()
      state.heartbeatTimer = undefined
    }
    try {
      const remainingMs = Number(next?.budget?.remainingMs)
      const timeoutMs = Number.isFinite(remainingMs)
        ? (remainingMs >= 100 ? Math.min(500, Math.floor(remainingMs - 50)) : 0)
        : 500
      if (timeoutMs > 0 && typeof nativeId === 'string' && binding && state.base && state.token && state.namespace && state.runtimeId) {
        await releaseBinding($, state, identity(state.namespace, binding.runtimeId, nativeId), binding, timeoutMs)
      }
    } catch {}
    return next(event)
  })

  on('session.start', async ($, event, next) => {
    try {
      state.closed = false
      state.resumePermit = undefined
      state.switchingFrom = undefined
      state.switchReason = undefined
      updateStatus($, state, 'reset', event?.isInteractive === true && event.agentId == null)
      await configure($, state, event)
      state.runtimeId = 'claude-' + newId()

      await registerTool($, on, state, 'identity', null, obj(), {
        method: 'identity', readOnly: true, description: 'Show this Claude Code session’s Sesswire shortcode, nickname, membership and online state without joining.',
        validate: args => Object.keys(args).length ? 'Identity takes no arguments' : null
      })
      await registerTool($, on, state, 'join', '/v1/session/join', obj(), { method: 'session', validate: args => Object.keys(args).length ? 'Join takes no arguments' : null })
      await registerTool($, on, state, 'leave', '/v1/session/leave', obj(), { method: 'session', validate: args => Object.keys(args).length ? 'Leave takes no arguments' : null })
      await registerTool($, on, state, 'rename', '/v1/session/rename', {
        ...obj({ nickname: { type: ['string', 'null'], minLength: 1, maxLength: 256 } }), required: ['nickname']
      }, {
        method: 'nickname', description: 'Set this session’s local Sesswire nickname, or pass null to clear it. Use the nickname returned by the router, which may add four digits if occupied.',
        validate: args => Object.keys(args).length !== 1 || (args.nickname !== null &&
          (typeof args.nickname !== 'string' || !args.nickname.length || args.nickname.length > 256)) ? 'Provide a nickname or null' : null
      })
      await registerTool($, on, state, 'transfer_nickname', '/v1/session/nickname/transfer', {
        ...obj({ recipient: { type: 'string', minLength: 6, maxLength: 6 } }), required: ['recipient']
      }, {
        method: 'nickname', description: 'Only on explicit user request, give this session’s nickname to another local session by exact shortcode. The recipient must have no nickname.',
        validate: args => Object.keys(args).length !== 1 || typeof args.recipient !== 'string' || !SHORTCODE.test(args.recipient) ? 'Provide an exact local recipient shortcode' : null
      })
      await registerTool($, on, state, 'sessions', '/v1/sessions/list', obj({ shortcode: { type: 'string', pattern: '^@[A-HJ-NP-Z2-9]{5}$', maxLength: 6 } }), {
        method: 'lookup', readOnly: true, validate: args => Object.keys(args).some(key => key !== 'shortcode') || (args.shortcode !== undefined && !SHORTCODE.test(args.shortcode)) ? 'Provide an exact shortcode or no argument' : null
      })
      await registerTool($, on, state, 'send', '/v1/message/send', obj({ target: { type: 'string', minLength: 1, maxLength: 256 }, body: { type: 'string' } }), {
        method: 'message', description: 'Send text directly to an exact shortcode, a local nickname, or a logical name such as 总负责人 or project/总负责人, including explicit group names. If ambiguous, use an exact shortcode qualified by node if needed. No directory lookup is needed. ' + BODY_HINT,
        validate: args => Object.keys(args).length !== 2 || typeof args.target !== 'string' || !args.target.length || args.target.length > 256 ? 'Send requires a shortcode or logical target and a text body' : messageBodyError(args.body)
      })
      await registerTool($, on, state, 'reply', '/v1/message/reply', obj({ replyTo: { type: 'string', format: 'uuid' }, body: { type: 'string' } }), {
        method: 'message', description: 'Reply to the original sender of a message you received. ' + BODY_HINT,
        validate: args => Object.keys(args).length !== 2 || !validUuid(args.replyTo) ? 'Reply requires a message ID and a text body' : messageBodyError(args.body)
      })
      await registerTool($, on, state, 'status', '/v1/message/status', obj({ messageId: { type: 'string', format: 'uuid' } }), {
        method: 'status', readOnly: true, validate: args => Object.keys(args).length !== 1 || !validUuid(args.messageId) ? 'Status requires one message ID' : null
      })

      if (state.timer) state.timer.cancel()
      if (state.heartbeatTimer) state.heartbeatTimer.cancel()
      state.generation++
      if (state.base && (state.token || state.tokenPath) && state.namespace && event?.isInteractive !== false && event?.agentId == null) {
        state.timer = $.clock.every(1000, () => { void tick($, state, state.generation) })
        state.heartbeatTimer = $.clock.every(5000, () => { void heartbeat($, state, state.generation) })
        if (event?.isInteractive === true) void tick($, state, state.generation)
      } else updateStatus($, state, 'fail')
    } catch {
      // Registration errors are surfaced by the host. Do not start a partially configured poller.
      updateStatus($, state, 'fail')
      if (state.timer) state.timer.cancel()
      if (state.heartbeatTimer) state.heartbeatTimer.cancel()
      state.timer = undefined
      state.heartbeatTimer = undefined
      state.base = state.token = state.namespace = undefined
    }
    return next(event)
  })
}

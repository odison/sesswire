const endpoint = '/v1/console/admin/'

function makeId() {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export function createConsoleAdminClient({ fetchImpl = globalThis.fetch, Channel = globalThis.BroadcastChannel,
  discoveryMs = 120, onChange = () => {} } = {}) {
  if (typeof fetchImpl !== 'function' || !Number.isFinite(discoveryMs) || discoveryMs < 0 || typeof onChange !== 'function') {
    throw new TypeError('Invalid console management client options')
  }
  const id = makeId()
  const pending = new Map()
  const channel = typeof Channel === 'function' ? new Channel('sesswire-console-admin-v1') : null
  let session = null
  let defaultPasswordInUse = null
  let locked = true
  let closed = false

  const snapshot = () => ({ session, locked, defaultPasswordInUse })
  function publish() {
    try { onChange(snapshot()) } catch { /* A UI observer cannot interrupt authorization state changes. */ }
  }

  function setSession(next, broadcast = false, revokePrevious = true) {
    const prior = session
    session = typeof next === 'string' && next ? next : null
    locked = !session
    if (revokePrevious && prior && prior !== session) void post(endpoint + 'lock', {}, prior).catch(() => {})
    if (session && broadcast) channel?.postMessage({ type: 'grant-update', sender: id, session })
    publish()
  }

  async function post(path, body, activeSession = session) {
    const headers = { 'content-type': 'application/json' }
    if (activeSession) headers['X-Sesswire-Console-Session'] = activeSession
    const response = await fetchImpl(path, {
      method: 'POST', headers, body: JSON.stringify(body), credentials: 'same-origin',
      mode: 'same-origin', cache: 'no-store', redirect: 'error'
    })
    const result = await response.json().catch(() => ({}))
    if (!response.ok) {
      const error = new Error(typeof result.error === 'string' ? result.error : 'request-failed')
      error.code = error.message
      error.retryAfterSeconds = result.retryAfterSeconds
      if (response.status === 401) {
        setSession(null, false, false)
      }
      throw error
    }
    return result
  }

  function handleMessage({ data }) {
    if (!data || data.sender === id) return
    if (data.type === 'grant-request' && session) {
      channel?.postMessage({ type: 'grant-response', sender: id, requestId: data.requestId, session })
    } else if (data.type === 'grant-response' && pending.has(data.requestId) && typeof data.session === 'string') {
      pending.get(data.requestId)(data.session)
      pending.delete(data.requestId)
    } else if (data.type === 'grant-update' && typeof data.session === 'string') {
      setSession(data.session, false, false)
    } else if (data.type === 'lock-all') {
      const prior = session
      if (prior) void post(endpoint + 'lock', {}, prior).catch(() => {}).finally(() => setSession(null, false, false))
      else setSession(null, false, false)
    } else if (data.type === 'clear-all') {
      if (typeof data.defaultPasswordInUse === 'boolean') defaultPasswordInUse = data.defaultPasswordInUse
      setSession(null, false, false)
    }
  }
  channel?.addEventListener('message', handleMessage)

  async function initialize() {
    if (closed) throw new Error('console-client-closed')
    if (channel) {
      const requestId = makeId()
      const grant = new Promise(resolve => pending.set(requestId, resolve))
      channel.postMessage({ type: 'grant-request', sender: id, requestId })
      const candidate = await Promise.race([grant, new Promise(resolve => setTimeout(() => resolve(null), discoveryMs))])
      pending.delete(requestId)
      if (candidate) setSession(candidate, false, false)
    }
    return refreshStatus()
  }

  async function refreshStatus() {
    const checkedSession = session
    let result
    try { result = await post(endpoint + 'status', {}, session) }
    catch (error) {
      if (error.code !== 'unauthorized') throw error
      result = await post(endpoint + 'status', {}, null)
      channel?.postMessage({ type: 'clear-all', sender: id, defaultPasswordInUse: result.defaultPasswordInUse })
    }
    locked = result.locked === true
    defaultPasswordInUse = typeof result.defaultPasswordInUse === 'boolean' ? result.defaultPasswordInUse : null
    if (locked) {
      setSession(null, false, false)
      if (checkedSession) channel?.postMessage({ type: 'clear-all', sender: id, defaultPasswordInUse })
    }
    else publish()
    return snapshot()
  }

  async function unlock(password) {
    const result = await post(endpoint + 'unlock', { password }, null)
    setSession(result.session, true, false)
    return refreshStatus()
  }

  async function lock() {
    const prior = session
    if (prior) {
      try { await post(endpoint + 'lock', {}, prior) }
      finally { setSession(null, false, false) }
    } else setSession(null)
    channel?.postMessage({ type: 'lock-all', sender: id })
    return snapshot()
  }

  async function changePassword(currentPassword, newPassword) {
    const result = await post(endpoint + 'password/change', { currentPassword, newPassword }, session)
    setSession(null, false, false)
    defaultPasswordInUse = result.defaultPasswordInUse === true
    publish()
    channel?.postMessage({ type: 'clear-all', sender: id, defaultPasswordInUse })
    return result
  }

  function close() {
    if (closed) return
    closed = true
    channel?.removeEventListener('message', handleMessage)
    channel?.close()
    pending.clear()
    session = null
  }

  return Object.freeze({ initialize, refreshStatus, unlock, lock, changePassword, close,
    get session() { return session }, get locked() { return locked },
    get defaultPasswordInUse() { return defaultPasswordInUse } })
}

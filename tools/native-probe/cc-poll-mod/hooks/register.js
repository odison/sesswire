const markerPattern = /^sesswire-[a-z0-9-]{1,90}$/i
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const validMarker = value => typeof value === 'string' && markerPattern.test(value)
const validSession = value => typeof value === 'string' && uuidPattern.test(value)
const textBytes = text => encodeURIComponent(text).replace(/%[0-9A-F]{2}|./g, 'x').length
const post = async ($, url, path, value) => $.http.fetch(url + path, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(value), timeoutMs: 2000, redirect: 'manual'
  })

const tick = async ($, state, url, started) => {
    if (state.busy || state.generation !== started) return
    state.busy = true
    let sessionId
    let messageId
    try {
      sessionId = await $.session.id()
      if (!validSession(sessionId)) return
      const response = await $.http.fetch(url + '/poll?sessionId=' + encodeURIComponent(sessionId), {
        timeoutMs: 2000, redirect: 'manual'
      })
      if (!response.ok || response.text.length > 32768) return
      const value = JSON.parse(response.text)
      if (value === null || typeof value !== 'object' || Array.isArray(value) || value.message === null) return
      if (!validMarker(value.message_id) || value.target_session_id !== sessionId ||
          typeof value.text !== 'string' || textBytes(value.text) > 4096) return
      messageId = value.message_id
      if (state.generation !== started || await $.session.id() !== sessionId) {
        await post($, url, '/result', { sessionId, message_id: messageId, outcome: 'unknown' })
        return
      }
      // Only the background timer submits. Default wait means a turn at idle.
      const result = await $.prompt.submit({ text: '[Sesswire probe message ' + messageId + ']\n' + value.text })
      const outcome = result !== null && typeof result === 'object' && typeof result.drop === 'string'
        ? 'dropped'
        : result !== null && typeof result === 'object' && typeof result.text === 'string' && result.drop === undefined
          ? 'accepted' : 'unknown'
      await post($, url, '/result', { sessionId, message_id: messageId, outcome })
    } catch {
      if (sessionId && messageId) {
        try { await post($, url, '/result', { sessionId, message_id: messageId, outcome: 'unknown' }) } catch {}
      }
    } finally {
      state.busy = false
    }
  }

export function register(on) {
  const state = { endpoint: undefined, timer: undefined, busy: false, generation: 0 }

  on('session.start', async ($, e, next) => {
    try {
      await $.tool.register({
        name: 'identity', description: 'Return current native session ID for this disposable polling experiment',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        isDeferred: false, isReadOnly: true
      })
      await $.tool.register({
        name: 'observe', description: 'Record explicit observation of a disposable marker and return current native session ID; no task completion is implied',
        inputSchema: {
          type: 'object', properties: { message_id: { type: 'string', pattern: '^sesswire-[a-zA-Z0-9-]{1,90}$', maxLength: 99 } },
          required: ['message_id'], additionalProperties: false
        },
        isDeferred: false
      })
      if (state.timer) state.timer.cancel()
      state.endpoint = undefined
      const started = ++state.generation
      const value = await $.env.get('SESSWIRE_PROBE_URL')
      const match = typeof value === 'string' ? /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(value) : null
      if (match && Number(match[1]) <= 65535) {
        state.endpoint = value
        state.timer = $.clock.every(1000, () => { void tick($, state, value, started) })
      }
    } catch {}
    return next(e)
  })

  on('tool.call', { tool: 'mcp__sesswire-poll-probe__identity' }, async ($) => {
    try { return { result: JSON.stringify({ sessionId: await $.session.id(), pollActive: state.endpoint !== undefined }) } }
    catch { return { deny: 'Native probe identity unavailable' } }
  })
  on('tool.call', { tool: 'mcp__sesswire-poll-probe__observe' }, async ($, e) => {
    try {
      const sessionId = await $.session.id()
      if (!validSession(sessionId) || !validMarker(e.message_id)) return { deny: 'Invalid probe observation' }
      if (!state.endpoint) return { result: JSON.stringify({ sessionId, message_id: e.message_id, recorded: false, pollActive: false }) }
      const response = await post($, state.endpoint, '/observe', { sessionId, message_id: e.message_id })
      return { result: JSON.stringify({ sessionId, message_id: e.message_id, recorded: response.ok }) }
    } catch { return { deny: 'Probe observation outcome unknown' } }
  })
}

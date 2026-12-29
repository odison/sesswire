import { resolve } from 'node:path'
import { z } from 'zod/v4'
import pkg from '../../../package.json' with { type: 'json' }
import { SHORTCODE } from '../../core/addressing.js'
import {
  createSessionClient,
  RENAME_DESCRIPTION, REPLY_DESCRIPTION, SEND_DESCRIPTION, TRANSFER_DESCRIPTION
} from '../shared/session-client.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function validSessionId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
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
  explicitJoin = false,
  onWarning,
  pollIntervalMs = 1000,
  heartbeatIntervalMs = 5000,
  onMessage = () => {},
  allowedTools
} = {}) {
  if (allowedTools !== undefined && (!Array.isArray(allowedTools) || allowedTools.some(value => typeof value !== 'string' || value.trim().length === 0))) throw new TypeError('allowedTools must be an array of non-empty tool names')
  if (typeof cwd !== 'string' || !cwd || resolve(cwd) !== cwd) throw new TypeError('cwd must be an absolute path')

  // The SDK may be ready before the first successful router observation.
  // A launcher waiting for that observation must also wake on shutdown.
  const firstBinding = Promise.withResolvers()
  const client = createSessionClient({
    product: 'qoder', displayName: 'Qoder SDK', projectPath: cwd,
    env, fetchImpl, pollIntervalMs, heartbeatIntervalMs, onWarning,
    onObserved: session => firstBinding.resolve(identity(session)),
    streamInput(id, text, messageId) {
      return enqueueInput({
        type: 'user', message: { role: 'user', content: [{ type: 'text', text }] },
        parent_tool_use_id: null, session_id: id, uuid: messageId
      }, true)
    }
  })
  const inputQueue = []
  const inputWaiters = []
  const pendingInputs = new Set()
  let activeSdk
  let qoderQuery
  let nativeId
  let closed = false
  let started = false
  let closePromise
  let runPromise
  let readySettled = false
  let resolveReady
  let rejectReady
  const ready = new Promise((resolvePromise, rejectPromise) => {
    resolveReady = resolvePromise
    rejectReady = rejectPromise
  })

  function settleReady(error, value) {
    if (readySettled) return
    readySettled = true
    if (error) rejectReady(error)
    else resolveReady(value)
  }

  function identity(session) {
    return {
      product: 'qoder', nativeId, shortcode: session?.shortcode ?? null, nickname: session?.nickname ?? null,
      joined: session?.joined ?? null, left: session?.left ?? null, online: session?.online ?? false
    }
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

  function callTool(name, args) {
    if (!nativeId) throw new Error('Qoder SDK session identity is not ready')
    return client.callTool(nativeId, name, args)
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
    return client.createSdkMcpServer({ name: 'sesswire', version: pkg.version, tools })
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
            // SDK output must keep flowing while the local router reconnects.
            void client.start(nativeId, { autoJoin, explicitJoin }).then(session => settleReady(null, identity(session)))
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
    firstBinding.resolve(null)
    if (!readySettled) settleReady(new Error('Qoder SDK session closed before initialization'))
    closeInput()
    closePromise = (async () => {
      await Promise.all([client.close(), qoderQuery?.close?.().catch?.(() => {})])
      await activeSdk?.shutdownDaemon?.().catch?.(() => {})
    })()
    return closePromise
  }

  return { ready, firstBinding: firstBinding.promise, join: () => callTool('sesswire_join', {}), run, submit, close }
}

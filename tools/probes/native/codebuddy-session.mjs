import { realpath, stat } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { discoverExactEndpoint } from './codebuddy-attach.mjs'

const frameLimit = 64 * 1024
const uuid = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const allowedOptions = new Set(['workspace', 'endpointDirectory', 'isAlive', 'connect', 'timeoutMs', 'createTimeoutMs'])
const failures = new Set([
  'invalid-arguments', 'unsupported-platform', 'timeout-invalid', 'workspace-invalid',
  'registry-unavailable', 'registry-invalid-entry', 'registry-entry-limit',
  'registry-file-limit', 'registry-invalid-record', 'registry-invalid-socket', 'registry-process-unverified',
  'discovery-timeout', 'endpoint-not-found', 'endpoint-ambiguous',
  'connect-failed', 'connection-closed', 'initialize-timeout',
  'initialize-write-failed', 'initialize-frame-limit', 'initialize-invalid-frame',
  'initialize-native-error', 'initialize-protocol-mismatch',
  'initialize-workspace-unverified', 'initialize-workspace-mismatch',
  'create-timeout', 'create-write-failed', 'create-frame-limit', 'create-invalid-frame',
  'create-native-error', 'create-invalid-conversation-id', 'create-transport-failed',
  'create-connection-closed', 'new-session-failed',
])
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const validTimeout = value => Number.isFinite(value) && value > 0 && value <= 2_147_483_647
const decodeJson = buffer => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer))

function evidence({ failure, creationAttempted = false, workspaceVerified = false, conversationId } = {}) {
  return {
    product: 'codebuddy', interface: 'local-ipc-bridge-new-session',
    outcome: failure ? creationAttempted ? 'unknown' : 'blocked' : 'created',
    // Counts this probe's process launches; native create may ensure its own runtime.
    workspaceVerified, creationAttempted, nativeProcessesStarted: 0, productLaunchInvoked: false,
    modelCalled: false, existingSessionsRead: false, nativeHookIdentityVerified: false,
    ...(conversationId ? { conversationId } : {}),
    ...(failure ? { failure } : {}),
  }
}

// This deliberately has no generic request API: the only possible writes are
// initialize followed by one prompt-free create on this same owned socket.
function createFreshSession(endpoint, { connect, timeoutMs, createTimeoutMs }) {
  const createFrame = JSON.stringify({ jsonrpc: '2.0', id: 'create-1', method: 'conversation/create', params: {} }) + '\n'
  const initializeFrame = JSON.stringify({
    jsonrpc: '2.0', id: 'init-1', method: 'bridge/initialize',
    params: { token: endpoint.token, protocolVersion: 1, client: { name: 'sesswire-disposable-probe', kind: 'standalone' } },
  }) + '\n'
  return new Promise(resolveResult => {
    let socket
    let timer
    let settled = false
    let workspaceVerified = false
    let creationAttempted = false
    let initializeSent = false
    let initializeReceived = false
    let initializeWriteComplete = false
    let initializeWriteReturned = false
    let createReceived = false
    let createWriteComplete = false
    let createWriteReturned = false
    const initializeDeadline = performance.now() + timeoutMs
    let createDeadline
    let conversationId
    let buffer = Buffer.alloc(0)
    const finish = failure => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      buffer = Buffer.alloc(0)
      if (socket) {
        // Keep the error listener for callback-followed and late Writable EPIPE.
        socket.removeListener('data', read)
        socket.removeListener('connect', initialize)
        socket.removeListener('close', closed)
        try { if (!socket.destroyed) socket.destroy() } catch {}
      }
      resolveResult(evidence({ failure, creationAttempted, workspaceVerified, ...(!failure ? { conversationId } : {}) }))
    }
    const failed = () => finish(creationAttempted ? 'create-transport-failed' : 'connect-failed')
    const closed = () => finish(creationAttempted ? 'create-connection-closed' : 'connection-closed')
    const withinDeadline = () => {
      if (settled) return false
      if (performance.now() >= (creationAttempted ? createDeadline : initializeDeadline)) {
        finish(creationAttempted ? 'create-timeout' : 'initialize-timeout')
        return false
      }
      return true
    }
    const completeCreate = () => {
      if (withinDeadline() && createReceived && createWriteComplete && createWriteReturned) finish()
    }
    const create = () => {
      if (settled || creationAttempted || !workspaceVerified || !initializeWriteComplete || !initializeWriteReturned) return
      if (!withinDeadline()) return
      if (socket.destroyed) return finish('connection-closed')
      clearTimeout(timer)
      createDeadline = performance.now() + createTimeoutMs
      timer = setTimeout(() => finish('create-timeout'), createTimeoutMs)
      // From this point the remote side may have created a draft. Every failure
      // is unknown and must never cause an automatic resend or cleanup request.
      creationAttempted = true
      try {
        socket.write(createFrame, error => {
          if (error) return finish('create-write-failed')
          createWriteComplete = true
          completeCreate()
        })
        createWriteReturned = true
        completeCreate()
      } catch { finish('create-write-failed') }
    }
    const verifyWorkspace = async result => {
      if (!isObject(result) || result.protocolVersion !== 1) return finish('initialize-protocol-mismatch')
      if (!isObject(result.workspace) || typeof result.workspace.folder !== 'string' || !isAbsolute(result.workspace.folder)) {
        return finish('initialize-workspace-unverified')
      }
      try {
        const folder = await realpath(resolve(result.workspace.folder))
        if (!withinDeadline()) return
        const info = await stat(folder)
        if (!withinDeadline()) return
        if (!info.isDirectory()) return finish('initialize-workspace-unverified')
        if (folder !== endpoint.cwd) return finish('initialize-workspace-mismatch')
        workspaceVerified = true
        create()
      } catch { if (!settled) finish('initialize-workspace-unverified') }
    }
    const read = chunk => {
      if (!withinDeadline()) return
      const stage = creationAttempted ? 'create' : 'initialize'
      try {
        if (!initializeSent || (creationAttempted ? createReceived : initializeReceived)) return finish(`${stage}-invalid-frame`)
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        if (buffer.length + bytes.length > frameLimit) return finish(`${stage}-frame-limit`)
        buffer = Buffer.concat([buffer, bytes])
        const newline = buffer.indexOf(10)
        if (newline === -1) return
        // No second response can be legitimate before the next request. Do not
        // discard trailing frames while asynchronous workspace checks run.
        if (newline !== buffer.length - 1) return finish(`${stage}-invalid-frame`)
        const frame = decodeJson(buffer.subarray(0, newline))
        buffer = Buffer.alloc(0)
        if (!isObject(frame) || frame.jsonrpc !== '2.0' || frame.id !== (creationAttempted ? 'create-1' : 'init-1') ||
            Object.hasOwn(frame, 'method') || Object.hasOwn(frame, 'result') === Object.hasOwn(frame, 'error')) {
          return finish(`${stage}-invalid-frame`)
        }
        if (Object.hasOwn(frame, 'error')) return finish(`${stage}-native-error`)
        if (creationAttempted) {
          createReceived = true
          if (!isObject(frame.result) || typeof frame.result.conversationId !== 'string' || !uuid.test(frame.result.conversationId)) {
            return finish('create-invalid-conversation-id')
          }
          conversationId = frame.result.conversationId
          completeCreate()
        } else {
          initializeReceived = true
          void verifyWorkspace(frame.result)
        }
      } catch { finish(`${stage}-invalid-frame`) }
    }
    const initialize = () => {
      if (settled || initializeSent) return
      if (!withinDeadline()) return
      initializeSent = true
      try {
        socket.write(initializeFrame, error => {
          if (error) return finish('initialize-write-failed')
          initializeWriteComplete = true
          create()
        })
        initializeWriteReturned = true
        create()
      } catch { finish('initialize-write-failed') }
    }
    timer = setTimeout(() => finish('initialize-timeout'), timeoutMs)
    try {
      socket = connect(endpoint.socket)
      socket.on('error', failed)
      socket.on('close', closed)
      socket.on('data', read)
      socket.on('connect', initialize)
    } catch { finish('connect-failed') }
  })
}

export async function runNewSessionProbe(options = {}) {
  try {
    if (!isObject(options) || Object.keys(options).some(key => !allowedOptions.has(key))) return evidence({ failure: 'invalid-arguments' })
    const { workspace, endpointDirectory, isAlive, connect = createConnection, timeoutMs = 2000, createTimeoutMs = 15_000 } = options
    if (!validTimeout(timeoutMs) || !validTimeout(createTimeoutMs)) return evidence({ failure: 'timeout-invalid' })
    if (typeof connect !== 'function' || (isAlive !== undefined && typeof isAlive !== 'function')) return evidence({ failure: 'invalid-arguments' })
    const endpoint = await discoverExactEndpoint({ workspace, endpointDirectory, isAlive, timeoutMs })
    if (process.platform !== 'win32' && connect === createConnection) return evidence({ failure: 'unsupported-platform' })
    return await createFreshSession(endpoint, { connect, timeoutMs, createTimeoutMs })
  } catch (error) {
    return evidence({ failure: failures.has(error?.code) ? error.code : 'new-session-failed' })
  }
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] || '')).href) {
  const args = process.argv.slice(2)
  const result = args.length === 2 && args[0] === '--workspace' && isAbsolute(args[1])
    ? await runNewSessionProbe({ workspace: args[1] })
    : evidence({ failure: 'invalid-arguments' })
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  if (result.outcome !== 'created') process.exitCode = 1
}

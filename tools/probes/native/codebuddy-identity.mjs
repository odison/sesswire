import { randomUUID } from 'node:crypto'
import { mkdir, lstat, readFile, realpath, writeFile, unlink } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { join, resolve, dirname, basename, isAbsolute } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { discoverExactEndpoint } from './codebuddy-attach.mjs'
import { runNewSessionProbe } from './codebuddy-session.mjs'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const frameLimit = 64 * 1024
const delay = milliseconds => new Promise(resolveDelay => setTimeout(resolveDelay, milliseconds))
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const fail = code => Object.assign(new Error(code), { code })
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b

async function missing(file) {
  try { await lstat(file); return false } catch (error) { if (error.code === 'ENOENT') return true; throw fail('preparation-failed') }
}

// This peer is private to the disposable identity experiment. Its caller below
// only initializes, attaches the ID it just created, and submits one fixed turn.
export class IdentityPeer {
  constructor(socket, onNotification) {
    this.socket = socket
    this.pending = new Map()
    this.next = 1
    this.buffer = Buffer.alloc(0)
    this.total = 0
    this.closed = false
    this.onNotification = onNotification
    socket.on('data', chunk => this.read(chunk))
    socket.on('error', () => this.close('native-transport-error'))
    socket.on('close', () => this.close('native-connection-closed'))
  }

  close(code = 'probe-closed') {
    if (this.closed) return
    this.closed = true
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(fail(code)) }
    this.pending.clear()
    this.buffer = Buffer.alloc(0)
    // Keep the error listener after destroy for late Writable EPIPE events.
    if (!this.socket.destroyed) this.socket.destroy()
  }

  request(method, params, timeoutMs = 2000, onWrite = () => {}) {
    if (this.closed) return Promise.reject(fail('native-connection-closed'))
    const id = String(this.next++)
    return new Promise((resolveRequest, reject) => {
      const entry = { reject, received: false, wrote: false, returned: false, result: null }
      const settle = () => {
        if (!this.pending.has(id) || !entry.received || !entry.wrote || !entry.returned) return
        clearTimeout(entry.timer); this.pending.delete(id); resolveRequest(entry.result)
      }
      entry.settle = settle
      entry.timer = setTimeout(() => { this.pending.delete(id); reject(fail('native-request-timeout')) }, timeoutMs)
      this.pending.set(id, entry)
      try {
        onWrite()
        this.socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', error => {
          if (error) return this.close('native-write-failed')
          entry.wrote = true; settle()
        })
        entry.returned = true; settle()
      } catch { this.close('native-write-failed') }
    })
  }

  read(chunk) {
    if (this.closed) return
    try {
      this.total += chunk.length
      if (this.total > 1024 * 1024) throw fail('native-total-limit')
      this.buffer = Buffer.concat([this.buffer, chunk])
      let newline
      while ((newline = this.buffer.indexOf(10)) !== -1) {
        if (newline > frameLimit) throw fail('native-frame-limit')
        const frame = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(this.buffer.subarray(0, newline)))
        this.buffer = this.buffer.subarray(newline + 1)
        if (!object(frame) || frame.jsonrpc !== '2.0') throw fail('native-invalid-frame')
        if (typeof frame.method === 'string' && !Object.hasOwn(frame, 'id')) {
          if (frame.method !== 'conversation/messages' && frame.method !== 'conversation/state') throw fail('native-invalid-frame')
          this.onNotification(frame.method, frame.params)
          continue
        }
        const entry = this.pending.get(frame.id)
        if (!entry || entry.received || Object.hasOwn(frame, 'method') || Object.hasOwn(frame, 'error') === Object.hasOwn(frame, 'result')) throw fail('native-invalid-frame')
        if (Object.hasOwn(frame, 'error')) {
          clearTimeout(entry.timer); this.pending.delete(frame.id); entry.reject(fail('native-request-error')); continue
        }
        entry.received = true; entry.result = frame.result; entry.settle()
      }
      if (this.buffer.length > frameLimit) throw fail('native-frame-limit')
    } catch (error) { this.close(error?.code?.startsWith('native-') ? error.code : 'native-invalid-frame') }
  }
}

export function collectIdentityObservation(state, params) {
  if (typeof state.subscriptionId !== 'string' || !state.subscriptionId || !object(params) ||
      params.conversationId !== state.conversationId || params.subscriptionId !== state.subscriptionId) return
  if (object(params.state)) {
    if (params.state.hasInflight === true) { state.sawRunning = true; state.turnSettled = false }
    if (state.sawRunning && params.state.hasInflight === false) state.turnSettled = true
    if (Array.isArray(params.state.pendingPermissions) && params.state.pendingPermissions.length) state.permissionPending = true
    if (object(params.state.pendingQuestion)) state.questionPending = true
    if (params.state.error) state.nativeError = true
  }
  for (const op of Array.isArray(params.ops) ? params.ops : []) {
    const message = op?.type === 'upsert' ? op.message : null
    if (!object(message) || message.messageType !== 'assistant') continue
    const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (part?.type === 'text' && typeof part.text === 'string' && part.text.includes(state.ack)) state.assistantAckObserved = true
      const tool = part?.type === 'tool-call' ? part.tool : null
      if (object(tool) && tool.name === 'Read' && typeof tool.id === 'string' && tool.id.length > 0 && tool.id.length <= 256 &&
          object(tool.args) && typeof tool.args.file_path === 'string' && isAbsolute(tool.args.file_path) && samePath(resolve(tool.args.file_path), state.markerFile)) {
        state.toolUseIds.add(tool.id)
      }
    }
  }
}

async function connectPeer(endpoint, onNotification) {
  return new Promise((resolvePeer, reject) => {
    let peer
    const timer = setTimeout(() => { peer?.close(); reject(fail('native-connect-timeout')) }, 2000)
    try {
      const socket = createConnection(endpoint.socket)
      peer = new IdentityPeer(socket, onNotification)
      socket.once('error', () => { clearTimeout(timer); reject(fail('native-connect-failed')) })
      socket.once('connect', () => { clearTimeout(timer); resolvePeer(peer) })
    } catch { clearTimeout(timer); peer?.close(); reject(fail('native-connect-failed')) }
  })
}

// No caller-provided session ID is accepted. All native actions target the one
// fresh root returned by this invocation's prompt-free creation operation.
export async function runIdentityProbe({ workspace } = {}) {
  const result = {
    product: 'codebuddy', interface: 'local-ipc-root-hook-identity', outcome: 'blocked',
    productLaunchInvoked: false, existingSessionsRead: false, promptAttempted: false,
    nativeHookIdentityVerified: false, assistantAckObserved: false,
    startedAt: new Date().toISOString(),
  }
  let peer
  let settingsFile
  let settingsText
  let evidenceRoot
  try {
    if (process.platform !== 'win32' || typeof workspace !== 'string' || !isAbsolute(workspace)) throw fail('invalid-workspace')
    workspace = await realpath(workspace)
    const probeBase = await realpath(join(process.env.LOCALAPPDATA, 'Sesswire', 'native-probe'))
    if (basename(workspace) !== 'workspace' || !/^codebuddy-[0-9a-f-]{36}$/i.test(basename(dirname(workspace))) ||
        !samePath(dirname(dirname(workspace)), probeBase)) throw fail('workspace-not-disposable')
    const disposableMarker = await readFile(join(workspace, 'SESSWIRE-DISPOSABLE-PROBE.txt'), 'utf8')
    if (disposableMarker.length > 1024 || !disposableMarker.startsWith('Disposable Sesswire CodeBuddy ACP capability probe.')) throw fail('workspace-not-disposable')
    await discoverExactEndpoint({ workspace })
    const configuration = join(workspace, '.codebuddy')
    if (await missing(configuration)) await mkdir(configuration)
    const info = await lstat(configuration)
    if (!info.isDirectory() || info.isSymbolicLink()) throw fail('workspace-config-invalid')
    settingsFile = join(configuration, 'settings.json')
    if (!(await missing(settingsFile)) || !(await missing(join(configuration, 'settings.local.json')))) throw fail('workspace-settings-exist')
    evidenceRoot = join(probeBase, 'codebuddy-identity-' + randomUUID())
    await mkdir(evidenceRoot)
    result.evidenceRoot = evidenceRoot
    const markerFile = join(workspace, 'SESSWIRE-HOOK-PROBE-' + randomUUID() + '.txt')
    const manifestFile = join(evidenceRoot, 'manifest.json')
    const observationFile = join(evidenceRoot, 'hook-observation.json')
    const wrapperFile = join(evidenceRoot, 'hook.ps1')
    const hookFile = join(dirname(fileURLToPath(import.meta.url)), 'codebuddy-hook.mjs')
    const ack = 'SESSWIRE-CODEBUDDY-HOOK-ACK-' + randomUUID()
    await writeFile(markerFile, 'SESSWIRE-RAW-' + randomUUID(), { flag: 'wx' })
    const psQuote = value => "'" + value.replaceAll("'", "''") + "'"
    const wrapper = [
      '$ErrorActionPreference = \'Stop\'',
      '$OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
      '$probeHookInput = New-Object char[] 65537',
      '$probeHookLength = 0',
      'while ($probeHookLength -lt 65537) {',
      '  $probeHookRead = [Console]::In.Read($probeHookInput, $probeHookLength, 65537 - $probeHookLength)',
      '  if ($probeHookRead -eq 0) { break }',
      '  $probeHookLength += $probeHookRead',
      '}',
      'if ($probeHookLength -gt 65536) { exit 1 }',
      '$probeHookText = New-Object string($probeHookInput, 0, $probeHookLength)',
      '$probeHookText | & ' + psQuote(process.execPath) + ' ' + psQuote(hookFile) + ' ' + psQuote(manifestFile),
      'exit $LASTEXITCODE', '',
    ].join('\r\n')
    await writeFile(wrapperFile, wrapper, { flag: 'wx' })
    const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    settingsText = JSON.stringify({ hooks: { PostToolUse: [{ matcher: '^Read$', hooks: [{
      type: 'command', command: '"' + powershell + '" -NoProfile -NonInteractive -WindowStyle Hidden -File "' + wrapperFile + '"', timeout: 5,
    }] }] } }, null, 2) + '\n'
    await writeFile(settingsFile, settingsText, { flag: 'wx' })
    result.workspaceSettingsPrepared = true
    result.creation = await runNewSessionProbe({ workspace })
    if (result.creation.outcome === 'unknown') result.outcome = 'unknown'
    if (result.creation.outcome !== 'created') throw fail('fresh-creation-unverified')
    result.conversationId = result.creation.conversationId
    await writeFile(manifestFile, JSON.stringify({ version: 1, sessionId: result.conversationId, markerFile, observationFile, ack }), { flag: 'wx' })
    const state = { conversationId: result.conversationId, subscriptionId: null, markerFile, ack, toolUseIds: new Set() }
    const endpoint = await discoverExactEndpoint({ workspace })
    peer = await connectPeer(endpoint, (_method, params) => collectIdentityObservation(state, params))
    const initialized = await peer.request('bridge/initialize', {
      token: endpoint.token, protocolVersion: 1, client: { name: 'sesswire-disposable-identity-probe', kind: 'standalone' },
    })
    if (initialized?.protocolVersion !== 1 || !object(initialized.workspace) || typeof initialized.workspace.folder !== 'string' ||
        !isAbsolute(initialized.workspace.folder) || !samePath(await realpath(initialized.workspace.folder), workspace)) throw fail('native-workspace-mismatch')
    const attached = await peer.request('conversation/attach', { conversationId: result.conversationId }, 15000)
    if (!UUID.test(attached?.subscriptionId || '') || attached?.snapshot?.conversationId !== result.conversationId ||
        !Array.isArray(attached.snapshot.messages) || attached.snapshot.messages.some(message => message.messageType !== 'system')) throw fail('fresh-snapshot-unverified')
    state.subscriptionId = attached.subscriptionId
    const receipt = await peer.request('prompt/submit', {
      conversationId: result.conversationId, intent: 'queue',
      prompt: 'Disposable identity test. Do not use subagents or edit files. Call the Read tool exactly once with file_path ' + JSON.stringify(markerFile) + '. Then respond with exactly the text returned by that tool and stop. Do not call other tools.',
    }, 15000, () => { result.promptAttempted = true; result.outcome = 'unknown' })
    result.nativeReceipt = object(receipt) && typeof receipt.queued === 'boolean' ? 'accepted' : 'unknown'
    const deadline = performance.now() + 90000
    while (performance.now() < deadline && !peer.closed) {
      // The Hook opens its evidence file before writing. Wait for the native
      // turn to settle so a reader cannot mistake an in-progress write for a
      // malformed final observation. The native tool waits for Hook completion.
      if (state.turnSettled && !(await missing(observationFile))) {
        const info = await lstat(observationFile)
        if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) throw fail('hook-observation-invalid')
        const observed = JSON.parse(await readFile(observationFile, 'utf8'))
        if (observed.sessionId !== result.conversationId || typeof observed.toolUseId !== 'string') throw fail('hook-observation-invalid')
        result.nativeHookIdentityVerified = state.toolUseIds.has(observed.toolUseId)
      }
      result.assistantAckObserved = state.assistantAckObserved === true
      result.turnSettled = state.turnSettled === true
      if (state.permissionPending || state.questionPending || state.nativeError) {
        result.failure = state.permissionPending ? 'native-permission-pending' : state.questionPending ? 'native-question-pending' : 'native-turn-error'
        break
      }
      if (result.nativeHookIdentityVerified && result.assistantAckObserved && result.turnSettled) { result.outcome = 'verified'; break }
      await delay(100)
    }
    if (result.outcome !== 'verified' && !result.failure) result.failure = peer.closed ? 'native-connection-closed' : 'observation-timeout'
  } catch (error) {
    const known = /^(invalid-workspace|workspace-not-disposable|workspace-config-invalid|workspace-settings-exist|preparation-failed|fresh-creation-unverified|fresh-snapshot-unverified|hook-observation-invalid|native-[a-z-]+)$/
    result.failure = typeof error?.code === 'string' && known.test(error.code) ? error.code : 'probe-failed'
  } finally {
    peer?.close()
    if (settingsText && settingsFile) {
      try {
        if ((await readFile(settingsFile, 'utf8')) === settingsText && (!result.promptAttempted || result.turnSettled)) {
          await unlink(settingsFile); result.workspaceSettingsRemoved = true
        } else result.workspaceSettingsRemoved = false
      } catch { result.workspaceSettingsRemoved = false }
    }
    result.finishedAt = new Date().toISOString()
    if (evidenceRoot) await writeFile(join(evidenceRoot, 'evidence.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
  }
  return result
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] || '')).href) {
  const args = process.argv.slice(2)
  if (args.length !== 2 || args[0] !== '--workspace') {
    process.stdout.write(JSON.stringify({ outcome: 'blocked', failure: 'invalid-arguments' }) + '\n')
    process.exitCode = 1
  } else {
    const result = await runIdentityProbe({ workspace: args[1] })
    process.stdout.write(JSON.stringify(result, null, 2) + '\n')
    if (result.outcome !== 'verified') process.exitCode = 1
  }
}

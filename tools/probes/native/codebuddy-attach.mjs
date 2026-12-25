import { lstat, open, opendir, realpath, stat } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const registryLimit = 16 * 1024
const frameLimit = 64 * 1024
const localPipe = /^\\\\\.\\pipe\\codebuddy-cli-bridge-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const failures = new Set([
  'invalid-arguments', 'unsupported-platform', 'timeout-invalid', 'workspace-invalid',
  'registry-unavailable', 'registry-invalid-entry', 'registry-entry-limit',
  'registry-file-limit', 'registry-invalid-record', 'registry-invalid-socket', 'registry-process-unverified',
  'discovery-timeout', 'endpoint-not-found', 'endpoint-ambiguous',
  'connect-failed', 'connection-closed', 'initialize-timeout',
  'initialize-write-failed', 'initialize-frame-limit', 'initialize-invalid-frame',
  'initialize-native-error', 'initialize-protocol-mismatch',
  'initialize-workspace-unverified', 'initialize-workspace-mismatch', 'attach-failed',
])

function blocked(code) {
  return Object.assign(new Error(code), { code })
}

async function bounded(timeoutMs, code, operation) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) throw blocked('timeout-invalid')
  const deadline = performance.now() + timeoutMs
  let expired = false
  let timer
  const check = () => { if (expired || performance.now() >= deadline) throw blocked(code) }
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { expired = true; reject(blocked(code)) }, timeoutMs)
  })
  try { return await Promise.race([operation(check), timeout]) } finally { clearTimeout(timer) }
}

async function canonicalDirectory(value, code, check) {
  if (typeof value !== 'string' || !isAbsolute(value)) throw blocked(code)
  try {
    const canonical = await realpath(resolve(value))
    check()
    if (!(await stat(canonical)).isDirectory()) throw blocked(code)
    check()
    return canonical
  } catch (error) {
    check()
    throw blocked(code)
  }
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function validateRecord(record, filenamePid) {
  if (!isObject(record) || !Number.isSafeInteger(record.pid) || record.pid <= 0 ||
      String(record.pid) !== filenamePid || typeof record.token !== 'string' || !record.token ||
      typeof record.cwd !== 'string' || !isAbsolute(record.cwd) || !Number.isFinite(record.updatedAt)) {
    throw blocked('registry-invalid-record')
  }
  if (typeof record.socket !== 'string' || !localPipe.test(record.socket)) throw blocked('registry-invalid-socket')
}

const sameFile = (left, right) => left.dev === right.dev && left.ino === right.ino
const decodeJson = buffer => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer))

async function readRecord(path, filenamePid, check) {
  let file
  try {
    const before = await lstat(path)
    check()
    if (!before.isFile() || before.isSymbolicLink()) throw blocked('registry-invalid-entry')
    if (before.size > registryLimit) throw blocked('registry-file-limit')
    file = await open(path, 'r')
    check()
    const opened = await file.stat()
    check()
    if (!opened.isFile() || !sameFile(before, opened)) throw blocked('registry-invalid-entry')
    if (opened.size > registryLimit) throw blocked('registry-file-limit')
    const bytes = Buffer.alloc(registryLimit + 1)
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null)
      check()
      if (!bytesRead) break
      length += bytesRead
    }
    if (length > registryLimit) throw blocked('registry-file-limit')
    const after = await lstat(path)
    check()
    if (!after.isFile() || after.isSymbolicLink() || !sameFile(opened, after)) throw blocked('registry-invalid-entry')
    let record
    try { record = decodeJson(bytes.subarray(0, length)) } catch { throw blocked('registry-invalid-record') }
    validateRecord(record, filenamePid)
    return record
  } catch (error) {
    check()
    if (failures.has(error?.code)) throw error
    throw blocked('registry-unavailable')
  } finally {
    if (file) await file.close().catch(() => {})
  }
}

function processIsAlive(pid) {
  try { process.kill(pid, 0); return true } catch (error) {
    if (error?.code === 'ESRCH') return false
    if (error?.code === 'EPERM') return true
    throw blocked('registry-process-unverified')
  }
}

export async function discoverExactEndpoint({
  workspace, endpointDirectory = join(homedir(), '.codebuddy', 'ide-acp'),
  isAlive = processIsAlive, timeoutMs = 2000,
} = {}) {
  return bounded(timeoutMs, 'discovery-timeout', async check => {
    const canonicalWorkspace = await canonicalDirectory(workspace, 'workspace-invalid', check)
    if (typeof endpointDirectory !== 'string' || !isAbsolute(endpointDirectory)) throw blocked('registry-unavailable')
    let directory
    const matches = []
    try {
      const info = await lstat(endpointDirectory)
      check()
      if (!info.isDirectory() || info.isSymbolicLink()) throw blocked('registry-invalid-entry')
      directory = await opendir(endpointDirectory)
      check()
      let count = 0
      let entry
      while ((entry = await directory.read()) !== null) {
        check()
        if (++count > 128) throw blocked('registry-entry-limit')
        if (entry.isSymbolicLink()) throw blocked('registry-invalid-entry')
        const match = /^([1-9][0-9]*)\.json$/.exec(entry.name)
        if (!match) continue
        if (!entry.isFile()) throw blocked('registry-invalid-entry')
        const record = await readRecord(join(endpointDirectory, entry.name), match[1], check)
        const alive = await isAlive(record.pid)
        check()
        if (typeof alive !== 'boolean') throw blocked('registry-process-unverified')
        if (!alive) continue
        const cwd = await canonicalDirectory(record.cwd, 'registry-invalid-record', check)
        if (cwd === canonicalWorkspace) matches.push({ ...record, cwd })
      }
      check()
    } catch (error) {
      check()
      if (failures.has(error?.code)) throw error
      throw blocked('registry-unavailable')
    } finally {
      if (directory) await directory.close().catch(() => {})
    }
    if (matches.length > 1) throw blocked('endpoint-ambiguous')
    if (!matches.length) throw blocked('endpoint-not-found')
    return matches[0]
  })
}

export async function initializeEndpoint(endpoint, { workspace, connect = createConnection, timeoutMs = 2000 } = {}) {
  let stop = () => {}
  try {
    return await bounded(timeoutMs, 'initialize-timeout', async check => {
      const canonicalWorkspace = await canonicalDirectory(workspace, 'workspace-invalid', check)
      validateRecord(endpoint, String(endpoint?.pid))
      if (await canonicalDirectory(endpoint.cwd, 'registry-invalid-record', check) !== canonicalWorkspace) throw blocked('initialize-workspace-mismatch')
      check()
      if (process.platform !== 'win32' && connect === createConnection) throw blocked('unsupported-platform')
      return new Promise((resolveInitialize, reject) => {
        let socket
        let settled = false
        let sent = false
        let received = false
        let buffer = Buffer.alloc(0)
        const finish = (error) => {
          if (settled) return
          settled = true
          buffer = Buffer.alloc(0)
          // Error listeners intentionally survive cleanup: Writable errors can
          // follow a failed write callback, including after destroy().
          if (socket) {
            socket.removeListener('data', read)
            socket.removeListener('connect', send)
            socket.removeListener('close', closed)
            try { if (!socket.destroyed) socket.destroy() } catch {}
          }
          if (error) reject(error)
          else resolveInitialize({ workspaceVerified: true })
        }
        stop = () => finish(blocked('initialize-timeout'))
        const failed = () => finish(blocked('connect-failed'))
        const closed = () => finish(blocked('connection-closed'))
        const verify = async result => {
          if (!isObject(result) || result.protocolVersion !== 1) throw blocked('initialize-protocol-mismatch')
          if (!isObject(result.workspace) || typeof result.workspace.productName !== 'string' || !result.workspace.productName) throw blocked('initialize-invalid-frame')
          const folder = await canonicalDirectory(result.workspace.folder, 'initialize-workspace-unverified', check)
          if (folder !== canonicalWorkspace) throw blocked('initialize-workspace-mismatch')
          check()
          finish()
        }
        const read = chunk => {
          if (settled || received) return
          try {
            check()
            if (!sent) return finish(blocked('initialize-invalid-frame'))
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            if (buffer.length + bytes.length > frameLimit) return finish(blocked('initialize-frame-limit'))
            buffer = Buffer.concat([buffer, bytes])
            const newline = buffer.indexOf(10)
            if (newline === -1) return
            const frame = decodeJson(buffer.subarray(0, newline))
            if (!isObject(frame) || frame.jsonrpc !== '2.0' || frame.id !== 'init-1' ||
                Object.hasOwn(frame, 'method') || Object.hasOwn(frame, 'result') === Object.hasOwn(frame, 'error')) {
              return finish(blocked('initialize-invalid-frame'))
            }
            received = true
            buffer = Buffer.alloc(0)
            if (Object.hasOwn(frame, 'error')) return finish(blocked('initialize-native-error'))
            verify(frame.result).catch(error => finish(failures.has(error?.code) ? error : blocked('initialize-invalid-frame')))
          } catch (error) {
            finish(failures.has(error?.code) ? error : blocked('initialize-invalid-frame'))
          }
        }
        const send = () => {
          if (settled || sent) return
          sent = true
          try {
            check()
            socket.write(JSON.stringify({
              jsonrpc: '2.0', id: 'init-1', method: 'bridge/initialize',
              params: { token: endpoint.token, protocolVersion: 1, client: { name: 'sesswire-disposable-probe', kind: 'standalone' } },
            }) + '\n', error => { if (error) finish(blocked('initialize-write-failed')) })
          } catch { finish(blocked('initialize-write-failed')) }
        }
        try {
          socket = connect(endpoint.socket)
          socket.on('error', failed)
          socket.on('close', closed)
          socket.on('data', read)
          socket.on('connect', send)
        } catch { finish(blocked('connect-failed')) }
      })
    })
  } finally { stop() }
}

function evidence(failure) {
  return {
    product: 'codebuddy', interface: 'local-ipc-bridge-initialize',
    outcome: failure ? 'blocked' : 'attached', workspaceVerified: !failure,
    nativeProcessesStarted: 0, modelCalled: false, existingSessionsRead: false,
    ...(failure ? { failure } : {}),
  }
}

export async function runAttachProbe(options = {}) {
  try {
    const endpoint = await discoverExactEndpoint(options)
    await initializeEndpoint(endpoint, options)
    return evidence()
  } catch (error) {
    return evidence(failures.has(error?.code) ? error.code : 'attach-failed')
  }
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] || '')).href) {
  const args = process.argv.slice(2)
  const options = {}
  let invalid = false
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i] === '--workspace' ? 'workspace' : args[i] === '--endpoint-directory' ? 'endpointDirectory' : null
    if (!key || Object.hasOwn(options, key) || !args[i + 1] || !isAbsolute(args[i + 1])) { invalid = true; break }
    options[key] = args[i + 1]
  }
  const result = invalid || !options.workspace ? evidence('invalid-arguments') : await runAttachProbe(options)
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  if (result.outcome !== 'attached') process.exitCode = 1
}

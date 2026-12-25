import { lstat, open, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const manifestLimit = 4 * 1024
const frameLimit = 64 * 1024
const totalLimit = 1024 * 1024
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const markerPattern = new RegExp('^SESSWIRE-MCP-INPUT-' + uuid + '$', 'i')
const outputPattern = new RegExp('^SESSWIRE-MCP-RAW-' + uuid + '$', 'i')
const runPattern = new RegExp('^codebuddy-mcp-' + uuid + '$', 'i')
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const exactKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
const nativeSeparators = value => process.platform === 'win32' ? value.replaceAll('/', '\\') : value
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino
const blocked = code => Object.assign(new Error(code), { code })
const failures = new Set(['invalid-arguments', 'manifest-invalid', 'manifest-limit', 'manifest-unavailable', 'readiness-invalid', 'readiness-unavailable', 'protocol-invalid', 'frame-limit', 'total-limit', 'input-unavailable', 'output-unavailable', 'server-failed'])
const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes)

async function canonicalDirectory(value) {
  if (typeof value !== 'string' || !isAbsolute(value) || !samePath(nativeSeparators(value), resolve(value))) throw blocked('manifest-invalid')
  const canonical = await realpath(value)
  if (!samePath(resolve(value), canonical)) throw blocked('manifest-invalid')
  let current = canonical
  for (let depth = 0; depth < 128; depth++) {
    const info = await lstat(current)
    if (!info.isDirectory() || info.isSymbolicLink()) throw blocked('manifest-invalid')
    const parent = dirname(current)
    if (samePath(current, parent)) return canonical
    current = parent
  }
  throw blocked('manifest-invalid')
}

async function readJson(filePath, kind) {
  let file
  try {
    const before = await lstat(filePath)
    if (!before.isFile() || before.isSymbolicLink()) throw blocked(kind + '-invalid')
    if (before.size > manifestLimit) throw blocked(kind === 'manifest' ? 'manifest-limit' : 'readiness-invalid')
    file = await open(filePath, 'r')
    const opened = await file.stat()
    if (!opened.isFile() || !sameFile(before, opened)) throw blocked(kind + '-invalid')
    const bytes = Buffer.alloc(manifestLimit + 1)
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length > manifestLimit) throw blocked(kind === 'manifest' ? 'manifest-limit' : 'readiness-invalid')
    const after = await lstat(filePath)
    if (!after.isFile() || after.isSymbolicLink() || !sameFile(opened, after)) throw blocked(kind + '-invalid')
    try { return JSON.parse(decode(bytes.subarray(0, length))) } catch { throw blocked(kind + '-invalid') }
  } catch (error) {
    if (failures.has(error?.code)) throw error
    throw blocked(kind + '-unavailable')
  } finally { await file?.close().catch(() => {}) }
}

async function loadManifest(manifestFile) {
  if (typeof manifestFile !== 'string' || !isAbsolute(manifestFile) || !samePath(nativeSeparators(manifestFile), resolve(manifestFile))) throw blocked('invalid-arguments')
  try {
    const root = await canonicalDirectory(dirname(manifestFile))
    if (!runPattern.test(basename(root)) || basename(manifestFile) !== 'server-manifest.json') throw blocked('manifest-invalid')
    const manifest = await readJson(manifestFile, 'manifest')
    if (!exactKeys(manifest, ['version', 'marker', 'rawOutput', 'readyFile']) || manifest.version !== 1 ||
        typeof manifest.marker !== 'string' || !markerPattern.test(manifest.marker) ||
        typeof manifest.rawOutput !== 'string' || !outputPattern.test(manifest.rawOutput) ||
        typeof manifest.readyFile !== 'string' || !samePath(manifest.readyFile, join(root, 'ready.json'))) throw blocked('manifest-invalid')
    return { ...manifest, readyFile: join(root, 'ready.json'), root }
  } catch (error) {
    if (failures.has(error?.code)) throw error
    throw blocked('manifest-invalid')
  }
}

async function persistReadiness(manifest) {
  let file
  try {
    await canonicalDirectory(manifest.root)
    try { file = await open(manifest.readyFile, 'wx', 0o600) } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const existing = await readJson(manifest.readyFile, 'readiness')
      if (!exactKeys(existing, ['initialized', 'toolsListed']) || existing.initialized !== true || existing.toolsListed !== true) throw blocked('readiness-invalid')
      return
    }
    await file.writeFile(JSON.stringify({ initialized: true, toolsListed: true }) + '\n')
    const written = await file.stat()
    await file.close(); file = undefined
    const after = await lstat(manifest.readyFile)
    if (!after.isFile() || after.isSymbolicLink() || !sameFile(written, after)) throw blocked('readiness-invalid')
  } catch (error) {
    if (failures.has(error?.code) && error.code.startsWith('readiness-')) throw error
    throw blocked('readiness-unavailable')
  } finally { await file?.close().catch(() => {}) }
}

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } })
const validId = value => (typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 256 && !/[\u0000-\u001f\u007f]/.test(value)) || Number.isSafeInteger(value)
const boundedString = value => typeof value === 'string' && value.length > 0 && value.trim() === value && Buffer.byteLength(value) <= 128 && !/[\u0000-\u001f\u007f]/.test(value)
const paramsKeys = (value, required) => object(value) && required.every(key => Object.hasOwn(value, key)) &&
  Object.keys(value).every(key => required.includes(key) || key === '_meta') &&
  (!Object.hasOwn(value, '_meta') || object(value._meta))

// This static responder has no native conversation or tool-use identity. The
// readiness artifact records only seeing initialize + tools/list requests on
// this connection. It cannot prove response delivery or native product identity.
export async function createMcpResponder({ manifestFile } = {}) {
  const manifest = await loadManifest(manifestFile)
  let initialized = false
  let toolsListed = false
  let queue = Promise.resolve()
  const handle = async request => {
    const hasId = object(request) && Object.hasOwn(request, 'id')
    const id = hasId && validId(request.id) ? request.id : null
    if (!object(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
        !request.method || Buffer.byteLength(request.method) > 128 ||
        Object.keys(request).some(key => !['jsonrpc', 'id', 'method', 'params'].includes(key)) ||
        (hasId && !validId(request.id)) || (Object.hasOwn(request, 'params') && !object(request.params))) return rpcError(id, -32600, 'Invalid request')
    // Notifications have no response and never change readiness or call tools.
    if (!hasId) return null
    const ok = result => ({ jsonrpc: '2.0', id, result })
    if (request.method === 'ping') return ok({})
    if (request.method === 'initialize') {
      if (!object(request.params) || !boundedString(request.params.protocolVersion)) return rpcError(id, -32602, 'Invalid params')
      initialized = true
      return ok({ protocolVersion: request.params.protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'sesswire-static-mcp-probe', version: '1.0.0' } })
    }
    if (!['tools/list', 'tools/call'].includes(request.method)) return rpcError(id, -32601, 'Method not found')
    if (!initialized) return rpcError(id, -32002, 'Server not initialized')
    if (request.method === 'tools/list') {
      if (request.params !== undefined && !paramsKeys(request.params, [])) return rpcError(id, -32602, 'Invalid params')
      await persistReadiness(manifest)
      toolsListed = true
      return ok({ tools: [{ name: 'ping', description: 'Return a fixed disposable probe marker.', inputSchema: { type: 'object', properties: { marker: { type: 'string', const: manifest.marker } }, required: ['marker'], additionalProperties: false } }] })
    }
    if (!toolsListed) return rpcError(id, -32002, 'Tools not listed')
    if (!paramsKeys(request.params, ['name', 'arguments']) || request.params.name !== 'ping' ||
        !exactKeys(request.params.arguments, ['marker']) || request.params.arguments.marker !== manifest.marker) return rpcError(id, -32602, 'Invalid params')
    return ok({ content: [{ type: 'text', text: manifest.rawOutput }], isError: false })
  }
  return {
    respond(request) {
      const response = queue.then(() => handle(request))
      queue = response.catch(() => {})
      return response
    },
  }
}

export async function runMcpPingServer({ manifestFile, input, output } = {}) {
  const outputAbort = new AbortController()
  let iterator
  let inputDone = false
  let inputStopped = false
  let active = true
  const stopInput = () => {
    if (inputStopped) return
    inputStopped = true
    try { if (typeof input?.destroy === 'function') input.destroy() } catch {}
    // A custom iterator can queue return() behind a pending next(); never await it.
    try { if (typeof iterator?.return === 'function') Promise.resolve(iterator.return()).catch(() => {}) } catch {}
  }
  const failOutput = () => {
    if (!active || outputAbort.signal.aborted) return
    outputAbort.abort(blocked('output-unavailable'))
    stopInput()
  }
  const whileOutputAvailable = async operation => {
    outputAbort.signal.throwIfAborted()
    let abort
    const failed = new Promise((_, reject) => {
      abort = () => reject(outputAbort.signal.reason)
      outputAbort.signal.addEventListener('abort', abort, { once: true })
    })
    try {
      const pending = Promise.resolve().then(() => { outputAbort.signal.throwIfAborted(); return operation() })
      const result = await Promise.race([pending, failed])
      outputAbort.signal.throwIfAborted()
      return result
    } finally { outputAbort.signal.removeEventListener('abort', abort) }
  }
  // Retain these fixed listeners for late events, including EPIPE after EOF.
  if (output && typeof output.on === 'function') {
    output.on('error', failOutput)
    output.on('close', failOutput)
    output.on('finish', failOutput)
  }
  try {
    const responder = await createMcpResponder({ manifestFile })
    if (!input || typeof input[Symbol.asyncIterator] !== 'function' || !output || typeof output.write !== 'function') throw blocked('invalid-arguments')
    if (output.destroyed || output.closed || output.errored || output.writableEnded || output.writableFinished) failOutput()
    outputAbort.signal.throwIfAborted()
    iterator = input[Symbol.asyncIterator]()
    let buffer = Buffer.alloc(0)
    let total = 0
    while (true) {
      const { done, value: chunk } = await whileOutputAvailable(() => iterator.next())
      if (done) { inputDone = true; break }
      if (!Buffer.isBuffer(chunk) && typeof chunk !== 'string') throw blocked('protocol-invalid')
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += bytes.length
      if (total > totalLimit) throw blocked('total-limit')
      buffer = Buffer.concat([buffer, bytes])
      let newline
      while ((newline = buffer.indexOf(10)) !== -1) {
        if (newline > frameLimit) throw blocked('frame-limit')
        let request
        try { request = JSON.parse(decode(buffer.subarray(0, newline))) } catch { throw blocked('protocol-invalid') }
        buffer = buffer.subarray(newline + 1)
        const response = await whileOutputAvailable(() => responder.respond(request))
        if (response) {
          await whileOutputAvailable(() => new Promise(resolveWrite => {
            try { output.write(JSON.stringify(response) + '\n', error => error ? failOutput() : resolveWrite()) } catch { failOutput() }
          }))
        }
      }
      if (buffer.length > frameLimit) throw blocked('frame-limit')
    }
    if (buffer.length) throw blocked('protocol-invalid')
    outputAbort.signal.throwIfAborted()
    return { outcome: 'served' }
  } catch (error) {
    return { outcome: 'blocked', failure: failures.has(error?.code) ? error.code : 'input-unavailable' }
  } finally { active = false; if (iterator && !inputDone) stopInput() }
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] || '')).href) {
  process.stdout.on('error', () => { process.exitCode = 1 })
  process.stderr.on('error', () => { process.exitCode = 1 })
  const args = process.argv.slice(2)
  const result = args.length === 1 && isAbsolute(args[0])
    ? await runMcpPingServer({ manifestFile: args[0], input: process.stdin, output: process.stdout })
    : { outcome: 'blocked', failure: 'invalid-arguments' }
  if (result.failure) { process.stderr.write(result.failure + '\n'); process.exitCode = 1 }
}

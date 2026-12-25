import { lstat, open, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const inputLimit = 64 * 1024
const manifestLimit = 4 * 1024
const observationLimit = 4 * 1024
const ackPrefix = 'SESSWIRE-CODEBUDDY-HOOK-ACK-'
const uuidPattern = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const isUuid = value => typeof value === 'string' && value.length === 36 && uuidPattern.test(value)
const markerMatches = (value, prefix) => typeof value === 'string' && value.startsWith(prefix) && isUuid(value.slice(prefix.length))
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const sameFile = (left, right) => left.dev === right.dev && left.ino === right.ino
const samePath = (left, right) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
const decodeJson = bytes => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
const exactKeys = (value, expected) => isObject(value) && Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key))
const blocked = code => Object.assign(new Error(code), { code })
const failures = new Set([
  'invalid-arguments', 'manifest-unavailable', 'manifest-limit', 'manifest-invalid',
  'input-unavailable', 'input-limit', 'input-invalid', 'marker-unavailable',
  'observation-unavailable', 'observation-limit', 'observation-invalid',
  'observation-conflict', 'recorder-failed',
])

// Bound reads independently of stat size, and reject redirected/replaced files.
async function readBoundedFile(path, limit, kind) {
  let file
  try {
    const before = await lstat(path)
    if (!before.isFile() || before.isSymbolicLink()) throw blocked(`${kind}-invalid`)
    if (before.size > limit) throw blocked(`${kind}-limit`)
    file = await open(path, 'r')
    const opened = await file.stat()
    if (!opened.isFile() || !sameFile(before, opened)) throw blocked(`${kind}-invalid`)
    const bytes = Buffer.alloc(limit + 1)
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length > limit) throw blocked(`${kind}-limit`)
    const after = await lstat(path)
    if (!after.isFile() || after.isSymbolicLink() || !sameFile(opened, after)) throw blocked(`${kind}-invalid`)
    let value
    try { value = decodeJson(bytes.subarray(0, length)) } catch { throw blocked(`${kind}-invalid`) }
    return value
  } catch (error) {
    if (failures.has(error?.code)) throw error
    throw blocked(`${kind}-unavailable`)
  } finally {
    if (file) await file.close().catch(() => {})
  }
}

async function loadManifest(manifestFile) {
  if (typeof manifestFile !== 'string' || !isAbsolute(manifestFile)) throw blocked('invalid-arguments')
  const manifest = await readBoundedFile(manifestFile, manifestLimit, 'manifest')
  const readManifest = exactKeys(manifest, ['version', 'sessionId', 'markerFile', 'observationFile', 'ack']) && manifest.version === 1 &&
    typeof manifest.markerFile === 'string' && isAbsolute(manifest.markerFile)
  const mcpManifest = exactKeys(manifest, ['version', 'sessionId', 'toolName', 'marker', 'rawOutput', 'observationFile', 'ack']) && manifest.version === 2 &&
    typeof manifest.toolName === 'string' && manifest.toolName.length <= 256 && /^mcp__[a-zA-Z0-9]+__ping$/.test(manifest.toolName) &&
    markerMatches(manifest.marker, 'SESSWIRE-MCP-INPUT-') && markerMatches(manifest.rawOutput, 'SESSWIRE-MCP-RAW-')
  if ((!readManifest && !mcpManifest) ||
      !isUuid(manifest.sessionId) ||
      typeof manifest.observationFile !== 'string' || !isAbsolute(manifest.observationFile) ||
      typeof manifest.ack !== 'string' || !manifest.ack.startsWith(ackPrefix) || !isUuid(manifest.ack.slice(ackPrefix.length))) {
    throw blocked('manifest-invalid')
  }
  try {
    const evidenceRoot = await realpath(dirname(resolve(manifestFile)))
    const observationRoot = await realpath(dirname(resolve(manifest.observationFile)))
    if (!samePath(evidenceRoot, observationRoot)) throw blocked('manifest-invalid')
    // Use the canonical root, so hook input never participates in a write path.
    return { ...manifest, observationFile: join(evidenceRoot, basename(manifest.observationFile)) }
  } catch (error) {
    if (failures.has(error?.code)) throw error
    throw blocked('manifest-invalid')
  }
}

async function readInput(input) {
  if (typeof input === 'string' || Buffer.isBuffer(input)) input = [input]
  if (!input || (typeof input[Symbol.asyncIterator] !== 'function' && typeof input[Symbol.iterator] !== 'function')) throw blocked('input-invalid')
  const collected = Buffer.alloc(inputLimit)
  let length = 0
  try {
    for await (const chunk of input) {
      if (typeof chunk !== 'string' && !Buffer.isBuffer(chunk)) throw blocked('input-invalid')
      const size = Buffer.byteLength(chunk)
      if (length + size > inputLimit) throw blocked('input-limit')
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes.copy(collected, length)
      length += size
    }
  } catch (error) {
    if (failures.has(error?.code)) throw error
    throw blocked('input-unavailable')
  }
  try {
    const event = decodeJson(collected.subarray(0, length))
    if (!isObject(event)) throw blocked('input-invalid')
    return event
  } catch { throw blocked('input-invalid') }
}

async function matches(event, manifest) {
  if (event.hook_event_name !== 'PostToolUse' || event.session_id !== manifest.sessionId ||
      typeof event.tool_use_id !== 'string' || !event.tool_use_id || event.tool_use_id.length > 256 ||
      Buffer.byteLength(event.tool_use_id) > 256 || /[\u0000-\u001f\u007f]/.test(event.tool_use_id)) return false
  if (manifest.version === 2) {
    return event.tool_name === manifest.toolName && exactKeys(event.tool_input, ['marker']) && event.tool_input.marker === manifest.marker &&
      Array.isArray(event.tool_response) && event.tool_response.length === 1 && exactKeys(event.tool_response[0], ['type', 'text']) &&
      event.tool_response[0].type === 'text' && event.tool_response[0].text === manifest.rawOutput
  }
  if (event.tool_name !== 'Read' || !isObject(event.tool_input) || typeof event.tool_input.file_path !== 'string' || !isAbsolute(event.tool_input.file_path)) return false
  let marker
  try {
    marker = await realpath(resolve(manifest.markerFile))
    if (!(await stat(marker)).isFile()) throw blocked('marker-unavailable')
  } catch { throw blocked('marker-unavailable') }
  try {
    const file = await realpath(resolve(event.tool_input.file_path))
    return samePath(marker, file) && (await stat(file)).isFile()
  } catch { return false }
}

async function record(manifest, toolUseId) {
  const observation = { sessionId: manifest.sessionId, toolUseId }
  let file
  try {
    file = await open(manifest.observationFile, 'wx', 0o600)
  } catch (error) {
    if (error?.code !== 'EEXIST') throw blocked('observation-unavailable')
    const existing = await readBoundedFile(manifest.observationFile, observationLimit, 'observation')
    if (!exactKeys(existing, ['sessionId', 'toolUseId'])) throw blocked('observation-invalid')
    if (existing.sessionId !== observation.sessionId || existing.toolUseId !== observation.toolUseId) throw blocked('observation-conflict')
    return 'duplicate'
  }
  try {
    await file.writeFile(JSON.stringify(observation) + '\n')
    const written = await file.stat()
    await file.close()
    file = undefined
    const after = await lstat(manifest.observationFile)
    if (!after.isFile() || after.isSymbolicLink() || !sameFile(written, after)) throw blocked('observation-invalid')
    return 'recorded'
  } catch (error) {
    if (failures.has(error?.code)) throw error
    throw blocked('observation-unavailable')
  } finally {
    if (file) await file.close().catch(() => {})
  }
}

export async function runHookRecorder(options = {}) {
  try {
    if (!exactKeys(options, ['manifestFile', 'input'])) throw blocked('invalid-arguments')
    const { manifestFile, input } = options
    const manifest = await loadManifest(manifestFile)
    const event = await readInput(input)
    if (!(await matches(event, manifest))) return { outcome: 'ignored', stdout: '' }
    const outcome = await record(manifest, event.tool_use_id)
    return {
      outcome,
      stdout: JSON.stringify({ suppressOutput: true, hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: manifest.ack } }) + '\n',
    }
  } catch (error) {
    return { outcome: 'blocked', stdout: '', failure: failures.has(error?.code) ? error.code : 'recorder-failed' }
  }
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] || '')).href) {
  // Contain stream failures as well: Node must never print a raw Hook input or path.
  process.stdout.on('error', () => { process.exitCode = 1 })
  process.stderr.on('error', () => { process.exitCode = 1 })
  const args = process.argv.slice(2)
  const result = args.length === 1 && isAbsolute(args[0])
    ? await runHookRecorder({ manifestFile: args[0], input: process.stdin })
    : { outcome: 'blocked', stdout: '', failure: 'invalid-arguments' }
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.failure) { process.stderr.write(result.failure + '\n'); process.exitCode = 1 }
}

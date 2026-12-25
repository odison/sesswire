import { createHash } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SHORTCODE = /^@[A-HJ-NP-Z2-9]{5}$/i
const RAW = /^SESSWIRE-(?:JOIN|RECEIVE)-RAW-[0-9a-f-]{36}$/
const manifestKeys = ['version', 'endpoint', 'namespace', 'runtimeId', 'tokenFile', 'joinToolName', 'receiveToolName', 'joinRawOutput', 'receiveRawOutput']
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const exactKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
const fail = code => Object.assign(new Error(code), { code })
const failureCodes = new Set(['invalid-arguments', 'manifest-invalid', 'manifest-unavailable', 'input-invalid', 'input-limit', 'token-invalid', 'token-unavailable', 'router-unavailable', 'router-rejected', 'router-response-invalid', 'session-mismatch', 'claim-invalid', 'start-rejected', 'result-rejected', 'output-unavailable'])
const textBytes = value => Buffer.byteLength(value, 'utf8')
const validUuid = value => typeof value === 'string' && UUID.test(value)
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino

async function readBoundedFile(path, limit, code, { json = false } = {}) {
  let file
  try {
    if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path) throw fail(code)
    const canonical = await realpath(path)
    if (process.platform === 'win32' ? canonical.toLowerCase() !== path.toLowerCase() : canonical !== path) throw fail(code)
    const before = await lstat(path)
    if (!before.isFile() || before.isSymbolicLink() || before.size > limit) throw fail(code)
    file = await open(path, 'r')
    const opened = await file.stat()
    if (!opened.isFile() || !sameFile(before, opened)) throw fail(code)
    const buffer = Buffer.alloc(limit + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, null)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length > limit) throw fail(code)
    const after = await lstat(path)
    if (!after.isFile() || after.isSymbolicLink() || !sameFile(opened, after)) throw fail(code)
    let value
    try { value = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)) } catch { throw fail(code) }
    if (!json) return value
    try { return JSON.parse(value) } catch { throw fail(code) }
  } catch (error) {
    if (failureCodes.has(error?.code)) throw error
    throw fail(code)
  } finally { await file?.close().catch(() => {}) }
}

function validManifest(value) {
  if (!exactKeys(value, manifestKeys) || value.version !== 1 || typeof value.endpoint !== 'string' ||
      !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(value.endpoint) || Number(value.endpoint.slice(value.endpoint.lastIndexOf(':') + 1)) > 65535 ||
      typeof value.namespace !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(value.namespace) || !validUuid(value.runtimeId) ||
      typeof value.tokenFile !== 'string' || !isAbsolute(value.tokenFile) || value.joinToolName !== 'mcp__sesswire__join' ||
      value.receiveToolName !== 'mcp__sesswire__receive' || typeof value.joinRawOutput !== 'string' ||
      !RAW.test(value.joinRawOutput) || !value.joinRawOutput.startsWith('SESSWIRE-JOIN-RAW-') ||
      typeof value.receiveRawOutput !== 'string' || !RAW.test(value.receiveRawOutput) || !value.receiveRawOutput.startsWith('SESSWIRE-RECEIVE-RAW-') ||
      value.joinRawOutput === value.receiveRawOutput) throw fail('manifest-invalid')
  return value
}

async function loadManifest(path) {
  return validManifest(await readBoundedFile(path, 8192, 'manifest-unavailable', { json: true }))
}

async function readInput(input) {
  if (typeof input === 'string' || Buffer.isBuffer(input)) input = [input]
  if (!input || (typeof input[Symbol.asyncIterator] !== 'function' && typeof input[Symbol.iterator] !== 'function')) throw fail('input-invalid')
  const chunks = []
  let length = 0
  try {
    for await (const chunk of input) {
      if (typeof chunk !== 'string' && !Buffer.isBuffer(chunk)) throw fail('input-invalid')
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      length += bytes.length
      if (length > 65536) throw fail('input-limit')
      chunks.push(bytes)
    }
  } catch (error) {
    if (failureCodes.has(error?.code)) throw error
    throw fail('input-invalid')
  }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length))) } catch { throw fail('input-invalid') }
}

async function readToken(path) {
  const value = await readBoundedFile(path, 1024, 'token-unavailable')
  const token = value.trim()
  if (!/^[0-9a-f]{64}$/i.test(token)) throw fail('token-invalid')
  return token
}

function matchedTool(event, manifest) {
  if (!object(event) || event.hook_event_name !== 'PostToolUse' || !validUuid(event.session_id) ||
      typeof event.tool_use_id !== 'string' || !event.tool_use_id || event.tool_use_id.length > 256 ||
      textBytes(event.tool_use_id) > 256 || /[\u0000-\u001f\u007f]/.test(event.tool_use_id) ||
      !exactKeys(event.tool_input, [])) return null
  if (!Array.isArray(event.tool_response) || event.tool_response.length !== 1 ||
      !exactKeys(event.tool_response[0], ['type', 'text']) || event.tool_response[0].type !== 'text') return null
  if (event.tool_name === manifest.joinToolName && event.tool_response[0].text === manifest.joinRawOutput) return 'join'
  if (event.tool_name === manifest.receiveToolName && event.tool_response[0].text === manifest.receiveRawOutput) return 'receive'
  return null
}

function identity(manifest, nativeId) {
  return { product: 'codebuddy', namespace: manifest.namespace, nativeId, runtimeId: manifest.runtimeId }
}

function validSession(session, caller) {
  return object(session) && session.product === caller.product && session.namespace === caller.namespace &&
    session.nativeId === caller.nativeId && session.runtimeId === caller.runtimeId && validUuid(session.address) &&
    typeof session.shortcode === 'string' && SHORTCODE.test(session.shortcode) && typeof session.joined === 'boolean' &&
    session.online === true && validUuid(session.bindingId) && Number.isSafeInteger(session.generation) && session.generation > 0
}

function requestUuid(namespace, nativeId, toolUseId) {
  const bytes = createHash('sha1').update(namespace + '\0' + nativeId + '\0' + toolUseId).digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function hookOutput(text) {
  return JSON.stringify({ suppressOutput: true, hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: text } }) + '\n'
}

function noOp(outcome, text) {
  return { outcome, stdout: hookOutput(text) }
}

async function routerPost(endpoint, token, path, body) {
  let response
  try {
    response = await fetch(endpoint + path, {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(1500),
    })
  } catch { throw fail('router-unavailable') }
  let text
  try { text = await response.text() } catch { throw fail('router-response-invalid') }
  if (text.length > 32768) throw fail('router-response-invalid')
  let value
  try { value = JSON.parse(text) } catch { throw fail('router-response-invalid') }
  if (!response.ok) throw fail('router-rejected')
  return value
}

export async function runCodebuddySesswireHook(options = {}) {
  try {
    if (!exactKeys(options, ['manifestFile', 'input', 'post']) || typeof options.manifestFile !== 'string' ||
        typeof options.post !== 'function') throw fail('invalid-arguments')
    const manifest = await loadManifest(options.manifestFile)
    const event = await readInput(options.input)
    const action = matchedTool(event, manifest)
    if (!action) return { outcome: 'ignored', stdout: '' }
    const token = await readToken(manifest.tokenFile)
    const caller = identity(manifest, event.session_id)
    const post = (path, body) => options.post(manifest.endpoint, token, path, body)
    const observed = await post('/v1/session/observe', { ...caller, displayName: null, projectPath: null })
    let session = observed?.session
    if (!validSession(session, caller)) throw fail('session-mismatch')

    if (action === 'join') {
      if (!session.joined) {
        const joined = await post('/v1/session/join', caller)
        session = joined?.session
        if (!validSession(session, caller) || !session.joined) throw fail('session-mismatch')
      }
      return noOp('joined', `Sesswire session ${session.shortcode} is joined and ready.`)
    }

    if (!session.joined) return noOp('not-joined', `This CodeBuddy session is ${session.shortcode}. Call sesswire_join first; no messages were claimed.`)

    const claimed = await post('/v1/adapter/claim', {
      ...caller, requestId: requestUuid(manifest.namespace, event.session_id, event.tool_use_id),
      bindingId: session.bindingId, generation: session.generation,
    })
    if (claimed?.message === null && claimed?.attempt === undefined) return noOp('empty', 'No pending Sesswire messages.')
    const message = claimed?.message
    const attempt = claimed?.attempt
    if (!object(message) || !validUuid(message.id) || message.recipientAddress !== session.address ||
        typeof message.body !== 'string' || textBytes(message.body) > 16384 ||
        !(message.senderShortcode === null || (typeof message.senderShortcode === 'string' && SHORTCODE.test(message.senderShortcode))) ||
        !(message.replyTo === null || validUuid(message.replyTo)) || !object(attempt) || !validUuid(attempt.id) ||
        attempt.messageId !== message.id || attempt.recipientAddress !== session.address || attempt.requiresStart !== true ||
        attempt.bindingId !== session.bindingId || attempt.generation !== session.generation) throw fail('claim-invalid')

    const started = await post('/v1/adapter/start', {
      ...caller, attemptId: attempt.id, bindingId: attempt.bindingId, generation: attempt.generation,
    })
    if (started?.started !== true) throw fail('start-rejected')
    const from = message.senderShortcode || 'unknown session'
    const reply = message.replyTo ? `\nReply to message: ${message.replyTo}` : ''
    const display = `[Sesswire message ${message.id} from ${from}${reply}]\n${message.body}`
    let resultSent = false
    return {
      outcome: 'received',
      stdout: hookOutput(display),
      async afterWrite() {
        if (resultSent) return
        const result = await post('/v1/adapter/result', {
          ...caller, attemptId: attempt.id, bindingId: attempt.bindingId, generation: attempt.generation,
          outcome: 'accepted', evidence: 'hook-output-written',
        })
        if (result?.recorded !== true) throw fail('result-rejected')
        resultSent = true
      },
    }
  } catch (error) {
    const failure = failureCodes.has(error?.code) ? error.code : 'hook-failed'
    return { outcome: 'blocked', stdout: '', failure }
  }
}

function write(stream, text) {
  return new Promise((resolveWrite, reject) => {
    try { stream.write(text, error => error ? reject(error) : resolveWrite()) } catch (error) { reject(error) }
  })
}

if (process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === resolve(process.argv[1]).toLowerCase()) {
  const manifestFile = process.argv[2]
  const result = process.argv.length === 3 && isAbsolute(manifestFile)
    ? await runCodebuddySesswireHook({ manifestFile, input: process.stdin, post: routerPost })
    : { outcome: 'blocked', stdout: '', failure: 'invalid-arguments' }
  if (result.stdout) {
    try {
      await write(process.stdout, result.stdout)
      if (result.afterWrite) await result.afterWrite()
    } catch { process.exitCode = 1 }
  } else process.exitCode = result.outcome === 'ignored' ? 0 : 1
  if (result.failure) {
    try { await write(process.stderr, result.failure + '\n') } catch { process.exitCode = 1 }
  }
}

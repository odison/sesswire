import { spawn as nodeSpawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSessionClient, sessionTools } from './session-client.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const sameMeta = (a, b) => a === undefined || b === undefined || a === b

function nativeThreadId(request) {
  const rootMeta = isObject(request?._meta) ? request._meta : {}
  const paramsMeta = isObject(request?.params?._meta) ? request.params._meta : {}
  if (!sameMeta(rootMeta.threadId, paramsMeta.threadId)) throw new Error('Conflicting native thread identity')
  const id = rootMeta.threadId ?? paramsMeta.threadId
  if (typeof id !== 'string' || !UUID.test(id)) throw new Error('Native thread identity is unavailable')
  return id
}

// Match libuv's default Windows quoting for shell-free spawn. CreateProcessW
// counts UTF-16 units, including argument separators and the final NUL.
export function windowsCommandLineLength(argv) {
  let length = 0
  for (const arg of argv) {
    length += arg.length + 1
    if (arg.length && !/[ \t"]/.test(arg)) continue
    length += 2 // enclosing quotes
    let backslashes = 0
    for (const ch of arg) {
      if (ch === '"') length += backslashes + 1
      backslashes = ch === '\\' ? backslashes + 1 : 0
    }
    length += backslashes // doubled before the closing quote
  }
  return length
}

export function createCodexMcp({ env = process.env, spawnProcess = nodeSpawn, platform = process.platform, ...options } = {}) {
  const command = env.CODEX_COMMAND || 'codex.exe'
  const client = createSessionClient({ ...options, env, product: 'codex', enqueue })

  function enqueue(nativeId, text, signal) {
    return new Promise(resolve => {
      let started = false
      let child
      try {
        const args = ['queue', '--thread', nativeId, '--message', text]
        if (platform === 'win32' && windowsCommandLineLength([command, ...args]) > 32_767) {
          return resolve({ outcome: 'failed', evidence: 'codex-queue-windows-command-line-too-long' })
        }
        child = spawnProcess(command, args, {
          windowsHide: true, shell: false, stdio: ['ignore', 'ignore', 'ignore']
        })
      } catch {
        return resolve({ outcome: 'failed', evidence: 'queue-process-not-started' })
      }
      child.once('spawn', () => { started = true })
      child.once('error', () => resolve(started
        ? { outcome: 'unknown', evidence: 'queue-process-error-after-start' }
        : { outcome: 'failed', evidence: 'queue-process-not-started' }))
      child.once('close', code => resolve(code === 0
        ? { outcome: 'accepted', evidence: 'codex-queue-exit-zero' }
        : { outcome: 'unknown', evidence: 'codex-queue-result-unknown' }))
      signal.addEventListener('abort', () => child.unref?.(), { once: true })
    })
  }

  async function handle(request) {
    if (!isObject(request) || request.jsonrpc !== '2.0' || (typeof request.id !== 'string' && typeof request.id !== 'number')) {
      return null
    }
    if (request.method === 'initialize') return {
      jsonrpc: '2.0', id: request.id,
      result: { protocolVersion: request.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'sesswire-codex', version: '0.1.0' } }
    }
    if (request.method === 'ping') return { jsonrpc: '2.0', id: request.id, result: {} }
    if (request.method === 'tools/list') return { jsonrpc: '2.0', id: request.id, result: { tools: sessionTools } }
    if (request.method !== 'tools/call') return { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } }
    try {
      const result = await client.callTool(nativeThreadId(request), request.params?.name, request.params?.arguments)
      return { jsonrpc: '2.0', id: request.id, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } }
    } catch (error) {
      return { jsonrpc: '2.0', id: request.id, result: { isError: true, content: [{ type: 'text', text: error?.message || 'Sesswire request failed' }] } }
    }
  }

  return { handle, close: client.close }
}

if (process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === resolve(process.argv[1]).toLowerCase()) {
  let adapter
  try { adapter = createCodexMcp() } catch { process.exitCode = 1 }
  if (adapter) {
    const input = createInterface({ input: process.stdin })
    const pending = new Set()
    input.on('line', line => {
      let request
      try { request = JSON.parse(line) } catch { return }
      const task = adapter.handle(request).then(response => {
        if (response && !process.stdout.destroyed) process.stdout.write(JSON.stringify(response) + '\n')
      }).catch(() => {}).finally(() => pending.delete(task))
      pending.add(task)
    })
    input.on('close', () => { void adapter.close().then(() => Promise.allSettled([...pending])) })
  }
}

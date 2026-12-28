import { spawn as nodeSpawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { isMain } from '../runtime/is-main.js'
import { sessionTools } from './session-client.js'
import { createCodexBindings } from './codex-bindings.js'
import { watchQueueRejection } from './codex-queue.js'
import { checkCodexStatusline, createCodexStatusline } from './codex-statusline.js'
import { codexOverviewHtml, codexOverviewResource, codexOverviewTool, overviewData, overviewText } from './codex-overview.js'

const statusResource = { uri: 'ui://sesswire/codex-statusline', name: 'Sesswire status', mimeType: 'application/json' }
const statusTool = {
  name: 'sesswire_statusline', description: 'Codex status line provider.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  _meta: { 'openai/ui': { entrypoints: [{ type: 'statusline', resourceUri: statusResource.uri }] } }
}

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
  const command = env.CODEX_COMMAND || (platform === 'win32' ? 'codex.exe' : 'codex')
  const bindings = createCodexBindings({ ...options, env, enqueue })
  const render = createCodexStatusline()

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
          windowsHide: true, shell: false, stdio: ['ignore', 'ignore', 'pipe']
        })
      } catch {
        return resolve({ outcome: 'failed', evidence: 'queue-process-not-started' })
      }
      const rejected = watchQueueRejection(child, nativeId)
      const pauseIfIdle = bindings.onRejection(nativeId)
      child.once('spawn', () => { started = true })
      child.once('error', () => {
        child.removeListener('close', finish)
        resolve(started
          ? { outcome: 'unknown', evidence: 'queue-process-error-after-start' }
          : { outcome: 'failed', evidence: 'queue-process-not-started' })
      })
      function finish(code) {
        if (code === 0) return resolve({ outcome: 'accepted', evidence: 'codex-queue-exit-zero' })
        if (!signal.aborted && Number.isInteger(code) && rejected()) {
          pauseIfIdle()
          return resolve({ outcome: 'failed', evidence: 'codex-thread-not-ready' })
        }
        resolve({ outcome: 'unknown', evidence: 'codex-queue-result-unknown' })
      }
      child.once('close', finish)
      signal.addEventListener('abort', () => {
        child.stderr?.unref?.()
        child.unref?.()
      }, { once: true })
    })
  }

  async function handle(request) {
    if (!isObject(request) || request.jsonrpc !== '2.0' || (typeof request.id !== 'string' && typeof request.id !== 'number')) {
      return null
    }
    if (request.method === 'initialize') return {
      jsonrpc: '2.0', id: request.id,
      result: {
        protocolVersion: request.params?.protocolVersion || '2024-11-05',
        capabilities: {
          tools: {}, resources: {},
          extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } }
        },
        serverInfo: { name: 'sesswire-codex', version: '0.1.0' }
      }
    }
    if (request.method === 'ping') return { jsonrpc: '2.0', id: request.id, result: {} }
    if (request.method === 'tools/list') return { jsonrpc: '2.0', id: request.id, result: { tools: [...sessionTools, statusTool, codexOverviewTool] } }
    if (request.method === 'resources/list') return { jsonrpc: '2.0', id: request.id, result: { resources: [statusResource, codexOverviewResource] } }
    if (request.method === 'resources/templates/list') return { jsonrpc: '2.0', id: request.id, result: { resourceTemplates: [] } }
    if (request.method === 'resources/read') {
      if (request.params?.uri === codexOverviewResource.uri) {
        return {
          jsonrpc: '2.0', id: request.id,
          result: { contents: [{ uri: codexOverviewResource.uri, mimeType: codexOverviewResource.mimeType, text: codexOverviewHtml }] }
        }
      }
      if (request.params?.uri !== statusResource.uri) return { jsonrpc: '2.0', id: request.id, error: { code: -32002, message: 'Resource not found' } }
      const state = request.params._meta?.['com.openai/codex-statusline-state']
      const thread = state?.thread
      let current = { disconnected: true }
      if (typeof thread?.id === 'string' && UUID.test(thread.id)) {
        const { supported } = checkCodexStatusline({ status_line: state.config?.statusline_items })
        try { current = bindings.read(thread, supported) } catch { /* Preserve the native line. */ }
      }
      const text = JSON.stringify(render(state, current))
      const { uri, mimeType } = statusResource
      return { jsonrpc: '2.0', id: request.id, result: { contents: [{ uri, mimeType, text }] } }
    }
    if (request.method !== 'tools/call') return { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } }
    try {
      const id = nativeThreadId(request)
      const isChild = [request._meta, request.params?._meta].some(meta => meta?.['x-codex-turn-metadata']?.thread_source === 'subagent')
      const name = request.params?.name
      if (name === codexOverviewTool.name) {
        const args = request.params?.arguments ?? {}
        if (!isObject(args) || Object.keys(args).length) throw new Error('Invalid tool arguments')
        const identity = await bindings.call(id, isChild, 'sesswire_identity', {})
        const structuredContent = overviewData(identity)
        return {
          jsonrpc: '2.0', id: request.id,
          result: { content: [{ type: 'text', text: overviewText(identity) }], structuredContent }
        }
      }
      const result = await bindings.call(id, isChild, name, request.params?.arguments)
      return { jsonrpc: '2.0', id: request.id, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } }
    } catch (error) {
      return { jsonrpc: '2.0', id: request.id, result: { isError: true, content: [{ type: 'text', text: error?.message || 'Sesswire request failed' }] } }
    }
  }

  return { handle, close: bindings.close }
}

if (isMain(import.meta)) {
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

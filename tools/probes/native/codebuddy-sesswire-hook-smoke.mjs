import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runCodebuddySesswireHook } from './codebuddy-sesswire-hook.mjs'
import { createSesswireResponder } from './codebuddy-sesswire-mcp.mjs'
import { Router } from '../../../src/core/router.js'
import { Store } from '../../../src/core/store.js'
import { createRouterServer } from '../../../src/transport/server.js'

const uuid = () => randomUUID()
const privateText = 'private transcript must not be copied'
const mcpScript = fileURLToPath(new URL('./codebuddy-sesswire-mcp.mjs', import.meta.url))

async function fixture(t, { joined = true, message = null } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'sesswire-codebuddy-bridge-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const manifestFile = join(root, 'hook-manifest.json')
  const tokenFile = join(root, 'router.token')
  const token = 'a'.repeat(64)
  const manifest = {
    version: 1,
    endpoint: 'http://127.0.0.1:8973',
    namespace: 'formal-demo-' + uuid(),
    runtimeId: uuid(),
    tokenFile,
    joinToolName: 'mcp__sesswire__join',
    receiveToolName: 'mcp__sesswire__receive',
    joinRawOutput: 'SESSWIRE-JOIN-RAW-' + uuid(),
    receiveRawOutput: 'SESSWIRE-RECEIVE-RAW-' + uuid(),
  }
  await writeFile(tokenFile, token + '\n', { flag: 'wx' })
  await writeFile(manifestFile, JSON.stringify(manifest), { flag: 'wx' })
  const nativeId = uuid()
  const address = uuid()
  const bindingId = uuid()
  const session = { product: 'codebuddy', namespace: manifest.namespace, nativeId, runtimeId: manifest.runtimeId,
    address, shortcode: '@B7K2M', joined, online: true, bindingId, generation: 1 }
  const calls = []
  const post = async (endpoint, suppliedToken, path, body) => {
    assert.equal(endpoint, manifest.endpoint)
    assert.equal(suppliedToken, token)
    calls.push({ path, body })
    if (path === '/v1/session/observe') return { session: { ...session } }
    if (path === '/v1/session/join') { session.joined = true; return { session: { ...session } } }
    if (path === '/v1/session/heartbeat') return { session: { ...session } }
    if (path === '/v1/adapter/claim') return message === null ? { message: null } : {
      message: { id: message.id, senderShortcode: '@99D6P', recipientAddress: address, body: message.body, replyTo: null },
      attempt: { id: uuid(), messageId: message.id, recipientAddress: address, bindingId, generation: 1, requiresStart: true },
    }
    if (path === '/v1/adapter/start') return { started: true }
    if (path === '/v1/adapter/result') return { recorded: true }
    throw new Error('unexpected-route')
  }
  const eventFor = (tool, input = {}, rawOutput) => ({
    hook_event_name: 'PostToolUse', session_id: nativeId, tool_name: tool,
    tool_use_id: 'call_' + uuid(), tool_input: input,
    tool_response: [{ type: 'text', text: rawOutput }], transcript_path: privateText, privateText,
  })
  const run = event => runCodebuddySesswireHook({ manifestFile, input: JSON.stringify(event), post })
  return { root, manifestFile, tokenFile, token, manifest, nativeId, address, session, calls, post, eventFor, run }
}

test('join Hook uses the native CodeBuddy session identity and joins only after the exact MCP output', async t => {
  const f = await fixture(t, { joined: false })
  const event = f.eventFor(f.manifest.joinToolName, {}, f.manifest.joinRawOutput)
  const result = await f.run(event)
  assert.equal(result.outcome, 'joined')
  assert.match(JSON.parse(result.stdout).hookSpecificOutput.updatedToolOutput, /@B7K2M/)
  assert.deepEqual(f.calls.map(call => call.path), ['/v1/session/observe', '/v1/session/join'])
  assert.equal(f.calls[0].body.product, 'codebuddy')
  assert.equal(f.calls[0].body.nativeId, event.session_id)
  assert.equal(f.calls[0].body.namespace, f.manifest.namespace)
  assert.equal(f.calls[0].body.runtimeId, f.manifest.runtimeId)
  assert.equal(JSON.stringify(result).includes(privateText), false)
})

test('receive Hook claims, starts, displays, then records one bounded native output result', async t => {
  const message = { id: uuid(), body: 'Codex → CodeBuddy: SW-CB-UNIQUE-42' }
  const f = await fixture(t, { message })
  const event = f.eventFor(f.manifest.receiveToolName, {}, f.manifest.receiveRawOutput)
  const result = await f.run(event)
  const output = JSON.parse(result.stdout).hookSpecificOutput.updatedToolOutput
  assert.equal(result.outcome, 'received')
  assert.match(output, /SW-CB-UNIQUE-42/)
  assert.match(output, new RegExp(message.id))
  await result.afterWrite()
  await result.afterWrite()
  assert.deepEqual(f.calls.map(call => call.path), ['/v1/session/observe', '/v1/adapter/claim', '/v1/adapter/start', '/v1/adapter/result'])
  const identity = { product: 'codebuddy', namespace: f.manifest.namespace, nativeId: event.session_id, runtimeId: f.manifest.runtimeId }
  for (const call of f.calls.slice(1)) for (const [key, value] of Object.entries(identity)) assert.equal(call.body[key], value)
  assert.equal(f.calls[1].body.bindingId, f.session.bindingId)
  assert.equal(f.calls[1].body.generation, f.session.generation)
  assert.equal(f.calls[3].body.outcome, 'accepted')
  assert.equal(f.calls[3].body.evidence, 'hook-output-written')
})

test('Hook ignores unrelated identities, tool names, arguments, and projected MCP output without routing side effects', async t => {
  const f = await fixture(t, { message: { id: uuid(), body: privateText } })
  const valid = f.eventFor(f.manifest.receiveToolName, {}, f.manifest.receiveRawOutput)
  const invalid = [
    { ...valid, hook_event_name: 'PreToolUse' },
    { ...valid, session_id: 'not-a-native-uuid' },
    { ...valid, tool_name: 'mcp_call_tool' },
    { ...valid, tool_name: f.manifest.receiveToolName + '_other' },
    { ...valid, tool_input: { nativeId: valid.session_id } },
    { ...valid, tool_response: [{ type: 'text', text: 'different' }] },
    { ...valid, tool_response: { content: valid.tool_response } },
  ]
  for (const event of invalid) {
    assert.deepEqual(await f.run(event), { outcome: 'ignored', stdout: '' })
  }
  assert.deepEqual(f.calls, [])
})

test('receive Hook does not claim for a CodeBuddy session that has not joined', async t => {
  const f = await fixture(t, { joined: false, message: { id: uuid(), body: privateText } })
  const event = f.eventFor(f.manifest.receiveToolName, {}, f.manifest.receiveRawOutput)
  const result = await f.run(event)
  assert.equal(result.outcome, 'not-joined')
  assert.match(JSON.parse(result.stdout).hookSpecificOutput.updatedToolOutput, /sesswire_join/)
  assert.deepEqual(f.calls.map(call => call.path), ['/v1/session/observe'])
  assert.equal(JSON.stringify(result).includes(privateText), false)
})

test('receive Hook leaves an empty inbox alone and does not create an attempt', async t => {
  const f = await fixture(t)
  const event = f.eventFor(f.manifest.receiveToolName, {}, f.manifest.receiveRawOutput)
  const result = await f.run(event)
  assert.equal(result.outcome, 'empty')
  assert.match(JSON.parse(result.stdout).hookSpecificOutput.updatedToolOutput, /No pending Sesswire messages/)
  assert.deepEqual(f.calls.map(call => call.path), ['/v1/session/observe', '/v1/adapter/claim'])
})

test('static MCP exposes only the exact join and receive tools and returns inert per-tool markers', async t => {
  const f = await fixture(t)
  const responder = createSesswireResponder({ manifest: f.manifest })
  const listed = await responder.respond({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
  assert.deepEqual(listed.result.tools.map(tool => tool.name), ['join', 'receive'])
  assert.equal(listed.result.tools.every(tool => tool.inputSchema.additionalProperties === false), true)
  const joined = await responder.respond({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'join', arguments: {} } })
  assert.equal(joined.result.content[0].text, f.manifest.joinRawOutput)
  const received = await responder.respond({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'receive', arguments: {} } })
  assert.equal(received.result.content[0].text, f.manifest.receiveRawOutput)
  const invalid = await responder.respond({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'receive', arguments: { target: '@99D6P' } } })
  assert.equal(invalid.error.code, -32602)
})




test('MCP stdio process starts and exposes only the two configured tools', async t => {
  const f = await fixture(t)
  const result = spawnSync(process.execPath, [mcpScript, f.manifestFile], {
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) + '\n',
    encoding: 'utf8', windowsHide: true, timeout: 5000,
  })
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0)
  assert.equal(result.stderr, '')
  assert.deepEqual(JSON.parse(result.stdout).result.tools.map(tool => tool.name), ['join', 'receive'])
})

test('real local router sends a Codex message that the CodeBuddy receive Hook displays and acknowledges', async t => {
  const f = await fixture(t)
  const store = new Store(':memory:')
  const router = new Router(store)
  const adapterToken = 'b'.repeat(64)
  await writeFile(f.tokenFile, adapterToken + String.fromCharCode(10))
  const server = createRouterServer({ router, store, token: adapterToken, observerToken: 'c'.repeat(64) })
  const address = await server.listen(0)
  t.after(async () => { await server.close(); store.close() })
  f.manifest.endpoint = `http://127.0.0.1:${address.port}`
  await writeFile(f.manifestFile, JSON.stringify(f.manifest))
  const post = async (endpoint, token, path, body) => {
    const response = await fetch(endpoint + path, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const value = await response.json()
    if (!response.ok) throw new Error('router rejected integration request: ' + value.error)
    return value
  }

  const joinEvent = f.eventFor(f.manifest.joinToolName, {}, f.manifest.joinRawOutput)
  const joined = await runCodebuddySesswireHook({ manifestFile: f.manifestFile, input: JSON.stringify(joinEvent), post })
  assert.equal(joined.outcome, 'joined')
  const codebuddySession = store.getSessionByNative('codebuddy', f.manifest.namespace, f.nativeId)
  assert.equal(codebuddySession.joined, true)

  const codexIdentity = { product: 'codex', namespace: f.manifest.namespace, nativeId: uuid(), runtimeId: uuid() }
  const codexObserved = await post(f.manifest.endpoint, adapterToken, '/v1/session/observe', { ...codexIdentity, displayName: null, projectPath: null })
  const codexJoined = await post(f.manifest.endpoint, adapterToken, '/v1/session/join', codexIdentity)
  const body = 'Codex → CodeBuddy: SW-CB-REAL-' + uuid()
  const sent = await post(f.manifest.endpoint, adapterToken, '/v1/message/send', {
    ...codexIdentity, requestId: uuid(), target: codebuddySession.shortcode, body,
  })

  const receiveEvent = f.eventFor(f.manifest.receiveToolName, {}, f.manifest.receiveRawOutput)
  const received = await runCodebuddySesswireHook({ manifestFile: f.manifestFile, input: JSON.stringify(receiveEvent), post })
  assert.equal(received.outcome, 'received')
  const displayed = JSON.parse(received.stdout).hookSpecificOutput.updatedToolOutput
  assert.match(displayed, new RegExp(body))
  assert.match(displayed, new RegExp(sent.messageId))
  await received.afterWrite()

  const status = router.status({ senderAddress: codexJoined.session.address, messageId: sent.messageId })
  assert.equal(status.deliveries[0].state, 'accepted')
  const observed = store.observe({ sessionLimit: 10, messageLimit: 10, messageId: sent.messageId })
  assert.equal(observed.selectedMessage.attempts[0].evidence, 'hook-output-written')
  assert.equal(codexObserved.session.joined, false)
})

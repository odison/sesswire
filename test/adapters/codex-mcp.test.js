import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import fs, { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createRouterServer } from '../../src/transport/server.js'
import { Router } from '../../src/core/router.js'
import { Store } from '../../src/core/store.js'
import { createCodexMcp, windowsCommandLineLength } from '../../src/adapters/codex/mcp.js'
import { codexOverviewHtml } from '../../src/adapters/codex/overview.js'
import pkg from '../../package.json' with { type: 'json' }

const token = 'codex-adapter-test-token-with-more-than-32-bytes'
const threadA = '11111111-1111-4111-8111-111111111111'
const threadB = '22222222-2222-4222-8222-222222222222'
const envFor = url => ({ SESSWIRE_URL: url, SESSWIRE_TOKEN: token, SESSWIRE_NAMESPACE: 'test-profile' })

async function fixture(t, storeOptions) {
  const dir = mkdtempSync(join(tmpdir(), 'sesswire-codex-adapter-'))
  const store = new Store(join(dir, 'router.db'), storeOptions)
  const router = new Router(store)
  const service = createRouterServer({ router, store, token })
  const address = await service.listen(0)
  t.after(async () => { await service.close(); store.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  return { store, router, service, url: `http://127.0.0.1:${address.port}/` }
}

function toolRequest(id, name, args = {}, threadId = threadA, metaAt = 'root') {
  const request = { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }
  if (metaAt === 'root') request._meta = { threadId }
  else request.params._meta = { threadId }
  return request
}

function makeChild(spawnCalls, closeCode = 0) {
  return (command, args, options) => {
    spawnCalls.push({ command, args, options })
    const child = new EventEmitter()
    setImmediate(() => { child.emit('spawn'); setImmediate(() => child.emit('close', closeCode)) })
    return child
  }
}

async function waitFor(check, message) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail(message)
}

test('Codex MCP responds to initialize when launched through a linked directory', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sesswire-mcp-link-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const link = join(dir, 'linked adapters')
  symlinkSync(fileURLToPath(new URL('../../src/adapters', import.meta.url)), link, process.platform === 'win32' ? 'junction' : 'dir')
  const result = spawnSync(process.execPath, [join(link, 'codex-mcp.js')], {
    env: { ...process.env, ...envFor('http://127.0.0.1:1234') }, encoding: 'utf8', timeout: 5000,
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) + '\n'
  })
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stdout, 'MCP exited without replying to initialize')
  const { serverInfo } = JSON.parse(result.stdout).result
  assert.equal(serverInfo.name, 'sesswire-codex')
  assert.equal(serverInfo.version, pkg.version)
})

test('Codex validates explicit namespace and local router URL', () => {
  assert.throws(() => createCodexMcp({ env: { ...envFor('http://127.0.0.1:1234/'), SESSWIRE_NAMESPACE: '' }, fetchImpl: fetch }), /NAMESPACE/)
  assert.throws(() => createCodexMcp({ env: { ...envFor('http://example.com:1234/') }, fetchImpl: fetch }), /127\.0\.0\.1/)
})

test('invalid router settings leave the MCP handshake available and surface a configuration error on tool calls', async t => {
  const home = mkdtempSync(join(tmpdir(), 'sesswire-codex-settings-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, 'Sesswire')
  mkdirSync(root)
  writeFileSync(join(root, 'router.json'), '{')
  const warnings = []
  const fetchImpl = t.mock.fn()
  const adapter = createCodexMcp({ env: { LOCALAPPDATA: home, SESSWIRE_URL: 'http://127.0.0.1:43128', SESSWIRE_TOKEN: token },
    onWarning: warning => warnings.push(warning), fetchImpl })
  t.after(() => adapter.close())
  assert.ok((await adapter.handle({ jsonrpc: '2.0', id: 1, method: 'initialize' })).result.capabilities.tools)
  const { result } = await adapter.handle(toolRequest(2, 'sesswire_identity'))
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /router-config-invalid/)
  assert.equal(warnings.length, 1)
  assert.equal(fetchImpl.mock.callCount(), 0)
})

test('a failed first Codex tool call restores observation but never automatically joins or replays that tool', async t => {
  const f = await fixture(t)
  const home = mkdtempSync(join(tmpdir(), 'sesswire-codex-local-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, 'Sesswire')
  const requests = []
  const adapter = createCodexMcp({ env: { LOCALAPPDATA: home, SESSWIRE_URL: f.url }, fetchImpl(url, init) {
    requests.push(url)
    return fetch(url, init)
  } })
  t.after(() => adapter.close())
  const first = await adapter.handle(toolRequest(1, 'sesswire_join'))
  assert.match(first.result.content[0].text, /router-unavailable/)
  assert.deepEqual(readdirSync(home), [])
  assert.deepEqual(requests, [])
  mkdirSync(root)
  writeFileSync(join(root, 'router.token'), token)
  writeFileSync(join(root, 'integrations.json'), JSON.stringify({ version: 1, products: { codex: { autoJoin: true } }, changes: [] }))
  const current = () => f.store.getSessionByNative('codex', 'local', threadA)
  await waitFor(() => current()?.online, 'missing background recovery')
  assert.equal(current().joined, false)
  assert.equal(requests.some(url => url.endsWith('/join')), false)
})

test('Codex assigns, transfers and clears a local nickname on the current thread only', async t => {
  const f = await fixture(t)
  const adapter = createCodexMcp({ env: envFor(f.url) })
  t.after(() => adapter.close())
  const tools = (await adapter.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools
  assert.deepEqual(tools.find(tool => tool.name === 'sesswire_rename')?.inputSchema.required, ['nickname'])
  assert.match(tools.find(tool => tool.name === 'sesswire_transfer_nickname').description, /explicit/i)
  const call = async (name, args, thread) => {
    const { result } = await adapter.handle(toolRequest(2, 'sesswire_' + name, args, thread))
    assert.ok(!result.isError, result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  const owner = await call('rename', { nickname: '始皇' })
  assert.equal(owner.nickname, '始皇')
  const { shortcode: recipient } = await call('join', {}, threadB)
  assert.equal((await call('join')).nickname, owner.nickname)
  for (const args of [{}, { nickname: '' }, { nickname: null, holder: recipient }]) {
    assert.equal((await adapter.handle(toolRequest(3, 'sesswire_rename', args))).result.isError, true)
  }
  assert.equal((await call('directory', { shortcode: owner.shortcode })).sessions[0].nickname, '始皇')
  assert.equal((await call('transfer_nickname', { recipient })).holder, owner.shortcode)
  assert.equal((await call('identity')).nickname, null)
  assert.equal((await call('identity', {}, threadB)).nickname, '始皇')
  assert.equal((await call('rename', { nickname: null }, threadB)).nickname, null)
})

test('only missing nickname endpoints on an older router report that an upgrade is needed', async t => {
  const f = await fixture(t)
  const adapter = createCodexMcp({ env: envFor(f.url), fetchImpl: async (url, options) => {
    if (url.endsWith('/rename') || url.endsWith('/nickname/transfer')) return Response.json({ error: 'not-found' }, { status: 404 })
    const response = await fetch(url, options)
    if (!url.endsWith('/observe') && !url.endsWith('/join')) return response
    const data = await response.json()
    delete data.session.nickname
    return Response.json(data)
  } })
  t.after(() => adapter.close())
  const call = async (name, args) => (await adapter.handle(toolRequest(1, 'sesswire_' + name, args))).result.content[0].text
  assert.equal(JSON.parse(await call('join')).joined, true)
  assert.match(await call('rename', { nickname: 'test' }), /路由器需要升级/)
  assert.match(await call('transfer_nickname', { recipient: '@ABCDE' }), /路由器需要升级/)
  assert.equal(await call('send', { target: 'missing', body: 'x' }), 'target-not-found')
  assert.equal(JSON.parse(await call('identity')).online, true)
})

test('identity comes from each raw MCP envelope; conflicting identity and forged sender are rejected', async t => {
  const f = await fixture(t)
  const adapter = createCodexMcp({ env: envFor(f.url) })
  t.after(() => adapter.close())
  const listed = await adapter.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.ok(listed.result.tools.some(value => value.name === 'sesswire_reply'))
  const conflict = await adapter.handle({
    jsonrpc: '2.0', id: 2, method: 'tools/call', _meta: { threadId: threadA },
    params: { name: 'sesswire_identity', arguments: {}, _meta: { threadId: threadB } }
  })
  assert.equal(conflict.result.isError, true)
  assert.match(conflict.result.content[0].text, /Conflicting/)
  const missing = await adapter.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'sesswire_identity', arguments: {} } })
  assert.equal(missing.result.isError, true)
  const forged = await adapter.handle(toolRequest(4, 'sesswire_send', { target: '@AAAAA', body: 'x', from: threadB }))
  assert.equal(forged.result.isError, true)
  assert.match(forged.result.content[0].text, /Invalid tool arguments/)
  const observed = await adapter.handle(toolRequest(5, 'sesswire_identity', {}, threadA, 'params'))
  assert.equal(observed.result.isError, undefined)
  const native = f.store.getSessionByNative('codex', 'test-profile', threadA)
  assert.equal(native.joined, false)
})

test('message retry uses one stable request ID and exact-shortcode lookup uses the shared route', async t => {
  const f = await fixture(t)
  const codexClient = createCodexMcp({ env: envFor(f.url), pollIntervalMs: 50 })
  t.after(() => codexClient.close())
  const claudeSender = f.router.observe({ product: 'claude', namespace: 'cc-main', nativeId: 'cc-sender', runtimeId: 'cc-runtime' })
  const claudeRecipient = f.router.observe({ product: 'claude', namespace: 'cc-main', nativeId: 'cc-recipient', runtimeId: 'cc-runtime-2' })
  f.router.join(claudeSender.address)
  f.router.join(claudeRecipient.address)
  const join = await codexClient.handle(toolRequest(1, 'sesswire_join', {}, threadB))
  assert.equal(join.result.isError, undefined)
  const target = claudeRecipient.shortcode
  const bodies = []
  let drop = true
  const recoveringClient = createCodexMcp({ env: envFor(f.url), fetchImpl: async (url, init) => {
    if (url.endsWith('/v1/message/send')) {
      bodies.push(JSON.parse(init.body))
      if (drop) {
        drop = false
        const accepted = await fetch(url, init)
        await accepted.arrayBuffer()
        throw new Error('simulated response loss after durable acceptance')
      }
    }
    return fetch(url, init)
  } })
  t.after(() => recoveringClient.close())
  const joined = await recoveringClient.handle(toolRequest(2, 'sesswire_join', {}, threadA))
  assert.equal(joined.result.isError, undefined)
  const sent = await recoveringClient.handle(toolRequest(2, 'sesswire_send', { target, body: 'cross-product text' }, threadA))
  assert.equal(sent.result.isError, undefined)
  assert.equal(bodies.length, 2)
  assert.equal(bodies[0].requestId, bodies[1].requestId)
  assert.equal(bodies[0].body, 'cross-product text')
  const msg = JSON.parse(sent.result.content[0].text)
  const codexSession = f.store.getSessionByNative('codex', 'test-profile', threadA)
  f.store.setScope({ scope: 'project', expectedVersion: 0, members: [codexSession.shortcode, claudeRecipient.shortcode], defaults: [codexSession.shortcode] })
  f.store.setName({ scope: 'project', name: 'owner', expectedVersion: 0, mode: 'unicast', targets: [claudeRecipient.shortcode] })
  const logicalSent = await recoveringClient.handle(toolRequest(4, 'sesswire_send', { target: 'project/owner', body: 'logical cross-product text' }, threadA))
  assert.equal(logicalSent.result.isError, undefined)
  const logicalReceipt = JSON.parse(logicalSent.result.content[0].text)
  assert.equal(logicalReceipt.resolution.name, 'owner')
  assert.equal(logicalReceipt.queuedCount, 1)
  assert.equal(f.store.getDelivery(logicalReceipt.messageId, claudeRecipient.address).delivery.state, 'pending')
  const sendTool = (await recoveringClient.handle({ jsonrpc: '2.0', id: 5, method: 'tools/list' })).result.tools.find(item => item.name === 'sesswire_send')
  assert.equal(sendTool.inputSchema.properties.target.maxLength, 256)
  assert.match(sendTool.description, /logical name/)
  const directory = await recoveringClient.handle(toolRequest(3, 'sesswire_directory', { shortcode: target }, threadA))
  assert.equal(directory.result.isError, undefined)
  assert.ok(directory.result.content[0].text.includes(target))
  assert.equal(f.store.getDelivery(msg.messageId, claudeRecipient.address).delivery.state, 'pending')
})

test('joined adapter dispatches once to its exact native thread and treats exit zero as queue acceptance', async t => {
  const f = await fixture(t)
  const calls = []
  const adapter = createCodexMcp({ env: { ...envFor(f.url), CODEX_COMMAND: 'fake-codex.exe' }, spawnProcess: makeChild(calls, 0), pollIntervalMs: 5 })
  t.after(() => adapter.close())
  const identity = await adapter.handle(toolRequest(0, 'sesswire_identity', {}, threadA))
  assert.equal(identity.result.isError, undefined)
  const recipient = f.store.getSessionByNative('codex', 'test-profile', threadA)
  const sender = f.router.observe({ product: 'claude', namespace: 'cc-main', nativeId: 'cc-sender', runtimeId: 'cc-runtime' })
  f.router.join(recipient.address)
  f.router.join(sender.address)
  const original = f.router.send({ senderAddress: sender.address, target: recipient.shortcode, body: 'native inbound test', id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })
  const result = await adapter.handle(toolRequest(1, 'sesswire_join', {}, threadA))
  assert.equal(result.result.isError, undefined)
  await waitFor(() => calls.length === 1, 'Codex queue did not start')
  await waitFor(() => f.store.getDelivery(original.id, recipient.address).delivery.state === 'accepted', 'queue acceptance not recorded')
  assert.equal(calls[0].command, 'fake-codex.exe')
  assert.deepEqual(calls[0].args.slice(0, 3), ['queue', '--thread', threadA])
  assert.ok(calls[0].args[4].includes(original.id))
  assert.ok(calls[0].args[4].includes(sender.shortcode))
  assert.ok(calls[0].args[4].includes('native inbound test'))
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(calls.length, 1)
  assert.equal(f.store.getDelivery(original.id, recipient.address).delivery.detail, 'codex-queue-exit-zero')
})

async function queueFixture(t, platform, command) {
  const f = await fixture(t)
  const calls = []
  const adapter = createCodexMcp({
    env: { ...envFor(f.url), CODEX_COMMAND: command }, platform, spawnProcess: makeChild(calls), pollIntervalMs: 5
  })
  t.after(() => adapter.close())
  const joined = await adapter.handle(toolRequest(1, 'sesswire_join'))
  assert.ok(!joined.result.isError, joined.result.content[0].text)
  const recipient = f.store.getSessionByNative('codex', 'test-profile', threadA)
  const sender = f.router.observe({ product: 'claude', namespace: 'test', nativeId: 'source', runtimeId: 'source-runtime' })
  f.router.join(sender.address)
  async function deliver(body) {
    const message = f.router.send({ senderAddress: sender.address, target: recipient.shortcode, body })
    const delivery = () => f.router.status({ messageId: message.id, senderAddress: sender.address }).deliveries[0]
    await waitFor(() => ['accepted', 'failed'].includes(delivery().state), 'queue did not report a definite outcome')
    return delivery()
  }
  return { calls, deliver }
}

for (const [platform, command, expected] of [
  ['win32', undefined, 'codex.exe'],
  ['darwin', undefined, 'codex'],
  ['linux', undefined, 'codex'],
  ['darwin', '/Applications/Custom CLI/codex', '/Applications/Custom CLI/codex']
]) {
  test('Codex queue uses ' + (command ? 'CODEX_COMMAND' : 'the default executable') + ' on ' + platform, async t => {
    const { calls, deliver } = await queueFixture(t, platform, command)
    assert.equal((await deliver('hello')).state, 'accepted')
    assert.equal(calls[0].command, expected)
  })
}

test('Windows counts UTF-16 units and doubles trailing backslashes only inside quotes', () => {
  assert.equal(windowsCommandLineLength(['codex', '中文🚀\\']), 'codex 中文🚀\\\0'.length)
  assert.equal(windowsCommandLineLength(['codex', '中文 🚀\\']), 'codex "中文 🚀\\\\"\0'.length)
})

test('Windows rejects overlong escaped queue arguments before spawn and continues with the next message', async t => {
  const { calls, deliver } = await queueFixture(t, 'win32')
  for (const body of ['"'.repeat(16_384), '\\"'.repeat(8192)]) {
    const delivery = await deliver(body)
    assert.equal(delivery.state, 'failed')
    assert.equal(delivery.detail, 'codex-queue-windows-command-line-too-long')
    assert.equal(delivery.attemptCount, 1)
    assert.equal(calls.length, 0)
  }
  // Backslashes followed by the wrapper's newline need no additional escaping.
  const backslashes = '\\'.repeat(16_384)
  assert.equal((await deliver(backslashes)).state, 'accepted')
  assert.equal(calls.length, 1)
  assert.ok(calls[0].args[4].includes(backslashes))
})

test('Windows counts the quoted executable and full queue envelope in the 32767 UTF-16 units including NUL', async t => {
  const command = 'C:\\Program Files\\🚀\\codex.exe'
  const { calls, deliver } = await queueFixture(t, 'win32', command)
  assert.equal((await deliver('x')).state, 'accepted')
  assert.equal(calls[0].command, command)
  // Measure the fixed envelope with a one-unit body. Each backslash-quote pair consumes four units.
  const text = calls[0].args[4].replaceAll('"', '\\"')
  const line = '"' + command + '" queue --thread ' + threadA + ' --message "' + text + '"'
  const remaining = 32_766 - (line.length - 1)
  const fits = '\\"'.repeat(Math.floor(remaining / 4)) + 'x'.repeat(remaining % 4)
  assert.equal((await deliver(fits)).state, 'accepted')
  assert.ok(calls[1].args[4].includes(fits))
  assert.equal((await deliver(fits + 'x')).state, 'failed')
  assert.equal(calls.length, 2)
})

test('non-Windows queue receives a full quote-heavy message without the Windows argument limit', async t => {
  const { calls, deliver } = await queueFixture(t, 'linux')
  const quotes = '"'.repeat(16_384)
  assert.equal((await deliver(quotes)).state, 'accepted')
  assert.equal(calls.length, 1)
  assert.ok(calls[0].args[4].includes(quotes))
})

test('spawned queue with nonzero exit remains unknown and does not repeat', async t => {
  const f = await fixture(t)
  const calls = []
  const adapter = createCodexMcp({ env: envFor(f.url), spawnProcess: makeChild(calls, 17), pollIntervalMs: 5 })
  t.after(() => adapter.close())
  await adapter.handle(toolRequest(0, 'sesswire_identity', {}, threadA))
  const recipient = f.store.getSessionByNative('codex', 'test-profile', threadA)
  const sender = f.router.observe({ product: 'claude', namespace: 'cc-main', nativeId: 'cc-sender', runtimeId: 'cc-runtime' })
  f.router.join(recipient.address)
  f.router.join(sender.address)
  const original = f.router.send({ senderAddress: sender.address, target: recipient.shortcode, body: 'uncertain test', id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' })
  await adapter.handle(toolRequest(1, 'sesswire_join', {}, threadA))
  await waitFor(() => calls.length === 1, 'Codex queue did not start')
  await waitFor(() => {
    const delivery = f.store.getDelivery(original.id, recipient.address).delivery
    return delivery.state === 'unknown' && delivery.detail === 'codex-queue-result-unknown'
  }, 'completed unknown queue result missing')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(calls.length, 1)
  assert.equal(f.store.getDelivery(original.id, recipient.address).delivery.detail, 'codex-queue-result-unknown')
})

test('normal adapter close releases every observed Codex binding', async t => {
  const f = await fixture(t)
  const adapter = createCodexMcp({ env: envFor(f.url), pollIntervalMs: 100 })
  const observed = await adapter.handle(toolRequest(1, 'sesswire_identity', {}, threadA))
  assert.equal(observed.result.isError, undefined)
  const session = f.store.getSessionByNative('codex', 'test-profile', threadA)
  assert.equal(session.online, true)

  await adapter.close()

  assert.equal(f.store.getSessionByNative('codex', 'test-profile', threadA).online, false)
})

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

test('close rejects new calls immediately, waits for an in-flight observation, then releases all observed threads', async t => {
  const f = await fixture(t)
  const entered = deferred()
  const release = deferred()
  let hold = false
  let observeCount = 0
  const adapter = createCodexMcp({ env: envFor(f.url), fetchImpl: async (url, init) => {
    if (url.endsWith('/v1/session/observe')) {
      observeCount++
      if (hold) { entered.resolve(); await release.promise }
    }
    return fetch(url, init)
  } })
  t.after(() => adapter.close())
  await adapter.handle(toolRequest(1, 'sesswire_identity', {}, threadA))
  hold = true
  const pending = adapter.handle(toolRequest(2, 'sesswire_identity', {}, threadB))
  await entered.promise
  const closing = adapter.close()
  const rejected = adapter.handle(toolRequest(3, 'sesswire_join', {}, threadA))
  release.resolve()
  const afterClose = await rejected
  const pendingResult = await pending
  await closing
  assert.equal(pendingResult.result.isError, undefined, pendingResult.result.content[0].text)
  assert.equal(afterClose.result.isError, true)
  assert.match(afterClose.result.content[0].text, /clos/i)
  assert.equal(observeCount, 2, 'closed adapters must not start another observation')
  assert.equal(f.store.getSessionByNative('codex', 'test-profile', threadA).online, false)
  assert.equal(f.store.getSessionByNative('codex', 'test-profile', threadB).online, false)
  await adapter.close()
})

test('heartbeat remains independent while queue waits; close is bounded and leaves handed-off delivery unknown', async t => {
  const f = await fixture(t)
  const heartbeats = []
  const calls = []
  const queueEntered = deferred()
  const adapter = createCodexMcp({
    env: envFor(f.url), pollIntervalMs: 5, heartbeatIntervalMs: 5, queueTimeoutMs: 500,
    fetchImpl: async (url, init) => {
      if (url.endsWith('/v1/session/heartbeat')) heartbeats.push(JSON.parse(init.body))
      return fetch(url, init)
    },
    spawnProcess: (...args) => { calls.push(args); const child = new EventEmitter(); child.unref = () => {}; setImmediate(() => { child.emit('spawn'); queueEntered.resolve() }); return child }
  })
  t.after(() => adapter.close())
  await adapter.handle(toolRequest(0, 'sesswire_join', {}, threadA))
  await adapter.handle(toolRequest(1, 'sesswire_identity', {}, threadB))
  const recipient = f.store.getSessionByNative('codex', 'test-profile', threadA)
  const sender = f.router.observe({ product: 'claude', namespace: 'cc-main', nativeId: 'cc-sender', runtimeId: 'cc-runtime' })
  f.router.join(sender.address)
  const original = f.router.send({ senderAddress: sender.address, target: recipient.shortcode, body: 'held queue', id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' })
  await queueEntered.promise
  const before = heartbeats.length
  await waitFor(() => heartbeats.length >= before + 2, 'heartbeat stopped while queue was waiting')
  const closeStarted = Date.now()
  await adapter.close()
  assert.ok(Date.now() - closeStarted < 1000, 'close must not wait on an unresponsive queue forever')
  assert.equal(calls.length, 1)
  assert.equal(f.store.getDelivery(original.id, recipient.address).delivery.state, 'unknown')
  assert.equal(f.store.getSessionByNative('codex', 'test-profile', threadA).online, false)
  assert.equal(f.store.getSessionByNative('codex', 'test-profile', threadB).online, false)
})

test('Codex recovers its proven identities after an outage exceeds the lease and preserves join choices', async t => {
  let now = Date.now()
  const f = await fixture(t, { now: () => now })
  let unavailable = false
  let rejectedRequests = 0
  let joinRequests = 0
  const calls = []
  const adapter = createCodexMcp({
    env: envFor(f.url), pollIntervalMs: 5, heartbeatIntervalMs: 5, spawnProcess: makeChild(calls),
    fetchImpl: async (url, init) => {
      if (url.endsWith('/v1/session/join')) joinRequests++
      if (unavailable) { rejectedRequests++; throw new Error('simulated router outage') }
      return fetch(url, init)
    }
  })
  t.after(() => adapter.close())
  await adapter.handle(toolRequest(1, 'sesswire_join', {}, threadA))
  await adapter.handle(toolRequest(2, 'sesswire_identity', {}, threadB))
  const before = f.store.getSessionByNative('codex', 'test-profile', threadA)
  unavailable = true
  await waitFor(() => rejectedRequests > 0, 'background outage was not observed')
  now += 31_000
  assert.equal(f.store.getSessionByNative('codex', 'test-profile', threadA).online, false)
  unavailable = false
  await waitFor(() => {
    const session = f.store.getSessionByNative('codex', 'test-profile', threadA)
    return session.online && session.generation > before.generation
  }, 'Codex did not reobserve after its lease expired')
  const recovered = f.store.getSessionByNative('codex', 'test-profile', threadA)
  await waitFor(() => f.store.getSessionByNative('codex', 'test-profile', threadB).online, 'unjoined proven identity did not reconnect')
  assert.equal(recovered.shortcode, before.shortcode)
  assert.equal(recovered.joined, true)
  assert.equal(f.store.getSessionByNative('codex', 'test-profile', threadB).joined, false)
  assert.equal(joinRequests, 1, 'recovery must use persisted membership without joining again')
  const sender = f.router.observe({ product: 'claude', namespace: 'cc-main', nativeId: 'recovery-sender', runtimeId: 'recovery-runtime' })
  f.router.join(sender.address)
  const message = f.router.send({ senderAddress: sender.address, target: recovered.shortcode, body: 'after outage' })
  await waitFor(() => f.store.getDelivery(message.id, recovered.address).delivery.state === 'accepted', 'recovered Codex identity did not receive pending work')
  assert.equal(calls.length, 1)
})

test('claim, start, and result responses can be lost without a second native submission', async t => {
  const f = await fixture(t)
  const calls = []
  const requests = new Map()
  const loseResponse = new Set(['/v1/adapter/claim', '/v1/adapter/start', '/v1/adapter/result'])
  let shouldDrop = false
  const adapter = createCodexMcp({
    env: envFor(f.url), pollIntervalMs: 5, heartbeatIntervalMs: 5, spawnProcess: makeChild(calls),
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname
      if (shouldDrop && loseResponse.has(path)) {
        const body = JSON.parse(init.body)
        const history = requests.get(path) || []
        history.push(body)
        requests.set(path, history)
        const response = await fetch(url, init)
        if (response.ok && history.length === 1 && (path !== '/v1/adapter/claim' || (await response.clone().json()).message)) {
          await response.arrayBuffer()
          throw new Error(`simulated lost ${path} response`)
        }
        return response
      }
      return fetch(url, init)
    }
  })
  t.after(() => adapter.close())
  const joined = await adapter.handle(toolRequest(1, 'sesswire_join'))
  assert.ok(!joined.result.isError, `Join at ${f.url} failed: ${joined.result.content[0].text}`)
  const recipient = f.store.getSessionByNative('codex', 'test-profile', threadA)
  const sender = f.router.observe({ product: 'claude', namespace: 'cc-main', nativeId: 'loss-sender', runtimeId: 'loss-runtime' })
  f.router.join(sender.address)
  shouldDrop = true
  const message = f.router.send({ senderAddress: sender.address, target: recipient.shortcode, body: 'one native submission' })
  await waitFor(() => (requests.get('/v1/adapter/result')?.length || 0) >= 2, 'result was not retried after its response was lost')
  assert.equal(f.store.getDelivery(message.id, recipient.address).delivery.state, 'accepted')
  assert.equal(calls.length, 1)
  for (const path of loseResponse) {
    const history = requests.get(path)
    assert.ok(history.length >= 2, `${path} was not retried`)
    assert.deepEqual(history[0], history[1], `${path} retry must preserve its complete request`)
  }
})

test('a lost claim is replaced safely after its binding expires before native submission', async t => {
  let now = Date.now()
  const f = await fixture(t, { now: () => now })
  const calls = []
  const claimIds = []
  let loseClaim = false
  let unavailable = false
  const lost = deferred()
  const adapter = createCodexMcp({
    env: envFor(f.url), pollIntervalMs: 5, heartbeatIntervalMs: 5, spawnProcess: makeChild(calls),
    fetchImpl: async (url, init) => {
      if (unavailable) throw new Error('simulated router outage')
      const response = await fetch(url, init)
      if (url.endsWith('/v1/adapter/claim') && loseClaim) {
        claimIds.push(JSON.parse(init.body).requestId)
        if ((await response.clone().json()).message && claimIds.length === 1) {
          await response.arrayBuffer()
          unavailable = true
          lost.resolve()
          throw new Error('simulated lost claim before outage')
        }
      }
      return response
    }
  })
  t.after(() => adapter.close())
  const joined = await adapter.handle(toolRequest(1, 'sesswire_join'))
  assert.ok(!joined.result.isError, `Join at ${f.url} failed: ${joined.result.content[0].text}`)
  const recipient = f.store.getSessionByNative('codex', 'test-profile', threadA)
  const sender = f.router.observe({ product: 'claude', namespace: 'cc-main', nativeId: 'prepared-sender', runtimeId: 'prepared-runtime' })
  f.router.join(sender.address)
  loseClaim = true
  const message = f.router.send({ senderAddress: sender.address, target: recipient.shortcode, body: 'prepared handoff after outage' })
  await lost.promise
  assert.equal(calls.length, 0)
  now += 31_000
  assert.equal(f.store.getSessionByNative('codex', 'test-profile', threadA).online, false)
  unavailable = false
  await waitFor(() => f.store.getDelivery(message.id, recipient.address).delivery.state === 'accepted', 'prepared handoff did not resume after binding expiry')
  assert.equal(calls.length, 1)
  assert.ok(new Set(claimIds).size >= 2, 'cancelled claim must be replaced with a new request ID')
})

test('background recovery cannot replace another active runtime and close stops retries', async t => {
  let now = Date.now()
  const f = await fixture(t, { now: () => now })
  let unavailable = false
  let observeRequests = 0
  const calls = []
  const adapter = createCodexMcp({
    env: envFor(f.url), pollIntervalMs: 5, heartbeatIntervalMs: 5, spawnProcess: makeChild(calls),
    fetchImpl: async (url, init) => {
      if (unavailable) throw new Error('simulated router outage')
      if (url.endsWith('/v1/session/observe')) observeRequests++
      return fetch(url, init)
    }
  })
  t.after(() => adapter.close())
  const joined = await adapter.handle(toolRequest(1, 'sesswire_join'))
  assert.ok(!joined.result.isError, `Join at ${f.url} failed: ${joined.result.content[0].text}`)
  unavailable = true
  now += 31_000
  const replacement = f.router.observe({ product: 'codex', namespace: 'test-profile', nativeId: threadA, runtimeId: 'replacement-runtime' })
  const requestsBefore = observeRequests
  unavailable = false
  await waitFor(() => observeRequests > requestsBefore, 'old adapter did not attempt background recovery')
  assert.equal(f.store.getSessionByNative('codex', 'test-profile', threadA).runtimeId, replacement.runtimeId)
  assert.equal(f.store.getSessionByNative('codex', 'test-profile', threadA).bindingId, replacement.bindingId)
  await adapter.close()
  const afterClose = observeRequests
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(observeRequests, afterClose)
  assert.equal(f.store.getSessionByNative('codex', 'test-profile', threadA).online, true)
  assert.equal(calls.length, 0)
})

test('a queued native result is retained across a router outage and binding expiry', async t => {
  let now = Date.now()
  const f = await fixture(t, { now: () => now })
  const calls = []
  const resultBodies = []
  const blocked = deferred()
  let unavailable = false
  const adapter = createCodexMcp({
    env: envFor(f.url), pollIntervalMs: 5, heartbeatIntervalMs: 5, spawnProcess: makeChild(calls),
    fetchImpl: async (url, init) => {
      if (url.endsWith('/v1/adapter/result')) {
        resultBodies.push(JSON.parse(init.body))
        if (resultBodies.length === 1) { unavailable = true; blocked.resolve() }
      }
      if (unavailable) throw new Error('simulated router outage after native acceptance')
      return fetch(url, init)
    }
  })
  t.after(() => adapter.close())
  const joined = await adapter.handle(toolRequest(1, 'sesswire_join'))
  assert.ok(!joined.result.isError, `Join at ${f.url} failed: ${joined.result.content[0].text}`)
  const recipient = f.store.getSessionByNative('codex', 'test-profile', threadA)
  const sender = f.router.observe({ product: 'claude', namespace: 'cc-main', nativeId: 'result-sender', runtimeId: 'result-runtime' })
  f.router.join(sender.address)
  const message = f.router.send({ senderAddress: sender.address, target: recipient.shortcode, body: 'retain native acceptance' })
  await blocked.promise
  assert.equal(calls.length, 1)
  assert.equal(f.store.getDelivery(message.id, recipient.address).delivery.state, 'unknown')
  now += 31_000
  assert.equal(f.store.getSessionByNative('codex', 'test-profile', threadA).online, false)
  unavailable = false
  await waitFor(() => f.store.getDelivery(message.id, recipient.address).delivery.state === 'accepted', 'native result was not reported after outage')
  await waitFor(() => f.store.getSessionByNative('codex', 'test-profile', threadA).generation > recipient.generation, 'identity did not regain a live binding')
  assert.equal(calls.length, 1)
  assert.ok(resultBodies.length >= 2)
  for (const body of resultBodies) assert.deepEqual(body, resultBodies[0])
})

test('a lost start followed by lease expiry stays unknown without native replay', async t => {
  let now = Date.now()
  const f = await fixture(t, { now: () => now })
  const calls = []
  const lost = deferred()
  let unavailable = false
  let startLost = false
  const adapter = createCodexMcp({
    env: envFor(f.url), pollIntervalMs: 5, heartbeatIntervalMs: 5, spawnProcess: makeChild(calls),
    fetchImpl: async (url, init) => {
      if (unavailable) throw new Error('simulated router outage')
      const response = await fetch(url, init)
      if (url.endsWith('/v1/adapter/start') && !startLost && response.ok) {
        startLost = true
        unavailable = true
        await response.arrayBuffer()
        lost.resolve()
        throw new Error('simulated lost start response')
      }
      return response
    }
  })
  t.after(() => adapter.close())
  const joined = await adapter.handle(toolRequest(1, 'sesswire_join'))
  assert.ok(!joined.result.isError, `Join at ${f.url} failed: ${joined.result.content[0].text}`)
  const recipient = f.store.getSessionByNative('codex', 'test-profile', threadA)
  const sender = f.router.observe({ product: 'claude', namespace: 'cc-main', nativeId: 'started-sender', runtimeId: 'started-runtime' })
  f.router.join(sender.address)
  const message = f.router.send({ senderAddress: sender.address, target: recipient.shortcode, body: 'do not replay started handoff' })
  await lost.promise
  now += 31_000
  assert.equal(f.store.getSessionByNative('codex', 'test-profile', threadA).online, false)
  unavailable = false
  await waitFor(() => f.store.getSessionByNative('codex', 'test-profile', threadA).generation > recipient.generation, 'identity did not reconnect after lost start')
  await new Promise(resolve => setTimeout(resolve, 30))
  const delivery = f.store.getDelivery(message.id, recipient.address).delivery
  assert.equal(delivery.state, 'unknown')
  assert.equal(delivery.attemptCount, 1)
  assert.equal(calls.length, 0)
})


for (const stage of ['claim', 'start']) {
  test('a delayed ' + stage + ' across a lease change cannot authorize the old binding', async t => {
    let now = Date.now()
    const f = await fixture(t, { now: () => now })
    const calls = []
    const delayed = deferred()
    const release = deferred()
    let intercepted = false
    let oldStatus
    const adapter = createCodexMcp({
      env: envFor(f.url), pollIntervalMs: 10, heartbeatIntervalMs: 5000, spawnProcess: makeChild(calls),
      fetchImpl: async (url, init) => {
        if (intercepted || !url.endsWith('/v1/adapter/' + stage)) return fetch(url, init)
        intercepted = true
        // Delay the claim before it reaches the router, or delay a successful
        // start response after it is durably recorded.
        const response = stage === 'start' ? await fetch(url, init) : null
        delayed.resolve()
        await release.promise
        const result = response ?? await fetch(url, init)
        oldStatus = result.status
        return result
      }
    })
    t.after(() => { release.resolve(); return adapter.close() })
    const joined = await adapter.handle(toolRequest(1, 'sesswire_join'))
    assert.ok(!joined.result.isError, joined.result.content[0].text)
    const target = f.store.getSessionByNative('codex', 'test-profile', threadA)
    const sender = f.router.observe({ product: 'claude', namespace: 'test', nativeId: 'source', runtimeId: 'source-runtime' })
    f.router.join(sender.address)
    const send = body => f.router.send({ senderAddress: sender.address, target: target.shortcode, body })
    const first = send('before lease expired')
    await waitFor(() => intercepted, 'adapter did not contact router')
    await delayed.promise
    now += 31_000
    const fresh = await adapter.handle(toolRequest(2, 'sesswire_identity'))
    assert.ok(!fresh.result.isError, fresh.result.content[0].text)
    assert.ok(f.store.getSessionByAddress(target.address).generation > target.generation)
    release.resolve()
    const second = send('after lease expired')
    const delivery = message => f.store.getDelivery(message.id, target.address).delivery
    await waitFor(() => delivery(second).state === 'accepted', 'fresh work did not proceed after lease replacement')
    assert.equal(oldStatus, stage === 'claim' ? 409 : 200)
    assert.equal(delivery(first).state, stage === 'claim' ? 'accepted' : 'unknown')
    assert.equal(calls.length, stage === 'claim' ? 2 : 1)
    assert.equal(delivery(first).attemptCount, 1)
    assert.ok(calls.at(-1).args[4].includes(second.id))
  })
}

test('incomplete successful HTTP responses cannot authorize queue or discard the saved result', async t => {
  const f = await fixture(t)
  const calls = []
  const requests = { start: [], result: [] }
  let queuedBeforeAuthorization = false
  const adapter = createCodexMcp({
    env: envFor(f.url), pollIntervalMs: 10, heartbeatIntervalMs: 5000,
    spawnProcess: (...args) => {
      if (requests.start.length < 2) queuedBeforeAuthorization = true
      return makeChild(calls)(...args)
    },
    fetchImpl: async (url, init) => {
      const stage = url.split('/').at(-1)
      const entries = requests[stage]
      if (entries) {
        entries.push(JSON.parse(init.body))
        if (entries.length === 1) return Response.json({})
      }
      return fetch(url, init)
    }
  })
  t.after(() => adapter.close())
  const joined = await adapter.handle(toolRequest(1, 'sesswire_join'))
  assert.ok(!joined.result.isError, joined.result.content[0].text)
  const target = f.store.getSessionByNative('codex', 'test-profile', threadA)
  const sender = f.router.observe({ product: 'claude', namespace: 'test', nativeId: 'source', runtimeId: 'source-runtime' })
  f.router.join(sender.address)
  const message = f.router.send({ senderAddress: sender.address, target: target.shortcode, body: 'explicit acknowledgements' })
  await waitFor(() => calls.length > 0, 'no authorized queue attempt')
  assert.equal(queuedBeforeAuthorization, false)
  await waitFor(() => f.store.getDelivery(message.id, target.address).delivery.state === 'accepted', 'unconfirmed result was discarded')
  assert.deepEqual(requests.start[0], requests.start[1])
  assert.deepEqual(requests.result[0], requests.result[1])
  assert.equal(calls.length, 1)
})

const statusUri = 'ui://sesswire/codex-statusline'
const overviewUri = 'ui://sesswire/codex-overview'
function statusRead(id = threadA, usage = { context: {} }) {
  return { jsonrpc: '2.0', id: 10, method: 'resources/read', params: { uri: statusUri, _meta: {
    'com.openai/codex-statusline-state': { thread: { id, usage } }
  } } }
}

async function displayFixture(t, options = {}, autoJoin = true) {
  const f = await fixture(t)
  const home = mkdtempSync(join(tmpdir(), 'sesswire-codex-display-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  mkdirSync(join(home, 'Sesswire'))
  writeFileSync(join(home, 'Sesswire', 'integrations.json'), JSON.stringify({ version: 1, products: { codex: { autoJoin } } }))
  const current = (id = threadA) => f.store.getSessionByNative('codex', 'test-profile', id)
  const requests = []
  const calls = []
  function open(overrides = {}) {
    const adapter = createCodexMcp({
      env: { ...envFor(f.url), LOCALAPPDATA: home }, isDaemon: async () => true,
      pollIntervalMs: 10, spawnProcess: makeChild(calls), ...options, ...overrides,
      fetchImpl(url, init) {
        requests.push({ path: new URL(url).pathname, ...JSON.parse(init.body) })
        return (overrides.fetchImpl ?? options.fetchImpl ?? fetch)(url, init)
      }
    })
    t.after(() => adapter.close())
    return adapter
  }
  const sender = f.router.observe({ product: 'claude', namespace: 'test', nativeId: 'sender', runtimeId: 'sender-runtime' })
  f.router.join(sender.address)
  const send = (body, recipient = current()) => {
    const message = f.router.send({ senderAddress: sender.address, target: recipient.shortcode, body })
    return () => f.store.getDelivery(message.id, recipient.address).delivery
  }
  return { ...f, home, adapter: open(), open, current, send, calls, requests }
}

const readStatus = async (adapter, ...args) => {
  const result = (await adapter.handle(statusRead(...args))).result
  assert.equal(result.contents[0].uri, statusUri)
  return JSON.parse(result.contents[0].text)
}
const tick = () => new Promise(resolve => setImmediate(resolve))

test('Codex only accepts display IDs from the advertised resource and never blocks the read on I/O', async t => {
  const probe = deferred()
  const router = deferred()
  const { adapter, requests, current } = await displayFixture(t, {
    isDaemon: () => probe.promise,
    async fetchImpl(url, init) { await router.promise; return fetch(url, init) }
  })
  const rpc = async method => (await adapter.handle({ jsonrpc: '2.0', id: 5, method })).result
  assert.ok((await rpc('initialize')).capabilities.resources)
  const tool = (await rpc('tools/list')).tools.find(x => x.name === 'sesswire_statusline')
  assert.deepEqual(tool._meta['openai/ui'].entrypoints, [{ type: 'statusline', resourceUri: statusUri }])
  assert.equal((await rpc('resources/list')).resources[0].uri, statusUri)
  assert.deepEqual((await rpc('resources/templates/list')).resourceTemplates, [])
  const wrong = statusRead()
  wrong.params.uri = 'ui://elsewhere'
  assert.ok((await adapter.handle(wrong)).error)
  for (const invalid of [null, '', 'bad', [threadB]]) assert.ok(await readStatus(adapter, invalid))
  await tick()
  assert.equal(requests.length, 0)
  try {
    assert.ok(await readStatus(adapter))
    assert.equal(requests.length, 0)
    probe.resolve(true)
    await waitFor(() => requests.length, 'no background observation')
    assert.ok(await readStatus(adapter))
    assert.equal(requests.length, 1)
  } finally { probe.resolve(true); router.resolve() }
  await waitFor(() => current()?.joined, 'did not automatically join')
  assert.deepEqual(requests.filter(x => x.path.endsWith('/join')).map(x => x.automatic), [true])
})

test('Codex advertises server UI support without claiming client MIME capabilities', async t => {
  const { adapter } = await displayFixture(t)
  const ui = 'io.modelcontextprotocol/ui'
  const capabilities = { extensions: { [ui]: { mimeTypes: ['text/html;profile=mcp-app'] } } }
  const init = await adapter.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { capabilities } })
  assert.deepEqual(init.result.capabilities.extensions[ui], {})
})

test('Codex keeps overview resource discovery and readable text even without a client MIME declaration', async t => {
  const { adapter } = await displayFixture(t)
  await adapter.handle({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { capabilities: {} } })
  const list = (await adapter.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools
  const tool = list.find(value => value.name === 'sesswire_overview')
  assert.ok(tool, 'missing desktop overview tool')
  assert.deepEqual(tool._meta.ui, { resourceUri: overviewUri })
  assert.deepEqual(tool.inputSchema.required, [])
  assert.equal(tool.inputSchema.additionalProperties, false)

  const resources = (await adapter.handle({ jsonrpc: '2.0', id: 2, method: 'resources/list' })).result.resources
  assert.deepEqual(resources.find(value => value.uri === overviewUri), {
    uri: overviewUri, name: 'Sesswire overview', mimeType: 'text/html;profile=mcp-app'
  })
  const resource = (await adapter.handle({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: overviewUri } })).result
  assert.equal(resource.contents[0].mimeType, 'text/html;profile=mcp-app')
  assert.match(resource.contents[0].text, /ui\/notifications\/tool-result/)
  assert.doesNotMatch(resource.contents[0].text, /router\.token|SESSWIRE_TOKEN|127\.0\.0\.1/)

  await adapter.handle(toolRequest(4, 'sesswire_identity'))
  const response = (await adapter.handle(toolRequest(5, 'sesswire_overview'))).result
  assert.equal(response.isError, undefined)
  assert.equal(typeof response.structuredContent.shortcode, 'string')
  assert.equal(response.structuredContent.nickname, null)
  assert.equal(response.structuredContent.joined, false)
  assert.equal(response.structuredContent.left, false)
  assert.equal(response.structuredContent.online, true)
  assert.equal(response.structuredContent.connectionState, 'not-joined')
  assert.match(response.content[0].text, /Sesswire.*未加入|Sesswire.*not joined/i)
})

test('a cold overview does not reconnect a joined thread or claim its pending mail', async t => {
  const { adapter, current, open, requests, send, calls } = await displayFixture(t)
  await adapter.handle(toolRequest(1, 'sesswire_join'))
  await adapter.close()
  const delivery = send('keep pending')
  const next = open()
  const before = requests.length
  const result = (await next.handle(toolRequest(2, 'sesswire_overview'))).result
  await tick()
  assert.deepEqual(requests.slice(before).map(r => r.path), [])
  assert.equal(current().online, false)
  assert.equal(delivery().state, 'pending')
  assert.equal(delivery().attemptCount, 0)
  assert.equal(calls.length, 0)
  assert.deepEqual(result.structuredContent, {
    nickname: null, shortcode: null, joined: null, left: null, online: null, connectionState: 'unknown'
  })
  assert.match(result.content[0].text, /状态未知/)
})

test('Codex resume hook restores just the returning member and hands off each pending message once', async t => {
  const { adapter, current, open, requests, send, calls } = await displayFixture(t, {}, false)
  for (const id of [threadA, threadB]) await adapter.handle(toolRequest(1, 'sesswire_join', {}, id))
  const original = current()
  await adapter.close()
  const deliveries = Array.from({ length: 5 }, (_, i) => send('mail-' + i))
  const other = send('wrong recipient', current(threadB))
  const next = open()
  const before = requests.length
  const list = (await next.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).result.tools
  assert.equal(list.find(tool => tool.name === 'sesswire_resume')?.inputSchema.additionalProperties, false)
  assert.equal(requests.length, before)
  const resume = id => next.handle(toolRequest(id, 'sesswire_resume', {}, threadA, 'params'))
  for (const { result } of await Promise.all([resume(3), resume(4)])) {
    assert.deepEqual(result, { content: [{ type: 'text', text: '{}' }] })
  }
  await waitFor(() => deliveries.every(read => read().state === 'accepted'), 'pending mail did not resume')
  await resume(5)
  assert.equal(current().shortcode, original.shortcode)
  assert.equal(current().address, original.address)
  assert.equal(current().generation, original.generation + 1)
  assert.equal(current().online, true)
  assert.equal(current(threadB).online, false)
  assert.equal(other().attemptCount, 0)
  assert.deepEqual(deliveries.map(read => read().attemptCount), [1, 1, 1, 1, 1])
  assert.equal(calls.length, 5)
  assert.ok(calls.every(call => call.args[2] === threadA && !call.args.at(-1).includes('wrong recipient')))
  const operations = requests.slice(before).filter(r => /\/(resume|observe|join)$/.test(r.path))
  assert.deepEqual(operations.map(r => r.path), ['/v1/session/resume'])
  await next.close()
  assert.equal(current().online, false)
})

test('Codex resume skips absent, nonmember and left threads even with CLI auto-join enabled', async t => {
  const { adapter, current, open, requests } = await displayFixture(t)
  const resume = async host => {
    const result = (await host.handle(toolRequest(1, 'sesswire_resume'))).result
    assert.deepEqual(result, { content: [{ type: 'text', text: '{}' }] })
  }
  await resume(adapter)
  assert.equal(current(), null)
  await adapter.handle(toolRequest(2, 'sesswire_identity'))
  await adapter.close()
  const inactive = current()
  const next = open()
  await resume(next)
  assert.deepEqual(current(), inactive)
  await next.handle(toolRequest(3, 'sesswire_join'))
  await next.handle(toolRequest(4, 'sesswire_leave'))
  await next.close()
  const left = current()
  assert.equal(left.left, true)
  await resume(open())
  assert.deepEqual(current(), left)
  assert.equal(requests.filter(r => r.path.endsWith('/join')).length, 1)
})

test('Codex resume requires trusted thread metadata and empty arguments, and remembers children', async t => {
  const { adapter, requests } = await displayFixture(t)
  const conflict = toolRequest(1, 'sesswire_resume')
  conflict.params._meta = { threadId: threadB }
  for (const request of [conflict, toolRequest(2, 'sesswire_resume', {}, 'invalid'),
    ...[null, [], { threadId: threadB }, { source: 'resume' }].map(args => toolRequest(3, 'sesswire_resume', args))]) {
    assert.equal((await adapter.handle(request)).result.isError, true)
  }
  const child = toolRequest(4, 'sesswire_resume', {}, threadA, 'params')
  child.params._meta['x-codex-turn-metadata'] = { thread_source: 'subagent' }
  for (const request of [child, toolRequest(5, 'sesswire_resume')]) {
    assert.deepEqual((await adapter.handle(request)).result.content, [{ type: 'text', text: '{}' }])
  }
  assert.equal(requests.length, 0)
})

test('Codex resume rejects a mismatched binding and never surfaces arbitrary router text', async t => {
  const { open, requests } = await displayFixture(t)
  for (const response of [
    Response.json({ error: 'private detail' }, { status: 400 }),
    Response.json({ session: { joined: true, online: true, nativeId: threadB, shortcode: 'private detail' } })
  ]) {
    const host = open({ fetchImpl: async () => response })
    const { result } = await host.handle(toolRequest(1, 'sesswire_resume'))
    assert.equal(result.isError, true)
    assert.doesNotMatch(JSON.stringify(result), /private detail/)
    await host.close()
  }
  assert.deepEqual(requests.map(r => r.path), ['/v1/session/resume', '/v1/session/resume'])
})

function childOverview() {
  const child = toolRequest(3, 'sesswire_overview')
  child._meta['x-codex-turn-metadata'] = { thread_source: 'subagent' }
  return child
}

test('Codex resume releases a late child before opening its watch', async t => {
  const gate = deferred()
  const { adapter, open, current, send, requests } = await displayFixture(t)
  await adapter.handle(toolRequest(1, 'sesswire_join'))
  await adapter.close()
  const delivery = send('stay pending')
  const next = open({ async fetchImpl(url, init) {
    const result = await fetch(url, init)
    if (url.endsWith('/resume')) await gate.promise
    return result
  } })
  const hook = next.handle(toolRequest(2, 'sesswire_resume'))
  try {
    await waitFor(() => current().online, 'resume not started')
    await next.handle(childOverview())
  } finally { gate.resolve() }
  await hook
  assert.equal(delivery().attemptCount, 0)
  assert.equal(current().online, false)
  const after = requests.slice(requests.findIndex(r => r.path.endsWith('/resume')))
  assert.deepEqual(after.map(r => r.path), ['/v1/session/resume', '/v1/session/offline'])
})

test('Codex resume stops retrying if child metadata arrives during backoff', async t => {
  const { adapter, open, current, requests } = await displayFixture(t)
  await adapter.handle(toolRequest(1, 'sesswire_join'))
  await adapter.close()
  const before = requests.length
  const next = open({ retryDelay: () => 50,
    fetchImpl: () => Response.json({ error: 'active-runtime-binding' }, { status: 409 }) })
  await next.handle(toolRequest(2, 'sesswire_resume'))
  const state = async () => (await next.handle(childOverview())).result.structuredContent.connectionState
  assert.equal(await state(), 'conflict')
  await waitFor(async () => await state() === 'unknown', 'resume retry still active')
  assert.deepEqual(requests.slice(before).map(r => r.path), ['/v1/session/resume'])
  assert.equal(current().online, false)
})

test('Codex resume leaves a prepared claim recoverable if a child is identified before start', async t => {
  const { adapter, open, current, requests, send, calls } = await displayFixture(t)
  await adapter.handle(toolRequest(1, 'sesswire_join'))
  await adapter.close()
  const delivery = send('recover on the root thread')
  const before = requests.length
  const next = open({ async fetchImpl(url, init) {
    const response = await fetch(url, init)
    if (url.endsWith('/claim')) await next.handle(childOverview())
    return response
  } })
  await next.handle(toolRequest(2, 'sesswire_resume'))
  await waitFor(() => !current().online, 'child did not release the binding')
  await next.close()
  assert.equal(delivery().attemptCount, 1)
  assert.equal(requests.slice(before).some(r => r.path.endsWith('/start')), false)
  assert.equal(calls.length, 0)
  await open().handle(toolRequest(4, 'sesswire_resume'))
  await waitFor(() => delivery().state === 'accepted', 'prepared message lost')
  assert.equal(calls.length, 1)
})

test('Codex resume cannot silently upgrade an unsupported route to observe, or block manual joining', async t => {
  const { adapter, requests, current } = await displayFixture(t, {
    retryDelay: () => 10,
    fetchImpl: (url, init) => url.endsWith('/resume') ? Response.json({ error: 'not-found' }, { status: 404 }) : fetch(url, init)
  })
  const response = await adapter.handle(toolRequest(1, 'sesswire_resume'))
  assert.equal(response.result.isError, true)
  assert.match(response.result.content[0].text, /router-upgrade-required/)
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.deepEqual(requests.map(r => r.path), ['/v1/session/resume'])
  assert.equal(current(), null)
  await adapter.handle(toolRequest(2, 'sesswire_join'))
  assert.equal(current().joined, true)
})

test('a manual identity check can recover immediately during Codex resume backoff', async t => {
  const { adapter, open, current, requests, send, calls } = await displayFixture(t)
  await adapter.handle(toolRequest(1, 'sesswire_join'))
  await adapter.close()
  const original = current()
  const delivery = send('recover without waiting')
  const before = requests.length
  const next = open({
    retryDelay: () => 60_000,
    fetchImpl: (url, init) => url.endsWith('/resume') ? Response.json({}, { status: 503 }) : fetch(url, init)
  })
  assert.equal((await next.handle(toolRequest(2, 'sesswire_resume'))).result.isError, true)
  const overview = await next.handle(toolRequest(3, 'sesswire_overview'))
  assert.equal(overview.result.structuredContent.connectionState, 'offline')
  assert.equal(delivery().attemptCount, 0)
  const { result } = await next.handle(toolRequest(4, 'sesswire_identity'))
  assert.equal(result.isError, undefined, result.content[0].text)
  assert.equal(JSON.parse(result.content[0].text).shortcode, original.shortcode)
  await waitFor(() => delivery().state === 'accepted', 'manual recovery did not deliver')
  assert.equal(delivery().attemptCount, 1)
  assert.equal(calls.length, 1)
  assert.deepEqual(requests.slice(before, before + 2).map(r => r.path), ['/v1/session/resume', '/v1/session/observe'])
})

test('a manual tool supersedes only the Codex resume retry and cannot take a live binding', async t => {
  const { adapter, open, current, requests } = await displayFixture(t)
  await adapter.handle(toolRequest(1, 'sesswire_join'))
  const original = current()
  const next = open({ retryDelay: () => 60_000 })
  const before = requests.length
  for (const name of ['sesswire_resume', 'sesswire_identity', 'sesswire_identity']) {
    const { result } = await next.handle(toolRequest(2, name))
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /active-runtime-binding/)
  }
  assert.deepEqual(current(), original)
  assert.deepEqual(requests.slice(before).filter(r => r.runtimeId !== original.runtimeId).map(r => r.path),
    ['/v1/session/resume', '/v1/session/observe'])
})

test('Codex resume retries only conditional membership checks after a conflict, including after a leave', async t => {
  const { adapter, open, current, requests } = await displayFixture(t, { retryDelay: () => 50 })
  await adapter.handle(toolRequest(1, 'sesswire_join'))
  const before = current()
  const next = open()
  await next.handle(toolRequest(2, 'sesswire_resume'))
  assert.equal(current().bindingId, before.bindingId)
  const runtime = requests.find(r => r.path === '/v1/session/resume')?.runtimeId
  assert.ok(runtime && runtime !== before.runtimeId)
  await adapter.handle(toolRequest(3, 'sesswire_leave'))
  await adapter.close()
  await waitFor(() => requests.filter(r => r.runtimeId === runtime).length >= 2, 'no conditional retry')
  await next.close()
  assert.ok(requests.filter(r => r.runtimeId === runtime).every(r => r.path === '/v1/session/resume'))
  assert.equal(current().generation, before.generation)
  assert.equal(current().left, true)
  assert.equal(current().online, false)
})

test('Codex resume checks membership again after losing its lease and never recreates the binding after leave', async t => {
  const { adapter, open, store, router, current, requests } = await displayFixture(t)
  await adapter.handle(toolRequest(1, 'sesswire_join'))
  await adapter.close()
  const before = requests.length
  const next = open({ heartbeatIntervalMs: 20 })
  await next.handle(toolRequest(2, 'sesswire_resume'))
  const session = current()
  assert.ok(session.joined && session.online)
  assert.ok(store.setOffline(session.address, session.bindingId, session.generation))
  router.leave(session.address)
  const left = current()
  await waitFor(() => requests.slice(before).filter(r => r.path.endsWith('/resume')).length >= 2, 'missing lease recovery')
  await next.close()
  assert.deepEqual(current(), left)
  assert.equal(requests.slice(before).some(r => r.path.endsWith('/observe') || r.path.endsWith('/join')), false)
})

test('Codex resume skips a retired display and a paused tool-only binding', async t => {
  const { adapter, current, requests, send, open } = await displayFixture(t)
  await readStatus(adapter)
  await waitFor(() => current()?.joined, 'no displayed member')
  await readStatus(adapter, threadB)
  await waitFor(() => !current().online, 'display not released')
  await adapter.handle(toolRequest(1, 'sesswire_resume'))
  assert.equal(current().online, false)
  assert.equal(requests.some(r => r.path.endsWith('/resume')), false)
  const next = open({ spawnProcess: queueWithStderr(noRollout(threadA)) })
  await next.handle(toolRequest(2, 'sesswire_resume'))
  const first = send('first')
  await waitFor(() => first().state === 'failed', 'no queue rejection')
  const pending = send('keep pending')
  await next.handle(toolRequest(3, 'sesswire_resume'))
  await new Promise(resolve => setTimeout(resolve, 70))
  assert.equal(pending().attemptCount, 0)
  assert.equal(requests.filter(r => r.path.endsWith('/resume')).length, 1)
})

test('a simultaneous explicit join is not swallowed by a pending Codex resume on a new thread', async t => {
  const gate = deferred()
  const { adapter, current, requests } = await displayFixture(t, { async fetchImpl(url, init) {
    if (url.endsWith('/resume')) await gate.promise
    return fetch(url, init)
  } })
  const hook = adapter.handle(toolRequest(1, 'sesswire_resume'))
  await tick()
  const join = adapter.handle(toolRequest(2, 'sesswire_join'))
  gate.resolve()
  for (const { result } of await Promise.all([hook, join])) assert.ok(!result.isError, result.content[0].text)
  assert.equal(current().joined, true)
  assert.equal(requests.filter(r => r.path.endsWith('/join')).length, 1)
})

test('overview never forwards arbitrary error text from an unobserved router', async t => {
  const { adapter, requests } = await displayFixture(t, {
    fetchImpl: async () => Response.json({ error: 'private router details' }, { status: 400 })
  })
  const result = (await adapter.handle(toolRequest(1, 'sesswire_overview'))).result
  assert.doesNotMatch(JSON.stringify(result), /private router details/)
  assert.equal(requests.length, 0)
})

test('overview reads only its own cached thread and remembers subagent metadata without binding', async t => {
  const { adapter, requests, current } = await displayFixture(t)
  await adapter.handle(toolRequest(1, 'sesswire_identity'))
  const before = requests.length
  const req = toolRequest(2, 'sesswire_overview', {}, threadB, 'params')
  req.params._meta['x-codex-turn-metadata'] = { thread_source: 'subagent' }
  const child = (await adapter.handle(req)).result
  assert.equal(child.structuredContent.shortcode, null)
  assert.equal(current(threadB), null)
  const own = (await adapter.handle(toolRequest(3, 'sesswire_overview'))).result
  assert.equal(own.structuredContent.shortcode, current().shortcode)
  assert.equal(requests.length, before)
  await readStatus(adapter, threadB)
  await waitFor(() => requests.some(r => r.nativeId === threadB && r.path.endsWith('/watch')), 'no child observation')
  assert.equal(current(threadB).joined, false)
})

const hostResult = {
  protocolVersion: '2026-01-26', hostInfo: { name: 'Test host', version: '1.0' },
  hostCapabilities: {}, hostContext: {}
}

function startOverviewCard() {
  const script = codexOverviewHtml.match(/<script>([\s\S]*)<\/script>/)?.[1]
  assert.ok(script, 'overview script is missing')
  const posted = []
  const handlers = new Map()
  const elements = { identity: { textContent: '等待会话信息' }, state: { textContent: '连接状态未知' } }
  const parent = { postMessage: (message, targetOrigin) => posted.push({ message, targetOrigin }) }
  const window = {
    parent,
    addEventListener: (name, handler) => handlers.set(name, handler)
  }
  runInNewContext(script, { window, document: { getElementById: id => elements[id] } })

  assert.equal(posted[0].message.method, 'ui/initialize')
  assert.equal(posted[0].message.params.appInfo.version, pkg.version)
  assert.equal(posted[0].message.params.protocolVersion, '2026-01-26')
  assert.equal(elements.identity.textContent, '等待会话信息')

  const send = data => handlers.get('message')({ source: parent, data: { jsonrpc: '2.0', ...data } })
  const reply = response => send({ id: posted[0].message.id, ...response })
  return { posted, send, reply, elements }
}

function overviewCard() {
  const { posted, reply, send, elements } = startOverviewCard()
  reply({ result: hostResult })
  assert.equal(posted[1].message.method, 'ui/notifications/initialized')
  send({ method: 'ui/notifications/tool-input', params: { arguments: {} } })

  return params => {
    send({ method: 'ui/notifications/tool-result', params })
    return elements
  }
}

test('overview never acknowledges an error or incomplete host initialization', () => {
  for (const response of [
    {}, { error: { code: -32603, message: 'private host details' } },
    { result: null }, { result: { protocolVersion: hostResult.protocolVersion } },
    { result: { ...hostResult, protocolVersion: undefined } }, { result: { ...hostResult, protocolVersion: 'unsupported' } },
    { result: { ...hostResult, hostInfo: { name: 'Missing version' } } },
    { result: { ...hostResult, hostCapabilities: [] } }, { result: { ...hostResult, hostContext: null } }
  ]) {
    const { posted, reply, elements } = startOverviewCard()
    reply(response)
    assert.equal(posted.length, 1)
    assert.equal(elements.state.textContent, '请查看工具文字结果')
    assert.doesNotMatch(elements.identity.textContent, /private host details/)
  }
})

test('overview ignores early results and acknowledges only one matching host response', () => {
  const { posted, reply, send, elements } = startOverviewCard()
  send({ id: 'wrong', result: hostResult })
  send({ method: 'ui/notifications/tool-result', params: { content: [{ type: 'text', text: 'early' }] } })
  assert.equal(elements.identity.textContent, '等待会话信息')
  assert.equal(posted.length, 1)
  reply({ result: hostResult })
  reply({ result: hostResult })
  assert.equal(posted.length, 2)
})

test('Codex desktop overview completes MCP Apps initialization before rendering tool results', () => {
  const elements = overviewCard()({
    content: [{ type: 'text', text: 'Sesswire 调试 <script> @ABCDE · 在线' }],
    structuredContent: { nickname: '调试 <script>', shortcode: '@ABCDE', connectionState: 'online' }
  })
  assert.equal(elements.identity.textContent, '调试 <script> @ABCDE')
  assert.equal(elements.state.textContent, '在线')
})

test('overview renders a content-only result as literal text without claiming a second state', () => {
  const text = 'Sesswire <b>示例</b> @ABCDE · 已断开'
  const elements = overviewCard()({ content: [{ type: 'text', text }] })
  assert.equal(elements.identity.textContent, text)
  assert.equal(elements.state.textContent, '')
})

test('overview does not display raw tool errors or cancellation details', () => {
  const failed = overviewCard()({ isError: true, content: [{ type: 'text', text: 'private details' }] })
  assert.equal(failed.state.textContent, '请查看工具文字结果')
  assert.doesNotMatch(failed.identity.textContent, /private details/)
  const { reply, send, elements } = startOverviewCard()
  reply({ result: hostResult })
  send({ method: 'ui/notifications/tool-cancelled', params: { reason: 'private details' } })
  assert.equal(elements.state.textContent, '已取消')
  assert.doesNotMatch(elements.identity.textContent, /private details/)
})

for (const [status, error, state, label] of [
  [409, 'active-runtime-binding', 'conflict', '其他窗口占用'],
  [400, 'private router details', 'offline', '已断开']
]) {
  test('overview exposes only a safe connection label after a router ' + status, async t => {
    const { adapter, requests } = await displayFixture(t, {
      retryDelay: () => 60000,
      fetchImpl: async () => Response.json({ error }, { status })
    })
    await adapter.handle(toolRequest(1, 'sesswire_identity'))
    const result = (await adapter.handle(toolRequest(2, 'sesswire_overview'))).result
    assert.doesNotMatch(JSON.stringify(result), /private router details/)
    assert.equal(result.structuredContent?.connectionState, state)
    assert.equal(result.structuredContent.online, false)
    assert.equal(result.structuredContent.joined, null)
    assert.equal(result.content[0].text, 'Sesswire 当前会话 · ' + label)
    assert.equal(overviewCard()(result).state.textContent, label)
    assert.equal(requests.length, 1)
  })
}

test('Codex desktop overview reports joined identity without exposing unrelated fields', async t => {
  const { adapter } = await displayFixture(t)
  const join = (await adapter.handle(toolRequest(1, 'sesswire_join'))).result
  assert.equal(join.isError, undefined, join.content?.[0]?.text)
  const overview = (await adapter.handle(toolRequest(2, 'sesswire_overview'))).result
  assert.equal(overview.isError, undefined, overview.content?.[0]?.text)
  assert.equal(overview.structuredContent.joined, true)
  assert.equal(typeof overview.structuredContent.shortcode, 'string')
  assert.equal(overview.structuredContent.connectionState, 'online')
  assert.deepEqual(Object.keys(overview.structuredContent).sort(),
    ['connectionState', 'joined', 'left', 'nickname', 'online', 'shortcode'])
  assert.doesNotMatch(JSON.stringify(overview), /token|router|nativeId|runtimeId|path/i)
})

test('a resumed thread with usage answers before slow configuration and credential reads', async t => {
  const { home, url, open, current } = await displayFixture(t)
  const root = join(home, 'Sesswire')
  writeFileSync(join(root, 'router.token'), token)
  const adapter = open({ env: { LOCALAPPDATA: home, SESSWIRE_URL: url, SESSWIRE_NAMESPACE: 'test-profile' } })
  const files = [join(root, 'integrations.json'), join(root, 'router.token')]
  const events = []
  const read = fs.readFileSync
  const slow = t.mock.method(fs, 'readFileSync', (path, ...args) => {
    if (files.includes(path)) {
      events.push(path)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600)
    }
    return read(path, ...args)
  })
  syncBuiltinESMExports()
  try {
    const start = performance.now()
    const first = await readStatus(adapter, threadA, { total: { total_input_tokens: 42 } })
    const elapsed = performance.now() - start
    events.push('response')
    t.diagnostic('First read with usage took ' + elapsed.toFixed(1) + ' ms')
    assert.match(JSON.stringify(first), /连接中/)
    assert.ok(elapsed < 1000, 'first read exceeded the one-second deadline')
    await waitFor(() => current()?.joined, 'background join missing')
    assert.deepEqual(events, ['response', ...files])
  } finally {
    slow.mock.restore()
    syncBuiltinESMExports()
  }
})

test('status resources keep the native line and never reuse a nickname when the display switches', async t => {
  const { adapter, current } = await displayFixture(t)
  const show = async id => {
    const request = statusRead(id)
    const state = request.params._meta['com.openai/codex-statusline-state']
    state.thread.model = { display_name: 'gpt-5.4' }
    state.config = { statusline_items: ['model'] }
    const response = await adapter.handle(request)
    const tree = JSON.parse(response.result.contents[0].text)
    assert.equal(tree.type, 'col')
    assert.match(JSON.stringify(tree.children[0]), /gpt-5.4/)
    return tree.children[1].children[0]
  }
  await show(threadA)
  await waitFor(() => current()?.joined, 'initial binding missing')
  const code = current().shortcode
  await adapter.handle(toolRequest(1, 'sesswire_rename', { nickname: '始皇' }))
  await waitFor(async () => (await show(threadA)) === '● SW 始皇 ' + code, 'nickname did not refresh')
  assert.equal(await show(threadB), '◌ SW 连接中')
  await waitFor(async () => (await show(threadB)) === '– SW 未加入', 'second thread inherited first address')
  await show(threadA)
  await waitFor(async () => (await show(threadA)) === '● SW 始皇 ' + code, 'address lost on resume')
  await adapter.handle(toolRequest(2, 'sesswire_leave'))
  assert.equal(await show(threadA), '– SW 始皇 ' + code + ' 已退出')
})

test('a provider forced over unsupported items warns instead of initiating auto-join', async t => {
  const { adapter, requests } = await displayFixture(t)
  const request = statusRead()
  request.params._meta['com.openai/codex-statusline-state'].config = { statusline_items: ['task-progress'] }
  const response = await adapter.handle(request)
  assert.match(response.result.contents[0].text, /task-progress/)
  await tick()
  assert.equal(requests.length, 0)
})

test('switching to unsupported status items releases the old display without claiming or binding the new ID', async t => {
  const { adapter, current, requests, send, calls } = await displayFixture(t)
  await readStatus(adapter)
  await waitFor(() => current()?.joined, 'initial binding missing')
  const request = statusRead(threadB)
  request.params._meta['com.openai/codex-statusline-state'].config = { statusline_items: ['task-progress'] }
  const response = await adapter.handle(request)
  assert.match(response.result.contents[0].text, /task-progress/)
  const delivery = send('after display switch')
  await waitFor(() => !current().online || delivery().attemptCount, 'old display was not released')
  assert.equal(delivery().attemptCount, 0)
  assert.equal(delivery().state, 'pending')
  assert.equal(current().joined, true)
  assert.equal(current().online, false)
  assert.equal(requests.some(x => x.nativeId === threadB), false)
  assert.equal(calls.length, 0)
  await readStatus(adapter)
  await waitFor(() => delivery().state === 'accepted', 'returning to the original display did not resume delivery')
  assert.equal(calls.length, 1)
})

test('Codex tools never borrow display identity or auto-join background and exec threads', async t => {
  const { adapter, current, requests } = await displayFixture(t)
  for (const [id, source] of [[threadA, { thread_source: 'subagent' }], [threadB, { turn_trigger: 'exec' }]]) {
    const req = toolRequest(1, 'sesswire_identity', {}, id, 'params')
    req.params._meta['x-codex-turn-metadata'] = source
    assert.equal(JSON.parse((await adapter.handle(req)).result.content[0].text).joined, false)
  }
  await readStatus(adapter)
  await waitFor(() => requests.filter(x => x.path.endsWith('/observe')).length >= 3, 'known child not observed')
  assert.equal(requests.filter(x => x.path.endsWith('/join')).length, 0)
  await adapter.handle(toolRequest(2, 'sesswire_join', {}, threadB))
  assert.equal(current(threadB).joined, true)
  assert.equal(current().joined, false)
  await adapter.handle(toolRequest(3, 'sesswire_join'))
  assert.equal(current().joined, true)
})

for (const retry of [false, true]) {
  test('a subagent identified during ' + (retry ? 'a conflict retry' : 'initial observation') + ' requires explicit join', async t => {
    const resume = deferred()
    let attempts = 0
    let held = false
    const { adapter, current, requests } = await displayFixture(t, {
      retryDelay: () => 10,
      async fetchImpl(url, init) {
        if (url.endsWith('/observe')) {
          attempts++
          if (retry && attempts === 1) return Response.json({ error: 'active-runtime-binding' }, { status: 409 })
          held = true
          await resume.promise
        }
        return fetch(url, init)
      }
    })
    let tool
    try {
      await readStatus(adapter)
      await waitFor(() => held, 'observation did not start')
      const req = toolRequest(1, 'sesswire_identity', {}, threadA, 'params')
      req.params._meta['x-codex-turn-metadata'] = { thread_source: 'subagent' }
      tool = adapter.handle(req)
      await tick()
    } finally { resume.resolve() }
    await tool
    await waitFor(() => current()?.online, 'not observed')
    assert.equal(requests.some(x => x.path.endsWith('/join')), false)
    assert.equal(current().joined, false)
    await adapter.handle(toolRequest(2, 'sesswire_join'))
    assert.equal(current().joined, true)
    assert.deepEqual(requests.filter(x => x.path.endsWith('/join')).map(x => x.automatic), [undefined])
  })
}

test('a stale heartbeat hides the online marker throughout a pending re-observation', async t => {
  const resume = deferred()
  let stale = false
  let held = false
  let completed = 0
  const { adapter, current } = await displayFixture(t, {
    onObserved: () => completed++,
    async fetchImpl(url, init) {
      if (stale && url.endsWith('/heartbeat')) return Response.json({ error: 'stale-runtime-binding' }, { status: 409 })
      if (stale && url.endsWith('/observe')) { held = true; await resume.promise }
      return fetch(url, init)
    }
  })
  const line = async () => (await readStatus(adapter)).children.at(-1).children[0]
  await readStatus(adapter)
  await waitFor(() => completed === 1, 'initial observation failed')
  const code = current().shortcode
  assert.equal(await line(), '● SW ' + code)
  try {
    stale = true
    await waitFor(() => held, 'heartbeat did not trigger re-observation')
    assert.equal(await line(), '○ SW ' + code + ' 已断开')
  } finally { stale = false; resume.resolve() }
  await waitFor(() => completed === 2, 're-observation did not finish')
  assert.equal(await line(), '● SW ' + code)
})

test('a pending router retry keeps the previous binding offline until observation succeeds', async t => {
  const resume = deferred()
  let attempts = 0
  let completed = 0
  const { adapter, current } = await displayFixture(t, {
    retryDelay: () => 10, onObserved: () => completed++,
    async fetchImpl(url, init) {
      if (url.endsWith('/observe')) {
        attempts++
        if (attempts === 2) throw new Error('offline')
        if (attempts === 3) await resume.promise
      }
      return fetch(url, init)
    }
  })
  try {
    await readStatus(adapter)
    await waitFor(() => completed === 1, 'initial observation failed')
    await adapter.handle(toolRequest(1, 'sesswire_identity'))
    await waitFor(() => attempts === 3, 'retry did not start')
    assert.match(JSON.stringify(await readStatus(adapter)), /已断开/)
    const result = (await adapter.handle(toolRequest(2, 'sesswire_overview'))).result
    assert.equal(result.structuredContent?.online, false)
    assert.equal(result.structuredContent.shortcode, current().shortcode)
    assert.equal(result.structuredContent.joined, true)
    assert.equal(overviewCard()(result).state.textContent, '已断开')
  } finally { resume.resolve() }
  await waitFor(() => completed === 2, 'retry did not finish')
  assert.doesNotMatch(JSON.stringify(await readStatus(adapter)), /已断开/)
  const restored = (await adapter.handle(toolRequest(3, 'sesswire_overview'))).result
  assert.equal(restored.structuredContent.online, true)
})

test('a foreground resume with no known subagent call may join, then leave survives another process', async t => {
  const { adapter, current, requests, open } = await displayFixture(t)
  await readStatus(adapter, threadB)
  await waitFor(() => current(threadB)?.joined, 'foreground thread did not join')
  await adapter.handle(toolRequest(1, 'sesswire_leave', {}, threadB))
  await adapter.close()
  const next = open()
  await readStatus(next, threadB)
  await waitFor(() => current(threadB)?.online, 'not resumed')
  assert.equal(current(threadB).left, true)
  assert.equal(current(threadB).joined, false)
  assert.equal(requests.filter(x => x.path.endsWith('/join')).length, 1)
})

test('disabled Codex automatic joining observes without joining and resumes persisted members', async t => {
  const { adapter, current, requests, open } = await displayFixture(t, {}, false)
  await readStatus(adapter)
  await waitFor(() => current()?.online, 'not observed')
  assert.equal(current().joined, false)
  await adapter.handle(toolRequest(1, 'sesswire_join'))
  await adapter.close()
  await readStatus(open())
  await waitFor(() => current()?.online && current().joined, 'manual membership not restored')
  assert.deepEqual(requests.filter(x => x.path.endsWith('/join')).map(x => x.automatic), [undefined])
})

test('legacy router rejection of automatic cannot fall back to unguarded Codex join', async t => {
  const warnings = []
  const { adapter, current, requests } = await displayFixture(t, {
    onWarning: message => warnings.push(message),
    fetchImpl: (url, init) => url.endsWith('/join') ? Response.json({ error: 'invalid-fields' }, { status: 400 }) : fetch(url, init)
  })
  await readStatus(adapter)
  await waitFor(() => warnings.length, 'upgrade warning missing')
  await readStatus(adapter)
  await adapter.handle(toolRequest(1, 'sesswire_identity'))
  assert.match(warnings[0], /upgrade/)
  assert.equal(current().joined, false)
  assert.deepEqual(requests.filter(x => x.path.endsWith('/join')).map(x => x.automatic), [true])
})

for (const mode of ['direct', 'unavailable']) {
  test('Codex ' + mode + ' parent waits for real first-turn evidence before binding', async t => {
    const { adapter, requests, current } = await displayFixture(t, {
      isDaemon: async () => { if (mode === 'unavailable') throw new Error('unavailable'); return false }
    })
    await readStatus(adapter)
    await tick()
    await readStatus(adapter, threadA, { total: { total_input_tokens: 0 } })
    await tick()
    assert.equal(requests.length, 0)
    await readStatus(adapter, threadA, { total: { total_input_tokens: 4 } })
    await waitFor(() => current()?.joined, 'did not join a ready TUI')
  })
}

test('same connection switches only after draining a queue, preserving membership and pending deliveries', async t => {
  const child = new EventEmitter()
  let started = false
  const { adapter, current, send, requests } = await displayFixture(t, { spawnProcess() { started = true; return child } })
  await readStatus(adapter)
  await waitFor(() => current()?.joined, 'no binding')
  const first = send('in flight')
  await waitFor(() => started, 'no queue')
  const second = send('pending')
  await readStatus(adapter, threadB)
  await tick()
  assert.ok(!current(threadB))
  child.emit('close', 0)
  await waitFor(() => current(threadB)?.online, 'new ID not observed')
  assert.equal(current().online, false)
  assert.equal(current().joined, true)
  assert.equal(current(threadB).joined, false)
  assert.equal(first().state, 'accepted')
  assert.equal(second().state, 'pending')
  const offline = requests.findIndex(x => x.path.endsWith('/offline'))
  assert.ok(offline > 0 && offline < requests.findIndex(x => x.nativeId === threadB))
  assert.ok(!requests.some(x => x.path.endsWith('/leave')))
})

test('two windows never steal the binding and the second takes over within five seconds of release', async t => {
  const { adapter, open, current, requests, send, calls } = await displayFixture(t)
  await readStatus(adapter)
  await waitFor(() => current()?.joined, 'not joined')
  const before = current()
  const other = open()
  await readStatus(other)
  await waitFor(() => requests.filter(x => x.path.endsWith('/observe')).length === 2, 'second window did not try')
  const first = send('one copy')
  await waitFor(() => first().state === 'accepted', 'not delivered')
  assert.equal(current().bindingId, before.bindingId)
  await adapter.close()
  const start = Date.now()
  while (!current().online && Date.now() - start < 4800) await new Promise(resolve => setTimeout(resolve, 25))
  assert.ok(current().online && Date.now() - start < 5000, 'slow conflict retry')
  assert.notEqual(current().runtimeId, before.runtimeId)
  assert.equal(current().shortcode, before.shortcode)
  assert.equal(calls.length, 1)
})

for (const idle of [10000, 30000]) {
  test('idle display releases after ' + idle + ' ms and a new read reconnects without affecting tool-only members', async t => {
    const { adapter, current } = await displayFixture(t, idle === 10000 ? {} : { idleMs: idle })
    await adapter.handle(toolRequest(1, 'sesswire_join', {}, threadB))
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const until = async fn => {
      for (let i = 0; i < 1000 && !fn(); i++) await tick()
      assert.ok(fn())
    }
    try {
      await readStatus(adapter)
      await until(() => current()?.joined)
      const before = current()
      t.mock.timers.tick(idle - 1)
      assert.equal(current().online, true)
      await adapter.handle(toolRequest(2, 'sesswire_identity'))
      t.mock.timers.tick(1)
      for (let i = 0; i < 100 && current().online; i++) { await tick(); t.mock.timers.tick(5) }
      assert.equal(current().online, false)
      assert.equal(current().joined, true)
      assert.equal(current(threadB).online, true)
      await readStatus(adapter)
      await until(() => current().online)
      assert.equal(current().shortcode, before.shortcode)
      assert.notEqual(current().bindingId, before.bindingId)
    } finally { t.mock.timers.reset() }
  })
}

const noRollout = id => 'Error: failed to queue session message: thread/queue/add failed: failed to read thread: invalid thread-store request: no rollout found for thread id ' + id + ' (code -32603)\n'
function queueWithStderr(text, code = 1) {
  return () => {
    const child = new EventEmitter()
    child.stderr = new EventEmitter()
    setImmediate(() => {
      child.emit('spawn')
      child.stderr.emit('data', Buffer.from(text.slice(0, 40)))
      child.stderr.emit('data', Buffer.from(text.slice(40)))
      child.emit('close', code)
    })
    return child
  }
}

test('exact no-rollout rejection pauses further claims until activity on that thread, never retries the failure', async t => {
  let queued = 0
  const { adapter, current, send, requests } = await displayFixture(t, {
    spawnProcess: () => ++queued === 1 ? queueWithStderr(noRollout(threadA))() : makeChild([])()
  })
  await readStatus(adapter)
  await waitFor(() => current()?.joined, 'no member')
  const first = send('first')
  const next = send('next')
  await waitFor(() => first().state === 'failed', 'no definite failure')
  assert.equal(first().detail, 'codex-thread-not-ready')
  await readStatus(adapter)
  const paused = (await adapter.handle(toolRequest(2, 'sesswire_overview'))).result
  assert.equal(paused.structuredContent.connectionState, 'waiting')
  const hook = (await adapter.handle(toolRequest(3, 'sesswire_resume'))).result
  assert.deepEqual(hook.content, [{ type: 'text', text: '{}' }])
  await adapter.handle(toolRequest(1, 'sesswire_identity', {}, threadB))
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(next().state, 'pending')
  assert.equal(queued, 1)
  await readStatus(adapter, threadA, { total: { total_input_tokens: 2 } })
  await waitFor(() => next().state === 'accepted', 'queue never resumed')
  assert.equal(queued, 2)
  assert.equal(first().attemptCount, 1)
  assert.doesNotMatch(JSON.stringify(requests), /no rollout/)
})

test('a different ID, unrelated error, truncated stderr or signal cannot prove non-submission', async t => {
  const outputs = [[noRollout(threadB)], ['private text ' + noRollout(threadA)], ['x'.repeat(10000) + noRollout(threadA)],
    [noRollout(threadA) + 'x'.repeat(10000)], [noRollout(threadA), null], [noRollout(threadA), 0]]
  let index = 0
  const { adapter, current, send, requests } = await displayFixture(t, { spawnProcess: () => queueWithStderr(...outputs[index++])() })
  await readStatus(adapter)
  await waitFor(() => current()?.joined, 'no member')
  for (const [, code] of outputs) {
    const result = send('check')
    await waitFor(() => result().detail === (code === 0 ? 'codex-queue-exit-zero' : 'codex-queue-result-unknown'), 'wrong evidence')
    assert.equal(result().state, code === 0 ? 'accepted' : 'unknown')
  }
  assert.doesNotMatch(JSON.stringify(requests), /private text|no rollout/)
})

test('a tool arriving during the parent check needs another status read before automatic join', async t => {
  const probe = deferred()
  const { adapter, current, requests } = await displayFixture(t, { isDaemon: () => probe.promise })
  await readStatus(adapter)
  await tick()
  await adapter.handle(toolRequest(1, 'sesswire_identity'))
  probe.resolve(false)
  await tick()
  assert.equal(requests.filter(x => x.path.endsWith('/observe')).length, 1)
  assert.equal(current().joined, false)
  await readStatus(adapter)
  await waitFor(() => current()?.joined, 'display did not observe first tool activity')
})

test('a late tool on a previously displayed thread cannot leave a permanent offscreen binding', async t => {
  const { adapter, current } = await displayFixture(t)
  await readStatus(adapter)
  await waitFor(() => current()?.joined, 'initial binding missing')
  await readStatus(adapter, threadB)
  const result = (await adapter.handle(toolRequest(1, 'sesswire_identity'))).result
  assert.equal(JSON.parse(result.content[0].text).shortcode, current().shortcode)
  await waitFor(() => current(threadB)?.online && !current().online, 'old binding survived')
})

test('a display switch drains a started handoff even when start acknowledgment arrives late', async t => {
  const release = deferred()
  let started = false
  const { adapter, current, calls, send } = await displayFixture(t, { async fetchImpl(url, init) {
    const response = await fetch(url, init)
    if (url.endsWith('/adapter/start')) { started = true; await release.promise }
    return response
  } })
  await readStatus(adapter)
  await waitFor(() => current()?.joined, 'initial binding missing')
  const first = send('delayed start')
  await waitFor(() => started, 'start missing')
  const second = send('next')
  await readStatus(adapter, threadB)
  await tick()
  release.resolve()
  await waitFor(() => current(threadB)?.online, 'no switch')
  assert.equal(first().state, 'accepted')
  assert.equal(second().state, 'pending')
  assert.equal(calls.length, 1)
})

test('first-turn activity while queue is running survives a late no-rollout result', async t => {
  const child = new EventEmitter()
  child.stderr = new EventEmitter()
  let calls = 0
  const { adapter, current, send } = await displayFixture(t, { spawnProcess: () => ++calls === 1 ? child : makeChild([])() })
  await readStatus(adapter)
  await waitFor(() => current()?.joined, 'initial binding missing')
  const first = send('not ready')
  await waitFor(() => calls, 'queue missing')
  const next = send('will be ready')
  child.stderr.emit('data', Buffer.from(noRollout(threadA)))
  await readStatus(adapter, threadA, { total: { total_input_tokens: 3 } })
  child.emit('close', 1)
  await waitFor(() => first().state === 'failed' && next().state === 'accepted', 'new activity ignored')
  assert.equal(calls, 2)
})

test('abrupt loss of a Codex MCP releases its binding without waiting for lease expiry', async t => {
  const f = await fixture(t)
  const child = spawn(process.execPath, [fileURLToPath(new URL('../../src/adapters/codex-mcp.js', import.meta.url))], {
    env: { ...process.env, ...envFor(f.url) }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
  })
  const done = once(child, 'exit')
  t.after(() => { if (child.exitCode == null && !child.signalCode) child.kill(); return done })
  const response = once(child.stdout, 'data')
  child.stdin.write(JSON.stringify(toolRequest(1, 'sesswire_join')) + '\n')
  const [line] = await response
  assert.ok(!JSON.parse(line).result.isError)
  const current = () => f.store.getSessionByNative('codex', 'test-profile', threadA)
  assert.equal(current().online, true)
  child.kill('SIGKILL')
  await done
  await waitFor(() => !current().online, 'dead client kept a live binding')
  assert.equal(current().joined, true)
})

test('Codex display switch cancels a pending daemon check and never binds the old ID', async t => {
  const probe = deferred()
  const { adapter, current } = await displayFixture(t, { isDaemon: () => probe.promise })
  await readStatus(adapter)
  await tick()
  await readStatus(adapter, threadB)
  probe.resolve(true)
  await waitFor(() => current(threadB)?.online, 'second thread not observed')
  assert.equal(current(), null)
  assert.equal(current(threadB).joined, false)
  await readStatus(adapter)
  await waitFor(() => current()?.joined, 'did not restore first displayed ID')
  assert.equal(current(threadB).online, false)
})

test('Codex backoff for a display that has been released does not keep observing', async t => {
  const { adapter, current, requests } = await displayFixture(t, {
    retryDelay: () => 25,
    fetchImpl(url, init) {
      if (JSON.parse(init.body).nativeId === threadA) throw new Error('unavailable')
      return fetch(url, init)
    }
  })
  await readStatus(adapter)
  await waitFor(() => requests.length > 1, 'no retry')
  await readStatus(adapter, threadB)
  await waitFor(() => current(threadB)?.online, 'second ID not observed')
  const attempts = () => requests.filter(x => x.nativeId === threadA).length
  const before = attempts()
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(attempts(), before)
})

test('a display read during the first tool watch handshake still authorizes automatic joining', async t => {
  const release = deferred()
  let watching = false
  const { adapter, current } = await displayFixture(t, { async fetchImpl(url, init) {
    if (url.endsWith('/session/watch')) { watching = true; await release.promise }
    return fetch(url, init)
  } })
  const first = adapter.handle(toolRequest(1, 'sesswire_identity'))
  await waitFor(() => watching, 'watch handshake did not start')
  await readStatus(adapter)
  await tick()
  release.resolve()
  await first
  await waitFor(() => current()?.joined, 'first read was lost during the watch handshake')
})

test('a tool cannot repeat the automatic request after an unjoined response', async t => {
  let attempted = 0
  const { adapter, current } = await displayFixture(t, { async fetchImpl(url, init) {
    if (!url.endsWith('/join')) return fetch(url, init)
    attempted++
    return Response.json({ session: current() })
  } })
  await readStatus(adapter)
  await waitFor(() => attempted, 'missing initial automatic attempt')
  await waitFor(() => current()?.online, 'not online')
  await adapter.handle(toolRequest(1, 'sesswire_identity'))
  assert.equal(attempted, 1)
  assert.equal(current().joined, false)
})

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createRouterServer } from '../../src/transport/server.js'
import { Router } from '../../src/core/router.js'
import { Store } from '../../src/core/store.js'
import { createCodexMcp, windowsCommandLineLength } from '../../src/adapters/codex-mcp.js'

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
  assert.equal(JSON.parse(result.stdout).result.serverInfo.name, 'sesswire-codex')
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

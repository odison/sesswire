import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { attachServer } from '../../src/adapters/opencode/service.js'
import { createWindow } from '../../src/adapters/opencode/window.js'
import { sessionTools } from '../../src/adapters/shared/session-client.js'
import { Router } from '../../src/core/router.js'
import { Store } from '../../src/core/store.js'
import { createRouterServer } from '../../src/transport/server.js'

const a = 'ses_A', b = 'ses_B', child = 'ses_Child'
async function until(check) {
  const end = Date.now() + 7000
  while (Date.now() < end) {
    const value = await check()
    if (value) return value
    await delay(15)
  }
  assert.fail('timed out waiting for ' + check)
}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'sw-opencode-'))
  const store = new Store(':memory:')
  const token = randomUUID()
  const router = new Router(store)
  const service = createRouterServer({ router, store, token })
  const { port } = await service.listen(0)
  const env = { LOCALAPPDATA: home, SESSWIRE_URL: 'http://127.0.0.1:' + port, SESSWIRE_NAMESPACE: 'test', SESSWIRE_TOKEN: token }
  const windows = [], servers = []
  t.after(async () => {
    await Promise.all(windows.map(w => w.close()))
    for (const close of servers) await close()
    await service.close()
    store.close()
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const get = id => store.getSessionByNative('opencode', 'test', id)
  async function plugin() {
    const tools = new Map()
    let rpc
    const dispose = await attachServer({
      rpc: { register(def, api) { rpc = api } },
      tool: { transform(fn) { fn({ add: entry => tools.set(entry.name, entry) }) } }
    }, env)
    servers.push(dispose)
    const call = async (id, name, args = {}) => JSON.parse((await tools.get('sesswire_' + name).execute(args, { sessionID: id })).content)
    return { tools, rpc, call, dispose }
  }
  const backend = await plugin()
  function open({ prompt, ...options } = {}) {
    let route = { type: 'home' }, tabs = []
    const prompts = []
    const client = { rpc: () => backend.rpc, session: { async prompt(input) {
      prompts.push(input)
      if (prompt) await prompt(input)
      return { ...input, type: 'user', payload: { text: input.text } }
    } } }
    const window = createWindow({ client, ui: { router: { current: () => route }, tabs: { enabled: () => true, list: () => tabs } },
      data: { session: { root: id => id === child ? a : id, get: id => ({ id, parentID: id === child ? a : undefined }) } }
    }, { env, pollIntervalMs: 20, retryDelay: () => 100, ...options })
    windows.push(window)
    function show(id, ids) {
      route = id ? { type: 'session', sessionID: id } : { type: 'home' }
      tabs = ids.map(sessionID => ({ sessionID }))
      window.update()
    }
    return { ...window, show, prompts, client }
  }
  return { ...backend, open, get, store, plugin, env }
}

test('only visited roots bind, and a shared tab disappearing cannot close a visible family', async t => {
  const { get, open, call, tools } = await fixture(t)
  assert.deepEqual([...tools.keys()], sessionTools.map(x => x.name))
  for (const tool of sessionTools) assert.deepEqual(tools.get(tool.name).input, tool.inputSchema)
  const w = open()
  w.show(child, [a, b]); await w.refresh()
  assert.ok(!get(a) && !get(b) && !get(child))
  w.show(a, [a, b]); await until(() => get(a)?.online)
  assert.ok(!get(b))
  const identity = await until(async () => call(a, 'identity').catch(() => null))
  assert.equal(identity.joined, false)
  w.show(b, [a, b]); await until(() => get(b)?.online)
  assert.equal((await call(a, 'join')).shortcode, identity.shortcode)
  w.show(null, [a, b]); assert.equal((await call(a, 'identity')).joined, true)
  w.show(child, [b]); assert.equal((await call(a, 'identity')).joined, true)
  await assert.rejects(call(child, 'join'), /no-open-window/)
  w.show(b, [b]); await until(() => !get(a).online)
  w.show(b, [b, a]); await w.refresh()
  assert.equal(get(a).online, false)
  assert.equal(get(a).joined, true)
  w.show(a, [b]); await until(() => get(a).online)
  assert.equal(get(a).shortcode, identity.shortcode)
  await w.close(); assert.equal(get(a).online, false); assert.equal(get(b).online, false)
})

test('one owner handles tools and queues once, then the second window takes over', async t => {
  const { open, get, call } = await fixture(t)
  const x = open(), y = open()
  x.show(a, [a]); await x.refresh()
  const first = await until(async () => call(a, 'join').catch(() => null))
  const generation = get(a).generation
  y.show(a, [a]); await y.refresh()
  x.show(b, [a, b]); await until(async () => call(b, 'join').catch(() => null))
  const sent = await call(b, 'send', { target: first.shortcode, body: 'hello' })
  await until(() => x.prompts.length)
  assert.equal(x.prompts[0].sessionID, a)
  assert.match(x.prompts[0].text, new RegExp(sent.messageId))
  assert.equal(y.prompts.length, 0)
  await x.close()
  await until(() => get(a).generation > generation && get(a).online)
  const resumed = await until(async () => call(a, 'identity').catch(() => null))
  assert.equal(resumed.shortcode, first.shortcode)
  assert.equal(y.prompts.length, 0)
})

test('replacing the service invalidates the old window before a tool can act', async t => {
  const { open, get, plugin, call } = await fixture(t)
  const w = open()
  w.show(a, [a]); await w.refresh()
  await until(async () => call(a, 'identity').catch(() => null))
  const next = await plugin()
  w.client.rpc = () => next.rpc
  await assert.rejects(call(a, 'join'), /instance|unknown|window/)
  await until(() => !get(a).online)
  assert.equal(get(a).joined, false)
  await w.refresh()
  await until(async () => next.call(a, 'join').catch(() => null))
  await assert.rejects(call(a, 'identity'), /no-open-window/)
})

for (const [name, status, error] of [['unreachable', 503, 'router-unavailable'], ['legacy', 400, 'router-upgrade-required']]) {
  test(name + ' router leaves the host alive and returns a diagnostic', async t => {
    const { open, call, get } = await fixture(t)
    const w = open({ fetchImpl: async () => Response.json({ error: 'invalid-identity' }, { status }) })
    w.show(a, [a]); await w.refresh()
    await until(async () => call(a, 'join').then(() => false, e => e.message === error))
    assert.ok(!get(a))
  })
}

for (const phase of ['before', 'after', 'timeout']) {
  test('close and submission boundary: ' + phase, async t => {
    const { open, call, get, store } = await fixture(t)
    const gate = Promise.withResolvers()
    let started = false
    const w = open({ queueTimeoutMs: phase === 'timeout' ? 400 : 5000, async prompt() {
      started = true
      await gate.promise
    } })
    w.show(a, [a]); await w.refresh()
    const recipient = await until(async () => call(a, 'join').catch(() => null))
    w.show(b, [a, b]); await until(async () => call(b, 'join').catch(() => null))
    if (phase === 'before') {
      const rpc = w.client.rpc
      w.client.rpc = () => ({ async inspect(input) {
        if (store.observe({ sessionLimit: 3, messageLimit: 3, messageId: null }).messages.length) {
          started = true
          await gate.promise
        }
        return rpc().inspect(input)
      } })
    }
    const { messageId } = await call(b, 'send', { target: recipient.shortcode, body: phase })
    const delivery = () => store.getDelivery(messageId, get(a).address).delivery
    await until(() => started)
    if (phase !== 'timeout') w.show(b, [b])
    if (phase === 'timeout') await until(() => delivery().detail?.includes('timeout'))
    gate.resolve()
    if (phase !== 'timeout') await until(() => !get(a).online)
    assert.equal(delivery().state, { before: 'failed', after: 'accepted', timeout: 'unknown' }[phase])
    assert.equal(delivery().attemptCount, 1)
    assert.equal(w.prompts.length, phase === 'before' ? 0 : 1)
  })
}

test('one group send can be consumed independently by two OpenCode roots', async t => {
  const { open, store, get, call } = await fixture(t)
  const w = open()
  const ids = [a, b, 'ses_Sender']
  const members = []
  for (const id of ids) {
    w.show(id, ids)
    await w.refresh()
    const joined = await until(async () => call(id, 'join').catch(() => null))
    members.push(joined.shortcode)
  }
  store.setScope({ scope: 'project', members, defaults: [], expectedVersion: 0 })
  store.setName({ scope: 'project', name: 'targets', mode: 'group', targets: members.slice(0, 2), expectedVersion: 0 })
  const sent = await call(ids[2], 'send', { target: 'project/targets', body: '中文组消息' })
  assert.equal(sent.queuedCount, 2)
  await until(() => [a, b].every(id => store.getDelivery(sent.messageId, get(id).address).delivery.state === 'accepted'))
  assert.deepEqual(w.prompts.map(p => p.sessionID).sort(), [a, b])
  assert.notEqual(w.prompts[0].id, w.prompts[1].id)
  for (const prompt of w.prompts) assert.ok(prompt.text.includes(sent.messageId))
})

for (const cancel of [false, 'close', 'switch']) {
  test('reopening while a prompt drains waits for the old owner, cancel=' + cancel, async t => {
    const { open, call, get, store } = await fixture(t)
    const gate = Promise.withResolvers()
    let observes = 0
    const w = open({ prompt: () => gate.promise, retryDelay: () => 30000, fetchImpl(url, init) {
      if (url.endsWith('/observe') && JSON.parse(init.body).nativeId === a) observes++
      return fetch(url, init)
    } })
    w.show(a, [a]); await w.refresh()
    const first = await until(async () => call(a, 'join').catch(() => null))
    w.show(b, [a, b]); await until(async () => call(b, 'join').catch(() => null))
    const sent = await call(b, 'send', { target: first.shortcode, body: 'hold' })
    await until(() => w.prompts.length)
    const count = observes
    const generation = get(a).generation
    try {
      w.show(b, [b]); w.show(a, [a, b])
      await delay(60)
      assert.equal(observes, count)
      await assert.rejects(call(a, 'identity'), /active-runtime-binding/)
      if (cancel === 'close') w.show(b, [b])
      if (cancel === 'switch') w.show(b, [a, b])
    } finally { gate.resolve() }
    await until(() => store.getDelivery(sent.messageId, get(a).address).delivery.state === 'accepted')
    if (cancel) {
      await until(() => !get(a).online)
      await w.refresh()
      await delay(80)
      assert.equal(observes, count)
      await assert.rejects(call(a, 'identity'), /no-open-window/)
      w.show(a, [a, b])
      await until(() => get(a).generation > generation && get(a).online)
    } else {
      await until(() => get(a).generation > generation && get(a).online)
      assert.equal(get(a).shortcode, first.shortcode)
    }
    assert.equal(w.prompts.length, 1)
  })
}

test('a second service with an occupied session reports the actual binding conflict', async t => {
  const { open, plugin, call } = await fixture(t)
  const first = open()
  first.show(a, [a]); await first.refresh()
  await until(async () => call(a, 'join').catch(() => null))
  const second = await plugin()
  const other = open()
  other.client.rpc = () => second.rpc
  other.show(a, [a]); await other.refresh()
  await until(async () => second.call(a, 'identity').then(() => false, e => e.message !== 'opencode-no-open-window'))
  await assert.rejects(second.call(a, 'join'), /active-runtime-binding/)
  assert.equal((await call(a, 'identity')).joined, true)
})

test('safe tool argument diagnostics distinguish missing input and oversized text', async t => {
  const { open, call } = await fixture(t)
  const w = open()
  w.show(a, [a]); await w.refresh()
  const peer = await until(async () => call(a, 'join').catch(() => null))
  await assert.rejects(call(a, 'send', { target: peer.shortcode }), /missing-tool-argument/)
  await assert.rejects(call(a, 'send', { target: peer.shortcode, body: 'a'.repeat(16385) }), /message-too-large/)
  await assert.rejects(call(a, 'reply', { body: 'private', message_id: 'wrong' }), /invalid-reply/)
})

for (const mode of ['once', 'native timeout', 'persistent', 'hung', 'replaced']) {
  test('service inspection before queue submission: ' + mode, async t => {
    const { open, call, get, store, rpc, plugin } = await fixture(t)
    const recover = mode === 'once' || mode === 'native timeout'
    const w = open(mode === 'native timeout' ? {} : { queueTimeoutMs: 850 })
    w.show(a, [a]); await w.refresh()
    const first = await until(async () => call(a, 'join').catch(() => null))
    w.show(b, [a, b]); await until(async () => call(b, 'join').catch(() => null))
    const before = [get(a).generation, get(b).generation]
    const next = mode === 'replaced' && await plugin()
    const gate = Promise.withResolvers()
    let inspections = 0
    w.client.rpc = () => ({ async inspect(input) {
      if (store.observe({ sessionLimit: 3, messageLimit: 3, messageId: null }).messages.length) {
        inspections++
        if (next) return next.rpc.inspect(input)
        if (mode === 'hung' || (mode === 'native timeout' && inspections === 1)) await gate.promise // RPC ignores cancellation and answers late.
        else if (inspections === 1 || mode === 'persistent') throw new DOMException('timeout', 'TimeoutError')
      }
      return rpc.inspect(input)
    } })
    const sent = await call(b, 'send', { target: first.shortcode, body: 'verify' })
    const delivery = () => store.getDelivery(sent.messageId, get(a).address).delivery
    try {
      await until(() => delivery().detail?.startsWith('opencode-'))
      assert.equal(delivery().state, recover ? 'accepted' : 'failed')
      if (next) {
        await until(() => !get(a).online && !get(b).online)
        assert.equal(delivery().detail, 'opencode-stale-window')
      } else {
        if (mode !== 'hung') assert.ok(inspections >= 2)
        if (!recover) assert.equal(delivery().detail, 'opencode-instance-unavailable')
        if (mode === 'persistent') await w.refresh()
        assert.ok(get(a).online && get(b).online)
        assert.deepEqual([get(a).generation, get(b).generation], before)
      }
    } finally { gate.resolve() }
    await delay(80)
    assert.equal(w.prompts.length, recover ? 1 : 0)
    assert.equal(delivery().attemptCount, 1)
  })
}

test('a transient RPC timeout during registration, refresh or tool lookup preserves the owner', async t => {
  const { open, call, get, rpc } = await fixture(t)
  const w = open()
  await w.refresh()
  let fail = true
  w.client.rpc = () => ({ async inspect(input) {
    if (fail) {
      fail = false
      throw new DOMException('timeout', 'TimeoutError')
    }
    return rpc.inspect(input)
  } })
  w.show(a, [a])
  await until(() => !fail)
  const generation = get(a).generation
  await w.refresh()
  await until(async () => call(a, 'join').catch(() => null))
  fail = true
  await w.refresh()
  fail = true
  assert.equal((await call(a, 'identity')).joined, true)
  assert.equal(get(a).generation, generation)
})

test('a lost service disconnects all roots and never resubmits an uncertain prompt on reconnect', async t => {
  const { open, call, get, store, dispose, plugin } = await fixture(t)
  const gate = Promise.withResolvers()
  const w = open({ async prompt() { await gate.promise; throw new Error('lost receipt') } })
  w.show(a, [a]); await w.refresh()
  const first = await until(async () => call(a, 'join').catch(() => null))
  w.show(b, [a, b]); await until(async () => call(b, 'join').catch(() => null))
  const sent = await call(b, 'send', { target: first.shortcode, body: 'interrupted' })
  const delivery = () => store.getDelivery(sent.messageId, get(a).address).delivery
  await until(() => w.prompts.length)
  try { await dispose() } finally { gate.resolve() }
  await until(() => !get(a).online && !get(b).online)
  assert.equal(delivery().detail, 'opencode-queue-result-unknown')
  const next = await plugin()
  w.client.rpc = () => next.rpc
  await w.refresh()
  const resumed = await until(async () => next.call(a, 'identity').catch(() => null))
  assert.equal(resumed.shortcode, first.shortcode)
  assert.ok(get(a).online && get(b).online)
  await delay(100)
  assert.equal(delivery().state, 'unknown')
  assert.equal(delivery().attemptCount, 1)
  assert.equal(w.prompts.length, 1)
})

test('closing a window cancels a pending service inspection even if the RPC ignores cancellation', async t => {
  const { open, get } = await fixture(t)
  const w = open()
  const gate = Promise.withResolvers()
  let pending
  w.client.rpc = () => ({ inspect(input, { signal }) { pending = signal; return gate.promise } })
  w.show(a, [a])
  const checking = w.refresh()
  try {
    assert.equal(pending.aborted, false)
    const closing = w.close()
    assert.equal(pending.aborted, true)
    await closing
  } finally { gate.resolve(); await checking }
  assert.ok(!get(a))
})

test('closing a window stops the PowerShell endpoint check without stopping the service',
  { skip: process.platform !== 'win32' }, async t => {
    const { open, get, call } = await fixture(t)
    const w = open()
    w.show(a, [a])
    const spawned = Promise.withResolvers()
    const children = channel('child_process')
    const track = ({ process: child }) => child.once('spawn', () => {
      if (/powershell\.exe$/i.test(child.spawnfile)) spawned.resolve(child)
    })
    children.subscribe(track)
    try {
      const helper = await Promise.race([spawned.promise, w.refresh()])
      assert.ok(helper, 'endpoint check did not start')
      await w.close()
      assert.equal(helper.killed, true)
      assert.ok(!get(a))
    } finally { children.unsubscribe(track) }
    const next = open()
    next.show(a, [a]); await next.refresh()
    await until(async () => call(a, 'identity').catch(() => null))
  })

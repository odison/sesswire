import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { attachServer } from '../../src/adapters/opencode/service.js'
import { createWindow } from '../../src/adapters/opencode/window.js'
import { sessionTools } from '../../src/adapters/session-client.js'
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
    return { tools, rpc, call }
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

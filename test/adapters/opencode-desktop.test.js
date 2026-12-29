import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import toml from 'toml'
import pkg from '../../package.json' with { type: 'json' }
import { writeDesktopPlugin } from '../../src/adapters/opencode/desktop-plugin.js'
import { attachServer } from '../../src/adapters/opencode/service.js'
import { Router } from '../../src/core/router.js'
import { Store } from '../../src/core/store.js'
import { createRouterServer } from '../../src/transport/server.js'

function signal() {
  const listeners = []
  return { Connect: fn => listeners.push(fn), fire(...args) { for (const fn of listeners) fn(...args) } }
}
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
  const home = await mkdtemp(join(tmpdir(), 'sw desktop '))
  const store = new Store(':memory:')
  const token = randomUUID()
  const router = new Router(store)
  const service = createRouterServer({ router, store, token })
  const { port } = await service.listen(0)
  const env = { LOCALAPPDATA: home, SESSWIRE_URL: 'http://127.0.0.1:' + port, SESSWIRE_NAMESPACE: 'test', SESSWIRE_TOKEN: token }
  const servers = [], children = [], prompts = [], frames = []
  const Disposing = signal()
  t.after(async () => {
    Disposing.fire('quit')
    for (const child of children) {
      if (child.exitCode === null && !child.signalCode) { child.kill(); await once(child, 'exit') }
    }
    for (const close of servers) await close()
    await service.close()
    store.close()
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const get = s => store.getSessionByNative('opencode', 'test', s.id)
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
  const session = (id, dir = 'one') => ({ id, serverId: 'local', directory: join(home, dir) })
  const a = session('ses_A'), b = session('ses_B'), c = session('ses_C', 'two')
  const sub = { ...session('ses_Sub'), parentId: a.id }
  const remote = { ...a, serverId: 'ssh' }
  const locals = [a, b, c, sub]
  const services = new Map([[a.directory, backend], [c.directory, await plugin()]])
  const call = (s, name, args) => services.get(s.directory).call(s.id, name, args)
  const ready = s => until(() => call(s, 'identity').catch(() => null))
  const delivery = (mid, s) => store.getDelivery(mid, get(s).address).delivery
  let current, tabs = []
  const Sessions = { Routed: () => current, Get: (id, server) => locals.find(s => s.id === id && s.serverId === server),
    RoutedChanged: signal(), Changed: signal() }
  const Tabs = { List: () => tabs, Changed: signal() }
  function show(active, open = [active]) {
    current = active
    tabs = open.map(s => ({ kind: 'session', sessionId: s.id, server: s.serverId, directory: s.directory, active: s === active }))
    Sessions.RoutedChanged.fire(active)
    Tabs.Changed.fire()
  }
  const Servers = { Endpoint: () => ({ sameMachine: true }), Changed: signal() }
  const Server = {
    async RpcAsync(rpc, method, input, options) {
      assert.deepEqual([rpc, method, options.server], ['sesswire', 'inspect', 'local'])
      return { status: 200, json: { output: await services.get(options.directory).rpc.inspect(input) } }
    },
    async RequestAsync(method, path, request, options) {
      prompts.push({ method, path, request, options })
      const sessionID = path.split('/')[3]
      return { status: 200, json: { data: { ...request, type: 'user', sessionID, payload: { text: request.text } } } }
    }
  }
  // Run the generated plugin against a real helper with fragmented stdout.
  const host = { intercept: () => false, elapsed: 0 }
  const Process = { Spawn(spec) {
    assert.equal(spec.program, process.execPath)
    assert.ok(isAbsolute(spec.args[0]) && spec.args.length === 1 && spec.keepStdin && !spec.detached)
    const child = spawn(spec.program, spec.args, { cwd: home, env: { ...process.env, ...env }, windowsHide: true })
    children.push(child)
    const Output = signal(), Exited = signal()
    child.stdout.setEncoding('utf8').on('data', chunk => {
      frames.push(chunk)
      const send = () => { Output.fire('stdout', chunk.slice(0, 3)); Output.fire('stdout', chunk.slice(3)) }
      if (!host.intercept(chunk, send)) send()
    })
    child.on('exit', () => Exited.fire())
    child.stdin.on('error', () => {})
    child.stderr.on('data', chunk => frames.push(String(chunk)))
    return { Output, Exited, Kill: () => child.kill(), Write(data, close) {
      frames.push(data)
      if (close) child.stdin.end(data)
      else child.stdin.write(data)
      return true
    } }
  } }
  const directory = join(home, 'plugin')
  await writeDesktopPlugin(directory)
  const manifest = toml.parse(await readFile(join(directory, 'plugin.toml'), 'utf8'))
  assert.equal(manifest.id, 'sesswire-desktop')
  assert.equal(manifest.version, pkg.version)
  assert.equal(manifest.entry, 'init.js')
  assert.deepEqual(manifest.capabilities.toSorted(), ['process', 'server-write'])
  const code = await readFile(join(directory, manifest.entry), 'utf8')
  const module = {}
  function require(name) {
    assert.equal(name, '@opencode/plugin')
    return { defineWindow: fn => fn }
  }
  runInNewContext(code, { module, require, Date: { now: () => Date.now() + host.elapsed },
    task: { spawn: fn => fn(), wait: async seconds => { host.elapsed += seconds * 1000 } } })
  module.exports({ services: { Process, Server, Servers, Sessions, Tabs }, Disposing })
  return { a, b, c, sub, remote, show, ready, get, call, delivery, children, prompts, frames, token, host, Server, Servers, services, Disposing }
}

test('Desktop visits only local roots, scopes tools by workspace and keeps background tabs', async t => {
  const { a, b, c, sub, remote, show, ready, get, call, children, frames, token, Disposing } = await fixture(t)
  show(sub, [a, sub, b])
  show(remote, [remote, b])
  show(c, [c, b])
  assert.equal((await ready(c)).joined, false)
  assert.equal(children.length, 1)
  assert.ok(!get(sub) && !get(a) && !get(b))
  await assert.rejects(call(sub, 'join'), /no-open-window/)
  show(a, [a, b, c])
  const identity = await ready(a)
  assert.equal(identity.joined, false)
  assert.equal(get(a).displayName, 'OpenCode Desktop')
  assert.equal(get(a).projectPath, a.directory)
  assert.ok(!get(b))
  await assert.rejects(call({ ...a, directory: c.directory }, 'identity'), /no-open-window/)
  show(sub, [sub, c])
  assert.equal((await call(a, 'join')).shortcode, identity.shortcode)
  show(remote, [remote, c])
  await until(() => !get(a).online)
  assert.ok(get(c).online)
  show(a, [a, c])
  assert.equal((await ready(a)).shortcode, identity.shortcode)
  assert.equal(get(a).joined, true)
  assert.ok(!frames.join('').includes(token))
  Disposing.fire('window-close')
  await until(() => !get(a).online && !get(c).online)
})

test('Desktop targets the original local tab and never retries a lost queue receipt', async t => {
  const { a, b, remote, show, ready, call, delivery, prompts, Server } = await fixture(t)
  show(a); await ready(a)
  const target = (await call(a, 'join')).shortcode
  show(b, [a, b]); await ready(b); await call(b, 'join')
  show(remote, [remote, a, b])
  const { messageId } = await call(b, 'send', { target, body: 'hello 🌏\n中文' })
  await until(() => delivery(messageId, a).state === 'accepted')
  const [{ method, path, request, options }] = prompts
  assert.deepEqual([method, path, request.delivery, options.server, options.directory],
    ['POST', '/api/session/ses_A/prompt', 'queue', 'local', a.directory])
  assert.ok(request.text.includes(messageId) && request.text.includes('hello 🌏\n中文'))
  const submit = Server.RequestAsync
  Server.RequestAsync = async (...args) => { await submit(...args); throw new Error('private native error') }
  const lost = await call(b, 'send', { target, body: 'lost' })
  // The router also uses unknown while the handoff is still in flight.
  await until(() => delivery(lost.messageId, a).detail === 'opencode-queue-result-unknown')
  assert.equal(delivery(lost.messageId, a).state, 'unknown')
  assert.equal(delivery(lost.messageId, a).attemptCount, 1)
  assert.equal(prompts.length, 2)
})

test('Desktop verifies the local service again if it changes between the helper and the final dispatch', async t => {
  const { a, b, show, ready, call, delivery, prompts, host, Server } = await fixture(t)
  show(a); await ready(a)
  const target = (await call(a, 'join')).shortcode
  show(b, [a, b]); await ready(b); await call(b, 'join')
  const replacement = randomUUID()
  host.intercept = chunk => {
    if (chunk.includes('change-service')) {
      Server.RpcAsync = async (_, method, { probe }) => ({ status: 200, json: { output: { probe, instance: replacement } } })
    }
    return false
  }
  const { messageId } = await call(b, 'send', { target, body: 'change-service' })
  await until(() => delivery(messageId, a).detail === 'opencode-queue-not-started')
  assert.equal(prompts.length, 0)
  assert.equal(delivery(messageId, a).state, 'failed')
})

test('Desktop discards an initial inspection that spans a server change', async t => {
  const { a, c, show, frames, Server, Servers, services } = await fixture(t)
  const inspect = Server.RpcAsync
  Server.RpcAsync = async (...args) => {
    const response = await inspect(...args)
    services.set(a.directory, services.get(c.directory))
    Servers.Changed.fire()
    Server.RpcAsync = inspect
    return response
  }
  show(a)
  const first = await until(() => frames.find(frame => frame.startsWith('{"type":"result"')))
  assert.equal(JSON.parse(first).result, undefined)
})

for (const change of ['replacement', 'replacement after response', 'same instance', 'continuous']) {
  test('Desktop server change during final inspection: ' + change, async t => {
    const { a, b, c, show, ready, call, delivery, prompts, host, Server, Servers, services } = await fixture(t)
    show(a); await ready(a)
    const target = (await call(a, 'join')).shortcode
    show(b, [a, b]); await ready(b); await call(b, 'join')
    const inspect = Server.RpcAsync
    let checks = 0
    const changed = () => {
      if (change.startsWith('replacement')) services.set(a.directory, services.get(c.directory))
      Servers.Changed.fire()
    }
    host.intercept = chunk => {
      if (chunk.includes('switch-during-inspect')) {
        Server.RpcAsync = async (...args) => {
          const response = await inspect(...args)
          // The old service has answered. Change the endpoint before handing
          // that result to the VM, with the same local directory and tabs.
          if (++checks === 1 && change === 'replacement after response') {
            // Between inspect() extracting its result and handle() resuming.
            return { status: 200, json: { get output() { queueMicrotask(changed); return response.json.output } } }
          }
          if (checks === 1 || change === 'continuous') changed()
          return response
        }
      }
      return false
    }
    const { messageId } = await call(b, 'send', { target, body: 'switch-during-inspect' })
    const result = await until(() => {
      const row = delivery(messageId, a)
      return row.detail?.startsWith('opencode-queue-') && row
    })
    const accepted = change === 'same instance'
    assert.equal(prompts.length, accepted ? 1 : 0)
    assert.equal(result.state, accepted ? 'accepted' : 'failed')
    assert.equal(result.detail, accepted ? 'opencode-queue-acknowledged' : 'opencode-queue-not-started')
    assert.equal(result.attemptCount, 1)
    assert.ok(checks >= 2)
    if (change === 'continuous') assert.ok(host.elapsed > 0 && host.elapsed < 10000)
  })
}

test('Desktop resumes only visited local tabs still open after the server comes back', async t => {
  const { a, b, c, ready, show, get, Servers } = await fixture(t)
  show(a); const first = await ready(a)
  show(b, [a, b, c]); await ready(b)
  Servers.Endpoint = () => null
  Servers.Changed.fire()
  await until(() => !get(a).online && !get(b).online)
  Servers.Endpoint = () => ({ sameMachine: true })
  Servers.Changed.fire()
  await ready(b)
  assert.equal((await ready(a)).shortcode, first.shortcode)
  assert.ok(!get(c))
  Servers.Endpoint = () => null
  show(b, [b, c])
  await until(() => !get(a).online && !get(b).online)
  Servers.Endpoint = () => ({ sameMachine: true })
  show(b, [a, b, c]); await ready(b)
  assert.ok(!get(a).online && !get(c))
})

test('Desktop bounds final service retries so failed preflight cannot outlast the queue deadline', async t => {
  const { a, b, ready, show, call, host, Server, delivery, prompts } = await fixture(t)
  show(a); await ready(a)
  const target = (await call(a, 'join')).shortcode
  show(b, [a, b]); await ready(b); await call(b, 'join')
  host.intercept = chunk => {
    if (chunk.includes('expire-proof')) {
      Server.RpcAsync = async (_, method, input, options) => {
        host.elapsed += 1000 * options.timeout
        throw new Error('timeout')
      }
    }
    return false
  }
  const { messageId } = await call(b, 'send', { target, body: 'expire-proof' })
  await until(() => delivery(messageId, a).state === 'failed')
  assert.ok(host.elapsed >= 2000 && host.elapsed < 10000, String(host.elapsed))
  assert.equal(prompts.length, 0)
})

test('Desktop distinguishes definite native rejections from ambiguous responses without leaking details', async t => {
  const { a, b, ready, show, call, Server, delivery, frames } = await fixture(t)
  show(a); await ready(a)
  const target = (await call(a, 'join')).shortcode
  show(b, [a, b]); await ready(b); await call(b, 'join')
  for (const [status, tag, state] of [[404, 'SessionNotFoundError', 'failed'], [409, 'ConflictError', 'failed'],
    [500, 'ConflictError', 'unknown'], [400, 'private-tag', 'unknown']]) {
    Server.RequestAsync = async () => ({ status, json: { _tag: tag, message: 'private-error' } })
    const { messageId } = await call(b, 'send', { target, body: 'case ' + status })
    const evidence = state === 'failed' ? 'opencode-queue-rejected' : 'opencode-queue-result-unknown'
    await until(() => delivery(messageId, a).detail === evidence)
    assert.equal(delivery(messageId, a).state, state)
    assert.equal(delivery(messageId, a).attemptCount, 1)
  }
  assert.doesNotMatch(frames.join(''), /private-tag|private-error/)
})

test('Desktop rejects a delayed dispatch after closing and reopening the same tab', async t => {
  const { a, b, show, ready, get, call, delivery, prompts, host } = await fixture(t)
  show(a); await ready(a)
  const target = (await call(a, 'join')).shortcode
  show(b, [a, b]); await ready(b); await call(b, 'join')
  let release
  host.intercept = (chunk, send) => {
    if (!chunk.includes('hold-dispatch')) return false
    release = send
    return true
  }
  const { messageId } = await call(b, 'send', { target, body: 'hold-dispatch' })
  await until(() => release)
  const generation = get(a).generation
  show(b); show(a, [a, b]); release()
  await until(() => delivery(messageId, a).state === 'failed')
  await until(() => get(a).generation > generation && get(a).online)
  assert.equal(prompts.length, 0)
  assert.equal((await ready(a)).shortcode, target)
})

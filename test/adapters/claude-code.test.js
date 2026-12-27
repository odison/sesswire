import assert from 'node:assert/strict'
import test from 'node:test'
import { register } from '../../src/adapters/claude-code/hooks/register.js'
import { Router } from '../../src/core/router.js'
import { Store } from '../../src/core/store.js'
import { createRouterServer } from '../../src/transport/server.js'

const ids = {
  a: '11111111-1111-4111-8111-111111111111',
  b: '22222222-2222-4222-8222-222222222222'
}
const target = '@ABC23'
const other = '@DEF45'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(check, message) {
  for (let index = 0; index < 100; index++) {
    if (await check()) return
    await sleep(10)
  }
  assert.fail(message)
}

function host() {
  const host = {}
  const hooks = new Map()
  const registered = []
  const sessions = new Map()
  const calls = []
  const barriers = []
  const pollQueue = []
  const claims = new Map()
  const starts = new Set()
  const cancelled = new Set()
  const results = []
  let unavailable = false
  let currentId = ids.a
  let pollCount = 0
  const timers = new Map()
  let submitAnswer = { text: 'accepted' }
  let holdSubmit = false
  let releaseSubmit
  const base = 'http://127.0.0.1:14567'
  const env = { LOCALAPPDATA: 'C:/test', SESSWIRE_URL: base, SESSWIRE_TOKEN: 'x'.repeat(40), SESSWIRE_NAMESPACE: 'claude-main' }
  const files = new Map()
  const reads = []
  const warnings = []
  const refreshes = []
  let now = 0
  register((name, matcher, handler) => {
    if (name === 'tool.call') hooks.set(matcher.tool, handler)
    else if (name === 'ui.render') hooks.set(matcher.component, handler)
    else hooks.set(name, matcher)
  })
  const $ = {
    session: { id: async () => currentId, info: async () => ({ platform: 'windows' }) },
    env: { get: async name => env[name] ?? null },
    ui: { toast: async text => warnings.push(text), invalidate: name => refreshes.push(name) },
    fs: { read: async path => {
      reads.push(path)
      if (!files.has(path)) throw new Error('file not found')
      return files.get(path)
    }, exists: async path => files.has(path) },
    tool: { register: async item => { registered.push(item) } },
    clock: { now: async () => now, every: (ms, fn) => { assert.ok([1000, 5000].includes(ms)); timers.set(ms, fn); if (ms === 1000) host.tick = fn; if (ms === 5000) host.heartbeat = fn; return { cancel() { timers.delete(ms) } } } },
    http: { fetch: async (url, init) => {
      assert.ok(init.timeoutMs > 0 && init.timeoutMs <= 2000)
      assert.equal(init.redirect, 'manual')
      assert.equal(init.headers.authorization, 'Bearer ' + 'x'.repeat(40))
      const path = new URL(url).pathname
      const payload = JSON.parse(init.body)
      calls.push({ path, payload, url })
      if (unavailable) throw new Error('router-unavailable')
      const barrier = barriers.find(item => !item.used && item.path === path)
      if (barrier) { barrier.used = true; barrier.arrive(); await barrier.wait }
      if (path === '/v1/session/observe') {
        const key = payload.nativeId
        let session = sessions.get(key)
        if (!session) {
          session = { address: 'address-' + key, product: payload.product, namespace: payload.namespace, nativeId: key, runtimeId: payload.runtimeId, shortcode: key === ids.a ? target : other, joined: false, online: true, bindingId: '55555555-5555-4555-8555-555555555555', generation: 1 }
          sessions.set(key, session)
        }
        if (session.online && session.runtimeId !== payload.runtimeId) return fail(409, 'active-runtime-binding')
        if (!session.online) { session.online = true; session.runtimeId = payload.runtimeId; session.generation++; session.bindingId = '99999999-9999-4999-8999-999999999999' }
        return ok({ session })
      }
      const session = sessions.get(payload.nativeId)
      if (path === '/v1/session/heartbeat') {
        if (!session?.online || session.bindingId !== payload.bindingId || session.generation !== payload.generation || session.runtimeId !== payload.runtimeId) return fail(409, 'stale-runtime-binding')
        return ok({ session })
      }
      if (path === '/v1/session/offline') {
        if (session.bindingId !== payload.bindingId || session.generation !== payload.generation || session.runtimeId !== payload.runtimeId) return fail(409, 'stale-runtime-binding')
        session.online = false
        return ok({ offline: true })
      }
      if (path === '/v1/session/join') {
        if (payload.automatic && host.legacy) return fail(400, 'invalid-fields')
        if (!payload.automatic || !session.left) { session.joined = true; session.left = false }
        return ok({ session })
      }
      if (path === '/v1/session/leave') {
        session.joined = false
        session.left = true
        for (const claimed of claims.values()) {
          if (claimed.message.recipientAddress === session.address && !starts.has(claimed.attempt.id)) cancelled.add(claimed.attempt.id)
        }
        return ok({ session })
      }
      if (path === '/v1/sessions/list') return ok({ sessions: [...sessions.values()].filter(value => value.joined && (payload.shortcode === null || value.shortcode.toLowerCase() === payload.shortcode.toLowerCase())) })
      if (path === '/v1/message/send') {
        if (!session.joined) return fail(409, 'session-not-joined')
        return ok({ accepted: true, messageId: payload.requestId, recipientCount: 1 })
      }
      if (path === '/v1/message/reply') {
        if (!session.joined) return fail(409, 'session-not-joined')
        return ok({ accepted: true, messageId: payload.requestId, replyTo: payload.replyTo, recipientCount: 1 })
      }
      if (path === '/v1/message/status') return ok({ id: payload.messageId, deliveries: [] })
      if (path === '/v1/adapter/claim') {
        pollCount++
        if (!session?.online || session.runtimeId !== payload.runtimeId || session.bindingId !== payload.bindingId || session.generation !== payload.generation) return fail(409, 'stale-runtime-binding')
        let claimed = claims.get(payload.requestId)
        if (claimed && (cancelled.has(claimed.attempt.id) || claimed.attempt.bindingId !== session.bindingId || claimed.attempt.generation !== session.generation)) return fail(409, 'claim-no-longer-active')
        if (!claimed) {
          claimed = pollQueue.shift() ?? { message: null }
          if (claimed.message) { claimed.attempt.requiresStart = true; claims.set(payload.requestId, claimed) }
        }
        return ok(claimed)
      }
      if (path === '/v1/adapter/start') {
        if (!session?.online || !session.joined || session.bindingId !== payload.bindingId || session.generation !== payload.generation || session.runtimeId !== payload.runtimeId) return fail(409, 'stale-runtime-binding')
        const claimed = [...claims.values()].find(value => value.attempt.id === payload.attemptId)
        if (!claimed || cancelled.has(payload.attemptId) || claimed.attempt.bindingId !== payload.bindingId || claimed.attempt.generation !== payload.generation) return fail(409, 'attempt-binding-mismatch')
        starts.add(payload.attemptId)
        return ok({ started: true })
      }
      if (path === '/v1/adapter/result') {
        if (!starts.has(payload.attemptId)) return fail(409, 'attempt-binding-mismatch')
        if (!results.some(value => value.attemptId === payload.attemptId)) results.push(payload)
        return ok({ recorded: true })
      }
      throw new Error('Unexpected path ' + path)
    } },
    prompt: { submit: async value => {
      calls.push({ path: 'prompt.submit', payload: value })
      if (holdSubmit) await new Promise(resolve => { releaseSubmit = resolve })
      if (submitAnswer instanceof Error) throw submitAnswer
      return submitAnswer
    } }
  }
  host.setId = value => { currentId = value }
  host.legacy = false
  host.env = env
  host.files = files
  host.reads = reads
  host.warnings = warnings
  host.refreshes = refreshes
  host.render = (props = {}, next = event => event) => hooks.get('StatusLine')?.($, { component: 'StatusLine', props }, next)
  host.line = (text = null, props) => host.render({ text, ...props })?.props?.text
  host.complete = event => hooks.get('turn.complete')?.($, event, value => value)
  host.advance = ms => { now += ms }
  host.push = value => pollQueue.push(value)
  host.results = results
  host.calls = calls
  host.registered = registered
  host.sessions = sessions
  host.setSubmitAnswer = value => { submitAnswer = value }
  host.hold = () => { holdSubmit = true }
  host.release = () => { holdSubmit = false; releaseSubmit?.() }
  host.pollCount = () => pollCount
  host.setUnavailable = value => { unavailable = value }
  host.dropResponses = (path, count = 1) => {
    const fetch = $.http.fetch
    $.http.fetch = async (url, init) => {
      const response = await fetch(url, init)
      if (url === base + path && count-- > 0) throw new Error('response-lost')
      return response
    }
  }
  host.barrier = path => {
    let arrive
    let release
    const arrived = new Promise(resolve => { arrive = resolve })
    const wait = new Promise(resolve => { release = resolve })
    barriers.push({ path, arrive, wait, used: false })
    return { arrived, release }
  }
  host.responseBarrier = path => {
    const fetch = $.http.fetch
    let arrive
    let release
    let used = false
    const arrived = new Promise(resolve => { arrive = resolve })
    const wait = new Promise(resolve => { release = resolve })
    $.http.fetch = async (url, init) => {
      const response = await fetch(url, init)
      if (!used && url === base + path) { used = true; arrive(); await wait }
      return response
    }
    return { arrived, release }
  }
  host.hasTimer = ms => timers.has(ms)
  host.$ = $
  host.call = async (name, args = {}) => hooks.get('mcp__sesswire__' + name)($, args)
  host.start = async (event = {}) => hooks.get('session.start')($, event, async value => value)
  host.end = async (sessionId = ids.a, reason = 'exit') => hooks.get('session.end')($, { sessionId, reason }, async value => value)
  host.classicStart = async (event = {}) => hooks.get('classic.SessionStart')($, event, async value => value)
  function ok(value) {
    const omitLeft = host.legacy ? (key, field) => key === 'left' ? undefined : field : undefined
    return { ok: true, status: 200, text: JSON.stringify(value, omitLeft) }
  }
  function fail(status, error) { return { ok: false, status, text: JSON.stringify({ error }) } }
  return host
}

const interactive = { isInteractive: true, surface: 'terminal' }
const enabled = JSON.stringify({ version: 1, products: { claude: { autoJoin: true } }, changes: [] })
const settle = () => new Promise(resolve => setImmediate(resolve))
function installed() {
  const fake = host()
  fake.files.set('C:/test/Sesswire/integrations.json', enabled)
  return fake
}

test('Claude renders the cached address synchronously and leaves the original text and props intact', async () => {
  const fake = installed()
  const gate = fake.barrier('/v1/session/observe')
  await fake.start(interactive)
  await gate.arrived
  const text = '\x1b[36mwork\x1b[0m\n  branch  '
  const props = Object.freeze({ text, maxRows: 3, columns: 40, isWorking: true })
  try {
    const calls = fake.calls.length
    const reads = fake.reads.length
    assert.deepEqual(fake.render(props), { component: 'StatusLine', props: { ...props, text: text + '\n◌ SW 连接中' } })
    assert.equal(fake.line(), '◌ SW 连接中')
    assert.equal(fake.calls.length, calls)
    assert.equal(fake.reads.length, reads)
  } finally { gate.release() }
  await settle()
  assert.equal(fake.line(), '● SW ' + target)
  assert.equal(fake.line('', { isManaged: true, maxRows: 1 }), '● SW ' + target)
  assert.equal(fake.line(text, { maxRows: 2 }), text)
  assert.equal(fake.line(null, { maxRows: 0 }), null)
  assert.equal(fake.line(text, { columns: 5 }), text)
  assert.equal(fake.line(text + '\n'), text + '\n● SW ' + target)
  const bad = { text, get maxRows() { throw new Error('bad viewport') } }
  assert.equal(fake.render(bad).props, bad)
  const invalidations = fake.refreshes.length
  assert.ok(invalidations && fake.refreshes.every(x => x === 'ui.render'))
  fake.tick()
  await settle()
  assert.equal(fake.refreshes.length, invalidations, 'unchanged heartbeat should not redraw')
})

test('Claude refreshes membership, nickname and transfer from trusted responses without waiting for a poll', async () => {
  const fake = host()
  await fake.start(interactive)
  await settle()
  assert.equal(fake.line(), '– SW 未加入')
  await fake.call('join')
  assert.equal(fake.line(), '● SW ' + target)
  const fetch = fake.$.http.fetch
  fake.$.http.fetch = async (url, init) => {
    const session = fake.sessions.get(ids.a)
    if (url.endsWith('/rename')) {
      session.nickname = '始皇9527'
      return { ok: true, text: JSON.stringify({ shortcode: target, nickname: session.nickname }) }
    }
    if (url.endsWith('/transfer')) {
      session.nickname = null
      return { ok: true, text: JSON.stringify({ holder: target, recipient: other, nickname: '始皇9527' }) }
    }
    return fetch(url, init)
  }
  const before = fake.refreshes.length
  await fake.call('rename', { nickname: '始皇' })
  assert.equal(fake.line(), '● SW 始皇9527 ' + target)
  await fake.call('leave')
  assert.equal(fake.line(), '– SW 始皇9527 ' + target + ' 已退出')
  await fake.call('transfer_nickname', { recipient: other })
  assert.equal(fake.line(), '– SW ' + target + ' 已退出')
  assert.ok(fake.refreshes.length >= before + 3)
  const session = fake.sessions.get(ids.a)
  session.nickname = '\x1b[31m李\n白\x1b[0m\x1b]0;SECRET\x07\u202e'
  fake.heartbeat()
  await settle()
  assert.equal(fake.line(), '– SW 李白 ' + target + ' 已退出')
  assert.equal(fake.line('work', { columns: 19 }), 'work\n– SW ' + target + ' 已退出')
})

test('Claude hides a stale binding before re-observation, then shows conflict, outage and recovery', async () => {
  const fake = installed()
  await fake.start(interactive)
  await settle()
  const session = fake.sessions.get(ids.a)
  const before = fake.refreshes.length
  session.runtimeId = 'another-window'
  fake.heartbeat()
  await settle()
  const offline = '○ SW ' + target + ' 已断开'
  assert.equal(fake.line(), offline)
  assert.ok(fake.refreshes.length > before)
  const gate = fake.barrier('/v1/session/observe')
  fake.tick()
  await gate.arrived
  try { assert.equal(fake.line(), offline) } finally { gate.release() }
  await settle()
  assert.equal(fake.line(), '◌ SW ' + target + ' 连接中')
  session.online = false
  fake.advance(31000)
  fake.tick()
  await settle()
  assert.equal(fake.line(), '● SW ' + target)
  fake.setUnavailable(true)
  fake.tick()
  await settle()
  assert.equal(fake.line('work'), 'work\n' + offline)
  fake.setUnavailable(false)
  fake.advance(5000)
  fake.tick()
  await settle()
  assert.equal(fake.line(), '● SW ' + target)
  assert.equal(fake.calls.filter(x => x.path.endsWith('/join')).length, 1)
})

test('Claude isolates windows, ignores child completion and clears the old display before releasing it', async () => {
  const a = installed()
  const b = installed()
  b.setId(ids.b)
  await Promise.all([a.start(interactive), b.start(interactive)])
  await settle()
  assert.equal(a.line(), '● SW ' + target)
  assert.equal(b.line(), '● SW ' + other)
  const count = a.refreshes.length
  await a.complete({ agentId: ids.b, sessionId: ids.b })
  assert.equal(a.refreshes.length, count)
  assert.equal(a.line(), '● SW ' + target)
  const gate = a.barrier('/v1/session/offline')
  const ending = a.end(ids.a, 'clear')
  await gate.arrived
  try { assert.equal(a.line(), '◌ SW 连接中') } finally { gate.release() }
  await ending
  a.setId(ids.b)
  a.tick()
  await settle()
  assert.equal(a.line(), '● SW ' + other)
  await a.end(ids.a, 'prompt_input_exit')
  assert.equal(a.line(), '● SW ' + other)
  await a.end(ids.b)
  assert.equal(a.line('original'), 'original')
  assert.equal(b.line(), '● SW ' + other)
})

async function switchClaude(fake, from, to, reason) {
  await fake.end(from, reason)
  fake.setId(to)
  fake.tick()
  await settle()
}

function queueForA(fake) {
  const { address, bindingId, generation } = fake.sessions.get(ids.a)
  fake.push({ attempt: { id: '44444444-4444-4444-8444-444444444444', bindingId, generation },
    message: { id: '66666666-6666-4666-8666-666666666666', senderShortcode: other, recipientAddress: address, body: 'only for A' } })
}

test('Claude /resume restores the same address only after the host switches away and back', async () => {
  const fake = installed()
  await fake.start(interactive)
  await settle()
  const original = { ...fake.sessions.get(ids.a) }
  const delayed = fake.responseBarrier('/v1/session/heartbeat')
  fake.heartbeat()
  await delayed.arrived
  fake.sessions.get(ids.a).nickname = '始皇'
  const offline = fake.barrier('/v1/session/offline')
  const end = fake.end(ids.a, 'clear')
  await offline.arrived
  const count = fake.calls.length
  fake.tick()
  fake.heartbeat()
  assert.ok((await fake.call('identity')).deny)
  await settle()
  assert.equal(fake.calls.length, count, 'the host still reports A during clear')
  assert.equal(fake.line(), '◌ SW 连接中')
  fake.setId(ids.b)
  fake.tick()
  await settle()
  assert.equal(fake.line(), '● SW ' + other)
  offline.release()
  await end
  fake.heartbeat()
  await settle()
  assert.equal(fake.calls.at(-1).path, '/v1/session/heartbeat')
  assert.equal(fake.calls.at(-1).payload.nativeId, ids.b)
  await fake.end(ids.b, 'resume')
  assert.equal(fake.line(), '◌ SW 连接中')
  fake.tick()
  await settle()
  assert.equal(fake.sessions.get(ids.b).online, false)
  fake.setId(ids.a)
  fake.tick()
  await settle()
  assert.equal(fake.line('original'), 'original\n● SW 始皇 ' + target)
  const resumed = { ...fake.sessions.get(ids.a) }
  assert.equal(resumed.address, original.address)
  assert.notEqual(resumed.bindingId, original.bindingId)
  assert.equal(fake.calls.filter(x => x.path.endsWith('/join')).length, 2)
  delayed.release()
  await settle()
  assert.equal(fake.line(), '● SW 始皇 ' + target)
  fake.setId(ids.b)
  assert.ok((await fake.call('identity')).deny, 'resuming A must not lift B’s end guard')
  fake.setId(ids.a)
  queueForA(fake)
  fake.tick()
  await settle()
  assert.equal(fake.results[0].outcome, 'accepted')
  assert.equal(fake.results[0].bindingId, resumed.bindingId)
  assert.equal(fake.calls.filter(x => x.path === 'prompt.submit').length, 1)
  await fake.end(ids.a)
  const calls = fake.calls.length
  fake.setId(ids.b)
  fake.tick()
  fake.heartbeat()
  await settle()
  assert.equal(fake.line('original'), 'original')
  assert.equal(fake.calls.length, calls)
})

test('Claude /resume preserves leave and can be confirmed by a new native tool call', async () => {
  const fake = installed()
  await fake.start(interactive)
  await settle()
  await fake.call('leave')
  await switchClaude(fake, ids.a, ids.b, 'clear')
  await fake.end(ids.b, 'resume')
  fake.setId(ids.a)
  const response = await fake.call('identity')
  assert.ok(response.result)
  assert.equal(JSON.parse(response.result).left, true)
  const count = fake.pollCount()
  fake.tick()
  await settle()
  assert.equal(fake.line(), '– SW ' + target + ' 已退出')
  assert.equal(fake.calls.filter(x => x.path.endsWith('/join')).length, 2)
  assert.equal(fake.pollCount(), count)
})

test('Claude restores a same-ID /resume only after its matching host resume event', async () => {
  const fake = installed()
  await fake.start(interactive)
  await settle()
  const original = { ...fake.sessions.get(ids.a) }
  const joins = fake.calls.filter(call => call.path.endsWith('/join')).length
  await fake.end(ids.a, 'resume')
  assert.equal(fake.line(), '◌ SW 连接中')
  assert.equal(fake.sessions.get(ids.a).online, false)

  await fake.classicStart({ source: 'clear', session_id: ids.a })
  await fake.classicStart({ source: 'resume', session_id: ids.b })
  await fake.classicStart({ source: 'resume', session_id: ids.a, agent_id: 'subagent-1' })
  fake.tick()
  await settle()
  assert.equal(fake.line(), '◌ SW 连接中', 'unmatched and subagent events do not restore the same ID')
  assert.equal(fake.sessions.get(ids.a).online, false)

  const event = { source: 'resume', session_id: ids.a }
  assert.equal(await fake.classicStart(event), event)
  fake.tick()
  await settle()
  const resumed = fake.sessions.get(ids.a)
  assert.equal(fake.line(), '● SW ' + target)
  assert.equal(resumed.address, original.address)
  assert.notEqual(resumed.bindingId, original.bindingId)
  assert.equal(resumed.joined, original.joined)
  assert.equal(fake.calls.filter(call => call.path.endsWith('/join')).length, joins)

  queueForA(fake)
  fake.tick()
  await settle()
  assert.equal(fake.results.length, 1)
  assert.equal(fake.results[0].outcome, 'accepted')
  assert.equal(fake.calls.filter(call => call.path === 'prompt.submit').length, 1)
})

test('Claude ignores a resume event before the matching end and preserves a leave on self-resume', async () => {
  const fake = installed()
  await fake.start(interactive)
  await settle()
  await fake.call('leave')
  const event = { source: 'resume', session_id: ids.a }
  await fake.classicStart(event)
  await fake.end(ids.a, 'resume')
  const count = fake.pollCount()
  fake.tick()
  await settle()
  assert.equal(fake.line(), '◌ SW 连接中')
  assert.equal(fake.sessions.get(ids.a).online, false)

  await fake.classicStart(event)
  fake.tick()
  await settle()
  assert.equal(fake.line(), '– SW ' + target + ' 已退出')
  assert.equal(fake.sessions.get(ids.a).left, true)
  assert.equal(fake.calls.filter(call => call.path.endsWith('/join')).length, 1)
  assert.equal(fake.pollCount(), count)
})

for (const [first, last] of [['resume', 'clear'], ['clear', 'resume']]) {
  test('Claude uses the latest switch reason for /' + first + ' followed by /' + last, async () => {
    const fake = installed()
    await fake.start(interactive)
    await settle()
    await fake.end(ids.a, first)
    await fake.end(ids.a, last)
    await fake.classicStart({ source: 'resume', session_id: ids.a })
    fake.tick()
    await settle()
    assert.equal(fake.sessions.get(ids.a).online, last === 'resume')
    assert.equal(fake.line(), last === 'resume' ? '● SW ' + target : '◌ SW 连接中')
  })
}

test('Claude discards a stale different-ID read and ignores late ends for an inactive session', async () => {
  const fake = installed()
  await fake.start(interactive)
  await settle()
  await fake.end(ids.a, 'clear')
  const getId = fake.$.session.id
  let release
  fake.$.session.id = () => new Promise(resolve => { release = () => resolve(ids.b) })
  fake.tick()
  await settle()
  fake.$.session.id = getId
  await fake.end(ids.a, 'resume')
  release()
  await settle()
  assert.equal(fake.sessions.has(ids.b), false)
  assert.equal(fake.line(), '◌ SW 连接中')

  fake.setId(ids.b)
  fake.tick()
  await settle()
  assert.equal(fake.line(), '● SW ' + other)
  await fake.end(ids.b, 'resume')
  await fake.classicStart({ source: 'resume', session_id: ids.b })
  await fake.end(ids.a, 'clear')
  fake.tick()
  await settle()
  assert.equal(fake.line(), '● SW ' + other)
  assert.equal(fake.sessions.get(ids.a).online, false)
})

test('Claude same-ID /resume cannot be confirmed by an ID read that started before the resume event', async () => {
  const fake = installed()
  await fake.start(interactive)
  await settle()
  await fake.end(ids.a, 'resume')

  const getId = fake.$.session.id
  let release
  fake.$.session.id = () => new Promise(resolve => { release = () => resolve(ids.a) })
  fake.tick()
  await settle()
  assert.equal(typeof release, 'function')
  await fake.classicStart({ source: 'resume', session_id: ids.a })
  release()
  await settle()
  assert.equal(fake.line(), '◌ SW 连接中')
  assert.equal(fake.sessions.get(ids.a).online, false)

  fake.$.session.id = getId
  fake.tick()
  await settle()
  assert.equal(fake.line(), '● SW ' + target)
  assert.equal(fake.sessions.get(ids.a).online, true)
})

test('Claude repeated same-ID /resume end revokes an earlier resume event permit', async () => {
  const fake = installed()
  await fake.start(interactive)
  await settle()
  await fake.end(ids.a, 'resume')
  await fake.classicStart({ source: 'resume', session_id: ids.a })

  const getId = fake.$.session.id
  let release
  fake.$.session.id = () => new Promise(resolve => { release = () => resolve(ids.a) })
  fake.tick()
  await settle()
  assert.equal(typeof release, 'function')

  await fake.end(ids.a, 'resume')
  release()
  await settle()
  assert.equal(fake.line(), '◌ SW 连接中')
  assert.equal(fake.sessions.get(ids.a).online, false)

  await fake.classicStart({ source: 'resume', session_id: ids.a })
  fake.$.session.id = getId
  fake.tick()
  await settle()
  assert.equal(fake.line(), '● SW ' + target)
  assert.equal(fake.sessions.get(ids.a).online, true)
})

test('Claude same-ID /resume event can be confirmed by a fresh tool call', async () => {
  const fake = installed()
  await fake.start(interactive)
  await settle()
  await fake.end(ids.a, 'resume')
  await fake.classicStart({ source: 'resume', session_id: ids.a })
  const response = await fake.call('identity')
  assert.equal(JSON.parse(response.result).online, true)
  assert.equal(fake.line(), '● SW ' + target)
})

test('Claude /clear never grants same-ID resume permission', async () => {
  const fake = installed()
  await fake.start(interactive)
  await settle()
  await fake.end(ids.a, 'clear')
  await fake.classicStart({ source: 'resume', session_id: ids.a })
  fake.tick()
  await settle()
  assert.equal(fake.line(), '◌ SW 连接中')
  assert.equal(fake.sessions.get(ids.a).online, false)
})

test('Claude exit after a resume event closes the session without reviving its binding', async () => {
  const fake = installed()
  await fake.start(interactive)
  await settle()
  await fake.end(ids.a, 'resume')
  await fake.classicStart({ source: 'resume', session_id: ids.a })
  await fake.end(ids.a, 'prompt_input_exit')
  fake.tick()
  await settle()
  assert.equal(fake.line('original'), 'original')
  assert.equal(fake.sessions.get(ids.a).online, false)
  assert.equal(fake.calls.filter(call => call.path.endsWith('/observe')).length, 1)
})

test('Claude /resume cannot share a binding with a delayed first observation of A', async () => {
  const fake = installed()
  const delayed = fake.responseBarrier('/v1/session/observe')
  await fake.start(interactive)
  await delayed.arrived
  const first = { ...fake.sessions.get(ids.a) }
  await switchClaude(fake, ids.a, ids.b, 'clear')
  await switchClaude(fake, ids.b, ids.a, 'resume')
  const observations = fake.calls.filter(x => x.path.endsWith('/observe') && x.payload.nativeId === ids.a)
  delayed.release()
  await settle()
  assert.equal(observations.length, 2)
  assert.notEqual(observations[1].payload.runtimeId, first.runtimeId)
  assert.equal(fake.sessions.get(ids.a).online, false, 'old observation released its exact lease')
  fake.advance(30001)
  fake.tick()
  await settle()
  assert.equal(fake.line(), '● SW ' + target)
  assert.equal(fake.calls.filter(x => x.path.endsWith('/join') && x.payload.nativeId === ids.a).length, 1)
})

test('Claude /resume fences old callbacks even if the host returns the same ID again', async () => {
  const fake = installed()
  await fake.start(interactive)
  await settle()
  const old = fake.responseBarrier('/v1/session/observe')
  const leave = fake.call('leave')
  await old.arrived
  const beat = fake.barrier('/v1/session/heartbeat')
  fake.heartbeat()
  await beat.arrived
  await switchClaude(fake, ids.a, ids.b, 'clear')
  await switchClaude(fake, ids.b, ids.a, 'resume')
  old.release()
  beat.release()
  assert.ok((await leave).deny)
  await settle()
  assert.equal(fake.line(), '● SW ' + target)
  assert.equal(fake.sessions.get(ids.a).online, true)
  assert.equal(fake.calls.some(x => x.path.endsWith('/leave')), false)
})

test('Claude closes on exit while the host is switching, before the first poll of B', async () => {
  const fake = installed()
  await fake.start(interactive)
  await settle()
  await fake.end(ids.a, 'clear')
  fake.setId(ids.b)
  await fake.end(ids.b, 'prompt_input_exit')
  assert.equal(fake.hasTimer(1000), false)
  assert.equal(fake.hasTimer(5000), false)
  const calls = fake.calls.length
  fake.setId(ids.a)
  fake.tick()
  fake.heartbeat()
  await settle()
  assert.equal(fake.calls.length, calls)
  assert.equal(fake.line('original'), 'original')
})

test('Claude /resume does not repeat an acknowledged unknown after the pre-submit ID check returns', async () => {
  const fake = installed()
  await fake.start(interactive)
  await settle()
  queueForA(fake)
  const getId = fake.$.session.id
  let release
  fake.$.session.id = async () => {
    if (fake.calls.some(x => x.path.endsWith('/start'))) {
      fake.$.session.id = getId
      return new Promise(resolve => { release = resolve })
    }
    return getId()
  }
  fake.tick()
  await settle()
  assert.ok(release)
  await switchClaude(fake, ids.a, ids.b, 'clear')
  await switchClaude(fake, ids.b, ids.a, 'resume')
  assert.equal(fake.results[0]?.outcome, 'unknown')
  release(ids.a)
  await settle()
  assert.equal(fake.calls.filter(x => x.path.endsWith('/result')).length, 1)
  assert.equal(fake.calls.some(x => x.path === 'prompt.submit'), false)
  assert.equal(fake.line(), '● SW ' + target)
})

test('Claude /resume keeps old start, native submission and result tied to their original attempt', async t => {
  for (const phase of ['start', 'submitting', 'result']) await t.test(phase, async () => {
    const fake = installed()
    await fake.start(interactive)
    await settle()
    const first = { ...fake.sessions.get(ids.a) }
    queueForA(fake)
    const gate = phase === 'start' ? fake.responseBarrier('/v1/adapter/start') : null
    if (phase === 'submitting') fake.hold()
    if (phase === 'result') {
      fake.setSubmitAnswer(new Error('ambiguous'))
      fake.dropResponses('/v1/adapter/result', 2)
    }
    fake.tick()
    await settle()
    if (gate) await gate.arrived
    await switchClaude(fake, ids.a, ids.b, 'clear')
    assert.equal(fake.line(), '● SW ' + other)
    await switchClaude(fake, ids.b, ids.a, 'resume')
    assert.equal(fake.line(), '● SW ' + target)
    gate?.release()
    fake.release()
    await settle()
    fake.tick()
    await settle()
    assert.equal(fake.results.length, 1)
    const result = fake.results[0]
    assert.equal(result.runtimeId, first.runtimeId)
    assert.equal(result.bindingId, first.bindingId)
    assert.equal(result.nativeId, ids.a)
    assert.equal(result.outcome, phase === 'submitting' ? 'accepted' : 'unknown')
    for (const call of fake.calls.filter(x => x.path.endsWith('/result'))) assert.deepEqual(call.payload, result)
    assert.equal(fake.calls.filter(x => x.path === 'prompt.submit').length, phase === 'start' ? 0 : 1)
    assert.equal(fake.calls.filter(x => x.path.endsWith('/start')).length, 1)
  })
})

test('Claude never republishes an earlier heartbeat over a completed leave', async () => {
  const fake = installed()
  await fake.start(interactive)
  await settle()
  const gate = fake.responseBarrier('/v1/session/heartbeat')
  fake.heartbeat()
  await gate.arrived
  try { await fake.call('leave') } finally { gate.release() }
  await settle()
  assert.equal(fake.line(), '– SW ' + target + ' 已退出')
})

test('Claude UI failures cannot interrupt startup or tools and a bad config never displays credentials', async () => {
  const fake = installed()
  fake.$.ui.invalidate = () => { throw new Error('no surface') }
  await fake.start(interactive)
  await settle()
  assert.equal(fake.line(), '● SW ' + target)
  fake.$.ui.invalidate = async () => { throw new Error('closed surface') }
  assert.equal(JSON.parse((await fake.call('leave')).result).left, true)
  await fake.end()
  const invalid = installed()
  delete invalid.env.SESSWIRE_NAMESPACE
  invalid.files.set('C:/test/Sesswire/router.json', '{' + invalid.env.SESSWIRE_TOKEN)
  await invalid.start(interactive)
  assert.equal(invalid.line('orig'), 'orig\n○ SW 已断开')
  const quiet = installed()
  await quiet.start({ isInteractive: false })
  assert.equal(quiet.line('orig'), 'orig')
  assert.deepEqual(quiet.refreshes, [])
})

test('Claude starts receiving before first input, shares the main identity and honors leave across reconnect and clear', async () => {
  const fake = installed()
  await fake.start(interactive)
  await settle()
  assert.equal(fake.pollCount(), 1)
  assert.equal(fake.calls.find(call => call.path === '/v1/session/join').payload.automatic, true)
  assert.deepEqual(fake.reads, ['C:/test/Sesswire/integrations.json'])
  assert.ok((await fake.call('sessions', { agentId: ids.b })).result)
  assert.deepEqual([...fake.sessions.keys()], [ids.a])
  assert.equal(JSON.parse((await fake.call('leave')).result).left, true)
  fake.sessions.get(ids.a).online = false
  fake.tick()
  await settle()
  fake.tick()
  await settle()
  assert.equal(fake.sessions.get(ids.a).online, true)
  assert.equal(fake.sessions.get(ids.a).joined, false)
  await fake.end(ids.a, 'clear')
  fake.setId(ids.b)
  fake.tick()
  await settle()
  assert.equal(fake.sessions.get(ids.b).joined, true)
  assert.deepEqual(fake.calls.filter(call => call.path === '/v1/session/join').map(call => call.payload.nativeId), [ids.a, ids.b])
  assert.equal(fake.calls.some(call => call.path === 'prompt.submit'), false)
})

test('Claude requires an interactive main session and a valid v1 boolean opt-in', async () => {
  for (const event of [{}, { isInteractive: false }, { ...interactive, agentId: 'child' }]) {
    const fake = installed()
    await fake.start(event)
    if (fake.hasTimer(1000)) fake.tick()
    await settle()
    assert.equal(fake.calls.some(call => call.path === '/v1/session/join'), false)
  }
  for (const value of [undefined, '{', enabled.replace('1', '2'), enabled.replace('true', '"true"'), enabled.replace('claude', 'codex')]) {
    const fake = host()
    if (value !== undefined) fake.files.set('C:/test/Sesswire/integrations.json', value)
    await fake.start(interactive)
    await settle()
    assert.equal(fake.sessions.get(ids.a)?.joined, false)
    assert.equal(fake.calls.some(call => call.path === '/v1/session/join'), false)
  }
})

test('Claude reads only the local token and install preference when env is absent, and retries a missing token', async () => {
  const fake = host()
  fake.env.LOCALAPPDATA = fake.env.SESSWIRE_URL = fake.env.SESSWIRE_NAMESPACE = fake.env.SESSWIRE_TOKEN = null
  fake.env.HOME = '/home/example'
  fake.$.session.info = async () => ({ platform: 'macos' })
  const root = '/home/example/Library/Application Support/Sesswire/'
  fake.files.set(root + 'integrations.json', enabled)
  await fake.start(interactive)
  await settle()
  assert.equal(fake.registered.length, 9)
  assert.deepEqual(fake.reads, [root + 'integrations.json', root + 'router.token'])
  assert.equal(fake.calls.length, 0)
  fake.files.set(root + 'router.token', 'x'.repeat(40) + '\n')
  fake.advance(1000)
  fake.tick()
  await settle()
  assert.equal(fake.calls[0].url, 'http://127.0.0.1:43129/v1/session/observe') // simulated host, no network
  assert.equal(fake.sessions.get(ids.a).namespace, 'local')
  assert.equal(fake.sessions.get(ids.a).joined, true)
  const bad = installed()
  bad.env.SESSWIRE_URL = 'https://example.invalid'
  await bad.start(interactive)
  await settle()
  assert.equal(bad.calls.length, 0)
})

test('Claude reads router.json only for missing settings and applies each environment override independently', async () => {
  const config = 'C:/test/Sesswire/router.json'
  for (const [url, namespace, port, expected] of [
    [null, null, 65535, 'configured'],
    ['http://127.0.0.1:23456', null, 23456, 'configured'],
    [null, 'from-env', 65535, 'from-env'],
    ['http://127.0.0.1:23456', 'from-env', 23456, 'from-env']
  ]) {
    const fake = installed()
    fake.env.SESSWIRE_URL = url
    fake.env.SESSWIRE_NAMESPACE = namespace
    fake.files.set(config, url && namespace ? '{' : JSON.stringify({
      port: url ? 'invalid' : 65535, namespace: namespace ? null : 'configured'
    }))
    await fake.start(interactive)
    await settle()
    assert.equal(fake.reads.includes(config), !url || !namespace)
    assert.equal(fake.calls[0].url, 'http://127.0.0.1:' + port + '/v1/session/observe')
    assert.equal(fake.sessions.get(ids.a).namespace, expected)
    assert.equal(fake.sessions.get(ids.a).joined, true)
  }
})

test('Claude reports a damaged or inaccessible router.json once and sends no requests', async () => {
  const config = 'C:/test/Sesswire/router.json'
  const valid = { port: 23456, namespace: 'local' }
  const invalid = [null, [], 'text', 42, { port: 1 }, { namespace: 'absent-port' },
    ...[0, 65536, -1, 1.5, '1', 80, 6667].map(port => ({ ...valid, port })),
    ...['', '  ', 'x'.repeat(129), 'bad\0', '\ud800', 14].map(namespace => ({ ...valid, namespace })),
    { ...valid, host: 'example.invalid' }, { ...valid, token: 'never-include' }]
  for (const contents of ['{', 'unreadable', 'unknown', ...invalid.map(value => JSON.stringify(value))]) {
    const fake = installed()
    delete fake.env.SESSWIRE_NAMESPACE
    delete fake.env.SESSWIRE_URL
    fake.files.set(config, contents)
    if (contents === 'unreadable') fake.$.fs.read = async () => { throw new Error('never-include') }
    if (contents === 'unknown') fake.$.fs.exists = async () => { throw new Error('never-include') }
    assert.equal(await fake.start(interactive), interactive)
    await settle()
    assert.equal(fake.registered.length, 9)
    for (const tool of ['join', 'sessions']) assert.equal((await fake.call(tool)).deny, 'router-config-invalid')
    assert.equal(fake.warnings.length, 1)
    assert.match(fake.warnings[0], /router-config-invalid/)
    assert.doesNotMatch(fake.warnings[0], /never-include/)
    assert.equal(fake.hasTimer(1000), false)
    assert.equal(fake.calls.length, 0)
  }
})

test('Claude picks up repaired router settings on session start without reading them during tool calls', async () => {
  const fake = installed()
  const path = 'C:/test/Sesswire/router.json'
  delete fake.env.SESSWIRE_NAMESPACE
  fake.files.set(path, '{' + fake.env.SESSWIRE_TOKEN)
  await fake.start(interactive)
  fake.files.set(path, JSON.stringify({ port: 12345, namespace: 'repaired' }))
  const error = await fake.call('identity')
  assert.equal(error.deny, 'router-config-invalid')
  assert.equal(JSON.stringify([error, fake.warnings]).includes(fake.env.SESSWIRE_TOKEN), false)
  assert.equal(fake.reads.filter(name => name === path).length, 1)
  assert.equal(fake.calls.length, 0)
  await fake.end()
  fake.setId(ids.b)
  await fake.start(interactive)
  await settle()
  assert.equal(fake.calls[0].url, fake.env.SESSWIRE_URL + '/v1/session/observe')
  assert.equal(fake.sessions.get(ids.b).namespace, 'repaired')
  assert.equal(fake.sessions.get(ids.b).joined, true)
})

test('Claude stops automatic join on legacy invalid-fields and warns once without sending a prompt', async () => {
  const fake = installed()
  fake.legacy = true
  await fake.start(interactive)
  await settle()
  fake.tick()
  await settle()
  assert.deepEqual(fake.calls.filter(call => call.path === '/v1/session/join').map(call => call.payload.automatic), [true])
  assert.equal(fake.sessions.get(ids.a).joined, false)
  assert.equal(fake.warnings.length, 1)
  assert.match(fake.warnings[0], /router-upgrade-required/)
  assert.equal(fake.calls.some(call => call.path === 'prompt.submit'), false)
  assert.equal(JSON.parse((await fake.call('identity')).result).left, null)
  const joined = JSON.parse((await fake.call('join')).result)
  assert.equal(joined.joined, true)
  assert.equal(joined.left, null)
  fake.tick()
  await settle()
  assert.equal(fake.pollCount(), 1)
  assert.equal(JSON.parse((await fake.call('leave')).result).left, null)
  assert.equal(JSON.parse((await fake.call('identity')).result).left, null)
  assert.equal(fake.warnings.length, 1)
})

test('Claude keeps retrying automatic joins after a different 400 response', async () => {
  const fake = installed()
  const fetch = fake.$.http.fetch
  let rejected = false
  fake.$.http.fetch = (url, init) => {
    if (!rejected && url.endsWith('/join')) {
      rejected = true
      return { ok: false, status: 400, text: JSON.stringify({ error: 'invalid-identity' }) }
    }
    return fetch(url, init)
  }
  await fake.start(interactive)
  await settle()
  assert.equal(rejected, true)
  assert.equal(fake.pollCount(), 0)
  fake.tick()
  await settle()
  assert.deepEqual(fake.warnings, [])
  assert.equal(fake.calls.find(call => call.path.endsWith('/join')).payload.automatic, true)
  assert.equal(fake.pollCount(), 1)
})

test('Claude honors a successful automatic response reporting a prior exit without starting claims', async () => {
  const fake = installed()
  const blocked = fake.barrier('/v1/session/join')
  await fake.start(interactive)
  await blocked.arrived
  fake.sessions.get(ids.a).left = true
  blocked.release()
  await settle()
  fake.tick()
  await settle()
  assert.equal(fake.pollCount(), 0)
  assert.equal(fake.calls.filter(call => call.path.endsWith('/join')).length, 1)
  assert.deepEqual(JSON.parse((await fake.call('identity')).result), {
    shortcode: target, nickname: null, online: true, joined: false, left: true
  })
})

test('Claude starts without a router, backs off without blocking tools, and retries within 30 seconds', async () => {
  const fake = installed()
  fake.setUnavailable(true)
  await fake.start(interactive)
  await settle()
  assert.equal(fake.calls.length, 1)
  for (const delay of [1000, 2000, 4000, 8000, 16000, 30000]) {
    const calls = fake.calls.length
    fake.advance(delay * 0.8)
    fake.tick()
    fake.heartbeat()
    await settle()
    assert.match((await fake.call('join')).deny, /router-unavailable/)
    assert.equal(fake.calls.length, calls)
    fake.advance(delay * 0.2)
    fake.tick()
    await settle()
    assert.equal(fake.calls.length, calls + 1)
  }
  fake.setUnavailable(false)
  fake.advance(30000)
  fake.tick()
  await settle()
  assert.equal(fake.sessions.get(ids.a).joined, true)
  assert.equal(fake.pollCount(), 1)
})

test('Claude never claims after a delayed auto-join response races explicit leave', async () => {
  const fake = installed()
  const blocked = fake.responseBarrier('/v1/session/join')
  await fake.start(interactive)
  await settle()
  assert.equal(fake.sessions.get(ids.a)?.joined, true)
  await blocked.arrived
  await fake.call('leave')
  blocked.release()
  await settle()
  assert.equal(fake.pollCount(), 0)
  assert.equal(fake.sessions.get(ids.a).joined, false)
})

test('tools derive sender from current native identity and keep /clear identity unjoined', async t => {
  const fake = host()
  await fake.start()
  assert.deepEqual(fake.registered.map(item => item.name), ['identity', 'join', 'leave', 'rename', 'transfer_nickname', 'sessions', 'send', 'reply', 'status'])
  for (const item of fake.registered) assert.equal(Object.hasOwn(item.inputSchema.properties, 'from'), false)

  const joined = await fake.call('join')
  assert.match(joined.result, /"joined":true/)
  const send = await fake.call('send', { target, body: 'hello' })
  assert.equal(JSON.parse(send.result).accepted, true)
  const sendPayload = fake.calls.find(call => call.path === '/v1/message/send').payload
  assert.equal(sendPayload.nativeId, ids.a)
  assert.equal(sendPayload.product, 'claude')
  assert.equal(sendPayload.namespace, 'claude-main')
  assert.equal(sendPayload.target, target)
  assert.equal(Object.hasOwn(sendPayload, 'from'), false)
  const directory = await fake.call('sessions')
  assert.equal(fake.calls.find(call => call.path === '/v1/sessions/list').payload.shortcode, null)
  assert.deepEqual(JSON.parse(directory.result).sessions.map(value => value.shortcode), [target])
  const exact = await fake.call('sessions', { shortcode: target.toLowerCase() })
  assert.equal(fake.calls.filter(call => call.path === '/v1/sessions/list').at(-1).payload.shortcode, target.toLowerCase())
  assert.deepEqual(JSON.parse(exact.result).sessions.map(value => value.shortcode), [target])

  fake.setId(ids.b)
  const rejected = await fake.call('send', { target, body: 'new identity must join first' })
  assert.match(rejected.deny, /Join this native session/)
  const newObserved = fake.calls.filter(call => call.path === '/v1/session/observe').at(-1)
  assert.equal(newObserved.payload.nativeId, ids.b)
  assert.equal(newObserved.payload.namespace, 'claude-main')
  assert.equal(fake.calls.some(call => call.path === '/v1/session/join' && call.payload.nativeId === ids.b), false)

  await fake.call('join')
  const replied = await fake.call('reply', { replyTo: '33333333-3333-4333-8333-333333333333', body: 'answer' })
  assert.equal(JSON.parse(replied.result).replyTo, '33333333-3333-4333-8333-333333333333')
  const replyPayload = fake.calls.find(call => call.path === '/v1/message/reply').payload
  assert.equal(replyPayload.nativeId, ids.b)
  assert.equal(replyPayload.replyTo, '33333333-3333-4333-8333-333333333333')
})

test('Claude can name, clear and transfer only its current session nickname before joining', async t => {
  const store = new Store(':memory:')
  const router = new Router(store)
  const service = createRouterServer({ router, store, token: 'x'.repeat(40) })
  const { port } = await service.listen(0)
  t.after(async () => { await service.close(); store.close() })
  const peer = router.observe({ product: 'qoder', namespace: 'other', nativeId: 'peer', runtimeId: 'runtime' })
  const fake = host()
  fake.$.http.fetch = async (url, init) => {
    const response = await fetch('http://127.0.0.1:' + port + new URL(url).pathname, init)
    return { ok: response.ok, status: response.status, text: await response.text() }
  }
  await fake.start()
  const identity = fake.registered.find(item => item.name === 'identity')
  assert.equal(identity?.isReadOnly, true)
  assert.deepEqual(identity.inputSchema, { type: 'object', properties: {}, additionalProperties: false })
  assert.ok((await fake.call('identity', { nativeId: ids.b })).deny)
  const rename = fake.registered.find(item => item.name === 'rename')
  const transfer = fake.registered.find(item => item.name === 'transfer_nickname')
  assert.deepEqual(rename.inputSchema.required, ['nickname'])
  assert.deepEqual(rename.inputSchema.properties.nickname.type, ['string', 'null'])
  assert.deepEqual(transfer.inputSchema.required, ['recipient'])
  assert.match(transfer.description, /explicit/i)
  const call = async (name, args) => {
    const reply = await fake.call(name, args)
    assert.ok(reply.result, reply.deny)
    return JSON.parse(reply.result)
  }
  assert.equal((await call('rename', { nickname: '始皇' })).nickname, '始皇')
  assert.equal((await call('rename', { nickname: null })).nickname, null)
  const named = await call('rename', { nickname: '始皇', tool: 'mcp__sesswire__rename', tool_use_id: 'host-id' })
  for (const args of [{}, { nickname: 1 }, { nickname: null, nativeId: ids.b }]) assert.ok((await fake.call('rename', args)).deny)
  for (const args of [{ recipient: '始皇' }, { recipient: peer.shortcode, holder: named.shortcode }]) {
    assert.ok((await fake.call('transfer_nickname', args)).deny)
  }
  assert.equal(store.getSessionByShortcode(named.shortcode).joined, false)
  const initial = { shortcode: named.shortcode, nickname: '始皇', joined: false, left: false, online: true }
  assert.deepEqual(await call('identity', { tool: 'mcp__sesswire__identity', agentId: ids.b }), initial)
  assert.equal(store.getSessionByShortcode(named.shortcode).joined, false)
  assert.equal((await call('join')).nickname, '始皇')
  assert.deepEqual(await call('identity'), { ...initial, joined: true })
  assert.equal((await call('sessions')).sessions[0].nickname, '始皇')
  await call('leave')
  assert.deepEqual(await call('identity'), { ...initial, left: true })
  assert.equal((await call('transfer_nickname', { recipient: peer.shortcode })).holder, named.shortcode)
  assert.equal(store.getSessionByAddress(peer.address).nickname, '始皇')
  assert.deepEqual(await call('identity'), { ...initial, nickname: null, left: true })
  assert.equal((await call('join')).nickname, null)
})

test('Claude upgrade prompt applies only to unknown nickname routes', async () => {
  const fake = host()
  await fake.start()
  const original = fake.$.http.fetch
  let error = 'not-found'
  fake.$.http.fetch = (url, init) => url.endsWith('/observe') ? original(url, init) :
    { status: 404, ok: false, text: JSON.stringify({ error }) }
  const hint = 'router-upgrade-required: 路由器需要升级'
  assert.equal((await fake.call('rename', { nickname: null })).deny, hint)
  assert.equal((await fake.call('transfer_nickname', { recipient: other })).deny, hint)
  assert.match((await fake.call('send', { target, body: 'test' })).deny, /not found/)
  error = 'session-not-found'
  assert.equal((await fake.call('transfer_nickname', { recipient: other })).deny, 'session-not-found')
})

test('Claude send accepts a logical address and advertises direct routing without a directory lookup', async t => {
  const fake = host()
  await fake.start()
  await fake.call('join')
  const send = await fake.call('send', { target: 'project/总负责人', body: 'send directly by logical name' })
  assert.equal(JSON.parse(send.result).accepted, true)
  const payload = fake.calls.find(call => call.path === '/v1/message/send').payload
  assert.equal(payload.target, 'project/总负责人')
  const registered = fake.registered.find(item => item.name === 'send')
  assert.equal(registered.inputSchema.properties.target.maxLength, 256)
  assert.match(registered.description, /logical name/)
})

test('Claude bounds directory responses by UTF-8 bytes and explains message errors', async () => {
  const fake = host()
  await fake.start()
  await fake.call('join')
  const fetch = fake.$.http.fetch
  const directory = { sessions: Array.from({ length: 500 }, (_, i) => ({ nativeId: String(i), projectPath: '目'.repeat(256) })) }
  fake.$.http.fetch = async (url, init) => {
    if (url.endsWith('/sessions/list')) return { ok: true, text: JSON.stringify(directory) }
    if (url.endsWith('/message/reply')) return { ok: false, status: 413, text: JSON.stringify({ error: 'message-too-large' }) }
    return fetch(url, init)
  }
  assert.deepEqual(JSON.parse((await fake.call('sessions')).result), directory)
  directory.sessions = ['😀'.repeat(2 * 1024 * 1024)]
  assert.ok((await fake.call('sessions')).deny)
  for (const name of ['send', 'reply']) assert.match(fake.registered.find(tool => tool.name === name).description, /16384 UTF-8 bytes/)
  const body = '😀'.repeat(4096)
  assert.ok((await fake.call('send', { target, body })).result)
  assert.match((await fake.call('send', { target, body: body + 'x' })).deny, /message-too-large.*16384 UTF-8 bytes/)
  assert.match((await fake.call('reply', { replyTo: ids.b, body: 'server rejection' })).deny, /message-too-large.*16384 UTF-8 bytes/)
  for (const invalid of ['\0', '\ud800']) assert.equal((await fake.call('send', { target, body: body + invalid })).deny, 'invalid-message')
})

test('native tool envelopes keep host metadata separate from schema arguments', async () => {
  const fake = host()
  await fake.start()
  const envelope = name => ({ tool: 'mcp__sesswire__' + name, tool_use_id: 'native-call-123',
    agentId: 'native-agent-loop', requestMeta: { 'anthropic/sources': 'native-source' }, consent: 'native-gesture' })
  const joined = await fake.call('join', envelope('join'))
  assert.ok(joined.result, joined.deny)
  assert.equal(JSON.parse(joined.result).joined, true)
  const sent = await fake.call('send', { ...envelope('send'), target, body: 'native-envelope-message' })
  assert.ok(sent.result, sent.deny)
  const payload = fake.calls.find(call => call.path === '/v1/message/send').payload
  assert.equal(payload.nativeId, ids.a)
  assert.equal(payload.body, 'native-envelope-message')
  for (const key of ['tool', 'tool_use_id', 'agentId', 'requestMeta', 'consent']) assert.equal(Object.hasOwn(payload, key), false)
  const replyTo = '33333333-3333-4333-8333-333333333333'
  const replied = await fake.call('reply', { ...envelope('reply'), replyTo, body: 'native-envelope-reply' })
  assert.ok(replied.result, replied.deny)
  assert.equal(JSON.parse(replied.result).replyTo, replyTo)
})

test('native envelope filtering still rejects unexpected arguments and supplied sender identity', async () => {
  const fake = host()
  await fake.start()
  const envelope = { tool: 'mcp__sesswire__send', tool_use_id: 'native-call-123' }
  await fake.call('join')
  for (const extra of [{ unexpected: true }, { nativeId: ids.b }, { from: other }, { runtimeId: 'forged-runtime' }]) {
    const sent = await fake.call('send', { ...envelope, target, body: 'reject unknown arguments', ...extra })
    assert.ok(sent.deny, 'unexpected actual arguments must be rejected')
  }
  for (const collision of [{ tool: 'forged' }, { tool_use_id: 'forged' }, { agentId: ids.b }, { requestMeta: {} }, { consent: 'forged' }, { $shadowed: {} }]) {
    const sent = await fake.call('send', { ...envelope, target, body: 'reject reserved argument collisions', $shadowed: collision })
    assert.ok(sent.deny, 'native-preserved argument collisions must be rejected')
  }
  assert.ok((await fake.call('send', { ...envelope, tool: 'mcp__other__send', target, body: 'wrong envelope' })).deny)
  assert.equal(fake.calls.some(call => call.path === '/v1/message/send'), false)
})

test('poll submits one native prompt and reports one result; ambiguous outcomes do not repeat', async t => {
  const fake = host()
  await fake.start()
  await fake.call('join')
  const attempt = { id: '44444444-4444-4444-8444-444444444444', bindingId: '55555555-5555-4555-8555-555555555555', generation: 1 }
  const body = '\u0001'.repeat(16_384)
  fake.push({
    attempt,
    message: { id: '66666666-6666-4666-8666-666666666666', senderShortcode: target,
      senderAddress: 'sender-address', recipientAddress: 'address-' + ids.a, body, replyTo: null }
  })
  fake.hold()
  fake.tick()
  await waitFor(() => fake.calls.some(call => call.path === 'prompt.submit'), 'prompt submit was not called')
  const pollsDuringSubmit = fake.pollCount()
  fake.tick()
  await sleep(30)
  assert.equal(fake.pollCount(), pollsDuringSubmit, 'single-flight timer must not issue another poll during submission')
  fake.release()
  await waitFor(() => fake.results.length === 1, 'native result was not reported')
  assert.equal(fake.results[0].outcome, 'accepted')
  assert.equal(fake.results[0].attemptId, attempt.id)
  assert.equal(fake.results[0].bindingId, attempt.bindingId)
  assert.equal(fake.results[0].generation, attempt.generation)
  const start = fake.calls.findIndex(call => call.path === '/v1/adapter/start')
  const submit = fake.calls.findIndex(call => call.path === 'prompt.submit')
  assert.ok(start >= 0 && start < submit, 'durable start must precede the native submission')
  const prompt = fake.calls.find(call => call.path === 'prompt.submit').payload
  assert.deepEqual(Object.keys(prompt), ['text'])
  assert.match(prompt.text, /from @ABC23/)
  assert.ok(prompt.text.endsWith(body))
  fake.tick()
  await sleep(30)
  assert.equal(fake.results.length, 1, 'completed handoff cannot be resent')
})

test('lost claim and start responses retry exact requests without a second native submit', async t => {
  for (const path of ['/v1/adapter/claim', '/v1/adapter/start']) {
    await t.test(path, async () => {
      const fake = host()
      await fake.start()
      await fake.call('join')
      const binding = fake.sessions.get(ids.a)
      fake.push({ attempt: { id: '44444444-4444-4444-8444-444444444444', bindingId: binding.bindingId, generation: binding.generation },
        message: { id: '66666666-6666-4666-8666-666666666666', senderShortcode: target, recipientAddress: binding.address, body: 'recover lost response', replyTo: null } })
      fake.dropResponses(path, 2)
      fake.tick()
      await waitFor(() => fake.calls.some(call => call.path === path), 'request was not sent')
      await sleep(20)
      assert.equal(fake.calls.some(call => call.path === 'prompt.submit'), false, 'ambiguous handoff cannot submit before confirmation')
      fake.tick()
      await waitFor(() => fake.results.length === 1, 'retry did not complete handoff')
      const requests = fake.calls.filter(call => call.path === path).map(call => call.payload)
      assert.ok(requests.length >= 3)
      for (const payload of requests) assert.deepEqual(payload, requests[0], 'transport retries must preserve the exact request')
      fake.tick()
      await sleep(20)
      assert.equal(fake.calls.filter(call => call.path === 'prompt.submit').length, 1)
    })
  }
})

test('a lost result is retained and retried after router recovery without native resubmission', async () => {
  const fake = host()
  await fake.start()
  await fake.call('join')
  const binding = fake.sessions.get(ids.a)
  fake.push({ attempt: { id: '44444444-4444-4444-8444-444444444444', bindingId: binding.bindingId, generation: binding.generation },
    message: { id: '66666666-6666-4666-8666-666666666666', senderShortcode: target, recipientAddress: binding.address, body: 'retain native result', replyTo: null } })
  fake.hold()
  fake.tick()
  await waitFor(() => fake.calls.some(call => call.path === 'prompt.submit'), 'native submit was not started')
  fake.setUnavailable(true)
  fake.release()
  await waitFor(() => fake.calls.some(call => call.path === '/v1/adapter/result'), 'initial result was not attempted')
  await sleep(20)
  fake.tick()
  await sleep(20)
  assert.equal(fake.results.length, 0)
  fake.setUnavailable(false)
  binding.online = false
  fake.tick()
  await waitFor(() => fake.results.length === 1, 'pending result was not recovered')
  assert.equal(fake.results[0].outcome, 'accepted')
  const reports = fake.calls.filter(call => call.path === '/v1/adapter/result').map(call => call.payload)
  for (const payload of reports) assert.deepEqual(payload, reports[0])
  assert.equal(fake.calls.filter(call => call.path === 'prompt.submit').length, 1)
})

test('an accepted result with lost replies is retried unchanged without a second native submission', async () => {
  const fake = host()
  await fake.start()
  await fake.call('join')
  const binding = fake.sessions.get(ids.a)
  fake.push({ attempt: { id: '44444444-4444-4444-8444-444444444444', bindingId: binding.bindingId, generation: binding.generation },
    message: { id: '66666666-6666-4666-8666-666666666666', senderShortcode: target, recipientAddress: binding.address, body: 'accepted result reply was lost', replyTo: null } })
  fake.dropResponses('/v1/adapter/result', 2)
  fake.tick()
  await waitFor(() => fake.calls.filter(call => call.path === '/v1/adapter/result').length === 2, 'lost result replies were not retried')
  await sleep(20)
  assert.equal(fake.results[0].outcome, 'accepted', 'the router may have stored accepted before its reply was lost')
  fake.tick()
  await waitFor(() => fake.calls.filter(call => call.path === '/v1/adapter/result').length === 3, 'pending accepted result was not retried on the next tick')
  await sleep(20)
  const reports = fake.calls.filter(call => call.path === '/v1/adapter/result').map(call => call.payload)
  for (const payload of reports) assert.deepEqual(payload, reports[0])
  assert.equal(fake.results.length, 1)
  assert.equal(fake.calls.filter(call => call.path === 'prompt.submit').length, 1)
})

test('late start acknowledgement after end drains its result without reviving or submitting the native identity', async t => {
  for (const reason of ['clear', 'prompt_input_exit']) {
    await t.test(reason, async () => {
      const fake = host()
      await fake.start()
      await fake.call('join')
      const binding = fake.sessions.get(ids.a)
      fake.push({ attempt: { id: '44444444-4444-4444-8444-444444444444', bindingId: binding.bindingId, generation: binding.generation },
        message: { id: '66666666-6666-4666-8666-666666666666', senderShortcode: target, recipientAddress: binding.address, body: 'end raced with start acknowledgement', replyTo: null } })
      const blocked = fake.responseBarrier('/v1/adapter/start')
      fake.tick()
      await blocked.arrived
      await fake.end(ids.a, reason)
      const observations = fake.calls.filter(call => call.path === '/v1/session/observe').length
      fake.setUnavailable(true)
      blocked.release()
      await waitFor(() => fake.calls.some(call => call.path === '/v1/adapter/result'), 'late start was not closed as unknown')
      await sleep(20)
      assert.equal(fake.calls.some(call => call.path === 'prompt.submit'), false)
      fake.setUnavailable(false)
      fake.tick()
      await waitFor(() => fake.results.length === 1, 'late start result was not retained across the reporting outage')
      await sleep(20)
      assert.equal(fake.results[0].outcome, 'unknown')
      assert.equal(fake.calls.filter(call => call.path === '/v1/session/observe').length, observations)
      assert.equal(fake.sessions.get(ids.a).online, false)
      if (reason !== 'clear') assert.equal(fake.hasTimer(1000), false, 'the drain timer should stop once the exact result is acknowledged')
    })
  }
})

test('native completion after end retains its exact accepted result across router outage', async () => {
  const fake = host()
  await fake.start()
  await fake.call('join')
  const binding = fake.sessions.get(ids.a)
  fake.push({ attempt: { id: '44444444-4444-4444-8444-444444444444', bindingId: binding.bindingId, generation: binding.generation },
    message: { id: '66666666-6666-4666-8666-666666666666', senderShortcode: target, recipientAddress: binding.address, body: 'native completion after end', replyTo: null } })
  fake.hold()
  fake.tick()
  await waitFor(() => fake.calls.some(call => call.path === 'prompt.submit'), 'native submission did not start')
  await fake.end(ids.a, 'prompt_input_exit')
  const observations = fake.calls.filter(call => call.path === '/v1/session/observe').length
  fake.setUnavailable(true)
  fake.release()
  await waitFor(() => fake.calls.some(call => call.path === '/v1/adapter/result'), 'late native result was not attempted')
  await sleep(20)
  assert.equal(fake.hasTimer(1000), true, 'the result needs a drain timer while the router is unavailable')
  assert.equal(fake.hasTimer(5000), false, 'ending must stop native binding renewal')
  fake.tick()
  await sleep(20)
  fake.setUnavailable(false)
  fake.tick()
  await waitFor(() => fake.results.length === 1, 'late native result was not retried')
  await sleep(20)
  assert.equal(fake.results[0].outcome, 'accepted')
  const reports = fake.calls.filter(call => call.path === '/v1/adapter/result').map(call => call.payload)
  for (const payload of reports) assert.deepEqual(payload, reports[0])
  assert.equal(fake.calls.filter(call => call.path === 'prompt.submit').length, 1)
  assert.equal(fake.calls.filter(call => call.path === '/v1/session/observe').length, observations)
  assert.equal(fake.sessions.get(ids.a).online, false)
  assert.equal(fake.hasTimer(1000), false, 'draining stops once the result is acknowledged')
})

test('end during an unacknowledged start keeps timers stopped and never invokes native submit', async () => {
  const fake = host()
  await fake.start()
  await fake.call('join')
  const binding = fake.sessions.get(ids.a)
  fake.push({ attempt: { id: '44444444-4444-4444-8444-444444444444', bindingId: binding.bindingId, generation: binding.generation },
    message: { id: '66666666-6666-4666-8666-666666666666', senderShortcode: target, recipientAddress: binding.address, body: 'lost start response after end', replyTo: null } })
  const blocked = fake.responseBarrier('/v1/adapter/start')
  fake.dropResponses('/v1/adapter/start', 2)
  fake.tick()
  await blocked.arrived
  await fake.end(ids.a, 'prompt_input_exit')
  blocked.release()
  await sleep(30)
  fake.tick()
  await sleep(20)
  assert.equal(fake.calls.some(call => call.path === 'prompt.submit'), false)
  assert.equal(fake.results.length, 0)
  assert.equal(fake.hasTimer(1000), false, 'uncertain start without a native result must not keep draining')
  assert.equal(fake.hasTimer(5000), false)
})

test('leave and rejoin discard a rejected prepared start and claim a fresh attempt', async () => {
  const fake = host()
  await fake.start()
  await fake.call('join')
  const binding = fake.sessions.get(ids.a)
  const message = { id: '66666666-6666-4666-8666-666666666666', senderShortcode: target, recipientAddress: binding.address, body: 'recovered after leave and rejoin', replyTo: null }
  const attempt = { id: '44444444-4444-4444-8444-444444444444', bindingId: binding.bindingId, generation: binding.generation }
  fake.push({ attempt, message })
  const blocked = fake.barrier('/v1/adapter/start')
  fake.tick()
  await blocked.arrived
  assert.ok((await fake.call('leave')).result)
  assert.ok((await fake.call('join')).result)
  fake.push({ attempt: { ...attempt, id: '77777777-7777-4777-8777-777777777777' }, message })
  blocked.release()
  await sleep(20)
  assert.equal(fake.calls.some(call => call.path === 'prompt.submit'), false)
  fake.tick()
  await waitFor(() => fake.results.length === 1, 'cancelled prepared attempt prevented a fresh claim')
  assert.equal(fake.results[0].attemptId, '77777777-7777-4777-8777-777777777777')
  assert.equal(fake.results[0].outcome, 'accepted')
  const claims = fake.calls.filter(call => call.path === '/v1/adapter/claim')
  assert.equal(claims.length, 2)
  assert.notEqual(claims[0].payload.requestId, claims[1].payload.requestId)
  assert.equal(fake.calls.filter(call => call.path === 'prompt.submit').length, 1)
})

test('router outage beyond the lease reconnects the live native identity and preserves membership', async () => {
  const fake = host()
  await fake.start()
  await fake.call('join')
  const original = { ...fake.sessions.get(ids.a) }
  fake.setUnavailable(true)
  fake.tick()
  await sleep(20)
  fake.sessions.get(ids.a).online = false
  fake.setUnavailable(false)
  fake.advance(1000)
  fake.tick()
  await sleep(20)
  fake.tick()
  await waitFor(() => fake.pollCount() > 0, 'live native identity did not resume claims')
  const recovered = fake.sessions.get(ids.a)
  assert.equal(recovered.runtimeId, original.runtimeId)
  assert.equal(recovered.shortcode, original.shortcode)
  assert.equal(recovered.joined, true)
  assert.equal(recovered.generation, original.generation + 1)
  assert.equal(fake.calls.filter(call => call.path === '/v1/session/join').length, 1, 'recovery must preserve the server membership choice')
})

test('a delayed claim is fenced after the same runtime reobserves a newer binding and can recover', async () => {
  const fake = host()
  await fake.start()
  await fake.call('join')
  const oldBinding = { ...fake.sessions.get(ids.a) }
  const blocked = fake.barrier('/v1/adapter/claim')
  fake.tick()
  await blocked.arrived
  fake.sessions.get(ids.a).online = false
  assert.ok((await fake.call('join')).result, 'the native tool call must observe the replacement binding')
  const current = fake.sessions.get(ids.a)
  assert.notEqual(current.generation, oldBinding.generation)
  fake.push({ attempt: { id: '44444444-4444-4444-8444-444444444444', bindingId: current.bindingId, generation: current.generation },
    message: { id: '66666666-6666-4666-8666-666666666666', senderShortcode: target, recipientAddress: current.address, body: 'claim only with the current exact binding', replyTo: null } })
  blocked.release()
  await sleep(20)
  assert.equal(fake.calls.some(call => call.path === '/v1/adapter/start'), false, 'the delayed old claim must be rejected before preparing the current delivery')
  fake.tick()
  await waitFor(() => fake.results.length === 1, 'a stale claim must not permanently invalidate a recovered binding')
  const claims = fake.calls.filter(call => call.path === '/v1/adapter/claim')
  assert.equal(claims.length, 2)
  assert.equal(claims[0].payload.bindingId, oldBinding.bindingId)
  assert.equal(claims[0].payload.generation, oldBinding.generation)
  assert.equal(claims[1].payload.bindingId, current.bindingId)
  assert.equal(claims[1].payload.generation, current.generation)
  assert.equal(claims[0].payload.requestId, claims[1].payload.requestId, 'binding recovery retains a claim ID until its old claim is cancelled')
  assert.equal(fake.calls.filter(call => call.path === 'prompt.submit').length, 1)
})

test('a prepared claim keeps its ID through binding replacement until the router cancels it', async () => {
  const fake = host()
  await fake.start()
  await fake.call('join')
  const original = { ...fake.sessions.get(ids.a) }
  const message = { id: '66666666-6666-4666-8666-666666666666', senderShortcode: target, recipientAddress: original.address, body: 'recover only after cancelling the prepared handoff', replyTo: null }
  fake.push({ attempt: { id: '44444444-4444-4444-8444-444444444444', bindingId: original.bindingId, generation: original.generation }, message })
  const blocked = fake.responseBarrier('/v1/adapter/claim')
  fake.tick()
  await blocked.arrived
  fake.setUnavailable(true)
  blocked.release()
  await waitFor(() => fake.calls.filter(call => call.path === '/v1/session/heartbeat').length === 2, 'the prepared handoff did not reach its binding check')
  await sleep(20)
  fake.setUnavailable(false)
  fake.sessions.get(ids.a).online = false
  assert.ok((await fake.call('join')).result)
  const current = fake.sessions.get(ids.a)
  fake.push({ attempt: { id: '77777777-7777-4777-8777-777777777777', bindingId: current.bindingId, generation: current.generation }, message })
  fake.tick()
  await waitFor(() => fake.calls.filter(call => call.path === '/v1/adapter/claim').length === 2, 'the old prepared request was not checked against its new binding')
  await sleep(20)
  assert.equal(fake.calls.some(call => call.path === 'prompt.submit'), false)
  fake.tick()
  await waitFor(() => fake.results.length === 1, 'the cancelled prepared claim prevented recovery')
  const claims = fake.calls.filter(call => call.path === '/v1/adapter/claim')
  assert.equal(claims.length, 3)
  assert.equal(claims[0].payload.requestId, claims[1].payload.requestId)
  assert.notEqual(claims[1].payload.requestId, claims[2].payload.requestId)
  assert.equal(claims[1].payload.bindingId, current.bindingId)
  assert.equal(claims[1].payload.generation, current.generation)
  assert.equal(fake.results[0].attemptId, '77777777-7777-4777-8777-777777777777')
  assert.equal(fake.calls.filter(call => call.path === 'prompt.submit').length, 1)
})

test('clear during the final observation identity read releases the binding before join', async t => {
  for (const thrown of [false, true]) {
    await t.test(thrown ? 'identity read throws' : 'identity read returns the ended ID', async () => {
      const fake = host()
      await fake.start()
      let arrived
      let release
      const blocked = new Promise(resolve => { arrived = resolve })
      const wait = new Promise(resolve => { release = resolve })
      let reads = 0
      fake.$.session.id = async () => {
        if (++reads === 2) {
          arrived()
          await wait
          if (thrown) throw new Error('native-session-unavailable')
        }
        return ids.a
      }
      const joining = fake.call('join')
      await blocked
      await fake.end(ids.a, 'clear')
      release()
      const result = await joining
      assert.ok(result.deny, 'a stale observation must deny the tool call')
      assert.equal(fake.calls.some(call => call.path === '/v1/session/join'), false)
      assert.equal(fake.calls.filter(call => call.path === '/v1/session/offline').length, 1)
      assert.equal(fake.sessions.get(ids.a).online, false)
      assert.equal(fake.sessions.get(ids.a).joined, false)
    })
  }
})

test('drop and thrown native submission are reported once as failed and unknown', async t => {
  const fake = host()
  await fake.start()
  await fake.call('join')
  const baseAttempt = { bindingId: '55555555-5555-4555-8555-555555555555', generation: 1 }
  fake.setSubmitAnswer({ drop: 'dropped' })
  fake.push({ attempt: { ...baseAttempt, id: '44444444-4444-4444-8444-444444444444' },
    message: { id: '66666666-6666-4666-8666-666666666666', senderShortcode: target, recipientAddress: 'address-' + ids.a, body: 'drop', replyTo: null } })
  fake.tick()
  await waitFor(() => fake.results.length === 1, 'drop result missing')
  assert.equal(fake.results[0].outcome, 'failed')
  fake.setSubmitAnswer(new Error('provider failure'))
  fake.push({ attempt: { ...baseAttempt, id: '77777777-7777-4777-8777-777777777777' },
    message: { id: '88888888-8888-4888-8888-888888888888', senderShortcode: other, recipientAddress: 'address-' + ids.a, body: 'uncertain', replyTo: null } })
  fake.tick()
  await waitFor(() => fake.results.length === 2, 'unknown result missing')
  assert.equal(fake.results[1].outcome, 'unknown')
  const pollCount = fake.pollCount()
  fake.tick()
  await sleep(30)
  assert.equal(fake.results.length, 2)
  assert.equal(fake.pollCount(), pollCount + 1)
})

test('native identity is rechecked after handoff and before prompt submission', async t => {
  const fake = host()
  await fake.start()
  await fake.call('join')
  let reads = 0
  const originalId = fake.$.session.id
  fake.$.session.id = async () => {
    reads++
    if (reads >= 2) return ids.b
    return ids.a
  }
  fake.push({ attempt: { id: '44444444-4444-4444-8444-444444444444', bindingId: '55555555-5555-4555-8555-555555555555', generation: 1 },
    message: { id: '66666666-6666-4666-8666-666666666666', senderShortcode: target, recipientAddress: 'address-' + ids.a, body: 'stale target', replyTo: null } })
  fake.tick()
  await waitFor(() => fake.pollCount() === 1, 'claim was not requested')
  await sleep(20)
  assert.equal(fake.results.length, 0, 'an unstarted prepared handoff has no native result')
  assert.equal(fake.calls.some(call => call.path === '/v1/adapter/start'), false)
  assert.equal(fake.calls.some(call => call.path === 'prompt.submit'), false)
  fake.$.session.id = originalId
})

test('tool calls reject a router observation from another product or namespace', async t => {
  for (const mismatch of [{ product: 'codex' }, { namespace: 'another-profile' }]) {
    await t.test(Object.keys(mismatch)[0], async () => {
      const fake = host()
      await fake.start()
      await fake.call('join')
      Object.assign(fake.sessions.get(ids.a), mismatch)
      const sent = await fake.call('send', { target, body: 'must not use a mismatched identity' })
      assert.ok(sent.deny, 'a different native identity must fail closed')
      assert.equal(fake.calls.some(call => call.path === '/v1/message/send'), false)
    })
  }
})

test('background renewal rejects a heartbeat response from another native identity', async t => {
  for (const mismatch of [{ product: 'codex' }, { namespace: 'another-profile' }, { nativeId: ids.b }]) {
    await t.test(Object.keys(mismatch)[0], async () => {
      const fake = host()
      await fake.start()
      await fake.call('join')
      const binding = fake.sessions.get(ids.a)
      Object.assign(binding, mismatch)
      const observations = fake.calls.filter(call => call.path === '/v1/session/observe').length
      fake.tick()
      await waitFor(() => fake.calls.some(call => call.path === '/v1/session/heartbeat'), 'background binding was not renewed')
      await sleep(10)
      assert.equal(fake.pollCount(), 0, 'a mismatched heartbeat identity must not poll')
      const requests = fake.calls.length
      fake.tick()
      fake.heartbeat()
      await sleep(20)
      assert.equal(fake.calls.length, requests, 'a rejected binding must remain lost in the background')
      assert.equal(fake.calls.filter(call => call.path === '/v1/session/observe').length, observations)
      assert.equal(fake.calls.some(call => call.path === 'prompt.submit'), false)
    })
  }
})

test('claim rejects a handoff from a different binding or generation', async t => {
  for (const mismatch of [{ bindingId: '99999999-9999-4999-8999-999999999999' }, { generation: 2 }]) {
    await t.test(Object.keys(mismatch)[0], async () => {
      const fake = host()
      await fake.start()
      await fake.call('join')
      const binding = fake.sessions.get(ids.a)
      fake.push({
        attempt: { id: '44444444-4444-4444-8444-444444444444', bindingId: binding.bindingId, generation: binding.generation, ...mismatch },
        message: { id: '66666666-6666-4666-8666-666666666666', senderShortcode: target, recipientAddress: binding.address, body: 'stale handoff', replyTo: null }
      })
      fake.tick()
      await waitFor(() => fake.pollCount() === 1, 'claim was not requested')
      await sleep(20)
      assert.equal(fake.results.length, 0, 'an invalid prepared handoff cannot report a native result')
      assert.equal(fake.calls.some(call => call.path === '/v1/adapter/start'), false)
      assert.equal(fake.calls.some(call => call.path === 'prompt.submit'), false)
    })
  }
})

test('an expired binding replaced during claim cannot submit or steal the active replacement', async () => {
  const fake = host()
  await fake.start()
  await fake.call('join')
  const binding = { ...fake.sessions.get(ids.a) }
  fake.push({
    attempt: { id: '44444444-4444-4444-8444-444444444444', bindingId: binding.bindingId, generation: binding.generation },
    message: { id: '66666666-6666-4666-8666-666666666666', senderShortcode: target, recipientAddress: binding.address, body: 'lease expired while polling', replyTo: null }
  })
  const blocked = fake.barrier('/v1/adapter/claim')
  fake.tick()
  await blocked.arrived
  fake.sessions.set(ids.a, { ...binding, runtimeId: 'replacement-runtime', bindingId: '99999999-9999-4999-8999-999999999999', generation: binding.generation + 1 })
  const observations = fake.calls.filter(call => call.path === '/v1/session/observe').length
  blocked.release()
  await sleep(20)
  assert.equal(fake.results.length, 0, 'an unstarted handoff has no native result')
  assert.equal(fake.calls.some(call => call.path === 'prompt.submit'), false)
  assert.equal(fake.calls.filter(call => call.path === '/v1/session/observe').length, observations, 'the current handoff must stop on lost ownership')
  const heartbeat = fake.calls.find(call => call.path === '/v1/session/heartbeat')
  assert.ok(heartbeat, 'submission must renew the exact handoff binding')
  assert.equal(heartbeat.payload.bindingId, binding.bindingId)
  assert.equal(heartbeat.payload.generation, binding.generation)
  assert.equal(heartbeat.payload.runtimeId, binding.runtimeId)
  fake.tick()
  await sleep(20)
  assert.equal(fake.sessions.get(ids.a).runtimeId, 'replacement-runtime', 'recovery must not replace a live competing runtime')
  assert.equal(fake.calls.some(call => call.path === '/v1/adapter/start'), false)
})

test('a live native identity waits for an active replacement and reconnects after its lease is free', async () => {
  const fake = host()
  await fake.start()
  await fake.call('join')
  fake.tick()
  await waitFor(() => fake.pollCount() === 1, 'the original binding did not poll')
  await sleep(10)
  const original = { ...fake.sessions.get(ids.a) }
  const observations = fake.calls.filter(call => call.path === '/v1/session/observe').length
  const replacement = { ...original, runtimeId: 'replacement-runtime', bindingId: '99999999-9999-4999-8999-999999999999', generation: original.generation + 1 }
  fake.sessions.set(ids.a, replacement)
  const heartbeats = fake.calls.filter(call => call.path === '/v1/session/heartbeat').length
  fake.tick()
  await waitFor(() => fake.calls.filter(call => call.path === '/v1/session/heartbeat').length > heartbeats ||
    fake.calls.filter(call => call.path === '/v1/session/observe').length > observations, 'the old runtime did not check its binding')
  await sleep(10)
  const polls = fake.pollCount()
  fake.tick()
  await sleep(20)
  assert.equal(fake.sessions.get(ids.a).runtimeId, replacement.runtimeId)
  assert.equal(fake.pollCount(), polls, 'recovery must wait while another runtime owns the native binding')
  assert.equal(fake.calls.some(call => call.path === 'prompt.submit'), false)
  replacement.online = false
  const attempts = fake.calls.length
  fake.advance(20_000)
  fake.tick()
  fake.heartbeat()
  await settle()
  assert.equal(fake.calls.length, attempts, 'a conflicting runtime needs a low-frequency retry')
  fake.advance(30_000)
  fake.push({
    attempt: { id: '44444444-4444-4444-8444-444444444444', bindingId: replacement.bindingId, generation: replacement.generation + 1 },
    message: { id: '66666666-6666-4666-8666-666666666666', senderShortcode: target, recipientAddress: original.address, body: 'recover the current native session', replyTo: null }
  })
  fake.tick()
  fake.heartbeat()
  await waitFor(() => fake.results.length === 1, 'background reconnection did not deliver')
  assert.equal(fake.sessions.get(ids.a).online, true)
  assert.equal(fake.sessions.get(ids.a).joined, true)
  assert.equal(fake.sessions.get(ids.a).runtimeId, original.runtimeId)
  assert.equal(fake.sessions.get(ids.a).generation, original.generation + 2)
  assert.ok(fake.calls.filter(call => call.path === '/v1/session/observe').length >= observations + 2)
  assert.equal(fake.calls.filter(call => call.path === '/v1/session/join').length, 1, 'reconnection must not issue another join')
})

test('native identity is checked again after the submission heartbeat returns', async () => {
  const fake = host()
  await fake.start()
  await fake.call('join')
  const binding = fake.sessions.get(ids.a)
  fake.push({
    attempt: { id: '44444444-4444-4444-8444-444444444444', bindingId: binding.bindingId, generation: binding.generation },
    message: { id: '66666666-6666-4666-8666-666666666666', senderShortcode: target, recipientAddress: binding.address, body: 'identity changed during heartbeat', replyTo: null }
  })
  const pollBlocked = fake.barrier('/v1/adapter/claim')
  fake.tick()
  await pollBlocked.arrived
  const blocked = fake.barrier('/v1/session/heartbeat')
  pollBlocked.release()
  await blocked.arrived
  fake.setId(ids.b)
  blocked.release()
  await sleep(20)
  assert.equal(fake.results.length, 0)
  assert.equal(fake.calls.some(call => call.path === '/v1/adapter/start'), false)
  assert.equal(fake.calls.some(call => call.path === 'prompt.submit'), false)
})

test('Claude session end releases its exact binding and /clear leaves the next identity unjoined', async t => {
  const fake = host()
  await fake.start()
  await fake.call('join')
  const oldSession = fake.calls.find(call => call.path === '/v1/session/observe').payload

  await fake.end(ids.a, 'clear')

  const offline = fake.calls.find(call => call.path === '/v1/session/offline')
  assert.equal(offline.payload.nativeId, ids.a)
  assert.equal(offline.payload.runtimeId, oldSession.runtimeId)
  assert.ok(offline.payload.bindingId)
  assert.ok(Number.isSafeInteger(offline.payload.generation))
  fake.setId(ids.b)
  const send = await fake.call('send', { target, body: 'new session stays unjoined' })
  assert.match(send.deny, /Join this native session/)
  const newSession = fake.sessions.get(ids.b)
  assert.equal(newSession.joined, false)
})

test('normal end closes timers and rejects later ticks for the ended native identity', async () => {
  const fake = host()
  await fake.start()
  await fake.call('join')
  const poll = fake.tick
  const beat = fake.heartbeat
  await fake.end(ids.a, 'prompt_input_exit')
  assert.equal(fake.hasTimer(1000), false)
  assert.equal(fake.hasTimer(5000), false)
  const observations = fake.calls.filter(call => call.path === '/v1/session/observe').length
  poll()
  beat()
  await sleep(20)
  assert.equal(fake.calls.filter(call => call.path === '/v1/session/observe').length, observations)
  assert.equal(fake.sessions.get(ids.a).online, false)
})

test('clear tombstone prevents a late observe response from reviving the ended identity', async () => {
  const fake = host()
  await fake.start()
  const blocked = fake.barrier('/v1/session/observe')
  fake.tick()
  await blocked.arrived
  await fake.end(ids.a, 'clear')
  blocked.release()
  await waitFor(() => fake.calls.some(call => call.path === '/v1/session/offline'), 'late observation was not released')
  assert.equal(fake.sessions.get(ids.a).online, false)
  assert.equal(fake.pollCount(), 0)
  assert.equal(fake.hasTimer(1000), true)
  fake.setId(ids.b)
  fake.tick()
  await waitFor(() => fake.sessions.has(ids.b), 'new identity was not observed')
  assert.equal(fake.sessions.get(ids.b).joined, false)
  assert.equal(fake.pollCount(), 0, 'new identity has not joined')
})

test('session end during claim prevents native submission and an old late end preserves newer timers', async () => {
  const fake = host()
  await fake.start()
  await fake.call('join')
  fake.push({ attempt: { id: '44444444-4444-4444-8444-444444444444', bindingId: '55555555-5555-4555-8555-555555555555', generation: 1 },
    message: { id: '66666666-6666-4666-8666-666666666666', senderShortcode: target, recipientAddress: 'address-' + ids.a, body: 'late poll', replyTo: null } })
  const blocked = fake.barrier('/v1/adapter/claim')
  fake.tick()
  await blocked.arrived
  await fake.end(ids.a, 'clear')
  blocked.release()
  await sleep(20)
  assert.equal(fake.results.length, 0)
  assert.equal(fake.calls.some(call => call.path === '/v1/adapter/start'), false)
  assert.equal(fake.calls.some(call => call.path === 'prompt.submit'), false)
  fake.setId(ids.b)
  await fake.call('join')
  await fake.end(ids.a, 'prompt_input_exit')
  assert.equal(fake.hasTimer(1000), true, 'old end must not stop the current identity poller')
  assert.equal(fake.hasTimer(5000), true, 'old end must not stop the current identity heartbeat')
  assert.equal(fake.sessions.get(ids.b).online, true)
})

test('heartbeat is independent of a pending prompt and cannot reacquire after end', async () => {
  const fake = host()
  await fake.start()
  await fake.call('join')
  fake.push({ attempt: { id: '44444444-4444-4444-8444-444444444444', bindingId: '55555555-5555-4555-8555-555555555555', generation: 1 },
    message: { id: '66666666-6666-4666-8666-666666666666', senderShortcode: target, recipientAddress: 'address-' + ids.a, body: 'pending prompt', replyTo: null } })
  fake.hold()
  fake.tick()
  await waitFor(() => fake.calls.some(call => call.path === 'prompt.submit'), 'prompt submit did not start')
  const observations = fake.calls.filter(call => call.path === '/v1/session/observe').length
  const heartbeats = fake.calls.filter(call => call.path === '/v1/session/heartbeat').length
  fake.heartbeat()
  await waitFor(() => fake.calls.filter(call => call.path === '/v1/session/heartbeat').length > heartbeats, 'heartbeat did not run while prompt was pending')
  assert.equal(fake.calls.filter(call => call.path === '/v1/session/observe').length, observations, 'heartbeat must not observe or reacquire')
  fake.setUnavailable(true)
  fake.heartbeat()
  await settle()
  const stalled = fake.calls.length
  fake.setUnavailable(false)
  fake.heartbeat()
  await settle()
  assert.equal(fake.calls.length, stalled, 'heartbeat should respect the network retry window')
  fake.advance(5000)
  fake.heartbeat()
  await settle()
  assert.equal(fake.calls.length, stalled + 1, 'the native prompt must not block heartbeat recovery')
  const blocked = fake.barrier('/v1/session/heartbeat')
  fake.heartbeat()
  await blocked.arrived
  await fake.end(ids.a, 'clear')
  blocked.release()
  fake.release()
  await sleep(30)
  const oldObserveCount = fake.calls.filter(call => call.path === '/v1/session/observe' && call.payload.nativeId === ids.a).length
  fake.tick()
  fake.heartbeat()
  await sleep(30)
  assert.equal(fake.calls.filter(call => call.path === '/v1/session/observe' && call.payload.nativeId === ids.a).length, oldObserveCount)
  assert.equal(fake.sessions.get(ids.a).online, false)
})

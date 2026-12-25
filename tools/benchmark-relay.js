// Standalone, in-process probe: real loopback HTTP, peer TLS and temporary SQLite
// files. Only the Qoder provider is simulated. Never poll /status while timing.
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Store } from '../src/core/store.js'
import { createQoderSdkSession } from '../src/adapters/qoder-sdk.js'
import { available, fixture, joinSession, pair, qoderHarness } from '../test/fixtures/network.js'

const now = () => performance.now()
const round = ms => +ms.toFixed(1)
const stats = values => {
  if (!values.length) return undefined
  values.sort((a, b) => a - b)
  return [0.5, 0.95, 0.99].map(p => round(values[Math.ceil(values.length * p) - 1]))
}

// Hooks live only in this benchmark process. Link receiver IDs via message origin,
// and use the order of committed transactions rather than concurrent HTTP launches.
const records = new Map(), localIds = new Map()
let sequence = 0
function trace(method, record) {
  const original = Store.prototype[method]
  Store.prototype[method] = function (arg) {
    const start = now()
    const result = original.call(this, arg)
    record(arg, result, start, now())
    return result
  }
}
trace('acceptMessage', (arg, result, start, end) => {
  const row = records.get(arg.requestId)
  if (row) Object.assign(row, { accepted: end, sourceWork: end - start, order: ++sequence })
})
trace('remoteEnvelope', (arg, frame, start) => {
  const row = records.get(arg.id)
  if (row) row.dispatch ??= start
})
trace('receiveRemoteMessage', (arg, result, start, end) => {
  const row = records.get(arg.originMessageId)
  if (!row) return
  if (result.duplicate) { row.replays++; return }
  localIds.set(result.localMessageId, row)
  Object.assign(row, { received: start, persisted: end, targetWork: end - start, delivered: ++sequence })
})
trace('markRemoteAccepted', (arg, ok, start, end) => {
  const row = records.get(arg.messageId)
  if (row && ok) Object.assign(row, { ack: end, ackWork: end - start })
})
trace('claimDelivery', (arg, result, start, end) => {
  const row = localIds.get(result?.message?.id)
  if (row) row.claim = end
})
function input(message) {
  const row = localIds.get(message.uuid)
  if (!row || message.message.content[0].text.split('\n')[1] !== row.body) throw Error('Unexpected Qoder input')
  row.input = now()
  row.inputs++
  row.consumed = ++sequence
}

async function measure(name, source, sender, targets, count, { concurrency = 8, rate, qoder, serial, local } = {}) {
  await source.post('session/observe', { ...sender.identity, displayName: null, projectPath: null }, source.adapter)
  const rows = Array.from({ length: count }, (_, i) => {
    const id = randomUUID(), target = targets[i % targets.length]
    const row = { id, target, body: ('relay:' + id).padEnd(256, '.'), replays: 0, inputs: 0 }
    records.set(id, row)
    return row
  })
  const start = now()
  const done = row => row.error || (local ? row.http : row.ack && (!qoder || row.input))
  async function wait(rows) {
    const deadline = now() + 60_000
    while (!rows.every(done) && now() < deadline) await delay(2)
  }
  async function send(row) {
    row.start = now()
    try {
      const receipt = await source.post('message/send', { ...sender.identity, requestId: row.id,
        target: row.target, body: row.body }, source.adapter, {}, 202)
      row.http = now()
      if (receipt.messageId !== row.id || receipt.queuedCount !== 1) throw Error('Unexpected receipt')
    } catch (err) { row.error = err.cause?.code ?? err.message }
    if (serial) {
      await wait([row])
      if (!done(row)) throw Error('No ACK for serial send')
    }
  }
  if (rate) {
    await Promise.all(rows.map(async (row, i) => {
      row.due = start + 1000 * i / rate
      await delay(Math.max(0, row.due - now()))
      await send(row)
    }))
  } else {
    const pending = rows.values()
    await Promise.all(Array.from({ length: concurrency }, async () => {
      for (const row of pending) await send(row)
    }))
  }
  await wait(rows)
  const ok = rows.filter(r => !r.error && done(r))
  const end = Math.max(start, ...ok.map(r => Math.max(r.ack ?? 0, r.input ?? 0, r.http)))
  const span = (to, from) => stats(ok.filter(r => r[to] && r[from]).map(r => r[to] - r[from]))
  const work = key => stats(ok.map(r => r[key]).filter(Number.isFinite))
  const errors = rows.filter(r => r.error).map(r => r.error)
  const missing = count - errors.length - ok.length
  const duplicates = rows.reduce((n, r) => n + Math.max(0, r.inputs - 1), 0)
  const unordered = targets.filter(target => {
    const group = ok.filter(r => r.target === target).sort((a, b) => a.order - b.order)
    return group.some((r, i) => i > 0 && (r.delivered < group[i - 1].delivered || r.consumed < group[i - 1].consumed))
  }).length
  console.log(JSON.stringify({ name, count, completed: ok.length, errors: errors.length, firstError: errors[0],
    missing, duplicates, unordered, replays: rows.reduce((n, r) => n + r.replays, 0),
    elapsedMs: round(end - start), perSecond: ok.length ? round(ok.length * 1000 / (end - start)) : 0,
    ms_p50_p95_p99: { http: span('http', 'start'), durableAck: span('ack', 'start'), scheduledAck: span('ack', 'due'),
      input: span('input', 'start'), sourceWork: work('sourceWork'), queue: span('dispatch', 'accepted'),
      toPeer: span('received', 'dispatch'), targetWork: work('targetWork'), ackWork: work('ackWork'),
      claim: span('claim', 'persisted'), handoff: span('input', 'claim') } }))
  if (errors.length || missing || duplicates || unordered) process.exitCode = 1
}

const cleanups = []
const t = { after(fn) { cleanups.unshift(fn) } }
try {
  const a = await fixture(t), b = await fixture(t)
  const sender = await joinSession(a)
  const local = await joinSession(a)
  await a.run('enable', await available())
  await b.run('enable', await available())
  await pair(a, b)
  const targets = []
  for (let i = 0; i < 8; i++) {
    const { session } = await joinSession(b)
    await b.run('share', { address: session.address, shared: true, name: null })
    targets.push('lab:' + session.shortcode)
  }
  await a.run('sync')
  const single = targets.slice(0, 1)
  await measure('local', a, sender, [local.session.shortcode], 48, { local: true })
  await measure('serial', a, sender, single, 20, { concurrency: 1, serial: true })
  await measure('burst-1', a, sender, single, 64)
  await measure('burst-8', a, sender, targets, 64)
  await measure('simultaneous', a, sender, targets, 48, { concurrency: 48 })
  await measure('steady-10/s', a, sender, single, 50, { rate: 10 })
  const harness = qoderHarness(randomUUID(), input)
  const qoder = createQoderSdkSession({
    env: { SESSWIRE_URL: b.app.endpoint + '/', SESSWIRE_TOKEN: b.adapter, SESSWIRE_NAMESPACE: 'benchmark' },
    sdk: harness.sdk, autoJoin: true
  })
  const completion = qoder.run()
  t.after(async () => { await qoder.close(); await completion })
  const session = await qoder.ready
  await b.run('share', { shortcode: session.shortcode, shared: true, name: null })
  await a.run('sync')
  await measure('qoder-default', a, sender, ['lab:' + session.shortcode], 16, { qoder: true })
} finally {
  for (const close of cleanups) await close()
}

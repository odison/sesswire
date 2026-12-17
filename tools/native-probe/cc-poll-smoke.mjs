import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { register } from './cc-poll-mod/hooks/register.js'

const root = await mkdtemp(join(tmpdir(), 'sesswire-poll-smoke-'))
const sessions = {
  a: '11111111-1111-4111-8111-111111111111',
  b: '22222222-2222-4222-8222-222222222222',
  changed: '33333333-3333-4333-8333-333333333333'
}
const children = []
async function waitFor(check, message) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return
    await delay(20)
  }
  assert.fail(message)
}
async function launch(slot) {
  const logPath = join(root, slot + '.jsonl')
  const readyPath = join(root, slot + '-ready.json')
  const child = spawn(process.execPath, [fileURLToPath(new URL('./cc-poll.mjs', import.meta.url)), logPath, readyPath], { stdio: ['pipe', 'pipe', 'pipe'] })
  const closed = once(child, 'close')
  const result = { child, closed, logPath, stderrBytes: 0, stdoutBytes: 0, forcedSignals: [] }
  children.push(result)
  child.stderr.on('data', chunk => { result.stderrBytes += chunk.length })
  child.stdout.on('data', chunk => { result.stdoutBytes += chunk.length })
  await waitFor(async () => {
    try { result.endpoint = JSON.parse(await readFile(readyPath, 'utf8')); return true } catch { return false }
  }, 'Polling probe did not become ready')
  assert.deepEqual(Object.keys(result.endpoint).sort(), ['pid', 'port'])
  assert.equal(result.endpoint.pid, child.pid)
  assert.ok(Number.isInteger(result.endpoint.port) && result.endpoint.port > 0)
  return result
}
function send(probe, path, value, { method = 'POST', headers = {}, raw } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port: probe.endpoint.port, path, method,
      headers: { 'content-type': 'application/json', ...headers }
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.setTimeout(2000, () => req.destroy(new Error('Local polling smoke request timed out')))
    req.end(raw ?? (value === undefined ? '' : JSON.stringify(value)))
  })
}
const poll = (probe, id) => send(probe, '/poll?sessionId=' + id, undefined, { method: 'GET' })
const ingress = (id, marker, text = 'Disposable fake-client ingress test') => ({ target_session_id: id, message_id: marker, text })
async function events(probe) {
  try { return (await readFile(probe.logPath, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse) } catch { return [] }
}
const resultFor = async (probe, marker) => (await events(probe)).find(value => value.event === 'native-submit-result' && value.messageId === marker)

try {
  const a = await launch('a')
  const b = await launch('b')
  assert.notEqual(a.endpoint.port, b.endpoint.port)
  const payload = ingress(sessions.a, 'sesswire-smoke-boundary')
  assert.equal((await send(a, '/in', payload, { headers: { origin: 'https://example.invalid' } })).status, 403)
  assert.equal((await send(a, '/in', payload, { headers: { host: 'example.invalid' } })).status, 403)
  assert.equal((await send(a, '/in', payload, { headers: { host: '127.0.0.1:1' } })).status, 403)
  assert.equal((await send(a, '/in', payload, { method: 'GET' })).status, 404)
  assert.equal((await send(a, '/elsewhere', payload)).status, 404)
  assert.equal((await send(a, '/in', payload, { headers: { 'content-type': 'text/plain' } })).status, 415)
  assert.equal((await send(a, '/in', undefined, { raw: 'null' })).status, 400)
  assert.equal((await send(a, '/in', undefined, { raw: '{' })).status, 400)
  assert.equal((await send(a, '/in', undefined, { raw: 'x'.repeat(8193) })).status, 413)
  assert.equal((await send(a, '/in', ingress(sessions.a, 'invalid-marker'))).status, 400)
  assert.equal((await send(a, '/in', ingress(sessions.a, 'sesswire-long', 'x'.repeat(4097)))).status, 400)
  assert.equal((await send(a, '/in', ingress(sessions.a, 'sesswire-utf8', '\u00e9'.repeat(2049)))).status, 400)
  assert.equal((await send(a, '/in', { ...payload, extra: 'not-allowed' })).status, 400)
  assert.equal((await send(a, '/in', payload)).status, 409, 'Ingress requires a registered native identity')
  assert.equal((await poll(a, 'not-a-uuid')).status, 400)
  assert.equal((await send(a, '/poll?sessionId=' + sessions.a + '&extra=x', undefined, { method: 'GET' })).status, 400)
  assert.deepEqual((await poll(a, sessions.a)).value, { message: null })
  await poll(a, sessions.a)
  await poll(b, sessions.b)
  assert.equal((await events(a)).filter(value => value.event === 'native-session-registered').length, 1)
  assert.equal((await send(a, '/in', ingress(sessions.b, 'sesswire-wrong-target'))).status, 409)
  const accepted = await send(a, '/in', payload)
  assert.equal(accepted.status, 202)
  assert.deepEqual(accepted.value, { message_id: payload.message_id, evidence: 'pending', native_receipt: 'unknown', retry: false })
  assert.equal((await send(a, '/in', payload)).status, 409)
  assert.deepEqual((await poll(b, sessions.b)).value, { message: null }, 'A marker must not reach slot B')
  assert.equal((await send(a, '/result', { sessionId: sessions.a, message_id: payload.message_id, outcome: 'accepted' })).status, 409)
  assert.deepEqual((await poll(a, sessions.a)).value, { message_id: payload.message_id, target_session_id: sessions.a, text: payload.text })
  assert.deepEqual((await poll(a, sessions.a)).value, { message: null }, 'Uncertain handoff must not repeat')
  assert.equal(await resultFor(a, payload.message_id), undefined, 'Handoff is not native acceptance')
  assert.equal((await send(a, '/result', { sessionId: sessions.b, message_id: payload.message_id, outcome: 'accepted' })).status, 409)
  assert.equal((await send(a, '/result', { sessionId: sessions.a, message_id: payload.message_id, outcome: 'accepted', detail: 'not-allowed' })).status, 400)
  assert.equal((await send(a, '/result', { sessionId: sessions.a, message_id: payload.message_id, outcome: 'unknown' })).status, 200)
  assert.equal((await send(a, '/result', { sessionId: sessions.a, message_id: payload.message_id, outcome: 'accepted' })).status, 409)
  assert.equal((await send(a, '/observe', { sessionId: sessions.b, message_id: payload.message_id })).status, 409)

  const beforeChange = ingress(sessions.a, 'sesswire-before-session-change')
  assert.equal((await send(a, '/in', beforeChange)).status, 202)
  assert.deepEqual((await poll(a, sessions.changed)).value, { message: null }, 'New native identity must not receive old pending text')
  assert.equal((await send(a, '/in', ingress(sessions.a, 'sesswire-stale-id'))).status, 409)
  const afterChange = ingress(sessions.changed, 'sesswire-after-session-change')
  assert.equal((await send(a, '/in', afterChange)).status, 202)
  assert.equal((await poll(a, sessions.changed)).value.message_id, afterChange.message_id)
  assert.deepEqual((await poll(a, sessions.changed)).value, { message: null })
  assert.equal((await poll(a, sessions.a)).value.message_id, beforeChange.message_id)

  // Exercise the real mod with fake host APIs; no Claude process or model runs.
  const hooks = new Map()
  let currentId = sessions.a
  let secondReadId
  let idReads = 0
  let callback
  let promptAnswer = { text: 'Fake host accepted prompt' }
  let holdPrompt
  let promptRelease
  const submissions = []
  const envReads = []
  let pollRequests = 0
  register((name, matcher, handler) => hooks.set(name === 'tool.call' ? matcher.tool : name, handler ?? matcher))
  const $ = {
    session: { id: async () => { idReads++; return secondReadId && idReads % 2 === 0 ? secondReadId : currentId } },
    env: { get: async name => { envReads.push(name); return 'http://127.0.0.1:' + a.endpoint.port } },
    tool: { register: async () => {} },
    clock: { every: (ms, fn) => { assert.equal(ms, 1000); callback = fn; return { cancel() {} } } },
    http: { fetch: async (url, init = {}) => {
      assert.equal(init.timeoutMs, 2000)
      assert.equal(init.redirect, 'manual')
      if (url.includes('/poll?')) pollRequests++
      const response = await fetch(url, init)
      return { ok: response.ok, status: response.status, headers: {}, text: await response.text() }
    } },
    prompt: { submit: async value => {
      submissions.push(value)
      if (holdPrompt) await new Promise(resolve => { promptRelease = resolve })
      if (promptAnswer instanceof Error) throw promptAnswer
      return promptAnswer
    } }
  }
  await hooks.get('session.start')($, {}, async value => value)
  assert.deepEqual(envReads, ['SESSWIRE_PROBE_URL'])
  assert.equal(JSON.parse((await hooks.get('mcp__sesswire-poll-probe__identity')($)).result).sessionId, sessions.a)
  const outcomes = [
    ['sesswire-mod-accepted', { text: 'Accepted by fake host' }, 'accepted'],
    ['sesswire-mod-dropped', { drop: 'Unlogged arbitrary drop detail' }, 'dropped'],
    ['sesswire-mod-ambiguous', {}, 'unknown'],
    ['sesswire-mod-error', new Error('Unlogged arbitrary host error'), 'unknown']
  ]
  for (const [marker, answer, outcome] of outcomes) {
    await send(a, '/in', ingress(sessions.a, marker, 'Fake prompt text ' + marker))
    promptAnswer = answer
    callback()
    await waitFor(async () => Boolean(await resultFor(a, marker)), 'Fake mod did not report result')
    assert.equal((await resultFor(a, marker)).outcome, outcome)
    await delay(20)
  }
  assert.equal(submissions.length, 4)
  for (const value of submissions) assert.deepEqual(Object.keys(value), ['text'])
  assert.equal(submissions[0].text, '[Sesswire probe message sesswire-mod-accepted]\nFake prompt text sesswire-mod-accepted')

  const singleMarker = 'sesswire-mod-single-flight'
  holdPrompt = true
  promptAnswer = { text: 'Accepted once' }
  await send(a, '/in', ingress(sessions.a, singleMarker))
  callback()
  await waitFor(() => Boolean(promptRelease), 'Fake prompt did not start')
  const pollsBefore = pollRequests
  callback()
  callback()
  await delay(40)
  assert.equal(pollRequests, pollsBefore, 'Concurrent ticks must not dispatch another poll')
  promptRelease()
  holdPrompt = false
  await waitFor(async () => Boolean(await resultFor(a, singleMarker)), 'Single-flight result missing')
  await delay(20)
  const countBefore = submissions.length
  callback()
  await delay(80)
  assert.equal(submissions.length, countBefore, 'Completed or uncertain markers must not repeat prompt submission')

  const changedMarker = 'sesswire-mod-identity-recheck'
  await send(a, '/in', ingress(sessions.a, changedMarker))
  idReads = 0
  secondReadId = sessions.changed
  callback()
  await waitFor(async () => Boolean(await resultFor(a, changedMarker)), 'Identity-change result missing')
  assert.equal((await resultFor(a, changedMarker)).outcome, 'unknown')
  assert.equal(submissions.length, countBefore, 'Changed identity must prevent submission')
  secondReadId = undefined
  currentId = sessions.changed
  assert.equal(JSON.parse((await hooks.get('mcp__sesswire-poll-probe__identity')($)).result).sessionId, sessions.changed)
  currentId = sessions.a
  const observation = JSON.parse((await hooks.get('mcp__sesswire-poll-probe__observe')($, { message_id: 'sesswire-mod-accepted' })).result)
  assert.deepEqual(observation, { sessionId: sessions.a, message_id: 'sesswire-mod-accepted', recorded: true })

  const allEvents = await events(a)
  assert.ok(allEvents.every(value => Object.keys(value).every(key => ['at', 'event', 'sessionId', 'messageId', 'outcome'].includes(key))))
  const rawLog = await readFile(a.logPath, 'utf8')
  assert.ok(!rawLog.includes('Fake prompt text') && !rawLog.includes('Unlogged arbitrary'))
  assert.ok(allEvents.some(value => value.event === 'poll-handoff' && value.outcome === 'unknown'))
  assert.equal((await events(b)).filter(value => value.event === 'poll-handoff').length, 0)

  for (const probe of children) {
    probe.child.stdin.end()
    const [code, signal] = await Promise.race([probe.closed, delay(3000).then(() => { throw new Error('Polling probe did not exit naturally on stdin EOF') })])
    assert.equal(code, 0)
    assert.equal(signal, null)
    assert.equal(probe.stderrBytes, 0)
    assert.equal(probe.stdoutBytes, 0)
    assert.throws(() => process.kill(probe.endpoint.pid, 0), { code: 'ESRCH' })
    await assert.rejects(poll(probe, sessions.a), error => error.code === 'ECONNREFUSED')
  }
  await writeFile(join(root, 'summary.json'), JSON.stringify({
    scope: 'loopback-http-and-fake-mod-host-only', claudeLaunched: false, nativeIngressProven: false,
    slotIsolation: true, oneHandoffPerMarker: true, nativeIdRecheck: true, naturalEofExit: true, forcedSignals: []
  }, null, 2) + '\n')
  console.log('PASS: loopback boundaries, fake-mod outcomes and native-ID recheck, one handoff, A/B isolation, natural EOF exit; native ingress unproven. Evidence: ' + root)
} finally {
  for (const probe of children) {
    if (probe.child.exitCode === null && probe.child.signalCode === null) {
      probe.forcedSignals.push('SIGKILL')
      probe.child.kill('SIGKILL')
      await probe.closed
    }
  }
}

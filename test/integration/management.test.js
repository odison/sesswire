import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runCli } from '../../src/cli/index.js'
import { startSesswire } from '../../src/runtime/main.js'

const makeOutput = () => { let value = ''; return { write: text => { value += text }, reset: () => { value = '' }, get value() { return value } } }

test('local management token configures names separately from adapter and observer credentials', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sesswire-admin-'))
  const env = { ...process.env, LOCALAPPDATA: root }
  const app = await startSesswire({ env, port: 0 })
  t.after(async () => { await app.close(); rmSync(root, { recursive: true, force: true }) })
  const adapter = readFileSync(app.tokenPath, 'utf8').trim()
  const observer = readFileSync(app.observerTokenPath, 'utf8').trim()
  const admin = readFileSync(app.adminTokenPath, 'utf8').trim()
  assert.equal(new Set([adapter, observer, admin]).size, 3)
  const post = async (path, body, token = adapter) => {
    const response = await fetch(app.endpoint + path, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: response.status, body: await response.json() }
  }
  assert.equal((await post('/v1/admin/scope/show', { scope: 'project' })).status, 401)
  assert.equal((await post('/v1/admin/scope/show', { scope: 'project' }, observer)).status, 401)
  const identities = [
    { product: 'codex', namespace: 'demo', nativeId: 'sender', runtimeId: 'runtime-sender' },
    { product: 'claude', namespace: 'demo', nativeId: 'recipient', runtimeId: 'runtime-recipient' }
  ]
  const sessions = []
  for (const identity of identities) {
    const observed = await post('/v1/session/observe', { ...identity, displayName: null, projectPath: null })
    assert.equal(observed.status, 200)
    assert.equal((await post('/v1/session/join', identity)).status, 200)
    sessions.push(observed.body.session)
  }
  const cliEnv = { ...env, SESSWIRE_URL: app.endpoint }
  const out = makeOutput(), err = makeOutput()
  assert.equal(await runCli(['scope', 'set', 'project', '0', sessions.map(item => item.shortcode).join(','), sessions[0].shortcode], { env: cliEnv, stdout: out, stderr: err }), 0)
  assert.equal(JSON.parse(out.value).version, 1)
  out.reset()
  assert.equal(await runCli(['name', 'set', 'project', '总负责人', '0', 'unicast', sessions[1].shortcode], { env: cliEnv, stdout: out, stderr: err }), 0)
  assert.equal(JSON.parse(out.value).version, 1)
  const sent = await post('/v1/message/send', { ...identities[0], requestId: 'b37d931f-09a8-4e3c-81a0-0b21c05e52c2', target: '总负责人', body: 'ready' })
  assert.equal(sent.status, 202)
  assert.equal(sent.body.queuedCount, 1)
  assert.equal(sent.body.deliveries[0].recipientAddress, sessions[1].address)
  assert.equal((await post('/v1/admin/scope/show', { scope: 'project' }, admin)).body.names[0].name, '总负责人')
})

test('CLI refuses a missing admin token without touching the router adapter token', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sesswire-admin-cli-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = { ...process.env, LOCALAPPDATA: root, SESSWIRE_URL: 'http://127.0.0.1:1' }
  const stdout = makeOutput(), stderr = makeOutput()
  assert.equal(await runCli(['scope', 'show', 'project'], { env, stdout, stderr }), 1)
  assert.match(stderr.value, /admin.token was not found/)
})

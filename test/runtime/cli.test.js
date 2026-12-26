import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { startSesswire } from '../../src/runtime/main.js'
import { Store } from '../../src/core/store.js'
import { localPaths } from '../../src/runtime/config.js'

const cliPath = fileURLToPath(new URL('../../src/cli/index.js', import.meta.url))

async function fixture(t) {
  const local = await mkdtemp(join(tmpdir(), 'sesswire-cli-'))
  const app = await startSesswire({ env: { LOCALAPPDATA: local }, port: 0 })
  t.after(async () => { await app.close(); await rm(local, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  return { app, local, env: { ...process.env, LOCALAPPDATA: local, SESSWIRE_URL: app.endpoint } }
}

async function invoke(args, options = {}) {
  const { runCli } = await import('../../src/cli/index.js')
  let stdout = ''
  let stderr = ''
  const code = await runCli(args, { ...options, stdout: { write: text => { stdout += text } }, stderr: { write: text => { stderr += text } } })
  return { code, stdout, stderr }
}

function seed(app) {
  const store = new Store(app.databasePath)
  try {
    const a = store.observeSession({ product: 'codex', namespace: 'test', nativeId: 'sender', runtimeId: 'sender-runtime', displayName: 'name\u001b[31m\u009bcontrol', projectPath: 'H:\\project\nline' })
    const b = store.observeSession({ product: 'claude', namespace: 'test', nativeId: 'recipient', runtimeId: 'recipient-runtime' })
    store.renameSession(a, '始皇')
    store.setJoined(a.address, true)
    store.setJoined(b.address, true)
    const firstId = randomUUID()
    store.createMessage({ id: firstId, senderAddress: a.address, recipientAddress: b.address, target: b.shortcode, body: 'body\u001b[2J\rforged\u009btext' })
    const attempt = store.beginAttempt(firstId, b.address, b.bindingId, b.generation)
    store.recordAttemptResult({ attemptId: attempt.id, recipientAddress: b.address, bindingId: b.bindingId, generation: b.generation, outcome: 'accepted', evidence: 'native-accepted\u001b[2J' })
    const replyId = randomUUID()
    store.createMessage({ id: replyId, senderAddress: b.address, recipientAddress: a.address, target: a.shortcode, body: 'explicit reply', replyTo: firstId })
    store.setJoined(b.address, false)
    store.setOffline(b.address, b.bindingId, b.generation)
    return { a, b, firstId, replyId, attempt }
  } finally { store.close() }
}

function child(args, env, script = cliPath) {
  return new Promise((resolve, reject) => {
    const process = spawn(globalThis.process.execPath, [script, ...args], { env, windowsHide: true })
    let stdout = ''
    let stderr = ''
    process.stdout.on('data', chunk => { stdout += chunk })
    process.stderr.on('data', chunk => { stderr += chunk })
    process.on('error', reject)
    process.on('close', code => resolve({ code, stdout, stderr }))
  })
}

test('status queries a running local router from a separate CLI process', async t => {
  const { app, env } = await fixture(t)
  const result = await child(['status', '--json'], env)
  assert.equal(result.code, 0, result.stderr)
  const view = JSON.parse(result.stdout)
  assert.equal(view.node.id, app.nodeId)
  assert.equal(view.counts.sessions, 0)
  assert.equal(view.counts.messages, 0)
})

test('the linked CLI and startup check find a router in the legacy POSIX directory', { skip: process.platform === 'win32' }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'sesswire-legacy-'))
  const app = await startSesswire({ env: { LOCALAPPDATA: join(home, 'AppData', 'Local') }, port: 0 })
  t.after(async () => { await app.close(); await rm(home, { recursive: true, force: true }) })
  const env = { ...process.env, HOME: home, SESSWIRE_URL: app.endpoint }
  delete env.LOCALAPPDATA
  delete env.XDG_DATA_HOME
  const link = join(home, 'linked cli.js')
  await symlink(cliPath, link)
  const status = await child(['status', '--json'], env, link)
  assert.equal(status.code, 0, status.stderr)
  assert.equal(JSON.parse(status.stdout).node.id, app.nodeId)
  const check = await child([], env, fileURLToPath(new URL('../../scripts/check-start.js', import.meta.url)))
  assert.equal(check.code, 1)
  assert.match(check.stderr, /another Sesswire router/i)
})

test('human queries display session membership, leases, replies, deliveries and attempts safely', async t => {
  const { app, env } = await fixture(t)
  const { a, b, firstId, replyId, attempt } = seed(app)
  const status = await invoke(['status'], { env })
  assert.equal(status.code, 0, status.stderr)
  assert.match(status.stdout, new RegExp(app.nodeId))
  assert.match(status.stdout, /2 sessions.*1 joined.*1 online/i)
  assert.match(status.stdout, /accepted.*1/i)
  assert.match(status.stdout, /does not mean.*read.*complete/i)
  const sessions = await invoke(['sessions'], { env })
  assert.equal(sessions.code, 0, sessions.stderr)
  assert.ok(sessions.stdout.includes(a.shortcode) && sessions.stdout.includes(b.shortcode))
  assert.match(sessions.stdout, /Nickname: 始皇/)
  assert.match(sessions.stdout, /joined.*online/)
  assert.match(sessions.stdout, /not joined.*offline/)
  assert.match(sessions.stdout, /\\u001b\[31m/)
  assert.match(sessions.stdout, /\\u009b/)
  const messages = await invoke(['messages'], { env })
  assert.equal(messages.code, 0, messages.stderr)
  assert.ok(messages.stdout.includes(firstId) && messages.stdout.includes(replyId))
  assert.match(messages.stdout, /reply to/i)
  assert.match(messages.stdout, /pending/)
  assert.match(messages.stdout, /accepted/)
  const detail = await invoke(['message', firstId], { env })
  assert.equal(detail.code, 0, detail.stderr)
  assert.ok(detail.stdout.includes(attempt.id))
  assert.ok(detail.stdout.includes(b.address))
  assert.match(detail.stdout, /native-accepted\\u001b\[2J/)
  for (const result of [status, sessions, messages, detail]) assert.doesNotMatch(result.stdout, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/)
})

test('message details display the resolution kind safely, including future and missing values', async t => {
  const { app, env } = await fixture(t)
  const { firstId } = seed(app)
  const detail = await invoke(['message', firstId, '--json'], { env })
  const view = JSON.parse(detail.stdout)
  t.mock.method(globalThis, 'fetch', async () => Response.json(view))
  view.selectedMessage.resolution = { kind: 'future\u001b[2J' }
  assert.ok((await invoke(['message', firstId], { env })).stdout.includes('Resolution: future\\u001b[2J'))
  delete view.selectedMessage.resolution
  const legacy = await invoke(['message', firstId], { env })
  assert.equal(legacy.code, 0)
  assert.doesNotMatch(legacy.stdout, /undefined/)
})

test('nickname transfer requires a nickname and two exact local shortcodes before reading credentials', async () => {
  const help = await invoke(['--help'])
  assert.match(help.stdout, /nickname transfer <nickname> <holderShortcode> <recipientShortcode>/)
  for (const values of [['始皇', '@ABCDE'], ['', '@ABCDE', '@FGHJK'], ['始皇', 'peer:@ABCDE', '@FGHJK'], ['始皇', '@ABCDE', '组'], ['始皇', '@ABCDE', '@FGHJK', 'extra']]) {
    const result = await invoke(['nickname', 'transfer', ...values], { env: { SESSWIRE_URL: 'invalid' } })
    assert.equal(result.code, 2)
    assert.match(result.stderr, /usage:/i)
  }
})

test('list limits bound real snapshots and JSON preserves message data without raw terminal controls', async t => {
  const { app, env } = await fixture(t)
  const { firstId } = seed(app)
  const sessions = await invoke(['sessions', '--limit', '1', '--json'], { env })
  assert.equal(sessions.code, 0, sessions.stderr)
  const roster = JSON.parse(sessions.stdout)
  assert.equal(roster.sessions.length, 1)
  assert.equal(roster.hasMore.sessions, true)
  const messages = await invoke(['messages', '--json', '--limit', '1'], { env })
  assert.equal(messages.code, 0, messages.stderr)
  const recent = JSON.parse(messages.stdout)
  assert.equal(recent.messages.length, 1)
  assert.equal(recent.hasMore.messages, true)
  assert.match((await invoke(['messages', '--limit', '1'], { env })).stdout, /truncated/i)
  assert.match((await invoke(['sessions', '--limit', '1'], { env })).stdout, /truncated/i)
  const detail = await invoke(['message', firstId, '--json'], { env })
  assert.equal(detail.code, 0, detail.stderr)
  assert.equal(JSON.parse(detail.stdout).selectedMessage.body, 'body\u001b[2J\rforged\u009btext')
  assert.doesNotMatch(detail.stdout, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/)
  for (const [command, limit] of [['sessions', '500'], ['messages', '100']]) assert.equal((await invoke([command, '--limit', limit], { env })).code, 0)
})

test('invalid arguments fail before touching local state and unknown messages are explicit', async t => {
  const local = await mkdtemp(join(tmpdir(), 'sesswire-cli-empty-'))
  t.after(() => rm(local, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const env = { LOCALAPPDATA: local }
  for (const args of [[], ['send'], ['status', '--limit', '2'], ['sessions', '--limit'], ['sessions', '--limit', '0'], ['sessions', '--limit', '501'], ['messages', '--limit', '101'], ['messages', '--limit', '1.5'], ['sessions', '--limit', '1e2'], ['status', '--json', '--json'], ['message'], ['message', 'not-a-uuid'], ['console', '--json'], ['sessions', 'extra']]) {
    const result = await invoke(args, { env })
    assert.equal(result.code, 2, JSON.stringify(args))
    assert.match(result.stderr, /usage:/i)
    assert.equal(result.stdout, '')
  }
  await assert.rejects(stat(localPaths(env).root), { code: 'ENOENT' })
  const { env: runningEnv } = await fixture(t)
  const missing = await invoke(['message', randomUUID()], { env: runningEnv })
  assert.equal(missing.code, 1)
  assert.match(missing.stderr, /message.*not found/i)
})

test('missing and invalid observation credentials never initialize or fall back to adapter token', async t => {
  const local = await mkdtemp(join(tmpdir(), 'sesswire-cli-token-'))
  t.after(() => rm(local, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const env = { LOCALAPPDATA: local }
  const missing = await invoke(['status'], { env })
  assert.equal(missing.code, 1)
  assert.match(missing.stderr, /console\.token.*not found/i)
  await assert.rejects(stat(localPaths(env).root), { code: 'ENOENT' })
  const { app, env: runningEnv } = await fixture(t)
  const adapterToken = (await readFile(app.tokenPath, 'utf8')).trim()
  await writeFile(app.observerTokenPath, adapterToken)
  const rejected = await invoke(['status'], { env: runningEnv })
  assert.equal(rejected.code, 1)
  assert.match(rejected.stderr, /rejected.*console\.token/i)
  assert.ok(!(rejected.stdout + rejected.stderr).includes(adapterToken))
  await writeFile(app.observerTokenPath, 'invalid\u001btoken')
  const invalid = await invoke(['status'], { env: runningEnv })
  assert.equal(invalid.code, 1)
  assert.match(invalid.stderr, /console\.token.*invalid/i)
  assert.doesNotMatch(invalid.stderr, /invalid\u001btoken/)
})

test('endpoint overrides permit only exact loopback HTTP origins and port env works', async t => {
  const { app, env } = await fixture(t)
  const token = (await readFile(app.observerTokenPath, 'utf8')).trim()
  for (const endpoint of ['https://127.0.0.1:43129', 'http://localhost:43129', 'http://example.invalid:43129', 'http://127.0.0.1:0', 'http://127.0.0.1:65536', app.endpoint + '/', app.endpoint + '?secret=x', app.endpoint + '#' + token, 'http://user:' + token + '@127.0.0.1:43129', ' http://127.0.0.1:43129']) {
    const result = await invoke(['status'], { env: { ...env, SESSWIRE_URL: endpoint } })
    assert.equal(result.code, 2, endpoint)
    assert.match(result.stderr, /SESSWIRE_URL/)
    assert.ok(!(result.stdout + result.stderr).includes(token))
  }
  for (const port of ['0', '65536', '-1', '1.5', '1e2', 'oops']) {
    const result = await invoke(['status'], { env: { ...env, SESSWIRE_URL: undefined, SESSWIRE_PORT: port } })
    assert.equal(result.code, 2)
    assert.match(result.stderr, /SESSWIRE_PORT/)
  }
  const port = new URL(app.endpoint).port
  const result = await invoke(['status', '--json'], { env: { ...env, SESSWIRE_URL: undefined, SESSWIRE_PORT: port } })
  assert.equal(result.code, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).node.id, app.nodeId)
})

test('console verifies observation before opening and never prints its token or opener error', async t => {
  const { app, env } = await fixture(t)
  const token = (await readFile(app.observerTokenPath, 'utf8')).trim()
  let opened
  const success = await invoke(['console'], { env, openBrowser: async url => { opened = url } })
  assert.equal(success.code, 0, success.stderr)
  assert.equal(opened, app.consoleUrl)
  assert.ok(!(success.stdout + success.stderr).includes(token))
  const failed = await invoke(['console'], { env, openBrowser: async () => { throw new Error('secret ' + token) } })
  assert.equal(failed.code, 1)
  assert.equal(failed.stdout, app.consoleUrl + '\n')
  assert.match(failed.stderr, /could not open.*browser/i)
  assert.ok(!(failed.stdout + failed.stderr).includes(token))
  await writeFile(app.observerTokenPath, 'c'.repeat(64))
  let attempted = false
  const denied = await invoke(['console'], { env, openBrowser: async () => { attempted = true } })
  assert.equal(denied.code, 1)
  assert.equal(attempted, false)
  assert.equal(denied.stdout, '')
})

test('unavailable services and redirecting servers cannot cause credential exposure', async t => {
  const { app, env } = await fixture(t)
  const token = (await readFile(app.observerTokenPath, 'utf8')).trim()
  const server = createServer((request, response) => { response.writeHead(302, { location: 'http://example.invalid/#' + token }); response.end() })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const redirectEndpoint = 'http://127.0.0.1:' + server.address().port
  t.after(() => new Promise(resolve => server.close(resolve)))
  const redirected = await invoke(['status'], { env: { ...env, SESSWIRE_URL: redirectEndpoint } })
  assert.equal(redirected.code, 1)
  assert.ok(!(redirected.stdout + redirected.stderr).includes(token))
  const unused = createServer()
  await new Promise(resolve => unused.listen(0, '127.0.0.1', resolve))
  const port = unused.address().port
  await new Promise(resolve => unused.close(resolve))
  const unavailable = await child(['status'], { ...env, SESSWIRE_URL: 'http://127.0.0.1:' + port })
  assert.equal(unavailable.code, 1)
  assert.match(unavailable.stderr, /cannot reach.*local Sesswire/i)
  assert.ok(!(unavailable.stdout + unavailable.stderr).includes(token))
})

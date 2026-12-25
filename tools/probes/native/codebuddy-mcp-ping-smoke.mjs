import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { PassThrough, Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createMcpResponder, runMcpPingServer } from './codebuddy-mcp-ping.mjs'

const script = fileURLToPath(new URL('./codebuddy-mcp-ping.mjs', import.meta.url))
const secret = 'private-protocol-token-and-transcript'
const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
const initialize = id => request(id, 'initialize', { protocolVersion: '2099-12-31', capabilities: {}, clientInfo: { name: 'local-smoke', version: '1' } })

async function fixture(t) {
  const prefix = 'sesswire-codebuddy-mcp-ping-smoke-'
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  t.after(async () => {
    assert.equal(dirname(resolve(root)).toLowerCase(), resolve(tmpdir()).toLowerCase())
    assert.ok(basename(root).startsWith(prefix))
    await rm(root, { recursive: true, force: true })
  })
  const runRoot = join(root, 'codebuddy-mcp-' + randomUUID())
  await mkdir(runRoot)
  const manifestFile = join(runRoot, 'server-manifest.json')
  const readyFile = join(runRoot, 'ready.json')
  const manifest = { version: 1, marker: 'SESSWIRE-MCP-INPUT-' + randomUUID(), rawOutput: 'SESSWIRE-MCP-RAW-' + randomUUID(), readyFile }
  const putManifest = value => writeFile(manifestFile, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value))
  await putManifest(manifest)
  const absent = () => assert.rejects(lstat(readyFile), error => error.code === 'ENOENT')
  const call = (id, args = { marker: manifest.marker }, name = 'ping') => request(id, 'tools/call', { name, arguments: args })
  const run = async chunks => {
    let stdout = ''
    const output = new Writable({ write(chunk, _encoding, callback) { stdout += chunk.toString(); callback() } })
    const input = chunks?.[Symbol.asyncIterator] ? chunks : Readable.from(Array.isArray(chunks) ? chunks : [chunks])
    const result = await runMcpPingServer({ manifestFile, input, output })
    return { ...result, stdout }
  }
  return { root, runRoot, manifestFile, readyFile, manifest, putManifest, absent, call, run }
}

function assertRedacted(result, f) {
  const text = JSON.stringify(result)
  for (const value of [secret, f.root, f.manifestFile, f.readyFile, 'stack']) assert.equal(text.includes(value), false, value)
}

async function completesWithin(promise, message) {
  const timeout = Symbol('timeout')
  let timer
  try {
    const result = await Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, 1000, timeout) })])
    assert.notEqual(result, timeout, message)
    return result
  } finally { clearTimeout(timer) }
}

test('static MCP handshake lists one exact raw tool, echoes bounded client version, and persists only readiness', async t => {
  const f = await fixture(t)
  const responder = await createMcpResponder({ manifestFile: f.manifestFile })
  assert.equal((await responder.respond(request(0, 'tools/list'))).error.code, -32002)
  await f.absent()
  const initialized = await responder.respond(initialize(1))
  assert.equal(initialized.result.protocolVersion, '2099-12-31')
  assert.deepEqual(initialized.result.capabilities, { tools: { listChanged: false } })
  await f.absent()
  assert.equal(await responder.respond({ jsonrpc: '2.0', method: 'notifications/initialized' }), null)
  const listed = await responder.respond(request(2, 'tools/list', {}))
  assert.deepEqual(listed.result.tools, [{ name: 'ping', description: 'Return a fixed disposable probe marker.', inputSchema: { type: 'object', properties: { marker: { type: 'string', const: f.manifest.marker } }, required: ['marker'], additionalProperties: false } }])
  assert.deepEqual(JSON.parse(await readFile(f.readyFile, 'utf8')), { initialized: true, toolsListed: true })
  assert.deepEqual((await responder.respond(f.call(3))).result, { content: [{ type: 'text', text: f.manifest.rawOutput }], isError: false })
  assert.deepEqual((await responder.respond(request(4, 'ping'))).result, {})
  const readyBefore = await readFile(f.readyFile)
  await responder.respond(initialize(5))
  await responder.respond(request(6, 'tools/list'))
  assert.deepEqual(await readFile(f.readyFile), readyBefore)
  assert.equal(JSON.stringify(initialized).includes('pid'), false)
})

test('exact arguments and the four request handlers reject all other action surfaces without leaking input', async t => {
  const f = await fixture(t)
  const responder = await createMcpResponder({ manifestFile: f.manifestFile })
  for (const protocolVersion of ['', 'x'.repeat(129), 'é'.repeat(65), 'valid\n' + secret, 1]) {
    assert.equal((await responder.respond(request(1, 'initialize', { protocolVersion }))).error.code, -32602)
  }
  await responder.respond(initialize(2))
  assert.equal((await responder.respond(f.call(3))).error.code, -32002)
  await responder.respond(request(4, 'tools/list'))
  for (const value of [f.call(5, {}), f.call(5, { marker: secret }), f.call(5, { marker: f.manifest.marker, extra: secret }), f.call(5, { marker: f.manifest.marker }, 'shell'), request(5, 'tools/call', { name: 'ping', arguments: { marker: f.manifest.marker }, env: secret })]) {
    const result = await responder.respond(value)
    assert.equal(result.error.code, -32602)
    assertRedacted(result, f)
  }
  for (const method of ['sampling/createMessage', 'resources/read', 'prompts/get', 'shell', secret]) {
    const result = await responder.respond(request(6, method, { private: secret }))
    assert.equal(result.error.code, -32601)
    assertRedacted(result, f)
  }
  for (const frame of [null, [], { jsonrpc: '1.0', id: 7, method: 'ping' }, { ...request(7, 'ping'), result: secret }, request(secret + '\n', 'ping')]) {
    assert.equal((await responder.respond(frame)).error.code, -32600)
  }
  assert.equal(await responder.respond({ jsonrpc: '2.0', method: secret, params: { private: secret } }), null)
})

test('concurrent requests serialize readiness and return only the fixed output', async t => {
  const f = await fixture(t)
  const responder = await createMcpResponder({ manifestFile: f.manifestFile })
  const results = await Promise.all([responder.respond(initialize(1)), responder.respond(request(2, 'tools/list')), ...Array.from({ length: 20 }, (_, i) => responder.respond(f.call(i + 3)))])
  assert.equal(results.length, 22)
  for (const result of results.slice(2)) assert.equal(result.result.content[0].text, f.manifest.rawOutput)
  assert.deepEqual(JSON.parse(await readFile(f.readyFile, 'utf8')), { initialized: true, toolsListed: true })
})

test('MCP metadata remains inert and never relaxes the exact tool argument schema', async t => {
  const f = await fixture(t)
  const responder = await createMcpResponder({ manifestFile: f.manifestFile })
  await responder.respond(initialize(1))
  assert.ok((await responder.respond(request(2, 'tools/list', { _meta: { progressToken: secret, sessionId: secret } }))).result)
  const call = f.call(3)
  call.params._meta = { progressToken: secret, sessionId: secret }
  const result = await responder.respond(call)
  assert.equal(result.result.content[0].text, f.manifest.rawOutput)
  assertRedacted(result, f)
  assert.equal((await responder.respond(f.call(4, { marker: f.manifest.marker, _meta: {} }))).error.code, -32602)
  assert.equal((await responder.respond(request(5, 'tools/list', { _meta: secret }))).error.code, -32602)
  assert.deepEqual(JSON.parse(await readFile(f.readyFile, 'utf8')), { initialized: true, toolsListed: true })
})

test('Windows forward slash absolute manifest paths retain canonical guards', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t)
  const responder = await createMcpResponder({ manifestFile: f.manifestFile.replaceAll('\\', '/') })
  assert.deepEqual((await responder.respond(request(1, 'ping'))).result, {})
})

test('manifest reads are exact, bounded to 4 KiB, and precede protocol input', async t => {
  const f = await fixture(t)
  const { marker: _marker, ...missing } = f.manifest
  for (const [value, failure] of [[{ ...f.manifest, extra: secret }, 'manifest-invalid'], [missing, 'manifest-invalid'], [{ ...f.manifest, version: 2 }, 'manifest-invalid'], [{ ...f.manifest, marker: secret }, 'manifest-invalid'], [{ ...f.manifest, rawOutput: f.manifest.rawOutput + '\n' }, 'manifest-invalid'], [{ ...f.manifest, readyFile: join(f.root, 'foreign.json') }, 'manifest-invalid'], ['{bad-' + secret, 'manifest-invalid'], [Buffer.from([0xff]), 'manifest-invalid'], [' '.repeat(4097), 'manifest-limit']]) {
    await f.putManifest(value)
    let consumed = false
    async function* input() { consumed = true; yield secret }
    const result = await f.run(input())
    assert.equal(result.failure, failure)
    assert.equal(consumed, false)
    assert.equal(result.stdout, '')
    assertRedacted(result, f)
  }
  const text = JSON.stringify(f.manifest)
  await f.putManifest(text + ' '.repeat(4096 - Buffer.byteLength(text)))
  assert.equal((await f.run('')).outcome, 'served')
})

test('manifest replacement and redirected directories are refused', async t => {
  const f = await fixture(t)
  const handle = await open(f.manifestFile, 'r')
  const prototype = Object.getPrototypeOf(handle)
  const originalRead = prototype.read
  await handle.close()
  let replaced = false
  t.mock.method(prototype, 'read', async function (...args) {
    const result = await originalRead.apply(this, args)
    if (!replaced) {
      replaced = true
      await rename(f.manifestFile, join(f.runRoot, 'old.json'))
      await f.putManifest(f.manifest)
    }
    return result
  })
  try { await assert.rejects(createMcpResponder({ manifestFile: f.manifestFile }), error => error.code === 'manifest-invalid') } finally { t.mock.restoreAll() }
  const alias = join(f.root, 'codebuddy-mcp-' + randomUUID())
  await symlink(f.runRoot, alias, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(createMcpResponder({ manifestFile: join(alias, 'server-manifest.json') }), error => error.code === 'manifest-invalid')
})

test('foreign, malformed, or redirected readiness is never overwritten', async t => {
  const f = await fixture(t)
  const responder = await createMcpResponder({ manifestFile: f.manifestFile })
  await responder.respond(initialize(1))
  for (const text of [secret, JSON.stringify({ initialized: true, toolsListed: true, extra: secret }), ' '.repeat(4097)]) {
    await writeFile(f.readyFile, text)
    await assert.rejects(responder.respond(request(2, 'tools/list')), error => /^readiness-/.test(error.code))
    assert.equal(await readFile(f.readyFile, 'utf8'), text)
  }
  await rm(f.readyFile)
  const target = join(f.runRoot, 'foreign.json')
  await writeFile(target, secret)
  try { await symlink(target, f.readyFile, 'file') } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') return t.skip('Windows file symlink privilege is unavailable')
    throw error
  }
  await assert.rejects(responder.respond(request(3, 'tools/list')), error => error.code === 'readiness-invalid')
  assert.equal(await readFile(target, 'utf8'), secret)
})

test('newline transport handles chunking, natural EOF, and 64 KiB frames', async t => {
  const f = await fixture(t)
  const first = JSON.stringify(initialize(1))
  const exact = first + ' '.repeat(65536 - Buffer.byteLength(first)) + '\n'
  const input = exact + JSON.stringify(request(2, 'tools/list')) + '\n' + JSON.stringify(f.call(3)) + '\n'
  const result = await f.run([input.slice(0, 17), input.slice(17, 65530), input.slice(65530)])
  assert.equal(result.outcome, 'served')
  const responses = result.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(responses.length, 3)
  assert.equal(responses[2].result.content[0].text, f.manifest.rawOutput)
  assert.equal((await f.run(exact.slice(0, -1) + ' \n')).failure, 'frame-limit')
  assert.equal((await f.run(' '.repeat(65537))).failure, 'frame-limit')
  for (const invalid of [secret + '\n', Buffer.from([0xff, 10]), JSON.stringify(request(1, 'ping'))]) {
    const failed = await f.run(invalid)
    assert.equal(failed.failure, 'protocol-invalid')
    assert.equal(failed.stdout, '')
    assertRedacted(failed, f)
  }
})

test('total input is bounded to 1 MiB and input/output failures are sanitized, including EPIPE', async t => {
  const f = await fixture(t)
  const line = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
  const frame = line + ' '.repeat(65535 - Buffer.byteLength(line)) + '\n'
  assert.equal((await f.run(Array(16).fill(frame))).outcome, 'served')
  assert.equal((await f.run([...Array(16).fill(frame), 'x'])).failure, 'total-limit')
  async function* broken() { throw new Error(secret) }
  const inputFailed = await f.run(broken())
  assert.equal(inputFailed.failure, 'input-unavailable')
  assertRedacted(inputFailed, f)
  const output = new Writable({ write(_chunk, _encoding, callback) { callback(Object.assign(new Error(secret), { code: 'EPIPE' })) } })
  const outputFailed = await runMcpPingServer({ manifestFile: f.manifestFile, input: Readable.from([JSON.stringify(request(1, 'ping')) + '\n']), output })
  assert.equal(outputFailed.failure, 'output-unavailable')
  assertRedacted(outputFailed, f)
})

test('output EPIPE stops an open stdin without waiting for EOF', async t => {
  const f = await fixture(t)
  const input = new PassThrough()
  let wrote
  const written = new Promise(resolve => { wrote = resolve })
  const output = new Writable({ write(_chunk, _encoding, callback) { callback(); wrote() } })
  const running = runMcpPingServer({ manifestFile: f.manifestFile, input, output })
  try {
    input.write(JSON.stringify(request(1, 'ping')) + '\n')
    await completesWithin(written, 'the fixture ping did not reach stdout')
    await new Promise(resolve => setImmediate(resolve))
    output.destroy(Object.assign(new Error(secret), { code: 'EPIPE' }))
    const result = await completesWithin(running, 'output failure must stop the server while stdin stays open')
    assert.deepEqual(result, { outcome: 'blocked', failure: 'output-unavailable' })
    assert.equal(input.destroyed, true)
    assertRedacted(result, f)
    output.emit('error', new Error(secret))
  } finally { input.destroy(); output.destroy(); await running }
})

test('output EPIPE wakes a held response write callback', async t => {
  const f = await fixture(t)
  const input = new PassThrough()
  let wrote
  let completeWrite
  const written = new Promise(resolve => { wrote = resolve })
  const output = new Writable({ write(_chunk, _encoding, callback) { completeWrite = callback; wrote() } })
  const running = runMcpPingServer({ manifestFile: f.manifestFile, input, output })
  try {
    input.write(JSON.stringify(request(1, 'ping')) + '\n')
    await completesWithin(written, 'the fixture ping did not reach the held write')
    output.destroy(Object.assign(new Error(secret), { code: 'EPIPE' }))
    const result = await completesWithin(running, 'output failure must wake an outstanding response write')
    assert.deepEqual(result, { outcome: 'blocked', failure: 'output-unavailable' })
    assert.equal(input.destroyed, true)
    assertRedacted(result, f)
  } finally { input.destroy(); output.destroy(); completeWrite?.(); await running }
})

test('closed, finished, or already failed stdout stops without more stdin', async t => {
  const f = await fixture(t)
  for (const state of ['close', 'finish', 'prefailed']) {
    const input = new PassThrough()
    let wrote
    const written = new Promise(resolve => { wrote = resolve })
    const output = new Writable({ write(_chunk, _encoding, callback) { callback(); wrote() } })
    if (state === 'prefailed') {
      output.on('error', () => {})
      const closed = new Promise(resolve => output.once('close', resolve))
      output.destroy(Object.assign(new Error(secret), { code: 'EPIPE' }))
      await closed
    }
    const running = runMcpPingServer({ manifestFile: f.manifestFile, input, output })
    try {
      if (state !== 'prefailed') {
        input.write(JSON.stringify(request(1, 'ping')) + '\n')
        await completesWithin(written, 'the fixture ping did not reach stdout')
        if (state === 'close') output.destroy()
        else output.end()
      }
      const result = await completesWithin(running, state + ' stdout must stop the server')
      assert.deepEqual(result, { outcome: 'blocked', failure: 'output-unavailable' })
      assert.equal(input.destroyed, true)
      assertRedacted(result, f)
    } finally { input.destroy(); output.destroy(); await running }
  }
})

test('CLI has fixed failures and the server imports no process/network or dynamic execution capability', async t => {
  const f = await fixture(t)
  const result = spawnSync(process.execPath, [script, f.manifestFile], { input: secret, encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, 'protocol-invalid\n')
  assertRedacted({ stdout: result.stdout, stderr: result.stderr }, f)
  const invalid = spawnSync(process.execPath, [script, '.'], { input: secret, encoding: 'utf8', windowsHide: true })
  assert.equal(invalid.status, 1)
  assert.equal(invalid.stderr, 'invalid-arguments\n')
  const source = await readFile(script, 'utf8')
  const imports = [...source.matchAll(/from '([^']+)'/g)].map(match => match[1])
  assert.deepEqual(imports, ['node:fs/promises', 'node:path', 'node:url'])
  assert.equal(/\beval\s*\(|new\s+Function\b|\bimport\s*\(/.test(source), false)
})

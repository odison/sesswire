import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { cleanupMcpProbe, prepareMcpProbe, statusMcpProbe } from './codebuddy-mcp-prepare.mjs'
import { createMcpResponder } from './codebuddy-mcp-ping.mjs'

const windows = process.platform === 'win32'
const script = fileURLToPath(new URL('./codebuddy-mcp-prepare.mjs', import.meta.url))
const pingFile = fileURLToPath(new URL('./codebuddy-mcp-ping.mjs', import.meta.url))
const secret = 'foreign-provider-secret-and-settings'

async function fixture(t) {
  const prefix = 'sesswire-codebuddy-mcp-prepare-smoke-'
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  const previousLocal = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = root
  t.after(async () => {
    if (previousLocal === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = previousLocal
    assert.equal(dirname(resolve(root)).toLowerCase(), resolve(tmpdir()).toLowerCase())
    assert.ok(basename(root).startsWith(prefix))
    await rm(root, { recursive: true, force: true })
  })
  const base = join(root, 'Sesswire', 'native-probe')
  const workspace = join(base, 'codebuddy-' + randomUUID(), 'workspace')
  await mkdir(workspace, { recursive: true })
  const markerFile = join(workspace, 'SESSWIRE-DISPOSABLE-PROBE.txt')
  await writeFile(markerFile, 'Disposable Sesswire CodeBuddy ACP capability probe. Local smoke fixture only.\n')
  let discovered = 0
  const discover = async options => { assert.deepEqual(options, { workspace }); discovered++; return { privateToken: secret } }
  const prepare = (options = {}) => prepareMcpProbe({ workspace, discover, ...options })
  const configFile = join(workspace, '.mcp.json')
  const configAbsent = () => assert.rejects(lstat(configFile), error => error.code === 'ENOENT')
  return { root, base, workspace, markerFile, configFile, configAbsent, prepare, discoveries: () => discovered }
}

function safeFailure(result, f) {
  const text = JSON.stringify(result)
  assert.equal(text.includes(secret), false)
  assert.equal(text.includes('stack'), false)
  if (!result.runRoot) assert.equal(text.includes(f.root), false)
}

test('preparation creates only an exclusive static project server and evidence, preserving existing settings', { skip: !windows }, async t => {
  const f = await fixture(t)
  const settings = join(f.workspace, '.codebuddy', 'settings.json')
  const localSettings = join(f.workspace, '.codebuddy', 'settings.local.json')
  await mkdir(dirname(settings))
  await writeFile(settings, secret)
  await writeFile(localSettings, secret + '-local')
  const result = await f.prepare()
  assert.equal(result.outcome, 'prepared')
  assert.equal(f.discoveries(), 1)
  assert.match(result.serverName, /^sesswireprobe[0-9a-f]{12}$/)
  assert.equal(result.expectedToolName, 'mcp__' + result.serverName + '__ping')
  assert.equal(dirname(result.runRoot), f.base)
  assert.match(basename(result.runRoot), /^codebuddy-mcp-[0-9a-f-]{36}$/)
  assert.deepEqual(JSON.parse(await readFile(f.configFile, 'utf8')), { mcpServers: { [result.serverName]: { type: 'stdio', command: process.execPath, args: [pingFile, result.serverManifestFile], cwd: f.workspace } } })
  assert.equal(await readFile(f.configFile, 'utf8'), result.configText)
  assert.equal(await readFile(settings, 'utf8'), secret)
  assert.equal(await readFile(localSettings, 'utf8'), secret + '-local')
  const manifest = JSON.parse(await readFile(result.serverManifestFile, 'utf8'))
  assert.deepEqual(Object.keys(manifest), ['version', 'marker', 'rawOutput', 'readyFile'])
  assert.match(manifest.marker, /^SESSWIRE-MCP-INPUT-[0-9a-f-]{36}$/)
  assert.match(manifest.rawOutput, /^SESSWIRE-MCP-RAW-[0-9a-f-]{36}$/)
  assert.equal(manifest.readyFile, result.readyFile)
  for (const field of ['productLaunchInvoked', 'promptAttempted', 'modelCalled', 'nativeSessionIdentityVerified', 'serverStartInvoked', 'readinessVerified']) assert.equal(result[field], false)
  assert.equal(JSON.stringify(result).includes(secret), false)
  assert.deepEqual(result.commands.status, [process.execPath, script, '--status', result.runRoot])
  await assert.rejects(lstat(result.readyFile), error => error.code === 'ENOENT')
})

test('status claims only initialization and listing, and cleanup removes exact config while preserving evidence', { skip: !windows }, async t => {
  const f = await fixture(t)
  const prepared = await f.prepare()
  assert.equal(prepared.outcome, 'prepared')
  const before = await statusMcpProbe({ runRoot: prepared.runRoot })
  assert.equal(before.outcome, 'status')
  assert.equal(before.configuration, 'unchanged')
  assert.equal(before.readinessVerified, false)
  const responder = await createMcpResponder({ manifestFile: prepared.serverManifestFile })
  await responder.respond({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })
  assert.equal((await statusMcpProbe({ runRoot: prepared.runRoot })).readinessVerified, false)
  await responder.respond({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  const ready = await statusMcpProbe({ runRoot: prepared.runRoot })
  assert.equal(ready.readinessVerified, true)
  assert.equal(ready.readinessMeaning, 'server-initialize-and-tools-list-requests-seen-only')
  assert.equal(ready.nativeSessionIdentityVerified, false)
  assert.equal(ready.modelCalled, false)
  const evidence = await readFile(join(prepared.runRoot, 'preparation.json'))
  const cleaned = await cleanupMcpProbe({ runRoot: prepared.runRoot })
  assert.equal(cleaned.outcome, 'cleaned')
  assert.equal(cleaned.configuration, 'removed')
  await f.configAbsent()
  assert.deepEqual(await readFile(join(prepared.runRoot, 'preparation.json')), evidence)
  assert.equal((await lstat(prepared.serverManifestFile)).isFile(), true)
  assert.equal((await lstat(prepared.readyFile)).isFile(), true)
  assert.equal((await cleanupMcpProbe({ runRoot: prepared.runRoot })).configuration, 'absent')
})

test('existing config is refused without discovery or rewriting, including directories', { skip: !windows }, async t => {
  const f = await fixture(t)
  await writeFile(f.configFile, secret)
  const existing = await f.prepare()
  assert.equal(existing.failure, 'workspace-mcp-exists')
  assert.equal(f.discoveries(), 0)
  assert.equal(await readFile(f.configFile, 'utf8'), secret)
  safeFailure(existing, f)
  await rm(f.configFile)
  await mkdir(f.configFile)
  assert.equal((await f.prepare()).failure, 'workspace-mcp-exists')
  assert.equal((await lstat(f.configFile)).isDirectory(), true)
})

test('discovery is read only, injected, and failed discovery leaves workspace configuration absent', { skip: !windows }, async t => {
  const f = await fixture(t)
  const failed = await f.prepare({ discover: async () => { throw new Error(secret + f.root) } })
  assert.equal(failed.failure, 'endpoint-unavailable')
  assert.equal(Object.hasOwn(failed, 'runRoot'), false)
  await f.configAbsent()
  safeFailure(failed, f)
  const raced = await f.prepare({ discover: async () => writeFile(f.configFile, secret, { flag: 'wx' }) })
  assert.equal(raced.failure, 'workspace-mcp-exists')
  assert.equal(await readFile(f.configFile, 'utf8'), secret)
})

test('simultaneous preparation has one exclusive config winner and never cleans another invocation config', { skip: !windows }, async t => {
  const f = await fixture(t)
  const results = await Promise.all([f.prepare(), f.prepare()])
  assert.equal(results.filter(result => result.outcome === 'prepared').length, 1)
  const prepared = results.find(result => result.outcome === 'prepared')
  const refused = results.find(result => result.outcome === 'blocked')
  assert.equal(refused.failure, 'workspace-mcp-exists')
  assert.equal(await readFile(f.configFile, 'utf8'), prepared.configText)
  assert.equal((await statusMcpProbe({ runRoot: prepared.runRoot })).configuration, 'unchanged')
  assert.equal((await f.prepare()).failure, 'workspace-mcp-exists')
})

test('partial preparation failure removes only the exact config written by its own invocation', { skip: !windows }, async t => {
  const f = await fixture(t)
  const handle = await open(f.markerFile, 'r')
  const prototype = Object.getPrototypeOf(handle)
  const originalWrite = prototype.writeFile
  await handle.close()
  t.mock.method(prototype, 'writeFile', async function (text, ...args) {
    await originalWrite.call(this, text, ...args)
    if (typeof text === 'string' && text.startsWith('{\n  "mcpServers"')) throw new Error(secret)
  })
  let result
  try { result = await f.prepare() } finally { t.mock.restoreAll() }
  assert.equal(result.outcome, 'blocked')
  assert.equal(result.configCleanup, 'removed')
  await f.configAbsent()
  assert.equal((await lstat(join(result.runRoot, 'preparation.json'))).isFile(), true)
  safeFailure(result, f)
})

test('modified config is reported and preserved by cleanup', { skip: !windows }, async t => {
  const f = await fixture(t)
  const prepared = await f.prepare()
  await writeFile(f.configFile, secret)
  const status = await statusMcpProbe({ runRoot: prepared.runRoot })
  assert.equal(status.configuration, 'modified')
  const cleanup = await cleanupMcpProbe({ runRoot: prepared.runRoot })
  assert.equal(cleanup.outcome, 'preserved')
  assert.equal(cleanup.configuration, 'preserved')
  assert.equal(await readFile(f.configFile, 'utf8'), secret)
  assert.equal((await lstat(join(prepared.runRoot, 'preparation.json'))).isFile(), true)
  safeFailure(status, f)
  safeFailure(cleanup, f)
})

test('Windows forward slash absolute workspace and run paths prepare and clean safely', { skip: !windows }, async t => {
  const f = await fixture(t)
  const prepared = await f.prepare({ workspace: f.workspace.replaceAll('\\', '/') })
  assert.equal(prepared.outcome, 'prepared')
  assert.equal(prepared.workspace, f.workspace)
  const runRoot = prepared.runRoot.replaceAll('\\', '/')
  assert.equal((await statusMcpProbe({ runRoot })).configuration, 'unchanged')
  assert.equal((await cleanupMcpProbe({ runRoot })).configuration, 'removed')
})

test('disposable layout, canonical paths, marker and redirected workspace ancestry are guarded', { skip: !windows }, async t => {
  const f = await fixture(t)
  for (const workspace of ['.', f.base, f.workspace + '\\.', f.root]) {
    const result = await f.prepare({ workspace })
    assert.equal(result.outcome, 'blocked')
    safeFailure(result, f)
  }
  await writeFile(f.markerFile, secret)
  assert.equal((await f.prepare()).failure, 'workspace-not-disposable')
  await writeFile(f.markerFile, 'Disposable Sesswire CodeBuddy ACP capability probe.' + ' '.repeat(1025))
  assert.equal((await f.prepare()).failure, 'workspace-not-disposable')
  await writeFile(f.markerFile, 'Disposable Sesswire CodeBuddy ACP capability probe.')
  const aliasParent = join(f.base, 'codebuddy-' + randomUUID())
  await symlink(dirname(f.workspace), aliasParent, 'junction')
  assert.equal((await f.prepare({ workspace: join(aliasParent, 'workspace') })).failure, 'workspace-not-disposable')
  await f.configAbsent()
  assert.equal(f.discoveries(), 0)
})

test('redirected run roots and configs are preserved, and bounded/tampered preparations cannot authorize cleanup', { skip: !windows }, async t => {
  const f = await fixture(t)
  const prepared = await f.prepare()
  const alias = join(f.base, 'codebuddy-mcp-' + randomUUID())
  await symlink(prepared.runRoot, alias, 'junction')
  assert.equal((await statusMcpProbe({ runRoot: alias })).failure, 'run-invalid')
  assert.equal((await cleanupMcpProbe({ runRoot: alias })).failure, 'run-invalid')
  const prepFile = join(prepared.runRoot, 'preparation.json')
  const original = await readFile(prepFile, 'utf8')
  for (const [text, failure] of [[JSON.stringify({ ...JSON.parse(original), configFile: join(f.root, 'foreign.json') }), 'preparation-invalid'], [JSON.stringify({ ...JSON.parse(original), extra: secret }), 'preparation-invalid'], [' '.repeat(16385), 'preparation-limit'], ['{broken-' + secret, 'preparation-invalid']]) {
    await writeFile(prepFile, text)
    const result = await cleanupMcpProbe({ runRoot: prepared.runRoot })
    assert.equal(result.failure, failure)
    assert.equal(await readFile(f.configFile, 'utf8'), prepared.configText)
    safeFailure(result, f)
  }
  await writeFile(prepFile, original)
  await rm(f.configFile)
  const target = join(f.workspace, 'foreign-config.json')
  await writeFile(target, prepared.configText)
  try { await symlink(target, f.configFile, 'file') } catch (error) {
    if (error.code === 'EPERM') return t.skip('Windows file symlink privilege is unavailable')
    throw error
  }
  assert.equal((await cleanupMcpProbe({ runRoot: prepared.runRoot })).outcome, 'preserved')
  assert.equal(await readFile(target, 'utf8'), prepared.configText)
})

test('status rejects malformed readiness and the fixed CLI exposes only prepare/status/cleanup modes', { skip: !windows }, async t => {
  const f = await fixture(t)
  const prepared = await f.prepare()
  await writeFile(prepared.readyFile, JSON.stringify({ initialized: true, toolsListed: true, nativeSessionId: secret }))
  const failed = await statusMcpProbe({ runRoot: prepared.runRoot })
  assert.equal(failed.failure, 'readiness-invalid')
  safeFailure(failed, f)
  await rm(prepared.readyFile)
  const status = spawnSync(process.execPath, [script, '--status', prepared.runRoot], { encoding: 'utf8', windowsHide: true })
  assert.equal(status.status, 0)
  assert.equal(status.stderr, '')
  assert.equal(JSON.parse(status.stdout).configuration, 'unchanged')
  const cleanup = spawnSync(process.execPath, [script, '--cleanup', prepared.runRoot], { encoding: 'utf8', windowsHide: true })
  assert.equal(cleanup.status, 0)
  assert.equal(JSON.parse(cleanup.stdout).configuration, 'removed')
  for (const args of [[], ['--workspace', f.workspace], ['--prepare', '.'], ['--status', prepared.runRoot, secret]]) {
    const invalid = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', windowsHide: true })
    assert.equal(invalid.status, 1)
    assert.deepEqual(JSON.parse(invalid.stdout), { outcome: 'blocked', failure: 'invalid-arguments' })
    assert.equal(invalid.stderr, '')
  }
})

test('invalid API arguments fail with fixed codes and no writes', async () => {
  for (const options of [undefined, null, [], {}, { workspace: '.', command: secret }, { workspace: '.', discover: false }]) {
    const result = await prepareMcpProbe(options)
    assert.equal(result.outcome, 'blocked')
    assert.equal(result.failure, 'invalid-arguments')
    assert.equal(JSON.stringify(result).includes(secret), false)
  }
  for (const operation of [statusMcpProbe, cleanupMcpProbe]) {
    for (const options of [undefined, null, [], {}, { runRoot: '.', extra: secret }]) {
      assert.equal((await operation(options)).failure, 'invalid-arguments')
    }
  }
})

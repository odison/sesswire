import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { discoverExactEndpoint } from './codebuddy-attach.mjs'

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const workspacePattern = new RegExp('^codebuddy-' + uuid + '$', 'i')
const runPattern = new RegExp('^codebuddy-mcp-' + uuid + '$', 'i')
const markerPattern = new RegExp('^SESSWIRE-MCP-INPUT-' + uuid + '$', 'i')
const rawPattern = new RegExp('^SESSWIRE-MCP-RAW-' + uuid + '$', 'i')
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const exactKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
const nativeSeparators = value => process.platform === 'win32' ? value.replaceAll('/', '\\') : value
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino
const blocked = code => Object.assign(new Error(code), { code })
const failures = new Set(['invalid-arguments', 'unsupported-platform', 'workspace-not-disposable', 'workspace-mcp-exists', 'workspace-config-invalid', 'run-invalid', 'preparation-invalid', 'preparation-limit', 'preparation-unavailable', 'manifest-invalid', 'manifest-limit', 'manifest-unavailable', 'readiness-invalid', 'readiness-unavailable', 'config-invalid', 'config-limit', 'config-unavailable', 'config-modified', 'preparation-failed', 'endpoint-unavailable', 'cleanup-failed'])
const moduleRoot = dirname(fileURLToPath(import.meta.url))
const pingFile = join(moduleRoot, 'codebuddy-mcp-ping.mjs')
const preparationFile = join(moduleRoot, 'codebuddy-mcp-prepare.mjs')
const limits = { preparation: 16 * 1024, manifest: 4 * 1024, readiness: 4 * 1024, config: 16 * 1024, marker: 1024 }
const preparationKeys = ['version', 'product', 'interface', 'expectedToolName', 'serverName', 'workspace', 'configFile', 'configText', 'serverManifestFile', 'readyFile', 'startedAt']

async function canonicalDirectory(value, code) {
  if (typeof value !== 'string' || !isAbsolute(value) || !samePath(nativeSeparators(value), resolve(value))) throw blocked(code)
  try {
    const canonical = await realpath(value)
    if (!samePath(resolve(value), canonical)) throw blocked(code)
    let current = canonical
    for (let depth = 0; depth < 128; depth++) {
      const info = await lstat(current)
      if (!info.isDirectory() || info.isSymbolicLink()) throw blocked(code)
      const parent = dirname(current)
      if (samePath(parent, current)) return canonical
      current = parent
    }
  } catch {}
  throw blocked(code)
}

async function probeBase() {
  if (process.platform !== 'win32') throw blocked('unsupported-platform')
  const local = await canonicalDirectory(process.env.LOCALAPPDATA, 'workspace-not-disposable')
  return canonicalDirectory(join(local, 'Sesswire', 'native-probe'), 'workspace-not-disposable')
}

async function readBounded(filePath, kind, json = true) {
  let file
  try {
    const before = await lstat(filePath)
    if (!before.isFile() || before.isSymbolicLink()) throw blocked(kind + '-invalid')
    if (before.size > limits[kind]) throw blocked(kind + '-limit')
    file = await open(filePath, 'r')
    const opened = await file.stat()
    if (!opened.isFile() || !sameFile(before, opened)) throw blocked(kind + '-invalid')
    const bytes = Buffer.alloc(limits[kind] + 1)
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length > limits[kind]) throw blocked(kind + '-limit')
    const after = await lstat(filePath)
    if (!after.isFile() || after.isSymbolicLink() || !sameFile(opened, after)) throw blocked(kind + '-invalid')
    let text
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)) } catch { throw blocked(kind + '-invalid') }
    if (!json) return { text, info: after }
    try { return JSON.parse(text) } catch { throw blocked(kind + '-invalid') }
  } catch (error) {
    if (failures.has(error?.code)) throw error
    throw blocked(kind === 'marker' ? 'workspace-not-disposable' : kind + '-unavailable')
  } finally { await file?.close().catch(() => {}) }
}

async function validateWorkspace(workspace, base) {
  workspace = await canonicalDirectory(workspace, 'workspace-not-disposable')
  if (basename(workspace) !== 'workspace' || !workspacePattern.test(basename(dirname(workspace))) ||
      !samePath(dirname(dirname(workspace)), base)) throw blocked('workspace-not-disposable')
  const { text } = await readBounded(join(workspace, 'SESSWIRE-DISPOSABLE-PROBE.txt'), 'marker', false)
  if (!text.startsWith('Disposable Sesswire CodeBuddy ACP capability probe.')) throw blocked('workspace-not-disposable')
  return workspace
}

async function absent(filePath) {
  try { await lstat(filePath); return false } catch (error) {
    if (error?.code === 'ENOENT') return true
    throw blocked('workspace-config-invalid')
  }
}

function configFor(workspace, serverName, serverManifestFile) {
  return JSON.stringify({ mcpServers: { [serverName]: { type: 'stdio', command: process.execPath, args: [pingFile, serverManifestFile], cwd: workspace } } }, null, 2) + '\n'
}

async function writeExclusive(filePath, text, onCreated = () => {}) {
  let file
  try {
    file = await open(filePath, 'wx', 0o600)
    onCreated()
    await file.writeFile(text)
    const written = await file.stat()
    await file.close(); file = undefined
    const after = await lstat(filePath)
    if (!after.isFile() || after.isSymbolicLink() || !sameFile(written, after)) throw blocked('preparation-failed')
  } finally { await file?.close().catch(() => {}) }
}

async function removeExactConfig(preparation) {
  const base = await probeBase()
  await validateWorkspace(preparation.workspace, base)
  if (await absent(preparation.configFile)) return 'absent'
  let recorded
  try { recorded = await readBounded(preparation.configFile, 'config', false) } catch { return 'preserved' }
  if (recorded.text !== preparation.configText) return 'preserved'
  const beforeUnlink = await lstat(preparation.configFile)
  if (!beforeUnlink.isFile() || beforeUnlink.isSymbolicLink() || !sameFile(recorded.info, beforeUnlink)) return 'preserved'
  await unlink(preparation.configFile)
  return 'removed'
}

const safeFailure = error => failures.has(error?.code) ? error.code : 'preparation-failed'
const claims = { productLaunchInvoked: false, promptAttempted: false, modelCalled: false, nativeSessionIdentityVerified: false }
const commandsFor = runRoot => ({ status: [process.execPath, preparationFile, '--status', runRoot], cleanup: [process.execPath, preparationFile, '--cleanup', runRoot] })

// Preparation writes only this invocation's static project configuration. It
// never starts the server, launches the product, connects IPC, or submits a turn.
export async function prepareMcpProbe(options = {}) {
  let preparation
  let runRoot
  let configCreated = false
  try {
    if (!object(options) || Object.keys(options).some(key => !['workspace', 'discover'].includes(key)) ||
        typeof options.workspace !== 'string' || (options.discover !== undefined && typeof options.discover !== 'function')) throw blocked('invalid-arguments')
    const base = await probeBase()
    const workspace = await validateWorkspace(options.workspace, base)
    const configFile = join(workspace, '.mcp.json')
    if (!(await absent(configFile))) throw blocked('workspace-mcp-exists')
    try { await (options.discover || discoverExactEndpoint)({ workspace }) } catch { throw blocked('endpoint-unavailable') }
    // Recheck after read-only endpoint discovery before any preparation writes.
    await validateWorkspace(workspace, base)
    if (!(await absent(configFile))) throw blocked('workspace-mcp-exists')
    runRoot = join(base, 'codebuddy-mcp-' + randomUUID())
    await mkdir(runRoot)
    await canonicalDirectory(runRoot, 'run-invalid')
    const serverName = 'sesswireprobe' + randomUUID().replaceAll('-', '').slice(0, 12)
    const serverManifestFile = join(runRoot, 'server-manifest.json')
    const readyFile = join(runRoot, 'ready.json')
    preparation = { version: 1, product: 'codebuddy', interface: 'static-mcp-preparation', expectedToolName: 'mcp__' + serverName + '__ping', serverName, workspace, configFile, configText: configFor(workspace, serverName, serverManifestFile), serverManifestFile, readyFile, startedAt: new Date().toISOString() }
    const manifest = { version: 1, marker: 'SESSWIRE-MCP-INPUT-' + randomUUID(), rawOutput: 'SESSWIRE-MCP-RAW-' + randomUUID(), readyFile }
    const preparationText = JSON.stringify(preparation, null, 2) + '\n'
    if (Buffer.byteLength(preparationText) > limits.preparation || Buffer.byteLength(preparation.configText) > limits.config || Buffer.byteLength(JSON.stringify(manifest)) > limits.manifest) throw blocked('preparation-limit')
    await writeExclusive(serverManifestFile, JSON.stringify(manifest, null, 2) + '\n')
    await writeExclusive(join(runRoot, 'preparation.json'), preparationText)
    await validateWorkspace(workspace, base)
    try { await writeExclusive(configFile, preparation.configText, () => { configCreated = true }) } catch (error) {
      if (error?.code === 'EEXIST') throw blocked('workspace-mcp-exists')
      throw error
    }
    return { outcome: 'prepared', ...claims, runRoot, ...preparation, commands: commandsFor(runRoot), serverStartInvoked: false, readinessVerified: false, approvalRequired: 'native-mcp-server-startup' }
  } catch (error) {
    const result = { outcome: 'blocked', ...claims, failure: safeFailure(error) }
    if (runRoot) result.runRoot = runRoot
    if (configCreated && preparation) {
      try { result.configCleanup = await removeExactConfig(preparation) } catch { result.configCleanup = 'preserved' }
    }
    return result
  }
}

async function loadPreparation(runRoot) {
  const base = await probeBase()
  runRoot = await canonicalDirectory(runRoot, 'run-invalid')
  if (!runPattern.test(basename(runRoot)) || !samePath(dirname(runRoot), base)) throw blocked('run-invalid')
  const preparation = await readBounded(join(runRoot, 'preparation.json'), 'preparation')
  if (!exactKeys(preparation, preparationKeys) || preparation.version !== 1 || preparation.product !== 'codebuddy' ||
      preparation.interface !== 'static-mcp-preparation' || typeof preparation.serverName !== 'string' || !/^sesswireprobe[0-9a-f]{12}$/.test(preparation.serverName) ||
      preparation.expectedToolName !== 'mcp__' + preparation.serverName + '__ping' ||
      typeof preparation.startedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(preparation.startedAt) || !Number.isFinite(Date.parse(preparation.startedAt))) throw blocked('preparation-invalid')
  const workspace = await validateWorkspace(preparation.workspace, base)
  if (preparation.configFile !== join(workspace, '.mcp.json') || preparation.serverManifestFile !== join(runRoot, 'server-manifest.json') ||
      preparation.readyFile !== join(runRoot, 'ready.json') || preparation.configText !== configFor(workspace, preparation.serverName, preparation.serverManifestFile)) throw blocked('preparation-invalid')
  const manifest = await readBounded(preparation.serverManifestFile, 'manifest')
  if (!exactKeys(manifest, ['version', 'marker', 'rawOutput', 'readyFile']) || manifest.version !== 1 ||
      typeof manifest.marker !== 'string' || !markerPattern.test(manifest.marker) || typeof manifest.rawOutput !== 'string' || !rawPattern.test(manifest.rawOutput) ||
      manifest.readyFile !== preparation.readyFile) throw blocked('manifest-invalid')
  return { preparation, runRoot }
}

async function configStatus(preparation) {
  if (await absent(preparation.configFile)) return 'absent'
  try { return (await readBounded(preparation.configFile, 'config', false)).text === preparation.configText ? 'unchanged' : 'modified' } catch { return 'modified' }
}

export async function statusMcpProbe(options = {}) {
  try {
    if (!exactKeys(options, ['runRoot'])) throw blocked('invalid-arguments')
    const { preparation, runRoot } = await loadPreparation(options.runRoot)
    const configuration = await configStatus(preparation)
    let readinessVerified = false
    if (!(await absent(preparation.readyFile))) {
      const ready = await readBounded(preparation.readyFile, 'readiness')
      if (!exactKeys(ready, ['initialized', 'toolsListed']) || ready.initialized !== true || ready.toolsListed !== true) throw blocked('readiness-invalid')
      readinessVerified = true
    }
    return { outcome: 'status', ...claims, runRoot, configuration, readinessVerified, readinessMeaning: 'server-initialize-and-tools-list-requests-seen-only', expectedToolName: preparation.expectedToolName, commands: commandsFor(runRoot) }
  } catch (error) { return { outcome: 'blocked', ...claims, failure: safeFailure(error) } }
}

export async function cleanupMcpProbe(options = {}) {
  try {
    if (!exactKeys(options, ['runRoot'])) throw blocked('invalid-arguments')
    const { preparation, runRoot } = await loadPreparation(options.runRoot)
    const configuration = await removeExactConfig(preparation)
    return { outcome: configuration === 'preserved' ? 'preserved' : 'cleaned', ...claims, runRoot, configuration, evidencePreserved: true }
  } catch (error) { return { outcome: 'blocked', ...claims, failure: safeFailure(error) } }
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] || '')).href) {
  process.stdout.on('error', () => { process.exitCode = 1 })
  process.stderr.on('error', () => { process.exitCode = 1 })
  const args = process.argv.slice(2)
  const operation = { '--prepare': prepareMcpProbe, '--status': statusMcpProbe, '--cleanup': cleanupMcpProbe }[args[0]]
  const result = args.length === 2 && operation && isAbsolute(args[1])
    ? await operation(args[0] === '--prepare' ? { workspace: args[1] } : { runRoot: args[1] })
    : { outcome: 'blocked', failure: 'invalid-arguments' }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  if (result.outcome === 'blocked' || result.outcome === 'preserved') process.exitCode = 1
}

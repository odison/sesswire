import { randomBytes, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { Router } from '../../../src/core/router.js'
import { Store } from '../../../src/core/store.js'
import { createRouterServer } from '../../../src/transport/server.js'
import { acquireInstanceLock } from '../../../src/runtime/instance-lock.js'
import { isRouterPort } from '../../../src/runtime/port.js'

// This launcher is deliberately separate from the default router. It creates only
// fresh disposable workspaces and never accepts a caller-supplied native ID.
const checkout = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const base = resolve(process.env.LOCALAPPDATA || '', 'Sesswire/native-probe')
const name = 'sesswire-formal-native-demo'
const json = value => JSON.stringify(value, null, 2) + '\n'
const save = (path, value, flag) => writeFile(path, json(value), { encoding: 'utf8', ...(flag ? { flag } : {}) })
const now = () => new Date().toISOString()


function pinnedPort(endpoint) {
  let url
  try { url = new URL(endpoint) } catch { throw new Error('Run endpoint is not a valid local URL') }
  const port = Number(url.port)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || !isRouterPort(port)) {
    throw new Error('Run endpoint must be a usable 127.0.0.1 HTTP endpoint')
  }
  return port
}

async function load(root) {
  root = resolve(root || '')
  if (!root.startsWith(base + sep)) throw new Error('Run root must be beneath LOCALAPPDATA/Sesswire/native-probe')
  const manifest = JSON.parse(await readFile(join(root, 'formal-demo.json'), 'utf8'))
  if (manifest.name !== name || manifest.version !== 1 || manifest.root !== root || manifest.checkout !== checkout) throw new Error('Run manifest does not match this checkout')
  return manifest
}

async function findExecutable(filename) {
  for (const directory of (process.env.PATH || '').split(';')) {
    if (!directory) continue
    const candidate = join(directory.replace(/^"|"$/g, ''), filename)
    try { await access(candidate); return candidate } catch {}
  }
  throw new Error('Native executable not found: ' + filename)
}

async function prepare() {
  if (!process.env.LOCALAPPDATA) throw new Error('LOCALAPPDATA is required')
  const root = join(base, 'formal-' + randomUUID())
  await mkdir(root, { recursive: true })
  await mkdir(join(root, 'workspace'))
  const manifest = { name, version: 1, root, checkout, createdAt: now(), namespace: 'formal-demo-' + randomUUID(),
    codexCommand: await findExecutable('codex.exe'), claudeCommand: await findExecutable('claude.exe'),
    nodeCommand: process.execPath, endpoint: null, routerPid: null, profileMode: 'current-inherited' }
  await writeFile(join(root, 'router.token'), randomBytes(32).toString('hex') + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  await writeFile(join(root, 'console.token'), randomBytes(32).toString('hex') + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  await writeFile(join(root, 'node.id'), randomUUID() + '\n', { encoding: 'utf8', flag: 'wx' })
  await save(join(root, 'formal-demo.json'), manifest, 'wx')
  await writeFile(join(root, 'workspace', 'DEMO.txt'), 'Disposable native Sesswire formal-adapter demonstration. No user work files.\n', { flag: 'wx' })
  process.stdout.write(json({ root, next: 'serve this root; launch one fresh codex and one fresh claude session' }))
}

async function serve(root, resume = false) {
  const manifest = await load(root)
  const previouslyStarted = Boolean(manifest.endpoint || manifest.routerPid)
  if (!resume && previouslyStarted) throw new Error('This run already had a router; use --resume after it exits')
  if (resume && (!manifest.endpoint || !Number.isSafeInteger(manifest.routerPid) || manifest.routerPid < 1)) throw new Error('This run has no prior router to resume')
  if (!Array.isArray(manifest.routerRuns ?? [])) throw new Error('Run router history is invalid')
  const port = resume ? pinnedPort(manifest.endpoint) : 0
  const databasePath = join(manifest.root, 'router.sqlite')
  // The SQLite OS lock is authoritative; manifest PIDs can be reused by unrelated processes.
  const lock = acquireInstanceLock(databasePath)
  let store
  let server
  try {
    const token = (await readFile(join(manifest.root, 'router.token'), 'utf8')).trim()
    const observerToken = (await readFile(join(manifest.root, 'console.token'), 'utf8')).trim()
    const nodeId = (await readFile(join(manifest.root, 'node.id'), 'utf8')).trim()
    store = new Store(databasePath, { nodeId })
    server = createRouterServer({ router: new Router(store), store, token, observerToken, nodeId })
    const address = await server.listen(port)
    const endpoint = 'http://127.0.0.1:' + address.port
    if (resume && endpoint !== manifest.endpoint) throw new Error('Router did not bind the recorded endpoint')
    const startedAt = now()
    const run = { pid: process.pid, startedAt, stoppedAt: null }
    manifest.routerRuns ??= []
    manifest.routerRuns.push(run)
    manifest.endpoint = endpoint
    manifest.routerPid = process.pid
    manifest.routerStartedAt = startedAt
    manifest.routerStoppedAt = null
    await save(join(manifest.root, 'formal-demo.json'), manifest)
    process.stdout.write(json({ root: manifest.root, endpoint, pid: process.pid, database: databasePath, resumed: resume }))
    let stopping = false
    let closing
    const stop = () => closing ??= (async () => {
      if (stopping) return
      stopping = true
      process.stdin.pause()
      try { await server.close() }
      finally { try { store.close() } finally { lock.close() } }
      run.stoppedAt = now()
      manifest.routerStoppedAt = run.stoppedAt
      await save(join(manifest.root, 'formal-demo.json'), manifest)
    })()
    const onSignal = () => { void stop().catch(error => { process.stderr.write('Formal demo stop failed: ' + error.message + '\n'); process.exitCode = 1 }) }
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)
    process.stdin.resume()
    process.stdin.once('end', onSignal)
  } catch (error) {
    try { await server?.close() } finally { try { store?.close() } finally { lock.close() } }
    throw error
  }
}
async function launch(root, product) {
  const manifest = await load(root)
  if (!['codex', 'claude'].includes(product)) throw new Error('Product must be codex or claude')
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(manifest.endpoint || '') || manifest.routerStoppedAt) throw new Error('Start this run router first')
  const launchPath = join(manifest.root, product + '-launch.json')
  const token = (await readFile(join(manifest.root, 'router.token'), 'utf8')).trim()
  const executable = product === 'codex' ? manifest.codexCommand : manifest.claudeCommand
  const env = { ...process.env, SESSWIRE_URL: manifest.endpoint, SESSWIRE_TOKEN: token, SESSWIRE_NAMESPACE: manifest.namespace, CODEX_COMMAND: manifest.codexCommand }
  // The queue helper must use the same local state directory as the native session.
  const mcpEnvNames = ['SESSWIRE_URL', 'SESSWIRE_TOKEN', 'SESSWIRE_NAMESPACE', 'CODEX_COMMAND', ...(env.CODEX_HOME ? ['CODEX_HOME'] : [])]
  const args = product === 'codex' ? ['--no-daemon', '--no-alt-screen', '-C', join(manifest.root, 'workspace'), '-s', 'read-only', '-a', 'on-request',
    '-c', 'mcp_servers.sesswire.command=' + JSON.stringify(process.execPath.replaceAll('\\', '/')),
    '-c', 'mcp_servers.sesswire.args=' + JSON.stringify([join(checkout, 'src/adapters/codex-mcp.js').replaceAll('\\', '/')]),
    '-c', 'mcp_servers.sesswire.env_vars=' + JSON.stringify(mcpEnvNames),
    '-c', 'mcp_servers.sesswire.required=true']
    : ['--strict-mcp-config', '--plugin-dir', join(checkout, 'src/adapters/claude-code')]
  const record = { product, startedAt: now(), executable, args, freshSessionOnly: true, profileMode: manifest.profileMode, launcherPid: process.pid }
  // Exclusive guard: rerunning launch cannot create another native session for this slot.
  await save(launchPath, record, 'wx')
  const child = spawn(executable, args, { cwd: join(manifest.root, 'workspace'), env, stdio: 'inherit', windowsHide: true, shell: false })
  child.once('spawn', () => { record.nativePid = child.pid; void save(launchPath, record) })
  child.once('error', error => { record.failedToStart = error.code || 'native-start-error'; void save(launchPath, record); process.exitCode = 1 })
  child.once('close', (code, signal) => {
    record.finishedAt = now(); record.exitCode = code; record.signal = signal
    void save(launchPath, record).then(() => { process.exitCode = code === 0 ? 0 : 1 })
  })
}

async function status(root) {
  const manifest = await load(root)
  const db = new DatabaseSync(join(manifest.root, 'router.sqlite'), { readOnly: true })
  try {
    const snapshot = { capturedAt: now(), root: manifest.root, endpoint: manifest.endpoint, namespace: manifest.namespace,
      sessions: db.prepare('SELECT address,product,namespace,native_id,shortcode,joined,runtime_id,binding_id,generation,online,seen_at FROM sessions ORDER BY product').all(),
      messages: db.prepare('SELECT id,sender_address,original_target,body,reply_to,created_at FROM messages ORDER BY created_at').all(),
      deliveries: db.prepare('SELECT * FROM deliveries ORDER BY message_id').all(),
      attempts: db.prepare('SELECT * FROM attempts ORDER BY started_at').all() }
    if (snapshot.sessions.some(session => session.namespace !== manifest.namespace)) throw new Error('Unexpected namespace in owned demo database')
    await save(join(manifest.root, 'route-evidence.json'), snapshot)
    process.stdout.write(json(snapshot))
  } finally { db.close() }
}

const [action, root, option, ...extra] = process.argv.slice(2)
try {
  if (extra.length) throw new Error('Too many arguments')
  if (action === 'prepare' && !root && !option) await prepare()
  else if (action === 'serve' && root && (option === undefined || option === '--resume')) await serve(root, option === '--resume')
  else if (action === 'launch' && root && option) await launch(root, option)
  else if (action === 'status' && root && option === undefined) await status(root)
  else throw new Error('Usage: node tools/probes/native/formal-demo.mjs prepare | serve <runRoot> [--resume] | launch <runRoot> <codex|claude> | status <runRoot>')
} catch (error) {
  process.stderr.write('Formal demo failed: ' + error.message + '\n')
  process.exitCode = 1
}

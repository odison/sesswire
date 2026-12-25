import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { isRouterPort } from '../../src/runtime/port.js'

const launcherUrl = new URL('../../tools/probes/native/formal-demo.mjs', import.meta.url)
const checkout = resolve(dirname(fileURLToPath(launcherUrl)), '../../..')


async function fixture(t) {
  const local = await mkdtemp(join(tmpdir(), 'sesswire-formal-demo-'))
  const root = join(local, 'Sesswire', 'native-probe', 'formal-test')
  await mkdir(root, { recursive: true })
  const manifestPath = join(root, 'formal-demo.json')
  const manifest = { name: 'sesswire-formal-native-demo', version: 1, root, checkout,
    namespace: 'formal-test-' + randomUUID(), endpoint: null, routerPid: null }
  await Promise.all([
    writeFile(manifestPath, JSON.stringify(manifest)),
    writeFile(join(root, 'router.token'), 'a'.repeat(64)),
    writeFile(join(root, 'console.token'), 'b'.repeat(64)),
    writeFile(join(root, 'node.id'), randomUUID())
  ])
  const dispose = () => rm(local, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  return { local, root, manifestPath, dispose }
}

function launchServe(local, root, resume = false) {
  const args = [fileURLToPath(launcherUrl), 'serve', root, ...(resume ? ['--resume'] : [])]
  const child = spawn(process.execPath, args, { env: { ...process.env, LOCALAPPDATA: local }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let stdout = ''
  let stderr = ''
  let readySettled = false
  let closeSettled = false
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { if (!readySettled) { readySettled = true; reject(new Error('serve did not report readiness; stdout=' + stdout + '; stderr=' + stderr)) } }, 5000)
    child.stdout.on('data', chunk => {
      stdout += chunk
      const start = stdout.indexOf('{')
      const end = stdout.lastIndexOf('}')
      if (start < 0 || end <= start || readySettled) return
      try {
        const value = JSON.parse(stdout.slice(start, end + 1))
        if (typeof value.endpoint !== 'string') return
        readySettled = true
        clearTimeout(timer)
        resolve(value)
      } catch {}
    })
    child.once('error', error => { if (!readySettled) { readySettled = true; clearTimeout(timer); reject(error) } })
    child.once('close', (code, signal) => {
      closeSettled = true
      if (!readySettled) { readySettled = true; clearTimeout(timer); reject(new Error(`serve exited before readiness (${code}, ${signal}): ${stderr}`)) }
    })
  })
  child.stderr.on('data', chunk => { stderr += chunk })
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })))
  return { child, ready, closed, get stderr() { return stderr }, get stdout() { return stdout }, get closeSettled() { return closeSettled } }
}

async function stopServe(instance) {
  if (instance.closeSettled) return instance.closed
  instance.child.kill()
  const result = await Promise.race([instance.closed, new Promise(resolve => setTimeout(() => resolve({ timedOut: true }), 5000))])
  assert.equal(result.timedOut, undefined, 'serve did not stop after stdin closed')
  return result
}

async function runRejectedServe(local, root, resume = false) {
  const instance = launchServe(local, root, resume)
  void instance.ready.catch(() => {})
  instance.child.stdin.end()
  const result = await Promise.race([instance.closed, new Promise(resolve => setTimeout(() => resolve({ timedOut: true }), 5000))])
  if (result.timedOut) {
    instance.child.kill()
    throw new Error('unexpected serve process stayed alive: ' + instance.stderr)
  }
  return { ...result, stderr: instance.stderr, stdout: instance.stdout }
}

async function listenOnUsablePort() {
  for (let attempt = 0; attempt < 16; attempt++) {
    const server = createServer()
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
    if (isRouterPort(server.address().port)) return server
    await new Promise(resolve => server.close(resolve))
  }
  throw new Error('could not reserve a usable loopback port')
}

test('formal demo resumes the same loopback endpoint and SQLite identity after router exit', async t => {
  const { local, root, manifestPath, dispose } = await fixture(t)
  let first
  let resumed
  t.after(async () => { if (resumed) await stopServe(resumed); if (first) await stopServe(first); await dispose() })
  first = launchServe(local, root)
  const ready = await first.ready
  const manifestBefore = JSON.parse(await readFile(manifestPath, 'utf8'))
  const token = (await readFile(join(root, 'router.token'), 'utf8')).trim()
  const identity = { product: 'codex', namespace: manifestBefore.namespace, nativeId: randomUUID(), runtimeId: randomUUID(), displayName: 'formal recovery', projectPath: null }
  const observe = await fetch(ready.endpoint + '/v1/session/observe', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(identity) })
  assert.equal(observe.status, 200)
  const observed = await observe.json()
  assert.ok(observed.session.shortcode)
  await stopServe(first)
  assert.equal(first.closeSettled, true)

  resumed = launchServe(local, root, true)
  const resumedReady = await resumed.ready
  assert.equal(resumedReady.endpoint, ready.endpoint)
  assert.equal(resumedReady.database, ready.database)
  const health = await fetch(resumedReady.endpoint + '/v1/health', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: '{}' })
  assert.equal(health.status, 200)
  assert.equal((await health.json()).ready, true)
  const db = new DatabaseSync(join(root, 'router.sqlite'), { readOnly: true })
  try {
    const session = db.prepare('SELECT shortcode FROM sessions WHERE product = ? AND namespace = ? AND native_id = ?').get(identity.product, identity.namespace, identity.nativeId)
    assert.equal(session.shortcode, observed.session.shortcode)
  } finally { db.close() }
  const manifestAfter = JSON.parse(await readFile(manifestPath, 'utf8'))
  assert.equal(manifestAfter.namespace, manifestBefore.namespace)
  assert.equal(manifestAfter.routerRuns.length, 2)
  assert.equal(manifestAfter.routerRuns[0].pid, ready.pid)
  assert.equal(manifestAfter.routerRuns[1].pid, resumedReady.pid)
})

test('formal demo refuses resume while another router holds the data-directory lock', async t => {
  const { local, root, dispose } = await fixture(t)
  let active
  t.after(async () => { if (active) await stopServe(active); await dispose() })
  active = launchServe(local, root)
  const activeReady = await active.ready
  const rejected = await runRejectedServe(local, root, true)
  assert.notEqual(rejected.code, 0)
  assert.match(rejected.stderr, /already owns this data directory/)
  const health = await fetch(activeReady.endpoint + '/v1/health', { method: 'POST', headers: { authorization: 'Bearer ' + 'a'.repeat(64), 'content-type': 'application/json' }, body: '{}' })
  assert.equal(health.status, 200)
})

test('formal demo resumes when the recorded PID has been reused by another live process', async t => {
  const { local, root, manifestPath, dispose } = await fixture(t)
  let instance
  let resumed
  t.after(async () => { if (resumed) await stopServe(resumed); if (instance) await stopServe(instance); await dispose() })
  instance = launchServe(local, root)
  const ready = await instance.ready
  await stopServe(instance)
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.routerPid = process.pid
  await writeFile(manifestPath, JSON.stringify(manifest))
  resumed = launchServe(local, root, true)
  const resumedReady = await resumed.ready
  assert.equal(resumedReady.endpoint, ready.endpoint)
  const health = await fetch(resumedReady.endpoint + '/v1/health', { method: 'POST', headers: { authorization: 'Bearer ' + 'a'.repeat(64), 'content-type': 'application/json' }, body: '{}' })
  assert.equal(health.status, 200)
})
test('formal demo keeps its endpoint pinned and releases its data lock if that port is occupied', async t => {
  const { local, root, manifestPath, dispose } = await fixture(t)
  let first
  let resumed
  let occupied
  t.after(async () => { if (resumed) await stopServe(resumed); if (first) await stopServe(first); if (occupied?.listening) await new Promise(resolve => occupied.close(resolve)); await dispose() })
  first = launchServe(local, root)
  const ready = await first.ready
  await stopServe(first)
  occupied = await listenOnUsablePort()
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.endpoint = 'http://127.0.0.1:' + occupied.address().port
  await writeFile(manifestPath, JSON.stringify(manifest))
  const rejected = await runRejectedServe(local, root, true)
  assert.notEqual(rejected.code, 0)
  assert.match(rejected.stderr, /EADDRINUSE|address already in use/i)
  const afterFailure = JSON.parse(await readFile(manifestPath, 'utf8'))
  assert.equal(afterFailure.endpoint, manifest.endpoint)
  await new Promise(resolve => occupied.close(resolve))
  resumed = launchServe(local, root, true)
  assert.equal((await resumed.ready).endpoint, manifest.endpoint)
  assert.notEqual(manifest.endpoint, ready.endpoint)
})

test('formal demo signal shutdown releases resumed stdin and persists the stop', async t => {
  const local = await mkdtemp(join(tmpdir(), 'sesswire-formal-demo-'))
  const root = join(local, 'Sesswire', 'native-probe', 'formal-test')
  await mkdir(root, { recursive: true })
  t.after(() => rm(local, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const manifestPath = join(root, 'formal-demo.json')
  await Promise.all([
    writeFile(manifestPath, JSON.stringify({ name: 'sesswire-formal-native-demo', version: 1, root, checkout, endpoint: null, routerPid: null })),
    writeFile(join(root, 'router.token'), 'a'.repeat(64)),
    writeFile(join(root, 'console.token'), 'b'.repeat(64)),
    writeFile(join(root, 'node.id'), randomUUID())
  ])
  // Emit inside the child so Windows exercises the registered handler rather
  // than child.kill(), which terminates a Windows process unconditionally.
  const script = `process.argv = [process.execPath, ${JSON.stringify(fileURLToPath(launcherUrl))}, 'serve', ${JSON.stringify(root)}]; await import(${JSON.stringify(launcherUrl.href)}); process.emit('SIGINT')`
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, LOCALAPPDATA: local }, windowsHide: true })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  t.after(() => { if (child.exitCode === null) child.kill() })
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve({ timedOut: true }), 4000)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal }) })
  })
  assert.equal(result.timedOut, undefined, 'serve stayed alive with its stdin pipe open after SIGINT')
  assert.equal(result.code, 0, stderr)
  assert.equal(result.signal, null)
  const served = JSON.parse(stdout)
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  assert.equal(manifest.endpoint, served.endpoint)
  assert.equal(manifest.routerPid, child.pid)
  assert.ok(Date.parse(manifest.routerStoppedAt) >= Date.parse(manifest.routerStartedAt))
  await assert.rejects(fetch(served.endpoint))
})

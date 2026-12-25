import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startSesswire } from '../../src/runtime/main.js'

export const host = '127.0.0.1'
async function reserve() {
  const server = createServer().listen(0, host)
  await once(server, 'listening')
  return server
}
export async function available() {
  const server = await reserve()
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return { host, port }
}

export async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'sesswire-network-'))
  const env = { LOCALAPPDATA: root }
  let app
  t.after(async () => {
    await app?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const restart = async () => {
    await app?.close()
    app = await startSesswire({ env, port: 0 })
  }
  await restart()
  const credential = async path => (await readFile(path, 'utf8')).trim()
  const admin = await credential(app.adminTokenPath)
  const post = async (path, body = {}, token = admin, headers = {}, expected = 200) => {
    const res = await fetch(app.endpoint + '/v1/' + path, { method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers },
      body: JSON.stringify(body) })
    const result = await res.json()
    assert.equal(res.status, expected, path + ': ' + (result.error ?? res.status))
    return result
  }
  const run = (action, body, status) => post('admin/network/' + action, body, admin, {}, status)
  return { root: join(root, 'Sesswire'), run, post, restart, get app() { return app },
    adapter: await credential(app.tokenPath), observer: await credential(app.observerTokenPath) }
}

export async function pair(a, b) {
  await b.run('invite')
  const { host, port } = await b.run('status')
  const sent = await a.run('pair', { host, port })
  const received = await b.run('status')
  const { requestId } = sent.pending[0]
  assert.equal(received.inviteUntil, null)
  assert.equal(received.pending[0].requestId, requestId)
  assert.equal(sent.pending[0].fingerprint, received.fingerprint)
  assert.equal(received.pending[0].fingerprint, sent.fingerprint)
  assert.equal(received.pending[0].nodeId, a.app.nodeId)
  const approved = await b.run('confirm', { requestId, alias: 'desk' })
  assert.deepEqual(approved.peers, [])
  assert.equal(approved.pending[0].confirmed, true)
  assert.deepEqual((await a.run('status')).peers, [])
  const paired = await a.run('confirm', { requestId, alias: 'LAB' })
  assert.equal(paired.peers[0].alias, 'lab')
  assert.equal((await b.run('status')).peers[0].alias, 'desk')
  return requestId
}

export async function joinSession(fixture, { product = 'codex', namespace = 'integration', nativeId = randomUUID() } = {}) {
  const identity = { product, namespace, nativeId, runtimeId: randomUUID() }
  const observed = await fixture.post('session/observe', { ...identity, displayName: null, projectPath: null }, fixture.adapter)
  await fixture.post('session/join', identity, fixture.adapter)
  return { identity, session: observed.session }
}

export function qoderHarness(sessionId, onInput) {
  const received = []
  const tools = new Map()
  let inputTask
  const sdk = {
    qodercliAuth: () => ({ type: 'qodercli' }),
    createSdkMcpServer: server => server,
    tool: (name, description, schema, handler) => {
      const definition = { name, description, schema, handler }
      tools.set(name, definition)
      return definition
    },
    query({ prompt }) {
      let finish
      const outputFinished = new Promise(resolve => { finish = resolve })
      inputTask = (async () => {
        for await (const message of prompt) {
          received.push(message)
          onInput?.(message)
        }
      })()
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'system', subtype: 'init', session_id: sessionId }
          await outputFinished
        },
        async close() { finish(); await inputTask }
      }
    },
    shutdownDaemon: async () => {}
  }
  return { sdk, received, tools }
}

export async function waitFor(check, message, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail(message)
}

// Windows, Node 24+, Python with pywinpty and copilot.exe on PATH.
// Run with node tools/probes/native/copilot-idle.mjs. No network model or account is needed.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { globSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { json } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Router } from '../../../src/core/router.js'
import { Store } from '../../../src/core/store.js'
import { createRouterServer } from '../../../src/transport/server.js'

const driver = fileURLToPath(new URL('./copilot-idle.py', import.meta.url))
const plugin = fileURLToPath(new URL('../../../src/adapters/copilot', import.meta.url))
const namespace = 'copilot-idle'
const nativeId = randomUUID()
const token = randomUUID()
const marker = randomUUID()
const store = new Store(':memory:')
const router = new Router(store)
const service = createRouterServer({ router, store, token })
const peer = router.observe({ product: 'codex', namespace, nativeId: 'peer', runtimeId: randomUUID() })
router.join(peer.address)
const current = () => store.getSessionByNative('copilot', namespace, nativeId)

async function waitForOffline() {
  const deadline = performance.now() + 2000
  while (current()?.online && performance.now() < deadline) await delay(20)
  return current()
}

let step = 0
let ping, reply, failure
function call(name, args) {
  return { tool_calls: [{ index: 0, id: 'call_' + name, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] }
}

function completion({ messages, tools }) {
  const last = messages.at(-1)
  switch (++step) {
    case 1:
      assert.ok(tools.some(tool => tool.function.name === 'sesswire_join'))
      return call('sesswire_join', {})
    case 2: {
      const joined = JSON.parse(last.content)
      assert.equal(joined.shortcode, current().shortcode)
      assert.equal(joined.joined, true)
      return { content: 'SESSWIRE_JOIN_COMPLETE' }
    }
    case 3:
      assert.equal(last.role, 'user')
      assert.ok(last.content.includes('PING ' + marker) && last.content.includes(ping.id))
      return call('sesswire_reply', { message_id: ping.id, body: 'PONG ' + marker })
    case 4:
      reply = JSON.parse(last.content)
      assert.equal(reply.accepted, true)
      assert.equal(reply.replyTo, ping.id)
      return { content: 'SESSWIRE_REPLY_COMPLETE' }
    default: assert.fail('Unexpected model call')
  }
}

const provider = createServer(async (req, res) => {
  let delta
  try {
    assert.equal(req.url, '/v1/chat/completions')
    delta = completion(await json(req))
  } catch (error) {
    failure ??= error
    delta = { content: 'Stop' }
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const chunk = (delta, finish_reason) => res.write('data: ' + JSON.stringify({
    id: 'chatcmpl-' + step, object: 'chat.completion.chunk', model: 'gpt-4.1',
    created: Math.floor(Date.now() / 1000), choices: [{ index: 0, delta, finish_reason }]
  }) + '\n\n')
  chunk({ role: 'assistant', ...delta }, null)
  chunk({}, delta.tool_calls ? 'tool_calls' : 'stop')
  res.end('data: [DONE]\n\n')
})

const root = await mkdtemp(join(tmpdir(), 'sesswire-copilot-idle-'))
const profile = join(root, 'profile')
const work = join(root, 'work')
try {
  await mkdir(work)
  const address = await service.listen(0)
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SystemRoot|windir|ComSpec)$/i.test(key)))
  const child = spawn(process.env.PYTHON || 'python', [
    driver, process.env.COPILOT_COMMAND || 'copilot.exe', '--experimental', '--plugin-dir', plugin,
    '--no-auto-update', '--no-custom-instructions', '--no-remote-export', '--disable-client-telemetry',
    '--disable-builtin-mcps', '--no-eager-powershell-resolution', '--available-tools=sesswire_join,sesswire_reply',
    '--allow-tool=extension-launch(plugin:sesswire:sesswire)', '--allow-tool=custom-tool(sesswire_join)',
    '--allow-tool=custom-tool(sesswire_reply)', '--session-id=' + nativeId, '--no-color', '-i', 'Join Sesswire'
  ], { cwd: work, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], timeout: 45000, env: {
    ...env, HOME: root, USERPROFILE: root, TEMP: root, TMP: root, LOCALAPPDATA: root, APPDATA: root,
    COPILOT_HOME: profile, COPILOT_OFFLINE: 'true', COPILOT_MODEL: 'gpt-4.1',
    COPILOT_PROVIDER_BASE_URL: 'http://127.0.0.1:' + provider.address().port + '/v1',
    SESSWIRE_NAMESPACE: namespace, SESSWIRE_TOKEN: token, SESSWIRE_URL: 'http://127.0.0.1:' + address.port
  } })
  let offline
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    try {
      if (line === 'idle') {
        assert.equal(step, 2)
        assert.ok(current().joined && current().online)
        ping = router.send({ senderAddress: peer.address, target: current().shortcode, body: 'PING ' + marker })
      } else if (line === 'exited') offline = waitForOffline()
    } catch (error) { failure ??= error }
  })
  const [code] = await once(child, 'close')
  const afterExit = await offline
  if (failure) throw failure
  assert.equal(code, 0, 'Interactive Copilot driver failed')
  assert.ok(afterExit, 'Missing clean CLI exit or session')
  assert.equal(step, 4)
  const logs = globSync('**/events.jsonl', { cwd: profile })
  assert.equal(logs.length, 1)
  const events = readFileSync(join(profile, logs[0]), 'utf8').trim().split('\n').map(JSON.parse)
  const session = events.find(event => event.type === 'session.start').data
  assert.equal(session.sessionId, nativeId)
  const inputs = events.filter(event => event.type === 'user.message')
  assert.equal(inputs.length, 2)
  assert.ok(inputs[0].data.content.includes('Join Sesswire'))
  assert.equal(inputs[1].data.delivery, 'idle')
  assert.ok(inputs[1].data.content.includes('PING ' + marker) && inputs[1].data.content.includes(ping.id))
  const delivery = store.getDelivery(ping.id, current().address).delivery
  assert.equal(delivery.state, 'accepted')
  assert.equal(delivery.attemptCount, 1)
  const replies = store.pendingFor(peer.address)
  assert.equal(replies.length, 1)
  assert.equal(replies[0].sender_address, current().address)
  assert.equal(replies[0].id, reply.messageId)
  assert.equal(replies[0].reply_to, ping.id)
  assert.equal(replies[0].body, 'PONG ' + marker)
  console.log('PASS Copilot CLI', session.copilotVersion, 'interactive idle PING and linked PONG', marker)
  assert.equal(afterExit.online, false, 'Copilot remained online two seconds after /exit')
  assert.equal(afterExit.joined, true)
  console.log('PASS Copilot CLI offline after /exit with membership preserved')
} finally {
  provider.close()
  provider.closeAllConnections()
  await service.close()
  store.close()
  await rm(root, { recursive: true, force: true, maxRetries: 5 })
}

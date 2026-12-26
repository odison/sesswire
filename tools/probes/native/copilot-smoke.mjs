// Real Copilot CLI and extension, scripted local completions, isolated router and profile.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Router } from '../../../src/core/router.js'
import { Store } from '../../../src/core/store.js'
import { createRouterServer } from '../../../src/transport/server.js'

const plugin = fileURLToPath(new URL('../../../src/adapters/copilot', import.meta.url))
const token = randomUUID()
const namespace = 'copilot-smoke'
let marker = randomUUID()
const store = new Store(':memory:')
const router = new Router(store)
const service = createRouterServer({ router, store, token })
const peer = router.observe({ product: 'codex', namespace, nativeId: 'peer', runtimeId: randomUUID() })
router.join(peer.address)

let step = 0
let recipient, ping, reply, failure, steered
const call = (name, args) => ({ tool_calls: [{ index: 0, id: 'call_' + randomUUID(), type: 'function',
  function: { name, arguments: JSON.stringify(args) } }] })

async function accepted(id) {
  const delivery = () => store.getDelivery(id, recipient.address).delivery
  for (let i = 0; i < 200 && delivery().state !== 'accepted'; i++) await delay(50)
  assert.equal(delivery().state, 'accepted', 'Copilot did not accept PING')
  assert.equal(delivery().attemptCount, 1)
}

// Two messages arrive mid-task, before another tool call. The next model
// request in the same task must contain both.
async function steering({ messages }) {
  switch (++step) {
    case 1:
      steered = []
      for (const body of ['FIRST ' + marker, 'SECOND ' + marker]) {
        steered.push(router.send({ senderAddress: peer.address, target: recipient.shortcode, body }))
      }
      for (const { id } of steered) await accepted(id)
      return call('sesswire_identity', {})
    case 2: {
      const users = messages.filter(message => message.role === 'user').map(message => JSON.stringify(message.content))
      for (const { id } of steered) assert.equal(users.filter(text => text.includes(id)).length, 1)
      assert.ok(messages.some(message => message.role === 'tool'))
      return { content: 'Done' }
    }
    default: assert.fail('Unexpected extra model call')
  }
}

async function completion({ messages, tools }) {
  if (steered) return steering({ messages })
  const last = messages.at(-1)
  switch (++step) {
    case 1:
      for (const name of ['sesswire_identity', 'sesswire_join', 'sesswire_reply']) {
        assert.ok(tools?.some(tool => tool.function.name === name), 'Copilot did not expose ' + name)
      }
      return call(recipient ? 'sesswire_identity' : 'sesswire_join', {})
    case 2: {
      const joined = JSON.parse(last.content)
      assert.equal(joined.joined, true)
      if (recipient) {
        assert.equal(joined.shortcode, recipient.shortcode)
        assert.equal(joined.online, true)
      } else {
        recipient = store.getSessionByShortcode(joined.shortcode)
        ping = router.send({ senderAddress: peer.address, target: joined.shortcode, body: 'PING ' + marker })
      }
      // Keep this turn busy until the router has a native send acknowledgement.
      await accepted(ping.id)
      return { content: 'Ready' }
    }
    case 3:
      assert.equal(last.role, 'user')
      assert.ok(last.content.includes('PING ' + marker) && last.content.includes(ping.id))
      return call('sesswire_reply', { message_id: ping.id, body: 'PONG ' + marker })
    case 4:
      reply = JSON.parse(last.content)
      assert.equal(reply.accepted, true)
      assert.equal(reply.replyTo, ping.id)
      return { content: 'Replied' }
    default: assert.fail('Unexpected extra model call')
  }
}

const provider = createServer(async (req, res) => {
  let delta
  try {
    assert.equal(req.url, '/v1/chat/completions')
    delta = await completion(await json(req))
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

const root = await mkdtemp(join(tmpdir(), 'sesswire-copilot-'))
try {
  const address = await service.listen(0)
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SystemRoot|windir|ComSpec|TEMP|TMP|LOCALAPPDATA)$/i.test(key)))
  const launch = resume => promisify(execFile)(process.env.COPILOT_COMMAND || 'copilot', [
    '--experimental', '--plugin-dir', plugin, '--no-auto-update', '--no-custom-instructions',
    '--no-remote-export', '--disable-builtin-mcps', '--disable-client-telemetry',
    '--available-tools=sesswire_identity,sesswire_join,sesswire_reply', '--allow-tool=custom-tool(sesswire_identity)',
    '--allow-tool=extension-launch(plugin:sesswire:sesswire)', '--allow-tool=custom-tool(sesswire_join)',
    '--allow-tool=custom-tool(sesswire_reply)', '--output-format=json',
    ...(resume ? ['--resume=' + resume, '-p', 'Check identity'] : ['-p', 'Join Sesswire'])
  ], { cwd: root, windowsHide: true, timeout: 30000, env: {
    ...env, HOME: root, USERPROFILE: root, COPILOT_HOME: join(root, 'profile'), COPILOT_OFFLINE: 'true', GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS: 'true',
    COPILOT_MODEL: 'gpt-4.1', COPILOT_PROVIDER_BASE_URL: 'http://127.0.0.1:' + provider.address().port + '/v1',
    SESSWIRE_NAMESPACE: namespace, SESSWIRE_TOKEN: token, SESSWIRE_URL: 'http://127.0.0.1:' + address.port
  } })
  async function exchange(resume) {
    step = 0
    const { stdout } = await launch(resume)
    if (failure) throw failure
    assert.equal(step, 4)
    const events = stdout.trim().split('\n').map(JSON.parse)
    const sessionId = events.find(event => event.type === 'result').sessionId
    assert.equal(sessionId, recipient.nativeId)
    if (resume) {
      assert.equal(sessionId, resume)
      assert.ok(events.some(event => event.type === 'session.resume'))
    }
    const inbound = events.filter(event => event.type === 'user.message' && event.data.content.includes(marker))
    assert.equal(inbound.length, 1)
    assert.ok(inbound[0].data.content.includes(ping.id))
    if (!resume) assert.equal(inbound[0].data.delivery, 'queued')
    const replies = store.pendingFor(peer.address)
    assert.equal(replies.length, resume ? 2 : 1)
    const linked = replies.find(row => row.id === reply.messageId)
    assert.equal(linked.sender_address, recipient.address)
    assert.equal(linked.reply_to, ping.id)
    assert.equal(linked.body, 'PONG ' + marker)
    const current = () => store.getSessionByNative('copilot', namespace, sessionId)
    for (let i = 0; i < 100 && current().online; i++) await delay(20)
    assert.equal(current().online, false, 'Copilot remained online two seconds after exit')
    assert.equal(current().joined, true)
    assert.equal(current().address, recipient.address)
    assert.equal(current().shortcode, recipient.shortcode)
    assert.equal(current().generation, recipient.generation + (resume ? 1 : 0))
    return events
  }
  const first = await exchange()
  const session = first.find(event => event.type === 'session.start').data
  console.log('PASS Copilot CLI', session.copilotVersion, 'PING during the final model request, linked PONG and exit', marker)
  marker = randomUUID()
  ping = router.send({ senderAddress: peer.address, target: recipient.shortcode, body: 'PING ' + marker })
  const pending = store.getDelivery(ping.id, recipient.address).delivery
  assert.equal(pending.state, 'pending')
  assert.equal(pending.attemptCount, 0)
  await exchange(session.sessionId)
  console.log('PASS immediate --resume, same identity and one offline PING with linked PONG', marker)
  marker = randomUUID()
  steered = []
  step = 0
  const { stdout } = await launch(session.sessionId)
  if (failure) throw failure
  assert.equal(step, 2)
  const inbound = stdout.trim().split('\n').map(JSON.parse)
    .filter(event => event.type === 'user.message' && event.data.content.includes(marker))
  assert.deepEqual(inbound.map(event => event.data.delivery), ['steering', 'steering'])
  steered.forEach(({ id }, index) => assert.ok(inbound[index].data.content.includes(id)))
  console.log('PASS two messages joined the running task once each, in order', marker)
} finally {
  provider.close()
  provider.closeAllConnections()
  await service.close()
  store.close()
  await rm(root, { recursive: true, force: true, maxRetries: 5 })
}

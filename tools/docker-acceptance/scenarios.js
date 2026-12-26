import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

const endpoint = ({ host, port }) => ({ host, port })
const peer = ({ nodeId }) => ({ nodeId })

function enable(node) {
  const status = node.admin('enable', endpoint(node))
  assert.equal(status.listening, true)
  assert.deepEqual(endpoint(status), endpoint(node))
  assert.ok(status.interfaces.some(item => item.host === node.host))
  return status
}

function request(from, to) {
  assert.ok(to.admin('invite').inviteUntil)
  const sent = from.admin('pair', endpoint(to))
  const received = to.admin('status')
  assert.equal(received.inviteUntil, null)
  const outgoing = sent.pending.find(item => item.nodeId === to.nodeId)
  const incoming = received.pending.find(item => item.nodeId === from.nodeId)
  assert.equal(outgoing.requestId, incoming.requestId)
  for (const [item, node] of [[outgoing, to], [incoming, from]]) {
    assert.equal(item.fingerprint, node.fingerprint)
    assert.deepEqual(endpoint(item), endpoint(node))
  }
  const expiresAt = Math.max(Date.parse(incoming.expiresAt), Date.parse(outgoing.expiresAt))
  assert.ok(Number.isFinite(expiresAt))
  return { requestId: incoming.requestId, expiresAt }
}

function pair(from, to) {
  const { requestId } = request(from, to)
  const first = to.admin('confirm', { requestId, alias: from.name })
  assert.ok(first.pending.some(item => item.requestId === requestId && item.confirmed))
  assert.ok(!first.peers.some(item => item.nodeId === from.nodeId))
  from.admin('confirm', { requestId, alias: to.name })
  for (const [local, remote] of [[from, to], [to, from]]) {
    const state = local.admin('probe', peer(remote))
    const trusted = state.peers.find(item => item.nodeId === remote.nodeId)
    assert.equal(trusted.fingerprint, remote.fingerprint)
    assert.equal(trusted.alias, remote.name)
    assert.ok(trusted.lastSeenAt)
  }
  return requestId
}

function join(node, product) {
  const identity = { product, namespace: 'acceptance', nativeId: randomUUID(), runtimeId: randomUUID() }
  const observe = () => node.post('session/observe', { ...identity, displayName: 'private', projectPath: '/private' }).session
  const { address, shortcode } = observe()
  assert.ok(node.post('session/join', identity).session.joined)
  let lastSeen = Date.now()
  function resume() {
    const current = observe()
    assert.ok(current.joined && current.online)
    assert.equal(current.address, address)
    assert.equal(current.shortcode, shortcode)
    lastSeen = Date.now()
  }
  function post(path, fields, expected) {
    if (Date.now() - lastSeen > 12_000) resume()
    return node.post(path, { ...identity, ...fields }, expected)
  }
  function submit(fields, requestId, expected) {
    const receipt = post(fields.replyTo ? 'message/reply' : 'message/send',
      { requestId: requestId ?? randomUUID(), ...fields }, expected ?? 202)
    if (expected) return receipt.error
    assert.equal(receipt.accepted, true)
    assert.equal(receipt.recipientCount, 1)
    assert.equal(receipt.queuedCount, 1)
    return receipt.messageId
  }
  return {
    address, shortcode, resume, target: node.name + ':' + shortcode,
    share(shared) { node.admin('share', { address, shared, name: shared ? 'reviewer' : null }) },
    directory() { return post('sessions/list', { shortcode: null }).sessions.filter(item => item.remote) },
    send(target, body, requestId, expected) { return submit({ target, body }, requestId, expected) },
    reply(replyTo, body, expected) { return submit({ replyTo, body }, null, expected) },
    status(messageId) {
      const result = post('message/status', { messageId })
      assert.equal(result.id, messageId)
      assert.equal(result.deliveries.length, 1)
      return result.deliveries[0]
    },
    receive(sender, body, replyTo = null, report = true) {
      const { message, attempt } = post('adapter/poll')
      assert.ok(message, node.name + ' mailbox empty after remote ACK')
      assert.equal(message.senderAddress, sender.address)
      assert.equal(message.senderShortcode, sender.shortcode)
      assert.equal(message.recipientAddress, address)
      assert.equal(message.body, body, node.name + ' received a different body')
      assert.equal(message.replyTo, replyTo)
      if (report) {
        const { id: attemptId, bindingId, generation } = attempt
        assert.ok(post('adapter/result', { attemptId, bindingId, generation,
          outcome: 'accepted', evidence: 'docker-simulated-inbox' }).recorded)
      }
      return message.id
    },
    empty() { assert.equal(post('adapter/poll').message, null, node.name + ' unexpected delivery') }
  }
}

// A 202 receipt only confirms queuing. Wait for the sender's durable result.
async function delivered(sender, id, state = 'accepted') {
  const deadline = Date.now() + 20_000
  for (;;) {
    const result = sender.status(id)
    if (result.state !== 'pending' || Date.now() >= deadline) {
      assert.equal(result.state, state, id + ' ' + JSON.stringify(result))
      assert.equal(result.detail, state === 'accepted' ? 'remote-node-accepted' : 'remote-grant-expired')
      return
    }
    await delay(150)
  }
}

function history(node, messageId = null) {
  return node.post('observe', { sessionLimit: 1, messageLimit: 100, messageId })
}

function verifyCards(sender, expected) {
  const cards = sender.directory()
  assert.deepEqual(cards.map(item => item.address).sort(), expected.map(item => item.address).sort())
  for (const card of cards) {
    assert.equal(card.name, 'reviewer')
    assert.equal(card.qualifiedTarget, expected.find(item => item.address === card.address).target)
    assert.equal(card.nameConflict, expected.length > 1)
    for (const field of ['nativeId', 'runtimeId', 'bindingId', 'projectPath', 'grantId', 'peerGrantId']) {
      assert.ok(!Object.hasOwn(card, field), 'remote directory exposed ' + field)
    }
  }
}

async function testAckLoss(b, sender, receiver, dropId) {
  const body = 'commit before ACK'
  const before = history(b).counts.messages
  const id = sender.send(receiver.target, body, dropId)
  assert.equal(id, dropId)
  await delivered(sender, id)
  const localMessageId = receiver.receive(sender, body)
  const events = b.logs().split(/\r?\n/).filter(line => line.startsWith('ACK probe '))
    .map(line => JSON.parse(line.slice('ACK probe '.length)))
  assert.deepEqual(events, [
    { origin: id, localMessageId, duplicate: false, drop: true },
    { origin: id, localMessageId, duplicate: true, drop: false }
  ])
  const after = history(b, localMessageId)
  assert.equal(after.counts.messages, before + 1)
  assert.equal(after.selectedMessage.attempts.length, 1)
  assert.equal(after.selectedMessage.deliveries[0].attemptCount, 1)
  receiver.empty()
  console.log('PASS lost ACK: committed once, duplicate retry acknowledged, one handoff', id)
}

async function testRecovery(a, b, sender, receiver, other, unanswered) {
  b.disconnect()
  const queued = ['offline 1', 'offline 2'].map(body => sender.send(receiver.target, body))
  const fast = sender.send(other.target, 'unaffected')
  await delivered(sender, fast)
  other.receive(sender, 'unaffected')
  for (const id of queued) assert.equal(sender.status(id).state, 'pending')
  receiver.empty()
  a.restart()
  assert.ok(a.post('health').ready)
  const restored = a.admin('status')
  assert.equal(restored.nodeId, a.nodeId)
  assert.equal(restored.fingerprint, a.fingerprint)
  assert.deepEqual(endpoint(restored), endpoint(a))
  assert.ok(restored.listening)
  assert.equal(restored.peers.length, 2)
  sender.resume()
  assert.equal(sender.status(unanswered).state, 'unknown')
  assert.equal(sender.status(unanswered).attemptCount, 1)
  sender.empty()
  for (const id of queued) assert.equal(sender.status(id).state, 'pending')
  b.reconnect()
  for (const [index, id] of queued.entries()) {
    await delivered(sender, id)
    receiver.receive(sender, 'offline ' + (index + 1))
  }
  receiver.empty()
  a.admin('probe', peer(b))
  console.log('PASS offline queue, other peer available, restart, unknown handoff, ordered recovery')
}

async function testRevocation(a, b, sender, receiver, oldIncoming, grant) {
  // Keep a pending envelope under the old grant while only B revokes A.
  a.admin('disable')
  const stale = sender.send(receiver.target, 'stale envelope')
  assert.equal(sender.status(stale).state, 'pending')
  const initial = history(b).counts.messages
  b.admin('revoke', peer(a))
  enable(a)
  await delivered(sender, stale, 'unknown')
  assert.equal(a.admin('probe', peer(b), 409).error, 'peer-not-trusted')
  a.admin('sync')
  assert.equal(sender.send(receiver.target, 'after revoke', null, 404), 'target-not-found')
  assert.equal(history(b).counts.messages, initial)
  receiver.empty()
  a.admin('revoke', peer(b))
  assert.notEqual(pair(a, b), grant)
  a.admin('sync')
  const oldReply = receiver.reply(oldIncoming, 'old reply grant')
  await delivered(receiver, oldReply, 'unknown')
  sender.empty()
  await delivered(sender, sender.send(receiver.target, 'fresh grant'))
  receiver.receive(sender, 'fresh grant')
  receiver.empty()
  assert.equal(sender.status(stale).state, 'unknown')
  console.log('PASS revoked peer, new send refused, stale envelope and old reply unknown, fresh grant works')
}

export async function accept(a, b, c, dropId, signal) {
  const credentials = new Set()
  for (const node of [a, b, c]) {
    const health = node.post('health')
    assert.ok(health.ready && health.uid > 0)
    for (const digest of health.credentials) credentials.add(digest)
    const { nodeId, fingerprint } = enable(node)
    Object.assign(node, { nodeId, fingerprint })
    console.log(node.name, node.host, 'uid', health.uid, 'node', nodeId)
  }
  assert.equal(credentials.size, 9)
  assert.equal(new Set([a, b, c].map(node => node.nodeId)).size, 3)
  assert.equal(new Set([a, b, c].map(node => node.fingerprint)).size, 3)

  // B and C never approve one another. Let the real 120-second TTL elapse
  // while testing A's independent links; neither B nor C is restarted.
  assert.equal(c.admin('pair', endpoint(b), 409).error, 'invite-closed')
  const { requestId: pending, expiresAt } = request(c, b)
  assert.equal(b.admin('confirm', { requestId: randomUUID(), alias: 'c' }, 409).error, 'request-expired')
  assert.equal(a.admin('pair', endpoint(b), 409).error, 'invite-closed')
  const grant = pair(a, b)
  pair(a, c)
  console.log('PASS one-use invite, wrong request ID, mutual pairing and bidirectional probes')

  const sender = join(a, 'codex'), receiver = join(b, 'claude'), other = join(c, 'copilot')
  const hidden = join(b, 'codex')
  a.admin('sync')
  verifyCards(sender, [])
  receiver.share(true)
  other.share(true)
  a.admin('sync')
  verifyCards(sender, [receiver, other])
  // Being paired to a common neighbor gives B and C no trust or visibility.
  for (const [local, remote] of [[receiver, other], [other, receiver]]) {
    verifyCards(local, [])
    assert.equal(local.send(remote.target, 'not paired', null, 404), 'target-not-found')
  }
  assert.equal(sender.send('reviewer', 'ambiguous', null, 409), 'ambiguous-target')
  assert.equal(sender.send(hidden.target, 'private', null, 404), 'target-not-found')
  assert.equal(history(a).counts.messages, 0)
  receiver.share(false)
  a.admin('sync')
  verifyCards(sender, [other])
  assert.equal(sender.send(receiver.target, 'withdrawn', null, 404), 'target-not-found')
  receiver.share(true)
  a.admin('sync')
  verifyCards(sender, [receiver, other])
  console.log('PASS private and withdrawn cards, ambiguous public name rejected')

  const maximum = '\u0001'.repeat(16_384)
  const prefix = '中文🙂\n"\\'
  const reply = prefix + 'x'.repeat(16_384 - Buffer.byteLength(prefix))
  assert.equal(Buffer.byteLength(reply), 16_384)
  assert.equal(sender.send(receiver.target, maximum + 'x', null, 413), 'message-too-large')
  const sent = sender.send(receiver.target, maximum)
  await delivered(sender, sent)
  const incoming = receiver.receive(sender, maximum)
  assert.equal(receiver.reply(incoming, reply + 'x', 413), 'message-too-large')
  const answer = receiver.reply(incoming, reply)
  await delivered(receiver, answer)
  // The simulated native client takes the reply but never reports a result.
  const unanswered = sender.receive(receiver, reply, sent, false)
  assert.equal(sender.status(unanswered).state, 'unknown')
  other.empty()
  hidden.empty()
  assert.equal(history(c).counts.messages, 0)
  console.log('PASS exact 16384-byte escaped send and UTF-8 reply, 16385 refused, correct recipient')
  await testAckLoss(b, sender, receiver, dropId)
  await testRecovery(a, b, sender, receiver, other, unanswered)
  await testRevocation(a, b, sender, receiver, incoming, grant)

  console.log('Waiting for the original B/C request to expire naturally ...')
  const remaining = expiresAt - Date.now()
  assert.ok(remaining < 125_000, 'unexpected pairing deadline or Docker clock skew')
  if (remaining > 3000) {
    for (const node of [b, c]) assert.ok(node.admin('status').pending.some(item => item.requestId === pending))
  }
  if (remaining > 0) await delay(remaining + 100, undefined, { signal })
  for (const [node, other] of [[b, c], [c, b]]) {
    assert.equal(node.admin('confirm', { requestId: pending, alias: other.name }, 409).error, 'request-expired')
    const status = node.admin('status')
    assert.deepEqual(status.pending, [])
    assert.deepEqual(status.peers.map(item => item.nodeId), [a.nodeId])
  }
  console.log('PASS expired request refused on both sides')
}

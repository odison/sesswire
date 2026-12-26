import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { PeerRegistry } from '../../src/network/registry.js'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'sesswire-directory-'))
  const localNodeId = randomUUID()
  const remoteNodeId = randomUUID()
  const local = new PeerRegistry(join(root, 'local.sqlite'), localNodeId)
  const remote = new PeerRegistry(join(root, 'remote.sqlite'), remoteNodeId)
  const peer = { nodeId: remoteNodeId, fingerprint: 'A'.repeat(95), alias: 'remote', host: '127.0.0.1', port: 43130, grantId: randomUUID() }
  local.pair({ ...peer, requestId: peer.grantId })
  const localPeer = { nodeId: localNodeId, fingerprint: 'B'.repeat(95), alias: 'local', host: '127.0.0.1', port: 43130, grantId: randomUUID() }
  remote.pair({ ...localPeer, requestId: localPeer.grantId })
  t.after(() => { local.close(); remote.close() })
  t.after(() => rm(root, { recursive: true, force: true }))
  return { local, remote, peer, localPeer }
}

const session = (overrides = {}) => ({ address: randomUUID(), shortcode: '@ABCDE', product: 'codex', online: true, epoch: 1, ...overrides })

test('publishes only allowed joined sessions and retains session grant until epoch changes', async t => {
  const { local, peer } = await fixture(t)
  const one = session()
  const two = session({ shortcode: '@FGHJK' })
  assert.deepEqual(local.publish(peer, [one, two]).cards, [])
  local.share(one.address, true)
  local.share(two.address, false)
  const first = local.publish(peer, [one, two])
  assert.equal(first.version, 2)
  assert.equal(first.cards.length, 1)
  const repeated = local.publish(peer, [one, two])
  assert.deepEqual(repeated, first)

  const changedEpoch = local.publish(peer, [{ ...one, epoch: 2 }, two])
  assert.equal(changedEpoch.version, 3)
  assert.notEqual(changedEpoch.cards[0].grantId, first.cards[0].grantId)
  assert.equal(changedEpoch.cards[0].name, null)
})

test('sharing names are normalized and unique; unshare removes publication', async t => {
  const { local, peer } = await fixture(t)
  const one = session()
  const two = session({ shortcode: '@FGHJK' })
  local.share(one.address, true, 'Ａrchitect')
  assert.throws(() => local.share(two.address, true, 'architect'), { code: 'name-in-use' })
  assert.equal(local.publish(peer, [one, two]).cards[0].name, 'architect')
  local.share(one.address, false)
  assert.equal(local.publish(peer, [one, two]).cards.length, 0)
})

test('applies complete snapshots, ignores old versions, accepts empty snapshots and hides revoked peers', async t => {
  const { local, remote, peer, localPeer } = await fixture(t)
  const card = session({ product: 'copilot' })
  remote.share(card.address, true)
  const snapshot = remote.publish(localPeer, [card])
  assert.deepEqual(local.apply(peer, snapshot, 10_000), { applied: true, version: 1 })
  const seen = local.cards(10_001)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].homeNodeId, peer.nodeId)
  assert.equal(seen[0].node, peer.alias)
  assert.equal(seen[0].product, 'copilot')
  assert.equal(seen[0].reachable, true)
  assert.equal(seen[0].online, true)
  assert.deepEqual(local.apply(peer, snapshot, 20_000), { applied: false, version: 1 })
  assert.equal(local.cards(26_000)[0].online, true)
  assert.equal(local.cards(35_000)[0].online, false)
  const empty = remote.publish(localPeer, [])
  assert.deepEqual(local.apply(peer, empty, 30_000), { applied: true, version: 2 })
  assert.equal(local.cards(30_001).length, 0)

  const next = remote.publish(localPeer, [card])
  assert.equal(next.version, 3)
  assert.notEqual(next.cards[0].grantId, snapshot.cards[0].grantId)
  local.apply(peer, next, 40_000)
  assert.equal(local.cards(40_000).length, 1)
  local.revoke(peer)
  assert.deepEqual(local.cards(40_001), [])
  assert.throws(() => local.apply(peer, next, 50_000), { code: 'peer-not-trusted' })
})

test('rejects malformed and duplicate cards without replacing the last snapshot', async t => {
  const { local, peer } = await fixture(t)
  const card = { address: randomUUID(), shortcode: '@ABCDE', product: 'codex', online: true, grantId: randomUUID(), name: null }
  local.apply(peer, { version: 1, cards: [card] }, 1000)
  assert.throws(() => local.apply(peer, { version: 2, cards: [card, card] }, 2000), { code: 'duplicate-directory-address' })
  assert.throws(() => local.apply(peer, { version: 2, cards: [{ ...card, nativeId: 'private' }] }, 2000), { code: 'invalid-directory' })
  assert.equal(local.cards(2001).length, 1)
  assert.equal(local.cards(24 * 60 * 60 * 1000 + 1001).length, 0)
})

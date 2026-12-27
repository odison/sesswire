import assert from 'node:assert/strict'
import test from 'node:test'
import { createPairingInvite, parsePairingInvite } from '../../src/console/pairing-invite.js'

const validInvite = {
  host: '192.168.31.163',
  port: 43130,
  nodeId: '11111111-1111-4111-8111-111111111111',
  fingerprint: 'AA:'.repeat(31) + 'AA',
  expiresAt: '2099-12-31T23:59:59.000Z'
}

const raw = value => `SESSWIRE-PAIR/1\n${JSON.stringify(value)}`
const invalid = text => assert.throws(() => parsePairingInvite(text), error => error.code === 'invalid-invite')

test('pairing invite text round-trips exact public fields and no credentials', () => {
  const text = createPairingInvite(validInvite)
  assert.match(text, /^SESSWIRE-PAIR\/1\n/)
  assert.deepEqual(parsePairingInvite(text), validInvite)
  assert.deepEqual(Object.keys(JSON.parse(text.split('\n')[1])).sort(),
    ['expiresAt', 'fingerprint', 'host', 'nodeId', 'port', 'version'])
})

test('pasting from another desktop accepts CRLF and customary private address ranges', () => {
  for (const host of ['127.0.0.1', '10.0.0.1', '172.16.0.2', '172.31.255.254', '192.168.10.1']) {
    const invite = { ...validInvite, host }
    const text = createPairingInvite(invite).replace('\n', '\r\n')
    assert.deepEqual(parsePairingInvite(text + '\r\n'), invite)
  }
})

test('pairing invite parser rejects malformed and unsupported payloads', () => {
  invalid(null)
  invalid(raw(null))
  invalid('wrong-prefix\n{}')
  invalid('SESSWIRE-PAIR/1\nnot-json')
  invalid(raw({ version: 1, ...validInvite, unexpected: true }))
  invalid(raw({ version: 1, host: validInvite.host, port: validInvite.port, nodeId: validInvite.nodeId,
    fingerprint: validInvite.fingerprint }))
  invalid(raw({ version: 2, ...validInvite }))
  for (const host of ['8.8.8.8', '192.168.31.999', '10.01.0.1', '127.0.0.2', '172.32.0.1', '10.1', 'localhost']) {
    invalid(raw({ version: 1, ...validInvite, host }))
  }
  for (const port of [1023, 65536, 1024.5, '43130']) invalid(raw({ version: 1, ...validInvite, port }))
  invalid(raw({ version: 1, ...validInvite, nodeId: 'bad-id' }))
  invalid(raw({ version: 1, ...validInvite, fingerprint: 'AA:BB' }))
  invalid(raw({ version: 1, ...validInvite, expiresAt: 'tomorrow' }))
  invalid(raw({ version: 1, ...validInvite, expiresAt: '2099-02-31T23:59:59.000Z' }))
  invalid(createPairingInvite(validInvite).padEnd(4097))
})

test('pairing invite parser rejects an invite that is expired at the supplied time', () => {
  const text = createPairingInvite(validInvite)
  assert.throws(() => parsePairingInvite(text, Date.parse(validInvite.expiresAt)),
    error => error.code === 'invite-expired')
})

test('pairing invite creator rejects credentials and invalid endpoints', () => {
  assert.throws(() => createPairingInvite({ ...validInvite, host: '8.8.8.8' }),
    error => error.code === 'invalid-invite')
  assert.throws(() => createPairingInvite({ ...validInvite, token: 'secret' }),
    error => error.code === 'invalid-invite')
})

import assert from 'node:assert/strict'
import { randomUUID, webcrypto, X509Certificate } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadIdentity, peerIdentity } from '../../src/network/identity.js'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'sesswire-lan-identity-'))
  const path = join(root, 'identity.json')
  t.after(async () => {
    await rm(path, { force: true })
    await rmdir(root)
  })
  return { root, path, nodeId: randomUUID() }
}

test('concurrent opt-ins and restart use one node and one SPKI fingerprint', async t => {
  const { root, path, nodeId } = await fixture(t)
  const [first, other] = await Promise.all([loadIdentity(path, nodeId), loadIdentity(path, nodeId.toUpperCase())])
  assert.equal(first.nodeId, nodeId)
  assert.equal(first.fingerprint, other.fingerprint)
  const { cert, fingerprint } = await loadIdentity(path, nodeId, first.fingerprint)
  assert.equal(cert, first.cert)
  const x509 = new X509Certificate(cert)
  const spki = x509.publicKey.export({ type: 'spki', format: 'der' })
  const digest = await webcrypto.subtle.digest('SHA-256', spki)
  assert.equal(fingerprint, Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join(':').toUpperCase())
  assert.deepEqual(peerIdentity(x509), { nodeId, fingerprint })
  assert.deepEqual(await readdir(root), ['identity.json'])
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600)
})

test('a missing, replaced or broken identity never rotates a pinned public key', async t => {
  const { path, nodeId } = await fixture(t)
  const { path: second } = await fixture(t)
  const original = await loadIdentity(path, nodeId)
  const replacement = await loadIdentity(second, nodeId)
  await assert.rejects(loadIdentity(path, randomUUID()), /mismatched/)
  await assert.rejects(loadIdentity(second, nodeId, original.fingerprint), /mismatched/)
  const broken = JSON.stringify({ key: replacement.key, cert: original.cert })
  await writeFile(path, broken)
  await assert.rejects(loadIdentity(path, nodeId), /mismatched/)
  assert.ok((await readFile(path, 'utf8')) === broken)
  await writeFile(path, 'private-placeholder')
  await assert.rejects(loadIdentity(path, nodeId), { message: 'Invalid or mismatched local LAN identity' })
  await rm(path)
  await assert.rejects(loadIdentity(path, nodeId, original.fingerprint), /Missing/)
  await assert.rejects(stat(path), { code: 'ENOENT' })
})

test('a peer must present a currently valid certificate', async t => {
  const { path, nodeId } = await fixture(t)
  const { cert } = await loadIdentity(path, nodeId)
  const x509 = new X509Certificate(cert)
  assert.throws(() => peerIdentity(undefined), /Missing/)
  const clock = t.mock.method(Date, 'now', () => x509.validFromDate.getTime() - 1)
  assert.throws(() => peerIdentity(x509), /Invalid/)
  clock.mock.mockImplementation(() => x509.validToDate.getTime() + 1)
  assert.throws(() => peerIdentity(x509), /Invalid/)
  await assert.rejects(loadIdentity(path, nodeId), /Invalid/)
})

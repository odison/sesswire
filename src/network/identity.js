import { createHash, createPrivateKey, KeyObject, randomUUID, webcrypto, X509Certificate } from 'node:crypto'
import { link, open, readFile, unlink } from 'node:fs/promises'
import { normalizeNodeId } from '../core/identity.js'

// A self-signature is not trust. TLS proves possession; the caller must match
// both the node ID and the public key to a locally approved pairing.
export function peerIdentity(x509) {
  if (!(x509 instanceof X509Certificate)) throw new Error('Missing peer certificate')
  const nodeId = normalizeNodeId(x509.subject.slice(3))
  const { publicKey } = x509
  const now = Date.now()
  if (x509.subject !== `CN=${nodeId}` || x509.issuer !== x509.subject || x509.ca ||
      !(x509.validFromDate <= now && now <= x509.validToDate) ||
      publicKey.asymmetricKeyType !== 'ec' || publicKey.asymmetricKeyDetails.namedCurve !== 'prime256v1' ||
      !x509.verify(publicKey)) throw new Error('Invalid peer certificate')
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const fingerprint = createHash('sha256').update(spki).digest('hex').toUpperCase().match(/../g).join(':')
  return { nodeId, fingerprint }
}

async function generate(nodeId) {
  await import('reflect-metadata')
  const { X509CertificateGenerator, BasicConstraintsExtension, KeyUsagesExtension, KeyUsageFlags } = await import('@peculiar/x509')
  const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const notAfter = new Date()
  notAfter.setUTCFullYear(notAfter.getUTCFullYear() + 10)
  const cert = await X509CertificateGenerator.createSelfSigned({
    name: `CN=${nodeId}`, keys, signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
    notBefore: new Date(Date.now() - 5 * 60_000), notAfter,
    extensions: [new BasicConstraintsExtension(false, undefined, true), new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true)]
  }, webcrypto)
  const key = KeyObject.from(keys.privateKey).export({ type: 'pkcs8', format: 'pem' })
  return JSON.stringify({ key, cert: cert.toString('pem') }) + '\n'
}

// Publish only a complete key/cert pair. A concurrent creator wins without
// either process ever overwriting a previously published identity.
async function publish(path, contents) {
  const scratch = `${path}.${randomUUID()}.partial`
  const file = await open(scratch, 'wx', 0o600)
  try {
    try { await file.writeFile(contents); await file.sync() }
    finally { await file.close() }
    try { await link(scratch, path) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
  } finally { await unlink(scratch) }
}

export async function loadIdentity(path, nodeId, expectedFingerprint = null) {
  const expectedId = normalizeNodeId(nodeId)
  let contents
  try { contents = await readFile(path, 'utf8') }
  catch (error) {
    if (error.code !== 'ENOENT') throw error
    if (expectedFingerprint !== null) throw new Error('Missing local LAN identity')
    await publish(path, await generate(expectedId))
    contents = await readFile(path, 'utf8')
  }
  // Never forward parse errors: a JSON syntax error may include private text.
  try {
    const { key, cert } = JSON.parse(contents)
    if (typeof key === 'string' && typeof cert === 'string') {
      const x509 = new X509Certificate(cert)
      const identity = peerIdentity(x509)
      const privateKey = createPrivateKey(key)
      if (identity.nodeId === expectedId && x509.checkPrivateKey(privateKey) &&
          (expectedFingerprint === null || identity.fingerprint === expectedFingerprint)) {
        return { ...identity, key: privateKey.export({ type: 'pkcs8', format: 'pem' }), cert: x509.toString() }
      }
    }
  } catch {}
  throw new Error('Invalid or mismatched local LAN identity')
}

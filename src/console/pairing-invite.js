const header = 'SESSWIRE-PAIR/1'
const fields = ['host', 'port', 'nodeId', 'fingerprint', 'expiresAt']
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const key = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/

function reject(code = 'invalid-invite') {
  throw Object.assign(new Error(code), { code })
}

// Match the router's literal IPv4 policy without importing Node's net module.
function localAddress(host) {
  if (typeof host !== 'string') return false
  const parts = host.split('.')
  if (parts.length !== 4 || !parts.every(part => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)) return false
  return host === '127.0.0.1' || /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)
}

function validate(invite, now) {
  if (!invite || Object.keys(invite).length !== fields.length || !fields.every(name => Object.hasOwn(invite, name))) reject()
  const { host, port, nodeId, fingerprint, expiresAt } = invite
  if (!localAddress(host) || !Number.isInteger(port) || port < 1024 || port > 65535 ||
      typeof nodeId !== 'string' || !uuid.test(nodeId) ||
      typeof fingerprint !== 'string' || !key.test(fingerprint) || typeof expiresAt !== 'string') reject()
  const expiry = Date.parse(expiresAt)
  if (!Number.isFinite(expiry) || new Date(expiry).toISOString() !== expiresAt) reject()
  if (expiry <= now) reject('invite-expired')
  return { host, port, nodeId, fingerprint, expiresAt }
}

export function createPairingInvite(invite) {
  return header + '\n' + JSON.stringify({ version: 1, ...validate(invite, Date.now()) })
}

export function parsePairingInvite(text, now = Date.now()) {
  if (typeof text !== 'string' || text.length > 4096) reject()
  const lines = text.trim().split(/\r?\n/)
  if (lines[0] !== header) reject()
  let payload
  try { payload = JSON.parse(lines.slice(1).join('\n')) }
  catch { reject() }
  if (payload?.version !== 1) reject()
  const { version, ...invite } = payload
  return validate(invite, now)
}

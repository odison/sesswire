import { randomUUID } from 'node:crypto'
import { SHORTCODE } from './addressing.js'

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function normalizeNodeId(value) {
  if (typeof value !== 'string' || !UUID.test(value)) throw new TypeError('Invalid node ID')
  return value.toLowerCase()
}

// A remembered address is not a session or permission to deliver. This is an
// internal registry; adapters cannot claim a peer's identity or create bindings.
export function rememberRemoteEndpoint(db, localNodeId, { homeNodeId, address, shortcode }) {
  const home = normalizeNodeId(homeNodeId)
  if (home === localNodeId) throw new TypeError('Cannot register a local endpoint as a peer')
  if (typeof address !== 'string' || !UUID.test(address) || typeof shortcode !== 'string' || !SHORTCODE.test(shortcode)) {
    throw new TypeError('Invalid remote endpoint')
  }
  const code = shortcode.toUpperCase()
  const existing = db.prepare(`SELECT endpoint_key, address, shortcode FROM endpoints
    WHERE home_node_id=? AND (address=? OR shortcode=?)`).get(home, address, code)
  if (existing) {
    if (existing.address !== address || existing.shortcode !== code) throw new Error('Remote endpoint identity conflict')
    return existing.endpoint_key
  }
  const key = randomUUID()
  db.prepare('INSERT INTO endpoints(endpoint_key, home_node_id, address, shortcode) VALUES(?,?,?,?)')
    .run(key, home, address, code)
  return key
}

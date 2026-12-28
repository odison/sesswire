import { UUID } from './identity.js'
import { PRODUCT_ID_MAX_LENGTH } from './products.js'
import { validText } from './text.js'

// Dates arrive as UTC instants. Canonical millisecond precision also makes
// lexicographic comparisons against the stored timestamps unambiguous.
function validBoundary(value) {
  return value === null || (typeof value === 'string' && value.length === 24 &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value)
}

const validQuery = value => validText(value) && [...value].length <= 200
const rules = {
  from: validBoundary, until: validBoundary, query: validQuery, sessionQuery: validQuery,
  participant: value => typeof value === 'string' && UUID.test(value),
  product: value => typeof value === 'string' && value.length <= PRODUCT_ID_MAX_LENGTH && /^[a-z][a-z0-9-]*$/.test(value),
  state: value => ['pending', 'accepted', 'failed', 'unknown'].includes(value),
  sessionState: value => ['online', 'offline', 'joined', 'unjoined'].includes(value),
  sessionOffset: value => Number.isSafeInteger(value) && value >= 0
}

export function validObservationFilters(filters) {
  return filters !== null && typeof filters === 'object' && !Array.isArray(filters) &&
    Object.entries(filters).every(([key, value]) => Object.hasOwn(rules, key) && (value === '' || rules[key](value))) &&
    (!filters.from || !filters.until || filters.from < filters.until)
}

const fold = value => value.normalize('NFKC').toLowerCase()
const contains = (needle, ...fields) => fields.some(value => value && fold(value).includes(needle))

export function registerObservationSearch(db) {
  // Keep the browser's Unicode normalization and literal substring semantics.
  db.function('observation_contains', { varargs: true, directOnly: true, deterministic: true },
    (needle, ...fields) => Number(contains(needle, ...fields)))
}

export function sessionPage(db, filters, cutoff, limit, total) {
  const { sessionQuery, product, sessionState, sessionOffset } = filters ?? {}
  const conditions = [], params = []
  if (product) {
    conditions.push('s.product=?')
    params.push(product)
  }
  if (sessionState === 'online' || sessionState === 'offline') {
    conditions.push('(s.online=1 AND s.seen_at>?)=?')
    params.push(cutoff, Number(sessionState === 'online'))
  } else if (sessionState) {
    conditions.push('s.joined=?')
    params.push(Number(sessionState === 'joined'))
  }
  if (sessionQuery) {
    conditions.push('observation_contains(?,s.address,s.shortcode,s.display_name,s.project_path,n.display_name)')
    params.push(fold(sessionQuery))
  }
  const source = 'FROM sessions s LEFT JOIN nicknames n USING(address)' + (conditions.length ? ' WHERE ' + conditions.join(' AND ') : '')
  const matched = conditions.length ? db.prepare('SELECT COUNT(*) AS count ' + source).get(...params).count : total
  // Keep the original CLI ordering for clients that do not request filters.
  const order = filters ? '(s.online=1 AND s.seen_at>?) DESC,' : ''
  if (filters) params.push(cutoff)
  const rows = db.prepare(`SELECT s.address,s.product,s.shortcode,s.display_name,s.project_path,s.joined,s.online,s.seen_at,n.display_name AS nickname
    ${source} ORDER BY ${order}s.joined DESC,s.shortcode COLLATE NOCASE LIMIT ? OFFSET ?`).all(...params, limit + 1, sessionOffset || 0)
  return { rows, matched }
}

// Resolve public names by node and address only. A peer may have the very
// same address or short code as this node or another peer.
function matchingPeers(db, remoteSessions, needle) {
  const find = db.prepare('SELECT endpoint_key FROM endpoints WHERE home_node_id=? AND address=?')
  const keys = []
  for (const card of remoteSessions) {
    if (!contains(needle, card.name, card.qualifiedTarget, card.product)) continue
    const endpoint = find.get(card.homeNodeId, card.address)
    if (endpoint) keys.push(endpoint.endpoint_key)
  }
  return keys
}

export function messagePage(db, filters, remoteSessions, cursor, limit, total) {
  const { from, until, participant, state, query } = filters ?? {}
  const conditions = [], params = []
  if (from) {
    conditions.push('m.created_at>=?')
    params.push(from)
  }
  if (until) {
    conditions.push('m.created_at<?')
    params.push(until)
  }
  if (participant || state) {
    // For group sends, only the selected recipient's delivery may match the
    // requested state. For a selected sender, any delivery can match.
    const delivery = ['d.message_id=m.id']
    if (participant) {
      delivery.push('(m.sender_address=? OR d.recipient_address=?)')
      params.push(participant, participant)
    }
    if (state) {
      delivery.push('d.state=?')
      params.push(state)
    }
    conditions.push(`EXISTS (SELECT 1 FROM deliveries d WHERE ${delivery.join(' AND ')})`)
  }
  let prefix = ''
  if (query) {
    const needle = fold(query)
    // Normalize participant labels once per endpoint, independent of the
    // sessions page. Search message bodies in SQLite before applying LIMIT.
    prefix = `WITH matching AS MATERIALIZED (
      SELECT e.endpoint_key FROM endpoints e LEFT JOIN sessions s ON s.address=e.endpoint_key
      LEFT JOIN nicknames n ON n.address=e.endpoint_key
      WHERE observation_contains(?,e.endpoint_key,e.shortcode,s.display_name,n.display_name,s.product)
      UNION SELECT value FROM json_each(?)) `
    params.unshift(needle, JSON.stringify(matchingPeers(db, remoteSessions, needle)))
    // Build the recipient matches once per query. A correlated lookup can probe
    // every matching endpoint for each message, even if none received it.
    conditions.push(`(observation_contains(?,m.id,m.original_target,m.body,m.reply_to) OR m.sender_address IN matching OR
      m.id IN (SELECT d.message_id FROM deliveries d WHERE d.recipient_address IN matching))`)
    params.push(needle)
  }
  const where = () => conditions.length ? ' WHERE ' + conditions.join(' AND ') : ''
  const matched = conditions.length ? db.prepare(prefix + 'SELECT COUNT(*) AS count FROM messages m' + where()).get(...params).count : total
  if (!matched) return { rows: [], matched }
  // These history tables are append-only. rowid breaks ties in insertion order.
  if (cursor) {
    conditions.push('(m.created_at,m.rowid)<(?,?)')
    params.push(cursor.created_at, cursor.rowid)
  }
  const rows = db.prepare(`${prefix}SELECT m.*,s.shortcode AS sender_shortcode FROM messages m JOIN endpoints s ON s.endpoint_key=m.sender_address
    ${where()} ORDER BY m.created_at DESC,m.rowid DESC LIMIT ?`).all(...params, limit + 1)
  return { rows, matched }
}

export function messageParticipants(db, { messages, selectedMessage, remoteSessions }, participant) {
  const keys = new Set(participant ? [participant] : [])
  for (const message of selectedMessage ? [...messages, selectedMessage] : messages) {
    keys.add(message.senderAddress)
    for (const delivery of message.deliveries) keys.add(delivery.recipientAddress)
  }
  const cards = new Map(remoteSessions.map(card => [card.homeNodeId + ':' + card.address, card]))
  const rows = db.prepare(`SELECT e.endpoint_key,e.shortcode,e.home_node_id,e.address,s.product,s.display_name,n.display_name AS nickname
    FROM endpoints e LEFT JOIN sessions s ON s.address=e.endpoint_key LEFT JOIN nicknames n ON n.address=e.endpoint_key
    WHERE e.endpoint_key IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...keys]))
  const participants = []
  for (const row of rows) {
    const endpoint = { address: row.endpoint_key, shortcode: row.shortcode }
    if (row.product) {
      participants.push({ ...endpoint, product: row.product, nickname: row.nickname, displayName: row.display_name })
      continue
    }
    const peer = cards.get(row.home_node_id + ':' + row.address)
    if (peer) participants.push({ ...endpoint, node: peer.node, product: peer.product, nickname: null, displayName: peer.name ?? null })
  }
  return participants
}

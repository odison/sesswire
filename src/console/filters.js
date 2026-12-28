// Use the browser's calendar. Midnight on the following date can be 23 or 25 hours away.
function boundary(date, offset) {
  const result = new Date(date)
  result.setDate(result.getDate() + offset)
  result.setHours(0, 0, 0, 0)
  return result.toISOString()
}

function validDay(day) {
  if (!day) return true
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < '0001-01-01' || day > '9999-12-30') return false
  const date = new Date(day + 'T00:00:00Z')
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(day)
}

export function messageBounds({ preset, start, end }, now = new Date()) {
  if (preset === 'all') return { from: null, until: null }
  if (preset === 'custom') {
    if (!validDay(start) || !validDay(end) || (start && end && start > end)) return null
    return {
      from: start ? boundary(start + 'T12:00:00', 0) : null,
      until: end ? boundary(end + 'T12:00:00', 1) : null
    }
  }
  const first = { today: 0, yesterday: -1, week: -6, month: -29 }[preset]
  return { from: boundary(now, first), until: boundary(now, preset === 'yesterday' ? 0 : 1) }
}

export function participantCode(session) {
  return session.node ? session.node + ':' + session.shortcode : session.shortcode
}

export function sessionLabels({ nickname, displayName }, product) {
  const labels = new Set([nickname, displayName].filter(Boolean))
  // Keep explicit product text for custom titles and public names, even without color.
  if (product && !displayName?.toLowerCase().split(/\s+/).includes(product.toLowerCase())) labels.add(product)
  return [...labels]
}

export function sharedStatus(session) {
  return !session.reachable ? 'unreachable' : session.online ? 'online' : 'offline'
}

export function sharedMatches(session, { query, product, state }) {
  if (product && product !== session.product) return false
  if (state && state !== sharedStatus(session)) return false
  if (!query) return true
  const term = query.trim().normalize('NFKC').toLowerCase()
  return [session.name, session.node, session.qualifiedTarget, session.shortcode, session.product]
    .some(value => value?.normalize('NFKC').toLowerCase().includes(term))
}

// A peer may use the same code as a local session. Never infer a product from the code alone.
export function targetProduct(target, deliveries, participants) {
  if (deliveries?.length !== 1 || !deliveries[0].recipientShortcode) return undefined
  const { recipientAddress, recipientShortcode } = deliveries[0]
  if (target?.split(':').at(-1).toUpperCase() === recipientShortcode.toUpperCase()) {
    return participants.get(recipientAddress)?.product
  }
}

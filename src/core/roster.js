import { RoutingError } from './addressing.js'

// A peer can own even the same address and short code as us. Keep the home
// identity when combining the two lists, and never expose delivery grants.
export function buildRoster(local, { remote = [], sharing = [] } = {}) {
  const names = new Map(sharing.map(item => [item.address, item.name]))
  const entries = local.map(item => ({ ...item, name: names.get(item.address) ?? null, remote: false }))
  for (const { address, shortcode, product, name, online, homeNodeId, node, reachable, lastSyncAt } of remote) {
    entries.push({ address, shortcode, product, name, displayName: name, online, homeNodeId, node, reachable, lastSyncAt, remote: true })
  }
  const codes = new Map(), counts = new Map()
  for (const { shortcode, name } of entries) {
    codes.set(shortcode, (codes.get(shortcode) ?? 0) + 1)
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  for (const item of entries) {
    item.qualifiedTarget = (item.remote ? item.node : '.') + ':' + item.shortcode
    item.codeConflict = codes.get(item.shortcode) > 1
    item.nameConflict = !!item.name && counts.get(item.name) > 1
    item.target = item.codeConflict ? item.qualifiedTarget : item.shortcode
    item.sendable = !item.remote || (!!item.reachable && !!item.online)
  }
  return entries
}

export function matchCard(entries, parsed) {
  const matches = entries.filter(item => {
    if (parsed.kind === 'name') return !parsed.scope && item.name === parsed.name
    if (item.shortcode !== parsed.code) return false
    return parsed.kind === 'shortcode' || parsed.node === (item.remote ? item.node : '.')
  })
  if (matches.length > 1) throw new RoutingError(409, 'ambiguous-target')
  return matches[0]
}

import { randomUUID } from 'node:crypto'
import { RoutingError } from '../core/addressing.js'

// A ticket is issued only over the local admin API. The browser exchanges
// it once for a short-lived, network-only bearer held in that tab's memory.
export function networkAccess(service, now = Date.now) {
  const tickets = new Map()
  const sessions = new Map()
  function issue(map, key, duration) {
    for (const [id, until] of map) if (until <= now()) map.delete(id)
    while (map.size >= 32) map.delete(map.keys().next().value)
    const expires = now() + duration
    map.set(key, expires)
    return new Date(expires).toISOString()
  }
  return {
    admin(action, body) {
      if (action !== 'ticket') return service.execute(action, body)
      if (Object.keys(body).length) throw new RoutingError(400, 'invalid-fields')
      const ticket = randomUUID()
      issue(tickets, ticket, 60_000)
      return { ticket }
    },
    browser(action, body, header) {
      if (action === 'exchange') {
        if (Object.keys(body).length !== 1 || !(tickets.get(body.ticket) > now())) throw new RoutingError(401, 'unauthorized')
        tickets.delete(body.ticket)
        const session = randomUUID()
        return { session, expiresAt: issue(sessions, session, 10 * 60_000) }
      }
      const session = /^Bearer ([a-f0-9-]{36})$/.exec(header)?.[1]
      if (!(sessions.get(session) > now())) throw new RoutingError(401, 'unauthorized')
      if (action === 'logout') {
        sessions.delete(session)
        return { loggedOut: true }
      }
      return service.execute(action, body)
    },
    revokeAll() { tickets.clear(); sessions.clear() }
  }
}

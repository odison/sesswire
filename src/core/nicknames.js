import { randomInt } from 'node:crypto'
import { normalizePart, RoutingError, SHORTCODE } from './addressing.js'

// The network registry already normalizes card names. A peer can have the
// same address as a local session without being the same endpoint.
function conflictsWithCard({ sharing = [], remote = [] }, name, address) {
  return sharing.some(card => card.name === name && card.address !== address) || remote.some(card => card.name === name)
}

function suffixBase(request, normalized) {
  // Some NFKC expansions take more than one character. Keep the user's
  // spelling where possible, leaving room for four digits in both forms.
  const chars = [...request].slice(0, 60)
  while (chars.length) {
    const prefix = chars.join('')
    try { if ([...normalizePart(prefix)].length <= 60) return prefix } catch (error) {
      if (error.code !== 'invalid-name') throw error
    }
    chars.pop()
  }
  return [...normalized].slice(0, 60).join('')
}

function checkCode(code) {
  if (typeof code !== 'string' || !SHORTCODE.test(code)) throw new RoutingError(400, 'invalid-shortcode')
}

// Store holds a single write transaction across all checks and changes.
export class Nicknames {
  constructor(db, now, suffix = () => randomInt(1000, 10000)) {
    this.db = db
    this.now = now
    this.suffix = suffix
  }

  get(address) {
    return this.db.prepare('SELECT * FROM nicknames WHERE address=?').get(address)
  }

  resolve(name, reserved, cards) {
    const owner = this.db.prepare('SELECT address,joined FROM nicknames JOIN sessions USING(address) WHERE name=?').get(name)
    if (!owner) return null
    if (reserved || conflictsWithCard(cards, name, owner.address)) throw new RoutingError(409, 'ambiguous-target')
    if (!owner.joined) throw new RoutingError(409, 'recipient-left')
    return owner.address
  }

  #audit(action, name, from, to, actor, now) {
    this.db.prepare(`INSERT INTO nickname_audit(action,name,from_address,to_address,actor,changed_at)
      VALUES(?,?,?,?,?,?)`).run(action, name, from, to, actor, now)
  }

  #release(row, actor, now) {
    this.db.prepare('DELETE FROM nicknames WHERE address=?').run(row.address)
    this.#audit('clear', row.name, row.address, null, actor, now)
  }

  #allocate(request, normalized, address, current, cards) {
    const occupied = this.db.prepare(`SELECT 1 FROM route_names WHERE name=?
      UNION ALL SELECT 1 FROM nicknames WHERE name=? AND address<>? LIMIT 1`)
    const unavailable = name => occupied.get(name, name, address) || conflictsWithCard(cards, name, address)
    if (!unavailable(normalized)) return request
    if (current?.requested_name === normalized) return current.display_name
    const base = suffixBase(request, normalized)
    for (let i = 0; i < 20; i++) {
      const candidate = base + this.suffix()
      if (!unavailable(normalizePart(candidate))) return candidate
    }
    throw new RoutingError(409, 'nickname-unavailable')
  }

  rename({ address, shortcode }, requestedName, cards, actor = 'session') {
    const current = this.get(address)
    const now = new Date(this.now()).toISOString()
    if (requestedName === null) {
      if (current) this.#release(current, actor, now)
      return { requestedName, nickname: null, shortcode, adjusted: false }
    }
    const requested = normalizePart(requestedName)
    const nickname = this.#allocate(requestedName, requested, address, current, cards)
    const name = normalizePart(nickname)
    if (current?.display_name !== nickname || current.requested_name !== requested) {
      if (current && current.name !== name) this.#release(current, actor, now)
      this.db.prepare(`INSERT INTO nicknames(address,name,display_name,requested_name,updated_at) VALUES(?,?,?,?,?)
        ON CONFLICT(address) DO UPDATE SET name=excluded.name,display_name=excluded.display_name,
        requested_name=excluded.requested_name,updated_at=excluded.updated_at`).run(address, name, nickname, requested, now)
      this.#audit('rename', name, null, address, actor, now)
    }
    return { requestedName, nickname, shortcode, adjusted: name !== requested }
  }

  give({ address, shortcode }, recipient) {
    const current = this.get(address)
    if (!current) throw new RoutingError(409, 'nickname-not-held')
    return this.#transfer(current, shortcode, recipient, 'session')
  }

  adminTransfer({ nickname, holder, recipient }) {
    checkCode(holder)
    const current = this.db.prepare('SELECT n.*,s.shortcode FROM nicknames n JOIN sessions s USING(address) WHERE n.name=? AND s.shortcode=?')
      .get(normalizePart(nickname), holder)
    if (!current) throw new RoutingError(409, 'nickname-holder-changed')
    return this.#transfer(current, current.shortcode, recipient, 'local-admin')
  }

  #transfer(current, holder, recipient, actor) {
    checkCode(recipient)
    const target = this.db.prepare('SELECT address,shortcode FROM sessions WHERE shortcode=?').get(recipient)
    if (!target) throw new RoutingError(404, 'session-not-found')
    if (target.address === current.address) throw new RoutingError(400, 'invalid-recipient')
    const previous = this.get(target.address)
    if (previous && actor !== 'local-admin') throw new RoutingError(409, 'recipient-has-nickname')
    const now = new Date(this.now()).toISOString()
    if (previous) this.#release(previous, actor, now)
    this.db.prepare('UPDATE nicknames SET address=?,requested_name=name,updated_at=? WHERE address=?')
      .run(target.address, now, current.address)
    this.#audit('transfer', current.name, current.address, target.address, actor, now)
    return { nickname: current.display_name, holder, recipient: target.shortcode, releasedNickname: previous?.display_name ?? null }
  }
}

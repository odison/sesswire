import { normalizePart, RoutingError, SHORTCODE } from './addressing.js'

const fail = (status, code) => { throw new RoutingError(status, code) }
const versionInput = value => { if (!Number.isSafeInteger(value) || value < 0 || value >= Number.MAX_SAFE_INTEGER) fail(400, 'invalid-version') }

// Store owns the transaction: resolution, CAS and acceptance share one lock.
export class Directory {
  constructor(db, now) { this.db = db; this.now = now }

  #addresses(values) {
    if (!Array.isArray(values) || values.length > 256) fail(400, 'invalid-members')
    return [...new Set(values.map(value => {
      if (typeof value !== 'string' || value.length > 64) fail(400, 'invalid-member')
      const row = SHORTCODE.test(value)
        ? this.db.prepare('SELECT address FROM sessions WHERE shortcode=? COLLATE NOCASE').get(value)
        : this.db.prepare('SELECT address FROM sessions WHERE address=?').get(value)
      if (!row) fail(404, 'session-not-found')
      return row.address
    }))].sort()
  }

  #requireScope(scope) {
    const row = this.db.prepare('SELECT * FROM route_scopes WHERE scope=?').get(scope)
    if (!row) fail(404, 'scope-not-found')
    return row
  }

  #audit(scope, name, version, action, snapshot) {
    this.db.prepare('INSERT INTO directory_audit(scope,name,version,action,actor,changed_at,snapshot) VALUES(?,?,?,?,?,?,?)')
      .run(scope, name, version, action, 'local-admin', new Date(this.now()).toISOString(), JSON.stringify(snapshot))
  }

  setScope({ scope, expectedVersion, members, defaults }) {
    scope = normalizePart(scope)
    versionInput(expectedVersion)
    const addresses = this.#addresses(members)
    const defaultAddresses = this.#addresses(defaults)
    if (defaultAddresses.some(address => !addresses.includes(address))) fail(400, 'default-must-be-member')
    const current = this.db.prepare('SELECT version FROM route_scopes WHERE scope=?').get(scope)
    if ((current?.version ?? 0) !== expectedVersion) fail(409, 'version-conflict')
    for (const address of defaultAddresses) {
      if (this.db.prepare('SELECT 1 FROM route_members WHERE address=? AND is_default=1 AND scope<>?').get(address, scope)) fail(409, 'default-scope-conflict')
    }
    // Removing a member must never leave an existing mapping pointing outside its scope.
    const referenced = this.db.prepare('SELECT DISTINCT address FROM route_targets WHERE scope=?').all(scope)
    if (referenced.some(row => !addresses.includes(row.address))) fail(409, 'member-still-referenced')
    const version = expectedVersion + 1
    this.db.prepare(`INSERT INTO route_scopes(scope,version,owner,updated_at) VALUES(?,?,'local-admin',?)
      ON CONFLICT(scope) DO UPDATE SET version=excluded.version,updated_at=excluded.updated_at`)
      .run(scope, version, new Date(this.now()).toISOString())
    this.db.prepare('DELETE FROM route_members WHERE scope=?').run(scope)
    const insert = this.db.prepare('INSERT INTO route_members(scope,address,is_default) VALUES(?,?,?)')
    for (const address of addresses) insert.run(scope, address, defaultAddresses.includes(address) ? 1 : 0)
    const result = this.showScope({ scope })
    this.#audit(scope, null, version, 'scope-set', { members: addresses, defaults: defaultAddresses })
    return result
  }

  #name(scope, name) {
    const row = this.db.prepare('SELECT * FROM route_names WHERE scope=? AND name=?').get(scope, name)
    if (!row) return null
    const targets = this.db.prepare(`SELECT t.address,e.shortcode,s.joined,s.online FROM route_targets t
      JOIN endpoints e ON e.endpoint_key=t.address LEFT JOIN sessions s ON s.address=t.address
      WHERE t.scope=? AND t.name=? ORDER BY t.address`).all(scope, name)
    return { scope, name, mode: row.mode, version: row.version, deleted: Boolean(row.deleted), updatedBy: row.updated_by, updatedAt: row.updated_at,
      targets: targets.map(target => ({ ...target, joined: Boolean(target.joined), online: Boolean(target.online) })) }
  }

  showScope({ scope }) {
    scope = normalizePart(scope)
    const row = this.#requireScope(scope)
    const members = this.db.prepare(`SELECT m.address,e.shortcode,s.joined,s.online,m.is_default FROM route_members m
      JOIN endpoints e ON e.endpoint_key=m.address LEFT JOIN sessions s ON s.address=m.address
      WHERE m.scope=? ORDER BY e.shortcode`).all(scope)
    return { scope, version: row.version, owner: row.owner, updatedAt: row.updated_at,
      members: members.map(member => ({ address: member.address, shortcode: member.shortcode, joined: Boolean(member.joined), online: Boolean(member.online), isDefault: Boolean(member.is_default) })),
      names: this.db.prepare('SELECT name FROM route_names WHERE scope=? ORDER BY name').all(scope).map(item => this.#name(scope, item.name)) }
  }

  setName({ scope, name, expectedVersion, mode, targets }) {
    scope = normalizePart(scope); name = normalizePart(name)
    versionInput(expectedVersion)
    this.#requireScope(scope)
    if (!['unicast', 'group'].includes(mode)) fail(400, 'invalid-mode')
    const addresses = this.#addresses(targets)
    if (!addresses.length || (mode === 'unicast' && addresses.length !== 1)) fail(400, 'invalid-target-count')
    for (const address of addresses) {
      if (!this.db.prepare('SELECT 1 FROM route_members WHERE scope=? AND address=?').get(scope, address)) fail(400, 'target-outside-scope')
    }
    const current = this.db.prepare('SELECT version FROM route_names WHERE scope=? AND name=?').get(scope, name)
    if ((current?.version ?? 0) !== expectedVersion) fail(409, 'version-conflict')
    const version = expectedVersion + 1
    this.db.prepare(`INSERT INTO route_names(scope,name,version,mode,deleted,updated_by,updated_at) VALUES(?,?,?,?,0,'local-admin',?)
      ON CONFLICT(scope,name) DO UPDATE SET version=excluded.version,mode=excluded.mode,deleted=0,updated_by=excluded.updated_by,updated_at=excluded.updated_at`)
      .run(scope, name, version, mode, new Date(this.now()).toISOString())
    this.db.prepare('DELETE FROM route_targets WHERE scope=? AND name=?').run(scope, name)
    const insert = this.db.prepare('INSERT INTO route_targets(scope,name,address) VALUES(?,?,?)')
    for (const address of addresses) insert.run(scope, name, address)
    const result = this.#name(scope, name)
    this.#audit(scope, name, version, 'name-set', { mode, targets: addresses })
    return result
  }

  deleteName({ scope, name, expectedVersion }) {
    scope = normalizePart(scope); name = normalizePart(name)
    versionInput(expectedVersion)
    this.#requireScope(scope)
    const current = this.#name(scope, name)
    if (!current || current.deleted) fail(404, 'name-not-found')
    if (current.version !== expectedVersion) fail(409, 'version-conflict')
    this.db.prepare('UPDATE route_names SET deleted=1,version=version+1,updated_at=?,updated_by=? WHERE scope=? AND name=?')
      .run(new Date(this.now()).toISOString(), 'local-admin', scope, name)
    this.db.prepare('DELETE FROM route_targets WHERE scope=? AND name=?').run(scope, name)
    const result = this.#name(scope, name)
    this.#audit(scope, name, result.version, 'name-delete', { mode: current.mode, targets: current.targets.map(target => target.address) })
    return result
  }

  // Include tombstones: deleting a role must never silently transfer its traffic.
  reservedNames(senderAddress) {
    return new Set(this.db.prepare(`SELECT DISTINCT n.name FROM route_names n
      JOIN route_members m ON m.scope=n.scope WHERE m.address=?`).all(senderAddress).map(row => row.name))
  }

  resolve(senderAddress, parsed) {
    const notFound = () => fail(404, 'target-not-found')
    const memberships = this.db.prepare('SELECT scope,is_default FROM route_members WHERE address=?').all(senderAddress)
    const scope = parsed.scope ?? memberships.find(item => item.is_default)?.scope ?? (memberships.length === 1 ? memberships[0].scope : null)
    if (!scope || !memberships.some(item => item.scope === scope)) return notFound()
    const row = this.#name(scope, parsed.name)
    if (!row || row.deleted) return notFound()
    return { scope, name: row.name, mode: row.mode, version: row.version, targets: row.targets.map(({ address, joined }) => ({ address, joined })) }
  }
}

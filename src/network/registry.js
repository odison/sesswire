import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { writeTransaction } from '../core/schema.js'
import { normalizePart, RoutingError, SHORTCODE } from '../core/addressing.js'
import { UUID } from '../core/identity.js'
import { isKnownProduct } from '../core/products.js'

// Keep optional network configuration independent of local message storage.
export class PeerRegistry {
  #db

  constructor(path, nodeId) {
    const db = this.#db = new DatabaseSync(path)
    try {
      db.exec(`PRAGMA synchronous = FULL;
        PRAGMA busy_timeout = 250;
        CREATE TABLE IF NOT EXISTS listener (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1), node_id TEXT NOT NULL,
          fingerprint TEXT, enabled INTEGER NOT NULL DEFAULT 0, host TEXT, port INTEGER NOT NULL DEFAULT 43130
        );
        CREATE TABLE IF NOT EXISTS peers (
          node_id TEXT PRIMARY KEY NOT NULL, fingerprint TEXT UNIQUE NOT NULL, alias TEXT UNIQUE NOT NULL,
          host TEXT NOT NULL, port INTEGER NOT NULL, paired_at TEXT NOT NULL, grant_id TEXT NOT NULL UNIQUE
        );
        CREATE TABLE IF NOT EXISTS network_events (
          at TEXT NOT NULL, action TEXT NOT NULL, node_id TEXT, fingerprint TEXT, grant_id TEXT, alias TEXT, host TEXT, port INTEGER
        );
        CREATE TABLE IF NOT EXISTS local_shares (
          address TEXT PRIMARY KEY NOT NULL, shared INTEGER NOT NULL CHECK(shared IN (0,1)),
          name TEXT, updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS directory_publications (
          peer_node_id TEXT PRIMARY KEY NOT NULL, peer_grant_id TEXT NOT NULL,
          version INTEGER NOT NULL CHECK(version > 0), digest TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS directory_grants (
          address TEXT NOT NULL, peer_node_id TEXT NOT NULL, peer_grant_id TEXT NOT NULL,
          session_grant_id TEXT NOT NULL, session_epoch INTEGER NOT NULL,
          PRIMARY KEY(address, peer_node_id)
        );
        CREATE TABLE IF NOT EXISTS directory_snapshots (
          peer_node_id TEXT PRIMARY KEY NOT NULL, peer_grant_id TEXT NOT NULL,
          version INTEGER NOT NULL CHECK(version > 0), last_sync_at INTEGER NOT NULL,
          cards_json TEXT NOT NULL
        );`)
      db.prepare('INSERT OR IGNORE INTO listener(singleton, node_id) VALUES(1, ?)').run(nodeId)
      if (this.settings().nodeId !== nodeId) throw new Error('Network database belongs to another node')
    } catch (error) { db.close(); throw error }
  }

  settings() {
    const row = this.#db.prepare('SELECT node_id AS nodeId, fingerprint, enabled, host, port FROM listener WHERE singleton=1').get()
    return { ...row, enabled: Boolean(row.enabled) }
  }

  peers() {
    return this.#db.prepare(`SELECT node_id AS nodeId, fingerprint, alias, host, port,
      paired_at AS pairedAt, grant_id AS grantId FROM peers ORDER BY alias`).all()
  }

  #record(action, { nodeId, fingerprint, grantId = null, alias = null, host, port }) {
    this.#db.prepare('INSERT INTO network_events(at,action,node_id,fingerprint,grant_id,alias,host,port) VALUES(?,?,?,?,?,?,?,?)')
      .run(new Date().toISOString(), action, nodeId, fingerprint, grantId, alias, host, port)
  }

  configure({ enabled, host, port, fingerprint }) {
    writeTransaction(this.#db, () => {
      this.#db.prepare('UPDATE listener SET enabled=?, host=?, port=?, fingerprint=? WHERE singleton=1')
        .run(Number(enabled), host, port, fingerprint)
      this.#record(enabled ? 'enable' : 'disable', this.settings())
    })
  }

  pair({ requestId, nodeId, fingerprint, alias, host, port }) {
    writeTransaction(this.#db, () => {
      this.#db.prepare('INSERT INTO peers(node_id,fingerprint,alias,host,port,paired_at,grant_id) VALUES(?,?,?,?,?,?,?)')
        .run(nodeId, fingerprint, alias, host, port, new Date().toISOString(), requestId)
      this.#record('pair', { nodeId, fingerprint, alias, host, port, grantId: requestId })
    })
  }

  updateEndpoint(peer, { host, port }) {
    writeTransaction(this.#db, () => {
      const result = this.#db.prepare('UPDATE peers SET host=?, port=? WHERE node_id=? AND grant_id=?')
        .run(host, port, peer.nodeId, peer.grantId)
      if (result.changes !== 1) throw new Error('Peer grant changed')
      this.#record('move', { ...peer, host, port })
    })
  }

  revoke(peer) {
    writeTransaction(this.#db, () => {
      this.#db.prepare('DELETE FROM peers WHERE node_id=? AND grant_id=?').run(peer.nodeId, peer.grantId)
      this.#db.prepare('DELETE FROM directory_snapshots WHERE peer_node_id=? AND peer_grant_id=?').run(peer.nodeId, peer.grantId)
      this.#db.prepare('DELETE FROM directory_grants WHERE peer_node_id=? AND peer_grant_id=?').run(peer.nodeId, peer.grantId)
      this.#record('revoke', peer)
    })
  }

  // Pairing never opts an existing or future session into publication.
  sharing() {
    return this.#db.prepare('SELECT address, name FROM local_shares WHERE shared=1 ORDER BY address')
      .all().map(row => ({ address: row.address, name: row.name }))
  }

  share(address, shared, name = null) {
    if (typeof address !== 'string' || !UUID.test(address)) throw new RoutingError(400, 'invalid-address')
    if (typeof shared !== 'boolean') throw new RoutingError(400, 'invalid-sharing')
    let normalized = null
    if (name !== null) normalized = normalizePart(name)
    if (!shared) normalized = null
    if (shared && !this.#db.prepare('SELECT 1 FROM local_shares WHERE shared=1 AND address=?').get(address) &&
        this.#db.prepare('SELECT COUNT(*) AS n FROM local_shares WHERE shared=1').get().n >= 2048) {
      throw new RoutingError(409, 'directory-limit')
    }
    if (shared && normalized !== null) {
      const conflict = this.#db.prepare('SELECT address FROM local_shares WHERE shared=1 AND name=? AND address<>?')
        .get(normalized, address)
      if (conflict) throw new RoutingError(409, 'name-in-use')
    }
    writeTransaction(this.#db, () => {
      this.#db.prepare(`INSERT INTO local_shares(address,shared,name,updated_at) VALUES(?,?,?,?)
        ON CONFLICT(address) DO UPDATE SET shared=excluded.shared,name=excluded.name,updated_at=excluded.updated_at`)
        .run(address, Number(shared), normalized, new Date().toISOString())
      if (!shared) this.#db.prepare('DELETE FROM directory_grants WHERE address=?').run(address)
    })
    return { address, shared, name: normalized }
  }

  #trustedPeer(peer) {
    const row = this.#db.prepare('SELECT node_id AS nodeId, grant_id AS grantId, alias FROM peers WHERE node_id=? AND grant_id=?')
      .get(peer?.nodeId, peer?.grantId)
    if (!row) throw new RoutingError(403, 'peer-not-trusted')
    return row
  }

  acceptsDelivery(peer, address, grantId, epoch) {
    const trusted = this.#trustedPeer(peer)
    if (typeof address !== 'string' || !UUID.test(address) || typeof grantId !== 'string' || !UUID.test(grantId)) return false
    return !!this.#db.prepare('SELECT 1 FROM directory_grants WHERE address=? AND peer_node_id=? AND peer_grant_id=? AND session_grant_id=? AND session_epoch=?')
      .get(address.toLowerCase(), trusted.nodeId, trusted.grantId, grantId, epoch)
  }

  #wireCard(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RoutingError(400, 'invalid-directory')
    if (Object.keys(value).length !== 6 || typeof value.address !== 'string' || !UUID.test(value.address) ||
        typeof value.grantId !== 'string' || !UUID.test(value.grantId) || typeof value.shortcode !== 'string' || !SHORTCODE.test(value.shortcode) ||
        !isKnownProduct(value.product) || typeof value.online !== 'boolean' ||
        (value.name !== null && typeof value.name !== 'string')) throw new RoutingError(400, 'invalid-directory')
    const name = value.name === null ? null : normalizePart(value.name)
    return { address: value.address.toLowerCase(), shortcode: value.shortcode.toUpperCase(), product: value.product,
      online: value.online, grantId: value.grantId, name }
  }

  publish(peer, localSessions) {
    const trusted = this.#trustedPeer(peer)
    const allowed = new Map(this.sharing().map(item => [item.address, item.name]))
    const selected = localSessions.filter(item => allowed.has(item.address))
    if (selected.length > 2048) throw new RoutingError(409, 'directory-limit')
    return writeTransaction(this.#db, () => {
      const previous = this.#db.prepare('SELECT version,peer_grant_id,digest FROM directory_publications WHERE peer_node_id=?').get(trusted.nodeId)
      const existing = new Map(this.#db.prepare(`SELECT address, session_grant_id AS grantId, session_epoch AS epoch
        FROM directory_grants WHERE peer_node_id=? AND peer_grant_id=?`).all(trusted.nodeId, trusted.grantId).map(row => [row.address, row]))
      const save = this.#db.prepare(`INSERT OR REPLACE INTO directory_grants(address,peer_node_id,peer_grant_id,session_grant_id,session_epoch)
        VALUES(?,?,?,?,?)`)
      const cards = selected.map(({ address, shortcode, product, online, epoch }) => {
        if (!Number.isSafeInteger(epoch) || epoch < 0) throw new RoutingError(400, 'invalid-directory')
        const previousGrant = existing.get(address)
        existing.delete(address)
        const grantId = previousGrant?.epoch === epoch ? previousGrant.grantId : randomUUID()
        if (previousGrant?.grantId !== grantId) save.run(address, trusted.nodeId, trusted.grantId, grantId, epoch)
        return this.#wireCard({ address, shortcode, product, online, grantId, name: allowed.get(address) })
      })
      for (const address of existing.keys()) {
        this.#db.prepare('DELETE FROM directory_grants WHERE address=? AND peer_node_id=?').run(address, trusted.nodeId)
      }
      const digest = createHash('sha256').update(JSON.stringify(cards)).digest('hex')
      if (previous?.peer_grant_id === trusted.grantId && previous.digest === digest) return { version: previous.version, cards }
      const version = (previous?.version ?? 0) + 1
      this.#db.prepare(`INSERT OR REPLACE INTO directory_publications(peer_node_id,peer_grant_id,version,digest,updated_at)
        VALUES(?,?,?,?,?)`).run(trusted.nodeId, trusted.grantId, version, digest, new Date().toISOString())
      return { version, cards }
    })
  }

  apply(peer, payload, now = Date.now()) {
    const trusted = this.#trustedPeer(peer)
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
        Object.keys(payload).length !== 2 || !Object.hasOwn(payload, 'cards') || !Object.hasOwn(payload, 'version') ||
        !Number.isSafeInteger(payload.version) || payload.version < 1 || payload.version > 0x7fffffff ||
        !Array.isArray(payload.cards) || payload.cards.length > 2048) throw new RoutingError(400, 'invalid-directory')
    const cards = payload.cards.map(card => this.#wireCard(card))
    const addresses = new Set(), codes = new Set()
    for (const card of cards) {
      if (addresses.has(card.address)) throw new RoutingError(409, 'duplicate-directory-address')
      if (codes.has(card.shortcode)) throw new RoutingError(409, 'duplicate-directory-shortcode')
      addresses.add(card.address)
      codes.add(card.shortcode)
    }
    const encoded = JSON.stringify(cards)
    const previous = this.#db.prepare('SELECT peer_grant_id AS peerGrantId, version, cards_json AS cards FROM directory_snapshots WHERE peer_node_id=?')
      .get(trusted.nodeId)
    if (previous && previous.peerGrantId === trusted.grantId && payload.version <= previous.version) {
      if (payload.version === previous.version) {
        if (previous.cards !== encoded) throw new RoutingError(409, 'directory-version-conflict')
        this.#db.prepare('UPDATE directory_snapshots SET last_sync_at=? WHERE peer_node_id=?').run(now, trusted.nodeId)
      }
      return { applied: false, version: previous.version }
    }
    writeTransaction(this.#db, () => {
      this.#db.prepare(`INSERT INTO directory_snapshots(peer_node_id,peer_grant_id,version,last_sync_at,cards_json)
        VALUES(?,?,?,?,?) ON CONFLICT(peer_node_id) DO UPDATE SET peer_grant_id=excluded.peer_grant_id,
        version=excluded.version,last_sync_at=excluded.last_sync_at,cards_json=excluded.cards_json`)
        .run(trusted.nodeId, trusted.grantId, payload.version, now, encoded)
    })
    return { applied: true, version: payload.version }
  }

  forgetSnapshot(peer) {
    this.#db.prepare('DELETE FROM directory_snapshots WHERE peer_node_id=? AND peer_grant_id=?').run(peer.nodeId, peer.grantId)
  }

  cards(now = Date.now()) {
    const fresh = 15_000
    const stale = 24 * 60 * 60 * 1000
    const rows = this.#db.prepare(`SELECT s.peer_node_id AS homeNodeId, s.last_sync_at AS lastSyncAt,
      s.cards_json AS cards, p.alias
      FROM directory_snapshots s JOIN peers p ON p.node_id=s.peer_node_id
      AND p.grant_id=s.peer_grant_id ORDER BY p.alias`).all()
    const result = []
    for (const row of rows) {
      const age = now - row.lastSyncAt
      if (age < 0 || age >= stale) continue
      const reachable = age < fresh
      for (const card of JSON.parse(row.cards)) result.push({ ...this.#wireCard(card), homeNodeId: row.homeNodeId,
        node: row.alias, reachable, online: reachable && card.online,
        lastSyncAt: new Date(Number(row.lastSyncAt)).toISOString() })
    }
    return result
  }

  close() { this.#db.close() }
}

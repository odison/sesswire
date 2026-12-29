import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { validText } from './text.js'
import { isKnownProduct } from './products.js'
import { canonicalTarget, parseTarget, RoutingError } from './addressing.js'
import { buildRoster, matchCard } from './roster.js'
import { Directory } from './directory.js'
import { Nicknames } from './nicknames.js'
import { messagePage, messageParticipants, registerObservationSearch, sessionPage, validObservationFilters } from './observation.js'
import { normalizeNodeId, rememberRemoteEndpoint } from './identity.js'
import { initializeSchema, SCHEMA_VERSION, writeTransaction } from './schema.js'

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const shortcode = () => '@' + [...randomBytes(5)].slice(0, 5).map(byte => alphabet[byte & 31]).join('')

function readResolution(row, targets) {
  if (!row.resolution_mode) return null
  // Before v8 only scope, reply and the original spelling were recorded.
  const kind = row.resolution_kind ?? (row.resolution_scope ? 'name' : row.reply_to ? 'reply'
    : row.original_target.includes('@') ? 'shortcode' : 'public-name')
  return { kind, scope: row.resolution_scope, version: row.resolution_version, mode: row.resolution_mode, targets }
}

export class Store {
  #db
  #nodeId
  #now
  #leaseMs
  #directory
  #nicknames
  #readCards = () => ({})
  #peerGrant = () => null

  constructor(path, { nodeId, now = Date.now, leaseMs = 30_000, nicknameSuffix } = {}) {
    if (typeof now !== 'function' || !Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw new TypeError('Invalid binding lease')
    this.#now = now
    this.#leaseMs = leaseMs
    this.#db = new DatabaseSync(path)
    try {
      this.#db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 250;')
      this.#nodeId = initializeSchema(this.#db, nodeId)
      registerObservationSearch(this.#db)
      this.#directory = new Directory(this.#db, this.#now)
      this.#nicknames = new Nicknames(this.#db, this.#now, nicknameSuffix)
    } catch (error) {
      this.#db.close()
      throw error
    }
  }

  get nodeId() { return this.#nodeId }

  getEndpoint(key) {
    const row = this.#db.prepare('SELECT home_node_id,address,shortcode FROM endpoints WHERE endpoint_key=?').get(key)
    return row ? { homeNodeId: row.home_node_id, address: row.address, shortcode: row.shortcode } : null
  }

  getEndpointKeyByAddress(homeNodeId, address) {
    return this.getEndpointKey({ homeNodeId, address })
  }

  getEndpointKey({ homeNodeId, address }) {
    return this.#db.prepare('SELECT endpoint_key FROM endpoints WHERE home_node_id=? AND address=?')
      .get(normalizeNodeId(homeNodeId), address)?.endpoint_key ?? null
  }

  rememberRemoteEndpoint(endpoint) {
    return this.#transaction(() => rememberRemoteEndpoint(this.#db, this.#nodeId, endpoint))
  }

  getMessageOrigin(localMessageId) {
    const row = this.#db.prepare('SELECT origin_node_id,origin_message_id FROM message_origins WHERE local_message_id=?').get(localMessageId)
    return row ? { originNodeId: row.origin_node_id, originMessageId: row.origin_message_id } : null
  }

  getLocalMessageId({ originNodeId, originMessageId }) {
    return this.#db.prepare('SELECT local_message_id FROM message_origins WHERE origin_node_id=? AND origin_message_id=?')
      .get(normalizeNodeId(originNodeId), originMessageId)?.local_message_id ?? null
  }

  // Discover each lane once without materializing all queued message bodies.
  pendingRemoteRecipients() {
    return this.#db.prepare(`SELECT e.endpoint_key AS address,e.home_node_id AS nodeId
      FROM endpoints e WHERE e.home_node_id<>? AND EXISTS (
        SELECT 1 FROM deliveries d WHERE d.recipient_address=e.endpoint_key AND d.state='pending'
      )`).all(this.#nodeId)
  }

  nextRemoteDelivery(address) {
    // The (state,recipient_address) index orders ties by insertion rowid. The
    // sender's transaction inserts one delivery per recipient before commit.
    return this.#db.prepare(`SELECT d.message_id AS id,d.recipient_address,d.remote_grant_id,d.peer_grant_id,
        m.sender_address,m.body,m.reply_to,m.original_target
      FROM deliveries d JOIN messages m ON m.id=d.message_id
      WHERE d.state='pending' AND d.recipient_address=? ORDER BY d.rowid LIMIT 1`).get(address)
  }

  remoteEnvelope(row) {
    const sender = this.getEndpoint(row.sender_address)
    const recipient = this.getEndpoint(row.recipient_address)
    if (!sender || !recipient || sender.homeNodeId !== this.#nodeId || recipient.homeNodeId === this.#nodeId) return null
    return { type: 'message', originNodeId: this.#nodeId, originMessageId: row.id,
      sender: { nodeId: sender.homeNodeId, address: sender.address, shortcode: sender.shortcode },
      recipient: { nodeId: recipient.homeNodeId, address: recipient.address, shortcode: recipient.shortcode,
        grantId: row.remote_grant_id }, body: row.body,
      replyTo: row.reply_to ? this.getMessageOrigin(row.reply_to) : null, originalTarget: row.original_target }
  }

  markRemoteUnconfirmed({ messageId, recipientAddress }, detail = 'remote-grant-expired') {
    // A prior transmission might have committed before its ACK was lost.
    return this.#db.prepare(`UPDATE deliveries SET state='unknown',detail=?
      WHERE message_id=? AND recipient_address=? AND state='pending'`).run(detail, messageId, recipientAddress).changes === 1
  }

  markRemoteAccepted({ messageId, recipientAddress, detail = 'remote-node-accepted' }) {
    return this.#transaction(() => {
      const result = this.#db.prepare(`UPDATE deliveries SET state='accepted',detail=?
        WHERE message_id=? AND recipient_address=? AND state='pending'`).run(detail, messageId, recipientAddress)
      return result.changes === 1
    })
  }

  membershipEpoch(address) {
    return this.#db.prepare('SELECT epoch FROM membership_epochs WHERE address=?').get(address)?.epoch ?? 0
  }

  authorizesRemoteReply(replyTo, recipientAddress, sender, peerGrantId) {
    if (replyTo.originNodeId !== this.#nodeId) return false
    return !!this.#db.prepare(`SELECT 1 FROM messages m JOIN deliveries d ON d.message_id=m.id
      JOIN endpoints e ON e.endpoint_key=d.recipient_address
      WHERE m.id=? AND m.sender_address=? AND d.peer_grant_id=? AND e.home_node_id=? AND e.address=? AND d.sender_epoch=?`)
      .get(replyTo.originMessageId, recipientAddress, peerGrantId, sender.nodeId, sender.address, this.membershipEpoch(recipientAddress))
  }

  receiveRemoteMessage({ originNodeId, originMessageId, sender, recipient, body, replyTo = null, originalTarget = '' }) {
    if (!validText(body) || !sender || !recipient) throw new TypeError('Invalid remote message')
    return this.#transaction(() => {
      const existing = this.#db.prepare('SELECT local_message_id FROM message_origins WHERE origin_node_id=? AND origin_message_id=?')
        .get(originNodeId, originMessageId)
      if (existing) {
        const prior = this.#db.prepare(`SELECT m.body,m.reply_to,m.original_target,e.address,d.recipient_address
          FROM messages m JOIN endpoints e ON e.endpoint_key=m.sender_address
          JOIN deliveries d ON d.message_id=m.id WHERE m.id=?`).get(existing.local_message_id)
        if (!prior || prior.body !== body || prior.address !== sender.address || prior.recipient_address !== recipient ||
            prior.original_target !== (originalTarget || recipient) || prior.reply_to !== (replyTo ? this.getLocalMessageId(replyTo) : null)) {
          throw new RoutingError(409, 'remote-message-conflict')
        }
        return { duplicate: true, localMessageId: existing.local_message_id }
      }
      const recipientSession = this.#db.prepare('SELECT address,joined FROM sessions WHERE address=?').get(recipient)
      if (!recipientSession?.joined) throw new RoutingError(409, 'recipient-left')
      const senderKey = rememberRemoteEndpoint(this.#db, this.#nodeId, sender)
      let replyToLocal = null
      if (replyTo) replyToLocal = this.getLocalMessageId(replyTo)
      const messageId = randomUUID()
      const now = new Date(this.#now()).toISOString()
      const fingerprint = createHash('sha256').update(JSON.stringify(['remote', originNodeId, originMessageId, body])).digest('hex')
      this.#db.prepare(`INSERT INTO messages(id,sender_address,original_target,body,reply_to,fingerprint,created_at,resolution_mode)
        VALUES(?,?,?,?,?,?,?,'unicast')`).run(messageId, senderKey, originalTarget || recipient, body, replyToLocal, fingerprint, now)
      this.#db.prepare('INSERT INTO message_origins(local_message_id,origin_node_id,origin_message_id) VALUES(?,?,?)')
        .run(messageId, originNodeId, originMessageId)
      this.#db.prepare(`INSERT INTO deliveries(message_id,recipient_address,state,detail,participant)
        VALUES(?,?, 'pending', NULL, 1)`).run(messageId, recipient)
      return { duplicate: false, localMessageId: messageId }
    })
  }

  close() { this.#db.close() }

  health() { return this.#db.prepare('SELECT version FROM schema_meta').get()?.version === SCHEMA_VERSION }

  #transaction(fn) { return writeTransaction(this.#db, fn) }

  observeSession({ product, namespace, nativeId, runtimeId, displayName = null, projectPath = null, joinedOnly = false }) {
    if (!isKnownProduct(product) || ![namespace, nativeId, runtimeId].every(value => validText(value) && value.length)) throw new TypeError('Invalid session identity')
    const timestamp = this.#now()
    const now = new Date(timestamp).toISOString()
    return this.#transaction(() => {
      this.#expireBindings(timestamp)
      let session = this.#db.prepare('SELECT * FROM sessions WHERE product=? AND namespace=? AND native_id=?').get(product, namespace, nativeId)
      // Check membership in the same transaction that acquires the binding.
      if (joinedOnly && !session?.joined) return null
      if (!session) {
        const reserved = new Set(this.#readCards().remote?.map(card => card.shortcode))
        let code
        for (let i = 0; i < 20; i++) {
          const candidate = shortcode()
          if (!reserved.has(candidate) && !this.#db.prepare('SELECT 1 FROM sessions WHERE shortcode=? COLLATE NOCASE').get(candidate)) { code = candidate; break }
        }
        if (!code) throw new Error('Unable to allocate unique shortcode')
        session = { address: randomUUID(), product, namespace, native_id: nativeId, shortcode: code, generation: 0 }
        const bindingId = randomUUID()
        this.#db.prepare(`INSERT INTO sessions(address,product,namespace,native_id,shortcode,display_name,project_path,runtime_id,binding_id,generation,online,seen_at)
          VALUES(?,?,?,?,?,?,?,?,?,1,1,?)`).run(session.address, product, namespace, nativeId, code, displayName, projectPath, runtimeId, bindingId, now)
        session = this.#db.prepare('SELECT * FROM sessions WHERE address=?').get(session.address)
        return this.#publicSession(session)
      }
      if (session.online && session.runtime_id !== runtimeId) throw new Error('Session already has an active runtime binding')
      const newRuntime = session.runtime_id !== runtimeId
      if (newRuntime) this.#cancelPrepared(session.address)
      const bindingId = newRuntime ? randomUUID() : session.binding_id
      const generation = newRuntime ? session.generation + 1 : session.generation
      this.#db.prepare(`UPDATE sessions SET display_name=COALESCE(?,display_name), project_path=COALESCE(?,project_path),
        runtime_id=?, binding_id=?, generation=?, online=1, seen_at=? WHERE address=?`)
        .run(displayName, projectPath, runtimeId, bindingId, generation, now, session.address)
      return this.#publicSession(this.#db.prepare('SELECT * FROM sessions WHERE address=?').get(session.address))
    })
  }

  #publicSession(row) {
    return {
      address: row.address, product: row.product, namespace: row.namespace, nativeId: row.native_id,
      nickname: this.#nicknames.get(row.address)?.display_name ?? null,
      runtimeId: row.runtime_id, shortcode: row.shortcode, displayName: row.display_name, projectPath: row.project_path,
      joined: Boolean(row.joined), left: row.left_at != null, online: Boolean(row.online), bindingId: row.binding_id, generation: row.generation
    }
  }

  getSessionByAddress(address) {
    this.#expireBindings()
    const row = this.#db.prepare('SELECT * FROM sessions WHERE address=?').get(address)
    return row ? this.#publicSession(row) : null
  }

  getSessionByNative(product, namespace, nativeId) {
    this.#expireBindings()
    const row = this.#db.prepare('SELECT * FROM sessions WHERE product=? AND namespace=? AND native_id=?').get(product, namespace, nativeId)
    return row ? this.#publicSession(row) : null
  }

  getSessionByShortcode(code) {
    this.#expireBindings()
    const row = this.#db.prepare('SELECT * FROM sessions WHERE shortcode=? COLLATE NOCASE').get(code)
    return row ? this.#publicSession(row) : null
  }

  listSessions(shortcode = null) {
    this.#expireBindings()
    const query = `SELECT s.address,s.product,s.shortcode,s.display_name,s.project_path,s.online,n.display_name AS nickname
      FROM sessions s LEFT JOIN nicknames n USING(address) WHERE s.joined=1`
    const rows = shortcode === null
      ? this.#db.prepare(query + ' ORDER BY s.shortcode COLLATE NOCASE').all()
      : this.#db.prepare(query + ' AND s.shortcode=? COLLATE NOCASE').all(shortcode)
    return rows.map(row => ({ address: row.address, product: row.product, shortcode: row.shortcode,
      nickname: row.nickname, displayName: row.display_name, projectPath: row.project_path, online: Boolean(row.online) }))
  }

  // The local management page needs nicknames, but polling it must not expire bindings.
  networkStatusSessions() {
    const cutoff = new Date(this.#now() - this.#leaseMs).toISOString()
    return this.#db.prepare(`SELECT s.address,s.product,s.shortcode,n.display_name AS nickname,
      s.online AND s.seen_at > ? AS online FROM sessions s LEFT JOIN nicknames n USING(address)
      WHERE s.joined=1 ORDER BY s.shortcode`).all(cutoff).map(row => ({ ...row, online: Boolean(row.online) }))
  }

  // No native identifiers, display labels, paths or runtime bindings on the wire.
  publicationSessions() {
    const cutoff = new Date(this.#now() - this.#leaseMs).toISOString()
    return this.#db.prepare(`SELECT s.address,s.product,s.shortcode,COALESCE(e.epoch,0) AS epoch,
      s.online AND s.seen_at > ? AS online FROM sessions s LEFT JOIN membership_epochs e ON e.address=s.address
      WHERE s.joined=1 ORDER BY s.shortcode`).all(cutoff).map(row => ({ ...row, online: Boolean(row.online) }))
  }

  setCardReader(read, peerGrant = () => null) {
    this.#readCards = read
    this.#peerGrant = peerGrant
  }

  visibleSessions(callerAddress, shortcode = null) {
    const cards = this.#readCards()
    if (!cards.remote?.length && !cards.sharing?.length) return this.listSessions(shortcode)
    const reserved = this.#directory.reservedNames(callerAddress)
    return buildRoster(this.listSessions(), cards).filter(item => !shortcode || item.shortcode === shortcode.toUpperCase())
      .map(item => ({ ...item, homeNodeId: item.homeNodeId ?? this.#nodeId, nameReserved: reserved.has(item.name) }))
  }

  setJoined(address, joined, { automatic = false, caller } = {}) {
    return this.#transaction(() => {
      const current = caller ? this.#currentSession(caller) : this.getSessionByAddress(address)
      if (!current || current.address !== address) throw new Error('Session not found')
      if (joined && automatic && (current.left || current.joined)) return current
      // A rapid leave/rejoin between two directory polls must fence old grants.
      if (!joined) this.#db.prepare(`INSERT INTO membership_epochs(address,epoch)
        SELECT address,1 FROM sessions WHERE address=? AND joined=1
        ON CONFLICT(address) DO UPDATE SET epoch=epoch+1`).run(address)
      this.#db.prepare('UPDATE sessions SET joined=?,left_at=? WHERE address=?')
        .run(joined ? 1 : 0, joined ? null : new Date(this.#now()).toISOString(), address)
      if (!joined) {
        const prepared = this.#db.prepare(`SELECT h.attempt_id,a.message_id FROM handoffs h JOIN attempts a ON a.id=h.attempt_id
          WHERE h.recipient_address=? AND h.phase='prepared'`).all(address)
        for (const item of prepared) {
          this.#db.prepare("UPDATE handoffs SET phase='cancelled' WHERE attempt_id=? AND phase='prepared'").run(item.attempt_id)
          this.#db.prepare("UPDATE attempts SET state='failed',evidence='recipient-left',finished_at=? WHERE id=? AND finished_at IS NULL")
            .run(new Date(this.#now()).toISOString(), item.attempt_id)
          this.#db.prepare("UPDATE deliveries SET state='failed',detail='recipient-left',participant=0 WHERE message_id=? AND recipient_address=? AND last_attempt_id=?")
            .run(item.message_id, address, item.attempt_id)
        }
        this.#db.prepare("UPDATE deliveries SET state='failed',detail='recipient-left',participant=0 WHERE recipient_address=? AND state='pending'").run(address)
      }
      return this.getSessionByAddress(address)
    })
  }

  setScope(input) { return this.#transaction(() => this.#directory.setScope(input)) }
  showScope(input) { return this.#directory.showScope(input) }
  setName(input) { return this.#transaction(() => this.#directory.setName(input)) }
  deleteName(input) { return this.#transaction(() => this.#directory.deleteName(input)) }

  #currentSession(caller) {
    const current = this.getSessionByAddress(caller.address)
    if (!current?.online || current.runtimeId !== caller.runtimeId || current.bindingId !== caller.bindingId ||
        current.generation !== caller.generation) throw new RoutingError(409, 'stale-runtime-binding')
    return current
  }

  renameSession(caller, nickname) {
    return this.#transaction(() => this.#nicknames.rename(this.#currentSession(caller), nickname, this.#readCards()))
  }

  adminRenameSession(address, nickname) {
    return this.#transaction(() => {
      const session = this.getSessionByAddress(address)
      if (!session) throw new RoutingError(404, 'session-not-found')
      return this.#nicknames.rename(session, nickname, this.#readCards(), 'local-admin')
    })
  }

  transferNickname(caller, recipient) {
    return this.#transaction(() => this.#nicknames.give(this.#currentSession(caller), recipient))
  }

  adminTransferNickname(input) {
    return this.#transaction(() => this.#nicknames.adminTransfer(input))
  }

  acceptMessage({ requestId, senderAddress, target = null, body, replyTo = null, operation = replyTo === null ? 'send' : 'reply' }) {
    if (typeof requestId !== 'string' || requestId.length < 1 || requestId.length > 128 || !validText(body)) throw new TypeError('Invalid message request')
    if (!['send', 'reply'].includes(operation) || (operation === 'send' && replyTo !== null) || (operation === 'reply' && (typeof replyTo !== 'string' || !replyTo.length))) throw new TypeError('Invalid message operation')
    const parsed = operation === 'send' ? parseTarget(target) : null
    const canonical = operation === 'send' ? canonicalTarget(parsed) : 'reply:' + replyTo
    const digest = createHash('sha256').update(JSON.stringify([operation, canonical, body, replyTo])).digest('hex')
    const result = this.#transaction(() => {
      const nowMs = this.#now()
      const now = new Date(nowMs).toISOString()
      const expiresBefore = new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString()
      this.#db.prepare('DELETE FROM idempotency WHERE created_at<=?').run(expiresBefore)
      const existing = this.#db.prepare('SELECT digest,result_json FROM idempotency WHERE sender_address=? AND request_id=?').get(senderAddress, requestId)
      if (existing) {
        if (existing.digest !== digest) return { error: { status: 409, code: 'request-id-conflict' } }
        return JSON.parse(existing.result_json)
      }
      const remember = value => {
        this.#db.prepare('INSERT INTO idempotency(sender_address,request_id,digest,created_at,result_json) VALUES(?,?,?,?,?)')
          .run(senderAddress, requestId, digest, now, JSON.stringify(value))
        return value
      }
      try {
        const sender = this.#db.prepare('SELECT joined FROM sessions WHERE address=?').get(senderAddress)
        // Only a real local sender can own an idempotency record.
        if (!sender) return { error: { status: 409, code: 'session-not-joined' } }
        if (!sender.joined) throw new RoutingError(409, 'session-not-joined')
        let targets, resolution
        if (operation === 'reply') {
          const original = this.#db.prepare('SELECT sender_address FROM messages WHERE id=?').get(replyTo)
          if (!original) throw new RoutingError(404, 'message-not-found')
          const wasRecipient = this.#db.prepare('SELECT participant FROM deliveries WHERE message_id=? AND recipient_address=?').get(replyTo, senderAddress)
          if (!wasRecipient?.participant) throw new RoutingError(403, 'reply-not-authorized')
          const recipient = this.#db.prepare('SELECT shortcode,joined FROM sessions WHERE address=?').get(original.sender_address)
          if (recipient?.joined) {
            targets = [{ address: original.sender_address, joined: true }]
            resolution = { kind: 'reply', target: recipient.shortcode, mode: 'unicast', targets: [original.sender_address] }
          } else {
            const endpoint = this.getEndpoint(original.sender_address)
            if (!endpoint || endpoint.homeNodeId === this.#nodeId) throw new RoutingError(409, 'recipient-left')
            targets = [{ address: original.sender_address, joined: true, remote: true, homeNodeId: endpoint.homeNodeId }]
            resolution = { kind: 'reply', target: endpoint.shortcode, mode: 'unicast', targets: [endpoint.address] }
          }
        } else {
          const resolved = this.#resolveTarget(senderAddress, parsed, canonical)
          targets = resolved.targets
          resolution = resolved.resolution
        }
        for (const recipient of targets) {
          if (!recipient.remote) continue
          recipient.peerGrantId = this.#peerGrant(recipient.homeNodeId)
          if (!recipient.peerGrantId) throw new RoutingError(409, 'peer-not-trusted')
        }
        let id = requestId
        if (this.#db.prepare('SELECT 1 FROM messages WHERE id=?').get(id)) id = randomUUID()
        const resolutionScope = resolution.scope ?? null
        const resolutionVersion = resolution.version ?? null
        const resolutionMode = resolution.mode
        this.#db.prepare(`INSERT INTO messages(id,sender_address,original_target,body,reply_to,fingerprint,created_at,resolution_scope,resolution_version,resolution_mode,resolution_kind)
          VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(id, senderAddress, operation === 'reply' ? resolution.target : target, body, replyTo, digest, now, resolutionScope, resolutionVersion, resolutionMode, resolution.kind)
        const insertDelivery = this.#db.prepare(`INSERT INTO deliveries(message_id,recipient_address,state,detail,participant,remote_grant_id,peer_grant_id,sender_epoch)
          VALUES(?,?,?,?,?,?,?,?)`)
        for (const recipient of targets) {
          insertDelivery.run(id, recipient.address, recipient.joined ? 'pending' : 'failed', recipient.joined ? null : 'recipient-left',
            recipient.joined ? 1 : 0, recipient.grantId ?? null, recipient.peerGrantId ?? null,
            recipient.remote ? this.membershipEpoch(senderAddress) : null)
        }
        const deliveries = targets.map(recipient => ({ recipientAddress: recipient.address, state: recipient.joined ? 'pending' : 'failed', attemptCount: 0, attemptId: null, detail: recipient.joined ? null : 'recipient-left' }))
        const queuedCount = deliveries.filter(item => item.state === 'pending').length
        const receipt = { accepted: true, id, messageId: id, target: operation === 'reply' ? resolution.target : target, body, recipientCount: deliveries.length, queuedCount, failedCount: deliveries.length - queuedCount, deliveries, resolution }
        if (deliveries.length === 1) receipt.delivery = deliveries[0]
        if (operation === 'reply') receipt.replyTo = replyTo
        return remember(receipt)
      } catch (error) {
        if (!(error instanceof RoutingError) || error.status < 403) throw error
        return remember({ error: { status: error.status, code: error.code } })
      }
    })
    if (result?.error) throw new RoutingError(result.error.status, result.error.code)
    return result
  }

  #resolveTarget(senderAddress, parsed, target) {
    const cards = parsed.scope ? null : this.#readCards()
    if (parsed.kind === 'name') {
      const reserved = parsed.scope || this.#directory.reservedNames(senderAddress).has(parsed.name)
      if (!parsed.scope) {
        const address = this.#nicknames.resolve(parsed.name, reserved, cards)
        if (address) return { targets: [{ address, joined: true }],
          resolution: { kind: 'nickname', target, mode: 'unicast', targets: [address] } }
      }
      if (reserved) {
        const { scope, name, mode, version, targets } = this.#directory.resolve(senderAddress, parsed)
        if (mode === 'unicast' && !targets[0].joined) throw new RoutingError(409, 'recipient-left')
        if (mode === 'group' && !targets.some(item => item.joined)) throw new RoutingError(409, 'empty-group')
        return { targets, resolution: { kind: 'name', target, scope, name, mode, version, targets: targets.map(item => item.address) } }
      }
    }
    const recipient = matchCard(buildRoster(this.listSessions(parsed.code), cards), parsed)
    if (!recipient) {
      if ((parsed.kind === 'shortcode' || parsed.node === '.') && this.getSessionByShortcode(parsed.code)) {
        throw new RoutingError(409, 'recipient-left')
      }
      throw new RoutingError(404, 'target-not-found')
    }
    const destination = { address: recipient.address, joined: true }
    if (recipient.remote) {
      destination.address = rememberRemoteEndpoint(this.#db, this.#nodeId, recipient)
      destination.remote = true
      destination.homeNodeId = recipient.homeNodeId
      destination.grantId = cards.remote.find(card => card.homeNodeId === recipient.homeNodeId && card.address === recipient.address).grantId
    }
    const kind = parsed.kind === 'name' ? 'public-name' : 'shortcode'
    return { targets: [destination], resolution: { kind, target, mode: 'unicast', targets: [recipient.address] } }
  }

  // The caller revokes membership or replaces the binding in this transaction.
  // Only prepared work is guaranteed not to have reached a native entry point.
  #cancelPrepared(address) {
    const rows = this.#db.prepare(`SELECT h.attempt_id,a.message_id FROM handoffs h JOIN attempts a ON a.id=h.attempt_id
      WHERE h.recipient_address=? AND h.phase='prepared'`).all(address)
    for (const row of rows) {
      this.#db.prepare("UPDATE handoffs SET phase='cancelled' WHERE attempt_id=?").run(row.attempt_id)
      this.#db.prepare("UPDATE attempts SET state='failed',evidence='handoff-abandoned-before-start',finished_at=? WHERE id=?").run(new Date(this.#now()).toISOString(), row.attempt_id)
      this.#db.prepare("UPDATE deliveries SET state='pending',detail='handoff-recovered-before-start' WHERE message_id=? AND recipient_address=? AND last_attempt_id=?").run(row.message_id, address, row.attempt_id)
    }
  }

  observe({ sessionLimit, messageLimit, messageId = null, beforeMessageId = null, filters }) {
    const validMessageId = value => value === null || (typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value))
    if (!Number.isInteger(sessionLimit) || sessionLimit < 1 || sessionLimit > 500 ||
        !Number.isInteger(messageLimit) || messageLimit < 1 || messageLimit > 100 ||
        (filters !== undefined && !validObservationFilters(filters)) ||
        !validMessageId(messageId) || !validMessageId(beforeMessageId)) throw new TypeError('Invalid observation options')
    const timestamp = this.#now()
    const capturedAt = new Date(timestamp).toISOString()
    const cutoff = new Date(timestamp - this.#leaseMs).toISOString()
    // A deferred read transaction provides one snapshot without expiring or claiming bindings.
    this.#db.exec('BEGIN')
    try {
      const totals = this.#db.prepare(`SELECT COUNT(*) AS sessions, COALESCE(SUM(joined),0) AS joined,
        COALESCE(SUM(CASE WHEN online=1 AND seen_at>? THEN 1 ELSE 0 END),0) AS online FROM sessions`).get(cutoff)
      const states = { pending: 0, accepted: 0, failed: 0, unknown: 0 }
      for (const row of this.#db.prepare('SELECT state,COUNT(*) AS total FROM deliveries GROUP BY state').all()) states[row.state] = row.total
      const { rows: roster, matched: matchedSessions } = sessionPage(this.#db, filters, cutoff, sessionLimit, totals.sessions)
      // Compute conflicts against all joined sessions, independent of the local page limit.
      const cards = this.#readCards()
      const remoteSessions = cards.remote?.length ? buildRoster(this.networkStatusSessions(), cards).filter(item => item.remote) : []
      const cursor = beforeMessageId === null ? null : this.#db.prepare('SELECT created_at,rowid FROM messages WHERE id=?').get(beforeMessageId)
      if (beforeMessageId !== null && !cursor) throw new TypeError('Invalid observation message cursor')
      const messageCount = this.#db.prepare('SELECT COUNT(*) AS count FROM messages').get().count
      const { rows, matched: matchedMessages } = messagePage(this.#db, filters, remoteSessions, cursor, messageLimit, messageCount)
      const messageView = row => ({
        id: row.id, senderAddress: row.sender_address, senderShortcode: row.sender_shortcode, target: row.original_target,
        body: row.body, replyTo: row.reply_to, createdAt: row.created_at,
        resolution: readResolution(row, this.#db.prepare('SELECT recipient_address FROM deliveries WHERE message_id=? ORDER BY recipient_address').all(row.id).map(item => item.recipient_address)),
        deliveries: this.#db.prepare(`SELECT d.*,s.shortcode AS recipient_shortcode FROM deliveries d JOIN endpoints s ON s.endpoint_key=d.recipient_address
          WHERE d.message_id=? ORDER BY d.recipient_address`).all(row.id).map(delivery => ({
            recipientAddress: delivery.recipient_address, recipientShortcode: delivery.recipient_shortcode, state: delivery.state,
            attemptCount: delivery.attempt_count, detail: delivery.detail
          }))
      })
      let selectedMessage = null
      if (messageId !== null) {
        const selected = this.#db.prepare('SELECT m.*,s.shortcode AS sender_shortcode FROM messages m JOIN endpoints s ON s.endpoint_key=m.sender_address WHERE m.id=?').get(messageId)
        if (selected) {
          const attempts = this.#db.prepare(`SELECT id,recipient_address,state,evidence,started_at,finished_at FROM attempts
            WHERE message_id=? ORDER BY started_at DESC,rowid DESC LIMIT 101`).all(messageId)
          selectedMessage = { ...messageView(selected), attemptsTruncated: attempts.length > 100, attempts: attempts.slice(0, 100).map(attempt => ({
            id: attempt.id, recipientAddress: attempt.recipient_address, state: attempt.state, evidence: attempt.evidence,
            startedAt: attempt.started_at, finishedAt: attempt.finished_at
          })) }
        }
      }
      const result = { capturedAt, remoteSessions, counts: { ...totals, messages: messageCount, deliveries: states },
        sessions: roster.slice(0, sessionLimit).map(row => ({ address: row.address, product: row.product, shortcode: row.shortcode,
          nickname: row.nickname, displayName: row.display_name, projectPath: row.project_path, joined: Boolean(row.joined), online: Boolean(row.online) && row.seen_at > cutoff, lastSeenAt: row.seen_at })),
        messages: rows.slice(0, messageLimit).map(messageView), hasMore: { sessions: roster.length > sessionLimit, messages: rows.length > messageLimit }, selectedMessage }
      if (filters) {
        result.matched = { sessions: matchedSessions, messages: matchedMessages }
        result.participants = messageParticipants(this.#db, result, filters.participant)
      }
      this.#db.exec('COMMIT')
      return result
    } catch (error) { this.#db.exec('ROLLBACK'); throw error }
  }

  setOffline(address, bindingId, generation) {
    return Number(this.#db.prepare('UPDATE sessions SET online=0,runtime_id=NULL,binding_id=NULL WHERE address=? AND binding_id=? AND generation=?')
      .run(address, bindingId, generation).changes) === 1
  }

  #expireBindings(now = this.#now()) {
    const cutoff = new Date(now - this.#leaseMs).toISOString()
    return Number(this.#db.prepare(`UPDATE sessions SET online=0,runtime_id=NULL,binding_id=NULL
      WHERE online=1 AND seen_at <= ?`).run(cutoff).changes)
  }

  heartbeatSession({ product, namespace, nativeId, runtimeId, bindingId, generation }) {
    const timestamp = this.#now()
    return this.#transaction(() => {
      this.#expireBindings(timestamp)
      const result = this.#db.prepare(`UPDATE sessions SET seen_at=? WHERE product=? AND namespace=? AND native_id=?
        AND runtime_id=? AND binding_id=? AND generation=? AND online=1`)
        .run(new Date(timestamp).toISOString(), product, namespace, nativeId, runtimeId, bindingId, generation)
      if (!Number(result.changes)) return null
      return this.#publicSession(this.#db.prepare('SELECT * FROM sessions WHERE product=? AND namespace=? AND native_id=?').get(product, namespace, nativeId))
    })
  }

  createMessage({ id, senderAddress, target, body, replyTo = null, recipientAddress }) {
    if (!validText(body)) throw new TypeError('Invalid message body')
    const fingerprint = JSON.stringify([senderAddress, target, body, replyTo, recipientAddress])
    return this.#transaction(() => {
      const existing = this.#db.prepare('SELECT * FROM messages WHERE id=?').get(id)
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new Error('Message ID conflicts with an earlier request')
        return this.#messageWithDelivery(id, recipientAddress)
      }
      // This low-level API predates peer routing; neither end can authorize a remote handoff.
      const remote = this.#db.prepare('SELECT 1 FROM endpoints WHERE endpoint_key IN (?,?) AND home_node_id<>?')
        .get(senderAddress, recipientAddress, this.#nodeId)
      if (remote) throw new Error('Local message requires local endpoints')
      this.#db.prepare('INSERT INTO messages(id,sender_address,original_target,body,reply_to,fingerprint,created_at) VALUES(?,?,?,?,?,?,?)')
        .run(id, senderAddress, target, body, replyTo, fingerprint, new Date().toISOString())
      this.#db.prepare("INSERT INTO deliveries(message_id,recipient_address,state) VALUES(?,?,'pending')").run(id, recipientAddress)
      return this.#messageWithDelivery(id, recipientAddress)
    })
  }

  getExistingMessage({ id, senderAddress, target, body, replyTo = null, recipientAddress }) {
    const existing = this.#db.prepare('SELECT fingerprint FROM messages WHERE id=?').get(id)
    if (!existing) return null
    const fingerprint = JSON.stringify([senderAddress, target, body, replyTo, recipientAddress])
    if (existing.fingerprint !== fingerprint) throw new Error('Message ID conflicts with an earlier request')
    return this.#messageWithDelivery(id, recipientAddress)
  }

  #messageWithDelivery(id, recipientAddress) {
    const message = this.#db.prepare('SELECT id,sender_address,original_target,body,reply_to,created_at FROM messages WHERE id=?').get(id)
    const delivery = this.#db.prepare('SELECT recipient_address,state,attempt_count,last_attempt_id,detail FROM deliveries WHERE message_id=? AND recipient_address=?').get(id, recipientAddress)
    if (!delivery) throw new Error('Idempotent request recipient mismatch')
    return { id: message.id, senderAddress: message.sender_address, target: message.original_target, body: message.body, replyTo: message.reply_to, createdAt: message.created_at,
      delivery: { recipientAddress: delivery.recipient_address, state: delivery.state, attemptCount: delivery.attempt_count, attemptId: delivery.last_attempt_id, detail: delivery.detail } }
  }

  beginAttempt(messageId, recipientAddress, bindingId, generation) {
    return this.#transaction(() => {
      this.#expireBindings()
      const delivery = this.#db.prepare('SELECT * FROM deliveries WHERE message_id=? AND recipient_address=?').get(messageId, recipientAddress)
      if (!delivery || delivery.state !== 'pending') return null
      const session = this.#db.prepare('SELECT binding_id,generation,joined,online FROM sessions WHERE address=?').get(recipientAddress)
      if (!session || !session.joined || !session.online || session.binding_id !== bindingId || session.generation !== generation) return null
      const id = randomUUID()
      const now = new Date().toISOString()
      this.#db.prepare(`INSERT INTO attempts(id,message_id,recipient_address,binding_id,generation,state,evidence,started_at)
        VALUES(?,?,?,?,?,'unknown','dispatch-started',?)`).run(id, messageId, recipientAddress, bindingId, generation, now)
      this.#db.prepare("UPDATE deliveries SET state='unknown',attempt_count=attempt_count+1,last_attempt_id=?,detail='dispatch-started' WHERE message_id=? AND recipient_address=?")
        .run(id, messageId, recipientAddress)
      return { id, messageId, recipientAddress, bindingId, generation }
    })
  }

  claimDelivery({ recipientAddress, runtimeId, bindingId, generation, requestId }) {
    return this.#transaction(() => {
      this.#expireBindings()
      const session = this.#db.prepare('SELECT * FROM sessions WHERE address=?').get(recipientAddress)
      if (!session || !session.online || !session.joined || session.runtime_id !== runtimeId || session.binding_id !== bindingId || session.generation !== generation) throw new Error('Stale runtime binding')
      const existing = this.#db.prepare('SELECT * FROM handoffs WHERE recipient_address=? AND runtime_id=? AND request_id=?').get(recipientAddress, runtimeId, requestId)
      if (existing) {
        const attempt = this.#db.prepare('SELECT * FROM attempts WHERE id=?').get(existing.attempt_id)
        if (existing.phase === 'cancelled' || attempt.binding_id !== bindingId || attempt.generation !== generation) throw new Error('Claim no longer active')
        return this.#claimed(attempt)
      }
      const row = this.#db.prepare(`SELECT m.id FROM deliveries d JOIN messages m ON m.id=d.message_id
        WHERE d.recipient_address=? AND d.state='pending' ORDER BY m.rowid LIMIT 1`).get(recipientAddress)
      if (!row) return null
      const id = randomUUID()
      this.#db.prepare(`INSERT INTO attempts(id,message_id,recipient_address,binding_id,generation,state,evidence,started_at)
        VALUES(?,?,?,?,?,'unknown','handoff-prepared',?)`).run(id, row.id, recipientAddress, bindingId, generation, new Date(this.#now()).toISOString())
      this.#db.prepare("UPDATE deliveries SET state='unknown',attempt_count=attempt_count+1,last_attempt_id=?,detail='handoff-prepared' WHERE message_id=? AND recipient_address=?").run(id, row.id, recipientAddress)
      this.#db.prepare("INSERT INTO handoffs(recipient_address,runtime_id,request_id,attempt_id,phase) VALUES(?,?,?,?,'prepared')").run(recipientAddress, runtimeId, requestId, id)
      return this.#claimed(this.#db.prepare('SELECT * FROM attempts WHERE id=?').get(id))
    })
  }

  #claimed(attempt) {
    const row = this.#db.prepare('SELECT * FROM messages WHERE id=?').get(attempt.message_id)
    const sender = this.getEndpoint(row.sender_address)
    return { message: { id: row.id, senderShortcode: sender?.shortcode ?? null, senderAddress: sender?.address ?? row.sender_address, recipientAddress: attempt.recipient_address, body: row.body, replyTo: row.reply_to },
      attempt: { id: attempt.id, messageId: row.id, recipientAddress: attempt.recipient_address, bindingId: attempt.binding_id, generation: attempt.generation, requiresStart: true } }
  }

  startClaim({ attemptId, recipientAddress, runtimeId, bindingId, generation }) {
    return this.#transaction(() => {
      this.#expireBindings()
      const session = this.#db.prepare('SELECT * FROM sessions WHERE address=?').get(recipientAddress)
      if (!session?.online || !session.joined || session.runtime_id !== runtimeId || session.binding_id !== bindingId || session.generation !== generation) return false
      const handoff = this.#db.prepare(`SELECT h.*,a.binding_id,a.generation,a.state,a.finished_at FROM handoffs h JOIN attempts a ON a.id=h.attempt_id
        WHERE h.attempt_id=? AND h.recipient_address=? AND h.runtime_id=?`).get(attemptId, recipientAddress, runtimeId)
      if (!handoff || handoff.finished_at || handoff.phase === 'cancelled' || handoff.binding_id !== bindingId || handoff.generation !== generation || handoff.state !== 'unknown') return false
      if (handoff.phase === 'started') return true
      this.#db.prepare("UPDATE handoffs SET phase='started' WHERE attempt_id=?").run(attemptId)
      this.#db.prepare("UPDATE attempts SET evidence='native-dispatch-started' WHERE id=?").run(attemptId)
      this.#db.prepare("UPDATE deliveries SET detail='native-dispatch-started' WHERE recipient_address=? AND last_attempt_id=?").run(recipientAddress, attemptId)
      return true
    })
  }

  markDefinitelyNotStarted(attemptId, detail = 'dispatch-not-started') {
    return this.#transaction(() => {
      const attempt = this.#db.prepare('SELECT * FROM attempts WHERE id=?').get(attemptId)
      if (!attempt || attempt.evidence !== 'dispatch-started') return false
      const now = new Date().toISOString()
      this.#db.prepare("UPDATE attempts SET state='failed',evidence=?,finished_at=? WHERE id=?").run(detail, now, attemptId)
      this.#db.prepare("UPDATE deliveries SET state='pending',detail=? WHERE message_id=? AND recipient_address=? AND last_attempt_id=?")
        .run(detail, attempt.message_id, attempt.recipient_address, attemptId)
      return true
    })
  }

  recordAttemptResult({ attemptId, recipientAddress, runtimeId, bindingId, generation, outcome, evidence }) {
    if (!['accepted', 'failed', 'unknown'].includes(outcome)) throw new TypeError('Invalid delivery outcome')
    return this.#transaction(() => {
      const attempt = this.#db.prepare('SELECT * FROM attempts WHERE id=?').get(attemptId)
      if (!attempt || attempt.recipient_address !== recipientAddress || attempt.binding_id !== bindingId || attempt.generation !== generation) return false
      const handoff = this.#db.prepare('SELECT phase,runtime_id FROM handoffs WHERE attempt_id=?').get(attemptId)
      if (handoff && (handoff.phase !== 'started' || handoff.runtime_id !== runtimeId)) return false
      const delivery = this.#db.prepare('SELECT last_attempt_id FROM deliveries WHERE message_id=? AND recipient_address=?')
        .get(attempt.message_id, attempt.recipient_address)
      if (!delivery || delivery.last_attempt_id !== attemptId) return false
      const normalizedEvidence = String(evidence).slice(0, 160)
      // An unfinished unknown can still receive its first result, even from an
      // expired binding. A reported unknown is final, just like accepted/failed.
      if (attempt.finished_at) return attempt.state === outcome && attempt.evidence === normalizedEvidence
      if (attempt.state !== 'unknown') return false
      const now = new Date(this.#now()).toISOString()
      this.#db.prepare('UPDATE attempts SET state=?,evidence=?,finished_at=? WHERE id=?').run(outcome, normalizedEvidence, now, attemptId)
      this.#db.prepare('UPDATE deliveries SET state=?,detail=? WHERE message_id=? AND recipient_address=? AND last_attempt_id=?')
        .run(outcome, normalizedEvidence, attempt.message_id, attempt.recipient_address, attemptId)
      return true
    })
  }

  getDelivery(messageId, recipientAddress) { return this.#messageWithDelivery(messageId, recipientAddress) }

  getStatus(messageId, participantAddress) {
    const message = this.#db.prepare('SELECT * FROM messages WHERE id=?').get(messageId)
    if (!message) return null
    const recipients = this.#db.prepare('SELECT recipient_address,state,attempt_count,last_attempt_id,detail,participant FROM deliveries WHERE message_id=?').all(messageId)
    if (message.sender_address !== participantAddress && !recipients.some(row => row.recipient_address === participantAddress && row.participant)) throw new Error('Not a message participant')
    return { id: message.id, senderAddress: message.sender_address, target: message.original_target, replyTo: message.reply_to, createdAt: message.created_at,
      resolution: readResolution(message, recipients.map(row => row.recipient_address)),
      deliveries: recipients.map(row => ({ recipientAddress: row.recipient_address, state: row.state, attemptCount: row.attempt_count, attemptId: row.last_attempt_id, detail: row.detail })) }
  }

  getReplyContext(messageId) {
    const message = this.#db.prepare('SELECT id,sender_address FROM messages WHERE id=?').get(messageId)
    if (!message) return null
    const recipients = this.#db.prepare('SELECT recipient_address FROM deliveries WHERE message_id=? AND participant=1').all(messageId).map(row => row.recipient_address)
    return { id: message.id, senderAddress: message.sender_address, recipientAddresses: recipients }
  }

  pendingFor(recipientAddress) {
    return this.#db.prepare(`SELECT m.id,m.sender_address,m.body,m.reply_to,d.recipient_address
      FROM deliveries d JOIN messages m ON m.id=d.message_id
      JOIN sessions s ON s.address=d.recipient_address
      WHERE d.recipient_address=? AND d.state='pending' ORDER BY m.rowid`).all(recipientAddress)
  }
}

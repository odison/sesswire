import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { buildRoster } from '../core/roster.js'
import { normalizePart, parseTarget, RoutingError, SHORTCODE } from '../core/addressing.js'
import { UUID } from '../core/identity.js'
import { checkEndpoint, listen, validHost } from './channel.js'
import { DeliveryScheduler } from './delivery.js'
import { loadIdentity } from './identity.js'
import { PeerRegistry } from './registry.js'

const ttl = 120_000
const syncInterval = 5_000
const maxDirectoryBytes = 1024 * 1024
const iso = ms => new Date(ms).toISOString()
const id = value => typeof value === 'string' && UUID.test(value)
const fingerprint = value => typeof value === 'string' && /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(value)
const matches = (a, b) => a?.nodeId === b.nodeId && a.fingerprint === b.fingerprint
const exact = (value, ...keys) => Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
const interfaces = () => Object.entries(networkInterfaces()).flatMap(([name, addresses]) =>
  addresses.filter(item => validHost(item.address)).map(({ address: host }) => ({ name, host })))

export class NetworkService {
  #nodeId
  #root
  #registry
  #channel
  #error = null
  #inviteUntil = 0
  #pending = new Map()
  #lastSeen = new Map()
  #store
  #syncTimer
  #deliveries
  #syncing = new Map()
  #lastSync = new Map()
  #syncErrors = new Map()
  #retry
  #retryMs = 5_000
  #changing = false
  #closed = false
  #now

  constructor(root, nodeId, now = Date.now) {
    this.#root = root
    this.#nodeId = nodeId
    this.#now = now
  }

  attachStore(store) {
    if (!store || store.nodeId !== this.#nodeId || typeof store.publicationSessions !== 'function' ||
        typeof store.networkStatusSessions !== 'function') {
      throw new TypeError('A matching Sesswire store is required')
    }
    this.#store = store
    store.setCardReader(() => this.#cards(), nodeId => this.#registry && !this.#closed ? this.#peer(nodeId)?.grantId ?? null : null)
  }

  #cards() {
    if (!this.#registry || this.#closed) return {}
    try {
      const remote = this.#registry.cards(this.#now()).map(card => {
        const reachable = !!this.#channel && card.reachable && this.#lastSync.has(card.homeNodeId)
        return { ...card, reachable, online: reachable && card.online }
      })
      return { remote, sharing: this.#registry.sharing() }
    } catch {
      this.#error = 'network-store-unavailable'
      return {}
    }
  }

  #openRegistry() {
    try { this.#registry ??= new PeerRegistry(join(this.#root, 'network.sqlite'), this.#nodeId) }
    catch { throw new RoutingError(503, 'network-store-unavailable') }
  }

  async restore() {
    if (this.#closed || this.#channel || !existsSync(join(this.#root, 'network.sqlite'))) return
    if (this.#changing) return this.#retryBind()
    try {
      this.#openRegistry()
      const settings = this.#registry.settings()
      if (settings.enabled) await this.#enable(settings, true)
    } catch (error) {
      this.#error = error instanceof RoutingError ? error.code : 'network-store-unavailable'
      if (this.#error === 'network-bind-failed') this.#retryBind()
    }
  }

  // The configured NIC may not have an address yet at Windows sign-in.
  #retryBind() {
    if (this.#closed) return
    clearTimeout(this.#retry)
    this.#retry = setTimeout(() => this.restore(), this.#retryMs).unref()
    this.#retryMs = Math.min(60_000, this.#retryMs * 2)
  }

  #prune() {
    if (this.#inviteUntil <= this.#now()) this.#inviteUntil = 0
    for (const [key, item] of this.#pending) if (item.until <= this.#now()) this.#pending.delete(key)
  }

  status() {
    this.#prune()
    const settings = this.#registry?.settings() ?? { nodeId: this.#nodeId, enabled: false, host: null, port: 43130, fingerprint: null }
    const cards = this.#cards()
    const published = new Set(cards.sharing?.map(item => item.address))
    const local = (this.#store?.networkStatusSessions() ?? []).map(item =>
      ({ ...item, shared: published.has(item.address) }))
    const roster = buildRoster(local, cards)
    return { ...settings, interfaces: interfaces(), listening: !!this.#channel, error: this.#error,
      inviteUntil: this.#inviteUntil ? iso(this.#inviteUntil) : null,
      pending: Array.from(this.#pending.values(), ({ until, ...item }) => ({ ...item, expiresAt: iso(until), confirmed: !!item.alias })),
      localSessions: roster.filter(item => !item.remote),
      remoteSessions: roster.filter(item => item.remote),
      peers: (this.#registry?.peers() ?? []).map(({ grantId, ...peer }) => ({ ...peer, syncError: this.#syncErrors.get(peer.nodeId) ?? null, lastSyncAt: this.#lastSync.get(peer.nodeId) ?? null, lastSeenAt: this.#lastSeen.get(grantId) ?? null })) }
  }

  async #enable({ host, port }, restoring = false) {
    if (this.#channel || this.#changing) throw new RoutingError(409, 'network-busy')
    checkEndpoint({ host, port })
    this.#changing = true
    try {
      if (!interfaces().some(item => item.host === host)) throw new RoutingError(409, 'network-bind-failed')
      this.#openRegistry()
      const { fingerprint } = this.#registry.settings()
      let identity
      try { identity = await loadIdentity(join(this.#root, 'network.identity'), this.#nodeId, fingerprint) }
      catch { throw new RoutingError(503, 'network-identity-unavailable') }
      if (this.#closed) throw new RoutingError(503, 'router-stopping')
      let channel
      try {
        channel = await listen({ host, port, identity,
          allowDirectory: remote => this.#channel === channel && matches(this.#peer(remote.nodeId), remote),
          handle: (peer, ip, frame) => this.#receive(peer, ip, frame),
          onFailure: () => {
            if (this.#channel !== channel) return
            this.#error = 'network-bind-failed'
            void this.#stop().then(() => this.#retryBind())
          } })
      } catch { throw new RoutingError(409, 'network-bind-failed') }
      try {
        if (this.#closed) throw new RoutingError(503, 'router-stopping')
        if (!restoring) this.#registry.configure({ host, port, enabled: true, fingerprint: identity.fingerprint })
      } catch (error) { await channel.close(); throw error }
      clearTimeout(this.#retry)
      this.#retryMs = 5_000
      this.#channel = channel
      this.#error = null
      this.#scheduleSync()
    } finally { this.#changing = false }
  }

  async #stop() {
    clearTimeout(this.#retry)
    clearInterval(this.#syncTimer)
    this.#deliveries?.close()
    this.#deliveries = null
    this.#lastSync.clear()
    this.#syncing.clear()
    this.#syncErrors.clear()
    this.#inviteUntil = 0
    this.#pending.clear()
    this.#lastSeen.clear()
    const channel = this.#channel
    this.#channel = null
    await channel?.close()
  }

  async close() {
    this.#closed = true
    await this.#stop()
    this.#registry?.close()
  }

  #peer(nodeId) { return this.#registry.peers().find(peer => peer.nodeId === nodeId) }

  #directoryPayload(peer) {
    if (!this.#store) return { version: 1, cards: [] }
    return this.#registry.publish(peer, this.#store.publicationSessions())
  }

  #receive(remote, host, frame) {
    this.#prune()
    if (!this.#channel || this.#closed) throw new RoutingError(409, 'network-busy')
    if (this.#store && frame.type === 'directory' && exact(frame, 'type', 'grantId', 'version', 'cards')) {
      const peer = this.#peer(remote.nodeId)
      if (!matches(peer, remote) || frame.grantId !== peer.grantId) throw new RoutingError(403, 'peer-not-trusted')
      const result = this.#registry.apply(peer, { version: frame.version, cards: frame.cards }, this.#now())
      if (result.version === frame.version) this.#lastSync.set(peer.nodeId, iso(this.#now()))
      const payload = this.#directoryPayload(peer)
      return { type: 'directory', grantId: peer.grantId, ...payload, applied: result.applied }
    }
    const { type, requestId } = frame
    if (type === 'pair' && exact(frame, 'type', 'port')) {
      if (!this.#inviteUntil) throw new RoutingError(409, 'invite-closed')
      const endpoint = { host, port: frame.port }
      checkEndpoint(endpoint, this.#registry.settings().host)
      const fresh = randomUUID()
      this.#remember(remote, endpoint, fresh, 'inbound')
      this.#inviteUntil = 0
      return { type: 'pending', requestId: fresh }
    }
    const peer = this.#peer(remote.nodeId)
    const trusted = matches(peer, remote) && (type === 'message' || peer.grantId === requestId)
    if (type === 'probe' && trusted) {
      this.#lastSeen.set(requestId, iso(this.#now()))
      return { type: 'pong' }
    }
    if (type === 'confirm' && trusted) return { type: 'paired' }
    if (type === 'message' && trusted) {
      const allowedKeys = ['type', 'originNodeId', 'originMessageId', 'sender', 'recipient', 'body', 'replyTo', 'originalTarget']
      if (Object.keys(frame).length !== allowedKeys.length || !allowedKeys.every(key => Object.hasOwn(frame, key)) ||
          !id(frame.originNodeId) || frame.originNodeId !== remote.nodeId || !id(frame.originMessageId) ||
          !frame.sender || Object.keys(frame.sender).length !== 3 || !id(frame.sender.address) ||
          frame.sender.nodeId !== remote.nodeId || typeof frame.sender.shortcode !== 'string' ||
          !frame.recipient || Object.keys(frame.recipient).length !== 4 || !id(frame.recipient.address) ||
          frame.recipient.nodeId !== this.#nodeId || typeof frame.recipient.shortcode !== 'string' ||
          (frame.recipient.grantId !== null && !id(frame.recipient.grantId)) ||
          typeof frame.body !== 'string' || (frame.replyTo !== null && (!id(frame.replyTo?.originNodeId) || !id(frame.replyTo?.originMessageId))) ||
          typeof frame.originalTarget !== 'string') {
        throw new RoutingError(403, 'peer-not-trusted')
      }
      const recipientAddress = this.#store.getEndpointKey({ homeNodeId: this.#nodeId, address: frame.recipient.address })
      const authorized = recipientAddress && (frame.recipient.grantId
        ? this.#registry.acceptsDelivery(peer, recipientAddress, frame.recipient.grantId, this.#store.membershipEpoch(recipientAddress))
        : frame.replyTo && this.#store.authorizesRemoteReply(frame.replyTo, recipientAddress, frame.sender, peer.grantId))
      if (!authorized) throw new RoutingError(403, 'peer-not-trusted')
      const result = this.#store.receiveRemoteMessage({ originNodeId: frame.originNodeId, originMessageId: frame.originMessageId,
        sender: { homeNodeId: remote.nodeId, address: frame.sender.address, shortcode: frame.sender.shortcode },
        recipient: recipientAddress, body: frame.body, replyTo: frame.replyTo, originalTarget: frame.originalTarget })
      return { type: 'message-ack', originNodeId: frame.originNodeId, originMessageId: frame.originMessageId, accepted: true, duplicate: result.duplicate }
    }
    if (!exact(frame, 'type', 'requestId') || !id(requestId)) throw new RoutingError(403, 'peer-not-trusted')
    const item = this.#pending.get(requestId)
    if (type === 'confirm' || type === 'reject') {
      if (!matches(item, remote)) throw new RoutingError(409, 'request-expired')
      if (type === 'reject') {
        this.#pending.delete(requestId)
        return { type: 'rejected' }
      }
      if (!item.alias) return { type: 'waiting' }
      this.#commit(item)
      this.#scheduleSync()
      return { type: 'paired' }
    }
    throw new RoutingError(403, 'peer-not-trusted')
  }

  #scheduleSync() {
    if (!this.#channel || this.#closed || !this.#store) return
    clearInterval(this.#syncTimer)
    this.#syncTimer = setInterval(() => { void this.#syncPeers() }, syncInterval).unref()
    this.#deliveries ??= new DeliveryScheduler({ store: this.#store, channel: this.#channel,
      peer: nodeId => this.#peer(nodeId), onError: () => { this.#error = 'network-store-unavailable' } })
    void this.#syncPeers()
    this.wakeDeliveries()
  }

  wakeDeliveries() { this.#deliveries?.wake() }

  async #exchange(peer, channel) {
    const active = () => channel === this.#channel && !this.#closed && this.#peer(peer.nodeId)?.grantId === peer.grantId
    try {
      const outgoing = this.#directoryPayload(peer)
      const { remote, reply } = await channel.request(peer, { type: 'directory', grantId: peer.grantId, ...outgoing }, peer,
        { maxReplyBytes: maxDirectoryBytes })
      if (!active()) return
      if (!matches(peer, remote) || !exact(reply, 'type', 'grantId', 'version', 'cards', 'applied') || reply.type !== 'directory' ||
          reply.grantId !== peer.grantId || typeof reply.applied !== 'boolean') throw new RoutingError(409, 'invalid-directory')
      const result = this.#registry.apply(peer, { version: reply.version, cards: reply.cards }, this.#now())
      if (result.version === reply.version) this.#lastSync.set(peer.nodeId, iso(this.#now()))
      this.#syncErrors.delete(peer.nodeId)
    } catch (error) {
      if (!active()) return
      this.#syncErrors.set(peer.nodeId, error instanceof RoutingError ? error.code : 'network-store-unavailable')
      if (error.code === 'peer-not-trusted') {
        this.#registry.forgetSnapshot(peer)
        this.#lastSync.delete(peer.nodeId)
      }
    }
  }

  // Peers progress independently. Coalesce changes made during an exchange
  // into one additional snapshot instead of queuing work behind a slow peer.
  async #syncPeers(force = false) {
    if (!this.#channel || this.#closed || !this.#registry || !this.#store) return
    try {
      const channel = this.#channel
      const jobs = this.#registry.peers().map(peer => {
        const pending = this.#syncing.get(peer.grantId)
        if (pending) {
          if (force) pending.again = true
          return pending.job
        }
        const task = { again: false }
        this.#syncing.set(peer.grantId, task)
        task.job = (async () => {
          try {
            do {
              task.again = false
              await this.#exchange(peer, channel)
            } while (task.again && this.#channel === channel && this.#peer(peer.nodeId)?.grantId === peer.grantId)
          } finally {
            if (this.#syncing.get(peer.grantId) === task) this.#syncing.delete(peer.grantId)
          }
        })()
        return task.job
      })
      const results = await Promise.allSettled(jobs)
      if (results.some(result => result.status === 'rejected')) this.#error = 'network-store-unavailable'
    } catch { this.#error = 'network-store-unavailable' }
  }

  #remember(remote, { host, port }, requestId, direction) {
    this.#prune()
    const known = [...this.#registry.peers(), ...this.#pending.values()]
    if (known.some(item => item.nodeId === remote.nodeId || item.fingerprint === remote.fingerprint ||
        item.requestId === requestId || item.grantId === requestId)) throw new RoutingError(409, 'peer-already-known')
    if (this.#pending.size >= 8) throw new RoutingError(409, 'network-busy')
    this.#pending.set(requestId, { ...remote, requestId, direction, host, port, until: this.#now() + ttl, alias: null })
  }

  #commit(item) {
    if (this.#pending.get(item.requestId) !== item || !item.alias || item.until <= this.#now()) throw new RoutingError(409, 'request-expired')
    this.#registry.pair(item)
    this.#pending.delete(item.requestId)
    this.#lastSeen.set(item.requestId, iso(this.#now()))
  }

  async #pair({ host, port, expectedNodeId, expectedFingerprint }) {
    const channel = this.#channel
    const endpoint = { host, port }
    const expected = expectedNodeId === undefined ? undefined : { nodeId: expectedNodeId, fingerprint: expectedFingerprint }
    if (expected && (!id(expected.nodeId) || !fingerprint(expected.fingerprint))) throw new RoutingError(400, 'invalid-fields')
    const { remote, reply } = await channel.request(endpoint, { type: 'pair', port: this.#registry.settings().port }, expected)
    if (channel !== this.#channel || reply.type !== 'pending' || !id(reply.requestId)) throw new RoutingError(409, 'request-expired')
    this.#remember(remote, endpoint, reply.requestId, 'outbound')
  }

  async #confirm(item, value) {
    if (typeof value !== 'string') throw new RoutingError(400, 'invalid-name')
    let alias
    try { alias = parseTarget(value + ':@ABCDE').node }
    catch { throw new RoutingError(400, 'invalid-name') }
    const others = [...this.#registry.peers(), ...this.#pending.values()]
    if (alias === '.') throw new RoutingError(400, 'invalid-name')
    if ((item.alias && item.alias !== alias) || others.some(entry => entry !== item && entry.alias === alias)) {
      throw new RoutingError(409, 'alias-in-use')
    }
    // A local approval is bound to this exact pending identity. If the other
    // admin approves later, their authenticated callback completes pairing.
    item.alias = alias
    const { requestId } = item
    const { reply } = await this.#channel.request(item, { type: 'confirm', requestId }, item)
    if (this.#closed || !this.#channel) throw new RoutingError(409, 'network-disabled')
    if (reply.type === 'paired') {
      if (this.#peer(item.nodeId)?.grantId !== requestId) this.#commit(item)
      this.#scheduleSync()
    } else if (reply.type !== 'waiting') throw new RoutingError(409, 'request-expired')
  }

  async #probe(peer, endpoint) {
    const { reply } = await this.#channel.request(endpoint, { type: 'probe', requestId: peer.grantId }, peer)
    if (reply.type !== 'pong' || this.#closed || !this.#channel || this.#peer(peer.nodeId)?.grantId !== peer.grantId) {
      throw new RoutingError(409, 'peer-not-trusted')
    }
    if (peer.host !== endpoint.host || peer.port !== endpoint.port) this.#registry.updateEndpoint(peer, endpoint)
    this.#lastSeen.set(peer.grantId, iso(this.#now()))
    void this.#syncPeers(true)
  }

  async execute(action, body) {
    if (this.#closed) throw new RoutingError(503, 'router-stopping')
    this.#prune()
    if (action === 'status' && exact(body)) return this.status()
    if (this.#changing) throw new RoutingError(409, 'network-busy')
    if (action === 'enable' && exact(body, 'host', 'port')) {
      await this.#enable(body)
    } else if (action === 'disable' && exact(body)) {
      if (!this.#registry && this.#error) throw new RoutingError(503, this.#error)
      if (this.#registry) this.#registry.configure({ ...this.#registry.settings(), enabled: false })
      await this.#stop()
      this.#error = null
    } else if (action === 'revoke' && exact(body, 'nodeId') && id(body.nodeId)) {
      const peer = this.#registry && this.#peer(body.nodeId)
      if (!peer) throw new RoutingError(404, 'peer-not-found')
      this.#registry.revoke(peer)
      this.#lastSeen.delete(peer.grantId)
      this.#lastSync.delete(peer.nodeId)
      this.#syncErrors.delete(peer.nodeId)
    } else if (action === 'share' && (exact(body, 'address', 'shared', 'name') || exact(body, 'shortcode', 'shared', 'name'))) {
      if (!this.#store || typeof body.shared !== 'boolean' || (!body.shared && body.name !== null) ||
          (body.name !== null && typeof body.name !== 'string') ||
          ('address' in body ? !id(body.address) : typeof body.shortcode !== 'string' || !SHORTCODE.test(body.shortcode))) {
        throw new RoutingError(400, 'invalid-fields')
      }
      const session = 'address' in body ? this.#store.getSessionByAddress(body.address) : this.#store.getSessionByShortcode(body.shortcode)
      if (!session) throw new RoutingError(404, 'session-not-found')
      if (!session.joined && body.shared) throw new RoutingError(409, 'session-not-joined')
      this.#openRegistry()
      const name = body.name === null ? null : normalizePart(body.name)
      if (name && this.#cards().remote?.some(item => item.name === name) &&
          !this.#registry.sharing().some(item => item.address === session.address && item.name === name)) {
        throw new RoutingError(409, 'name-in-use')
      }
      this.#registry.share(session.address, body.shared, name)
      void this.#syncPeers(true)
    } else {
      if (!this.#channel) throw new RoutingError(409, 'network-disabled')
      if (action === 'sync' && exact(body)) {
        await this.#syncPeers(true)
      } else if (action === 'invite' && exact(body)) this.#inviteUntil = this.#now() + ttl
      else if (action === 'pair' && (exact(body, 'host', 'port') || exact(body, 'host', 'port', 'expectedNodeId', 'expectedFingerprint'))) {
        await this.#pair(body)
      }
      else if (action === 'probe' && id(body.nodeId) && (exact(body, 'nodeId') || exact(body, 'nodeId', 'host', 'port'))) {
        const peer = this.#peer(body.nodeId)
        if (!peer) throw new RoutingError(404, 'peer-not-found')
        await this.#probe(peer, body.host === undefined ? peer : body)
      } else if (id(body.requestId) && ((action === 'confirm' && exact(body, 'requestId', 'alias')) ||
          (action === 'reject' && exact(body, 'requestId')))) {
        const item = this.#pending.get(body.requestId)
        if (!item) throw new RoutingError(409, 'request-expired')
        if (action === 'confirm') await this.#confirm(item, body.alias)
        else {
          this.#pending.delete(item.requestId)
          await this.#channel.request(item, { type: 'reject', requestId: item.requestId }, item).catch(() => {})
        }
      } else throw new RoutingError(400, 'invalid-fields')
    }
    return this.status()
  }
}

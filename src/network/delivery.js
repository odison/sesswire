// Only a recipient's oldest unconfirmed message can be in flight. The durable
// queue is in SQLite; this scheduler holds addresses, never a copy of a backlog.
const globalLimit = 8
const perPeerLimit = 2
const recoveryMs = 2_000

export class DeliveryScheduler {
  #store
  #channel
  #peer
  #onError
  #waiting = new Map()
  #active = new Map()
  #blocked = new Set()
  #timer
  #wake
  #closed = false

  constructor({ store, channel, peer, onError }) {
    this.#store = store
    this.#channel = channel
    this.#peer = peer
    this.#onError = onError
    this.#timer = setInterval(() => {
      this.#blocked.clear()
      this.wake()
    }, recoveryMs).unref()
    this.wake()
  }

  wake() {
    if (this.#closed || this.#wake) return
    this.#wake = setImmediate(() => {
      this.#wake = undefined
      try {
        for (const { address, nodeId } of this.#store.pendingRemoteRecipients()) {
          if (!this.#active.has(address) && !this.#blocked.has(address)) this.#waiting.set(address, nodeId)
        }
        this.#pump()
      } catch { this.#onError() }
    })
  }

  #pump() {
    if (this.#closed || this.#active.size >= globalLimit) return
    const busy = new Map()
    for (const nodeId of this.#active.values()) busy.set(nodeId, (busy.get(nodeId) ?? 0) + 1)
    for (const [address, nodeId] of this.#waiting) {
      const count = busy.get(nodeId) ?? 0
      if (count >= perPeerLimit) continue
      this.#waiting.delete(address)
      this.#active.set(address, nodeId)
      busy.set(nodeId, count + 1)
      void this.#run(address, nodeId)
      if (this.#active.size >= globalLimit) break
    }
  }

  async #run(address, nodeId) {
    // Always yield before releasing the slot, even for an empty lane or a
    // storage error. The pump must never enter itself recursively.
    let again = false
    try {
      again = await this.#sendHead(address, nodeId)
    } catch (error) {
      if (!this.#closed) {
        this.#blocked.add(address)
        if (!error.status) this.#onError()
      }
    } finally {
      this.#active.delete(address)
      if (again && !this.#closed) this.#waiting.set(address, nodeId)
      this.#pump()
    }
  }

  async #sendHead(address, nodeId) {
    const row = this.#store.nextRemoteDelivery(address)
    if (!row) return false
    const peer = this.#peer(nodeId)
    const key = { messageId: row.id, recipientAddress: address }
    if (!peer || row.peer_grant_id !== peer.grantId) {
      this.#store.markRemoteUnconfirmed(key)
      return true
    }
    const frame = this.#store.remoteEnvelope(row)
    if (!frame) throw new Error('Invalid remote delivery')
    try {
      // The channel validates the matching durable ACK before returning.
      await this.#channel.request(peer, frame, peer)
    } catch (error) {
      if (this.#closed) return false
      if (!['peer-not-trusted', 'recipient-left', 'remote-message-conflict'].includes(error.code)) throw error
      this.#store.markRemoteUnconfirmed(key, error.code === 'peer-not-trusted' ? 'remote-grant-expired' : error.code)
      return true
    }
    if (this.#closed) return false
    this.#store.markRemoteAccepted(key)
    return true
  }

  close() {
    this.#closed = true
    clearInterval(this.#timer)
    clearImmediate(this.#wake)
    this.#waiting.clear()
  }
}

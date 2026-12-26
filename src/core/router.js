import { randomUUID } from 'node:crypto'
import { validText } from './text.js'

export class Router {
  constructor(store) { this.store = store }

  observe(input) { return this.store.observeSession(input) }

  join(address, options) { return this.store.setJoined(address, true, options) }
  leave(address, options) { return this.store.setJoined(address, false, options) }

  listSessions(callerAddress, shortcode = null) {
    const caller = this.store.getSessionByAddress(callerAddress)
    if (!caller?.joined) throw new Error('Sender session has not joined Sesswire')
    if (shortcode !== null && (typeof shortcode !== 'string' || shortcode.length > 16)) throw new TypeError('Invalid exact shortcode')
    return this.store.visibleSessions(callerAddress, shortcode)
  }

  send({ senderAddress, target, body, requestId, id }) {
    if (!validText(body)) throw new TypeError('Invalid message body')
    const result = this.store.acceptMessage({ requestId: requestId ?? id ?? randomUUID(), senderAddress, target, body })
    return { ...result, id: result.messageId }
  }

  reply({ senderAddress, replyTo, body, requestId, id }) {
    if (!validText(body)) throw new TypeError('Invalid message body')
    const result = this.store.acceptMessage({ requestId: requestId ?? id ?? randomUUID(), senderAddress, replyTo, body, operation: 'reply' })
    return { ...result, id: result.messageId, replyTo }
  }

  status({ senderAddress, messageId }) { return this.store.getStatus(messageId, senderAddress) }
}

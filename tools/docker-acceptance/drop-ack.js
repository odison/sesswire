// Preloaded only on B. Commit normally, then interrupt the first response for
// one origin. The real TLS handler closes the socket without sending its ACK.
import { Store } from '../../src/core/store.js'

const receive = Store.prototype.receiveRemoteMessage
let dropped = false
Store.prototype.receiveRemoteMessage = function (input) {
  const result = receive.call(this, input)
  if (input.originMessageId === process.env.DROP_ACK_FOR) {
    const drop = !dropped && !result.duplicate
    console.log('ACK probe ' + JSON.stringify({ origin: input.originMessageId, ...result, drop }))
    if (drop) {
      dropped = true
      throw new Error('Test disconnect after commit')
    }
  }
  return result
}

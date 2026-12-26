import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { connect, createServer } from 'node:net'
import { UUID } from '../../core/identity.js'
import { MAX_MESSAGE_BYTES } from '../../core/text.js'

const host = '127.0.0.1'
const requestLimit = 128 * 1024
const responseLimit = 8 * 1024 * 1024
const unavailable = 'opencode-channel-unavailable'
const unknown = 'opencode-tool-result-unknown'
const validId = id => typeof id === 'string' && /^ses_[a-zA-Z0-9]{1,252}$/.test(id)
const same = (a, b) => a?.bindingId === b.bindingId && a?.generation === b.generation

// Only fixed diagnostics cross the private channel. Even a hyphenated SDK
// exception can contain configuration or request data.
const startupErrors = new Set(['router-unavailable', 'router-config-invalid', 'router-upgrade-required', 'active-runtime-binding'])
const toolErrors = new Set([
  ...startupErrors, 'opencode-instance-unavailable', 'opencode-stale-window', 'stale-runtime-binding',
  'session-not-observed', 'session-not-joined', 'session-not-found', 'message-not-found', 'request-id-conflict',
  'invalid-message', 'invalid-message-id', 'message-too-large', 'invalid-target', 'invalid-shortcode-filter',
  'invalid-name', 'invalid-recipient', 'invalid-shortcode', 'target-not-found', 'ambiguous-target', 'empty-group',
  'recipient-left', 'recipient-has-nickname', 'reply-not-authorized', 'peer-not-trusted', 'nickname-not-held',
  'nickname-holder-changed', 'nickname-unavailable', 'unauthorized', 'router-stopping', 'storage-unavailable'
])
const validationErrors = new Map([
  ['Missing required tool argument', 'missing-tool-argument'], ['Invalid tool arguments', 'invalid-tool-arguments'],
  ['Unknown Sesswire tool', 'unknown-tool'], ['Invalid message', 'invalid-message'], ['Invalid reply', 'invalid-reply'],
  ['Invalid message ID', 'invalid-message-id'], ['Invalid exact shortcode', 'invalid-shortcode-filter'],
  ['Invalid nickname tool arguments', 'invalid-tool-arguments'], ['Invalid nickname', 'invalid-nickname'],
  ['Invalid recipient shortcode', 'invalid-recipient-shortcode'], ['router-upgrade-required: 路由器需要升级', 'router-upgrade-required'],
  ['message-too-large. The body limit is ' + MAX_MESSAGE_BYTES + ' UTF-8 bytes.', 'message-too-large']
])

// Neither side sends the discovery secret. Bind both proofs to this connection
// and this plugin instance, including when an old loopback port is reused.
function proof(key, role, instance, challenge, nonce) {
  return createHmac('sha256', Buffer.from(key, 'hex')).update([role, instance, challenge, nonce].join('/')).digest('hex')
}
function matches(actual, expected) {
  return typeof actual === 'string' && /^[0-9a-f]{64}$/.test(actual) &&
    timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'))
}

function wire(socket, receive, limit) {
  let tail = Buffer.alloc(0)
  socket.setNoDelay(true)
  socket.on('error', () => socket.destroy())
  socket.on('data', chunk => {
    try {
      let start = 0
      while (start < chunk.length) {
        const end = chunk.indexOf(10, start)
        const part = chunk.subarray(start, end < 0 ? chunk.length : end)
        if (part.length + tail.length > limit()) return socket.destroy()
        tail = tail.length ? Buffer.concat([tail, part]) : part
        if (end < 0) return
        const frame = JSON.parse(tail.toString('utf8'))
        tail = Buffer.alloc(0)
        if (!frame || !receive(frame)) return socket.destroy()
        start = end + 1
      }
    } catch { socket.destroy() }
  })
  return (value, max = requestLimit) => {
    const line = JSON.stringify(value)
    if (Buffer.byteLength(line) > max) throw new Error('opencode-frame-too-large')
    if (socket.destroyed || socket.writableLength > responseLimit) throw new Error(unavailable)
    socket.write(line + '\n')
  }
}

function request(pending, send, frame, timeout, failure) {
  if (pending.size >= 64) return Promise.reject(new Error('opencode-channel-busy'))
  return new Promise((resolve, reject) => {
    const id = randomUUID()
    send({ ...frame, id })
    const timer = setTimeout(() => finish({ error: failure }), timeout)
    function finish({ result, error }) {
      clearTimeout(timer)
      pending.delete(id)
      if (error) reject(new Error(error))
      else resolve(result)
    }
    pending.set(id, finish)
  })
}

export async function listenForWindows({ instance, secret, maxConnections = 32, handshakeMs = 3000 }) {
  const sockets = new Set()
  const owners = new Map()
  const problems = new Map()
  const server = createServer(socket => {
    if (sockets.size >= maxConnections) return socket.destroy()
    sockets.add(socket)
    const challenge = randomUUID()
    const timer = setTimeout(() => socket.destroy(), handshakeMs)
    const pending = new Map()
    let ready = false
    const send = wire(socket, frame => {
      if (!ready) {
        if (!UUID.test(frame.nonce) || !matches(frame.proof, proof(secret, 'window', instance, challenge, frame.nonce))) return false
        clearTimeout(timer)
        ready = true
        send({ proof: proof(secret, 'service', instance, challenge, frame.nonce) })
        return true
      }
      if (frame.type === 'result') {
        pending.get(frame.id)?.(frame)
        return true
      }
      const { nativeId, bindingId, generation } = frame
      if (!validId(nativeId)) return false
      const owner = owners.get(nativeId)
      if (frame.type === 'problem') {
        if (!startupErrors.has(frame.error)) return false
        if (problems.size < 512) problems.set(nativeId, { socket, error: frame.error })
      } else if (frame.type === 'release') {
        if (owner?.socket === socket && same(owner, frame)) owners.delete(nativeId)
        if (problems.get(nativeId)?.socket === socket) problems.delete(nativeId)
      } else if (frame.type === 'bind' && UUID.test(frame.id) && UUID.test(bindingId) && Number.isSafeInteger(generation) && generation > 0) {
        if (owner && (owner.socket !== socket || !same(owner, frame)) && generation <= owner.generation) {
          send({ id: frame.id, error: 'active-runtime-binding' })
        } else {
          if (!owner && owners.size >= 512) return false
          owners.set(nativeId, { socket, send, pending, generation, bindingId })
          problems.delete(nativeId)
          send({ id: frame.id, result: true })
        }
      } else return false
      return true
    }, () => ready ? responseLimit : 1024)
    socket.once('close', () => {
      clearTimeout(timer)
      sockets.delete(socket)
      for (const table of [owners, problems]) {
        for (const [id, entry] of table) if (entry.socket === socket) table.delete(id)
      }
      for (const finish of pending.values()) finish({ error: unknown })
    })
    send({ challenge })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, host, resolve)
  })
  return {
    port: server.address().port,
    async invoke(nativeId, name, args) {
      const owner = owners.get(nativeId)
      if (!owner) throw new Error(problems.get(nativeId)?.error ?? 'opencode-no-open-window')
      const { generation, bindingId } = owner
      return request(owner.pending, owner.send, { type: 'call', nativeId, bindingId, generation, name, args }, 15000, unknown)
    },
    close() {
      for (const socket of sockets) socket.destroy()
      return new Promise(resolve => server.close(resolve))
    }
  }
}

export function connectWindow({ instance, port, secret }, handler, disconnected = () => {}) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port })
    const timer = setTimeout(() => socket.destroy(), 3000)
    const pending = new Map()
    const nonce = randomUUID()
    let challenge
    let ready = false
    const send = wire(socket, frame => {
      if (!challenge) {
        if (!UUID.test(frame.challenge)) return false
        challenge = frame.challenge
        send({ nonce, proof: proof(secret, 'window', instance, challenge, nonce) })
      } else if (!ready) {
        if (!matches(frame.proof, proof(secret, 'service', instance, challenge, nonce))) return false
        ready = true
        clearTimeout(timer)
        resolve({
          get connected() { return !socket.destroyed },
          bind: binding => request(pending, send, { ...binding, type: 'bind' }, 3000, unavailable),
          release: binding => { if (!socket.destroyed) send({ ...binding, type: 'release' }) },
          problem: (nativeId, error) => send({ type: 'problem', nativeId, error }),
          close: () => socket.destroy()
        })
      } else if (frame.type === 'call') {
        void respond(frame).catch(() => socket.destroy())
      } else pending.get(frame.id)?.(frame)
      return true
    }, () => ready ? requestLimit : 1024)
    async function respond(frame) {
      let result
      try { result = await handler(frame) }
      catch (error) {
        const message = error?.message
        const code = toolErrors.has(message) ? message : validationErrors.get(message)
        send({ type: 'result', id: frame.id, error: code ?? 'opencode-tool-failed' })
        return
      }
      send({ type: 'result', id: frame.id, result }, responseLimit)
    }
    socket.once('close', () => {
      clearTimeout(timer)
      for (const finish of pending.values()) finish({ error: unavailable })
      if (ready) disconnected()
      else reject(new Error(unavailable))
    })
  })
}

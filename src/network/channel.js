import { once } from 'node:events'
import { isIPv4 } from 'node:net'
import { connect, createServer } from 'node:tls'
import { RoutingError } from '../core/addressing.js'
import { peerIdentity } from './identity.js'

const protocol = 'sesswire-peer/1'
const timeout = 3500
const idleTimeout = 1500
const maxPersistent = 16
const maxPerPeer = 2
const maxFrames = 128
const maxRequestBytes = 2048
const maxMessageBytes = 128 * 1024
const maxResponseBytes = 1024 * 1024
const failures = new Set(['remote-message-conflict', 'recipient-left', 'peer-not-trusted', 'invite-closed', 'request-expired', 'peer-already-known', 'network-busy'])

// A literal address keeps peer traffic on the selected network. Loopback is for
// isolated development and can only connect to another loopback listener.
export function validHost(host) {
  return typeof host === 'string' && isIPv4(host) &&
    (host === '127.0.0.1' || /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host))
}

export function checkEndpoint({ host, port }, localHost) {
  if (!validHost(host) || !Number.isInteger(port) || port < 1024 || port > 65535 ||
      (localHost && (host === '127.0.0.1') !== (localHost === '127.0.0.1'))) throw new RoutingError(400, 'invalid-endpoint')
}

function identify(socket, local, expected) {
  if (socket.alpnProtocol !== protocol || socket.isSessionReused()) throw new Error('Invalid peer connection')
  const remote = peerIdentity(socket.getPeerX509Certificate())
  if (remote.nodeId === local.nodeId || remote.fingerprint === local.fingerprint ||
      (expected && (expected.nodeId !== remote.nodeId || expected.fingerprint !== remote.fingerprint))) {
    throw new RoutingError(409, 'peer-identity-mismatch')
  }
  return remote
}

// One request at a time. Reject trailing bytes and unsolicited frames on
// idle sockets so they cannot become the response to the next request.
function unexpectedData() { this.destroy() }

function receive(socket, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    const closed = () => reject(new Error('Connection closed'))
    if (socket.destroyed || !socket.readable) return closed()
    const read = chunk => {
      if ((size += chunk.length) > limit) return socket.destroy()
      chunks.push(chunk)
      const end = chunk.indexOf(10)
      if (end < 0) return
      if (end !== chunk.length - 1) return socket.destroy()
      socket.off('data', read)
      socket.off('close', closed)
      socket.once('data', unexpectedData)
      try {
        const value = JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid frame')
        resolve(value)
      } catch (error) { reject(error) }
    }
    socket.off('data', unexpectedData)
    socket.once('close', closed)
    socket.on('data', read)
  })
}

const encode = value => JSON.stringify(value) + '\n'
const frameLimit = frame => frame.type === 'directory' ? maxResponseBytes : frame.type === 'message' ? maxMessageBytes : maxRequestBytes

// Keep room for probes, directory exchanges and new peers on the listener.
function retain(pool, socket, entry) {
  if (pool.has(socket)) return true
  if (pool.size >= maxPersistent) return false
  let count = 0
  for (const item of pool.values()) if (item.nodeId === entry.nodeId && ++count >= maxPerPeer) return false
  pool.set(socket, entry)
  return true
}

export async function listen({ host, port, identity, handle, onFailure, allowDirectory }) {
  const sockets = new Set()
  const persistent = new Map(), idle = new Map()
  const track = socket => {
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => { idle.delete(socket); sockets.delete(socket) })
  }
  function take(key) {
    if (!key) return
    for (const [socket, entry] of idle) {
      if (entry.key !== key || !socket.readable || !socket.writable) continue
      idle.delete(socket)
      socket.setTimeout(0)
      return { socket, remote: entry.remote }
    }
  }
  // There is no public CA or DNS name. TLS proves possession of both keys;
  // verify the self-signed certificates and pin the node + SPKI ourselves.
  const options = { key: identity.key, cert: identity.cert, minVersion: 'TLSv1.3',
    ALPNProtocols: [protocol], rejectUnauthorized: false }
  const server = createServer({ ...options, requestCert: true, handshakeTimeout: timeout }, async socket => {
    socket.on('error', () => socket.destroy())
    const deadline = setTimeout(() => socket.destroy(), timeout)
    socket.once('close', () => { clearTimeout(deadline); persistent.delete(socket) })
    try {
      const remote = identify(socket, identity)
      const trusted = allowDirectory?.(remote)
      for (let count = 1; ; count++) {
        const frame = await receive(socket, trusted ? maxResponseBytes : maxRequestBytes)
        if (socket.destroyed || !server.listening || Buffer.byteLength(encode(frame)) > frameLimit(frame)) return socket.destroy()
        // Control exchanges stay single-use. The handler also verifies the
        // current pairing and recipient grant on every message, including retries.
        if (count > 1 && (frame.type !== 'message' || !allowDirectory?.(remote))) {
          throw new RoutingError(403, 'peer-not-trusted')
        }
        const result = await handle(remote, socket.remoteAddress, frame)
        if (socket.destroyed || !server.listening) return socket.destroy()
        const keep = trusted && count < maxFrames && frame.type === 'message' &&
          result.type === 'message-ack' && result.accepted === true && retain(persistent, socket, remote)
        const encoded = encode(keep ? { ...result, keepAlive: true } : result)
        if (Buffer.byteLength(encoded) > maxResponseBytes) return socket.destroy()
        if (!keep) return socket.end(encoded)
        socket.write(encoded)
        deadline.refresh()
      }
    } catch (error) {
      if (failures.has(error.code)) socket.end(encode({ error: error.code }))
      else socket.destroy()
    }
  })
  server.maxConnections = 32
  server.on('connection', track)
  server.listen({ host, port, exclusive: true })
  await once(server, 'listening')
  server.on('error', onFailure)
  return {
    async request(endpoint, frame, expected, { maxReplyBytes = maxRequestBytes } = {}) {
      if (!Number.isSafeInteger(maxReplyBytes) || maxReplyBytes < maxRequestBytes || maxReplyBytes > maxResponseBytes) {
        throw new TypeError('Invalid peer response limit')
      }
      const data = encode(frame)
      if (Buffer.byteLength(data) > frameLimit(frame)) throw new RoutingError(400, 'invalid-frame')
      checkEndpoint(endpoint, host)
      if (!server.listening) throw new RoutingError(503, 'network-disabled')
      const key = frame.type === 'message' && expected?.grantId &&
        JSON.stringify([endpoint.host, endpoint.port, expected.nodeId, expected.fingerprint, expected.grantId])
      const cached = take(key)
      const socket = cached?.socket ?? connect({ ...options, localAddress: host, host: endpoint.host, port: endpoint.port })
      const deadline = setTimeout(() => socket.destroy(), timeout)
      try {
        if (!cached) {
          track(socket)
          socket.on('timeout', () => socket.destroy())
          await Promise.race([once(socket, 'secureConnect'), once(socket, 'close').then(() => { throw new Error('Closed') })])
        }
        const remote = cached?.remote ?? identify(socket, identity, expected)
        socket.write(data)
        const reply = await receive(socket, maxReplyBytes)
        if (failures.has(reply.error)) throw new RoutingError(409, reply.error)
        // Legacy peers send a plain ACK and close. Do not cache a socket
        // without an explicit offer and a matching durable ACK.
        if (frame.type === 'message') {
          if (reply.type !== 'message-ack' || reply.accepted !== true ||
              reply.originNodeId !== frame.originNodeId || reply.originMessageId !== frame.originMessageId) {
            throw new RoutingError(503, 'peer-unreachable')
          }
          if (key && reply.keepAlive === true && socket.readable && socket.writable &&
              retain(idle, socket, { nodeId: remote.nodeId, key, remote })) socket.setTimeout(idleTimeout)
        }
        return { remote, reply }
      } catch (error) {
        if (error instanceof RoutingError) throw error
        throw new RoutingError(503, 'peer-unreachable')
      } finally {
        clearTimeout(deadline)
        if (!idle.has(socket)) socket.destroy()
      }
    },
    close() {
      for (const socket of sockets) socket.destroy()
      return new Promise(resolve => server.close(resolve))
    }
  }
}

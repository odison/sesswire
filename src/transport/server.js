import { randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { networkAccess } from './network-access.js'
import { Dispatcher } from './dispatcher.js'
import { isRouterPort } from '../runtime/port.js'
import { isKnownProduct } from '../core/products.js'
import { validObservationFilters } from '../core/observation.js'
import { normalizeNodeId, UUID } from '../core/identity.js'
import { messageBodyError, validText } from '../core/text.js'
import { ConsoleAuthError } from '../runtime/console-auth.js'

const MAX_BODY = 20_000
// A one-byte control character can take six bytes in JSON, plus the envelope.
const MAX_MESSAGE_REQUEST = 128 * 1024
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const exactKeys = (value, keys) => isObject(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
const identityKeys = ['product', 'namespace', 'nativeId', 'runtimeId']
const validIdentity = value => isObject(value) && isKnownProduct(value.product) &&
  validText(value.namespace) && value.namespace.length > 0 && value.namespace.length <= 128 &&
  validText(value.nativeId) && value.nativeId.length > 0 && value.nativeId.length <= 256 &&
  validText(value.runtimeId) && value.runtimeId.length > 0 && value.runtimeId.length <= 128

class HttpError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code }
}

function checkMessageBody(value) {
  const error = messageBodyError(value)
  if (error) throw new HttpError(error === 'message-too-large' ? 413 : 400, error)
}

function readJson(req) {
  const limit = req.url === '/v1/message/send' || req.url === '/v1/message/reply' ? MAX_MESSAGE_REQUEST : MAX_BODY
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let tooLarge = false
    req.on('data', chunk => {
      size += chunk.length
      if (size > limit) {
        tooLarge = true
        chunks.length = 0
      } else if (!tooLarge) chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) return reject(new HttpError(413, 'request-too-large'))
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
      catch { reject(new HttpError(400, 'invalid-json')) }
    })
    req.on('error', () => reject(new HttpError(400, 'request-interrupted')))
    req.on('aborted', () => reject(new HttpError(400, 'request-interrupted')))
  })
}

function authMatches(header, token) {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
  const supplied = Buffer.from(header.slice(7))
  const expected = Buffer.from(token)
  return supplied.length === expected.length && timingSafeEqual(supplied, expected)
}

const consoleAssets = new Map([
  ['/console', ['index.html', 'text/html; charset=utf-8']],
  ['/console/', ['index.html', 'text/html; charset=utf-8']],
  ['/console/network', ['network.html', 'text/html; charset=utf-8']],
  ['/console/network.js', ['network.js', 'text/javascript; charset=utf-8']],
  ['/console/admin-session.js', ['admin-session.js', 'text/javascript; charset=utf-8']],
  ['/console/pairing-invite.js', ['pairing-invite.js', 'text/javascript; charset=utf-8']],
  ['/console/network.css', ['network.css', 'text/css; charset=utf-8']],
  ['/console/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/console/filters.js', ['filters.js', 'text/javascript; charset=utf-8']],
  ['/console/style.css', ['style.css', 'text/css; charset=utf-8']]
])
const browserHeaders = {
  'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-frame-options': 'DENY'
}

export function createRouterServer({ router, store, token, observerToken, adminToken, nodeId, network, consoleAuth,
  now = () => Date.now() }) {
  if (!router || !store || typeof token !== 'string' || token.length < 32) throw new TypeError('Router, store, and a 32-character local token are required')
  if (typeof now !== 'function') throw new TypeError('A clock function is required')
  if (observerToken !== undefined && (typeof observerToken !== 'string' || observerToken.length < 32 || observerToken === token)) throw new TypeError('Observation token must be distinct from the adapter token and at least 32 characters')
  if (adminToken !== undefined && (typeof adminToken !== 'string' || adminToken.length < 32 || adminToken === token || adminToken === observerToken)) throw new TypeError('Administration token must be distinct from other credentials and at least 32 characters')
  if (router.store && router.store.nodeId !== store.nodeId) throw new TypeError('Router node ID does not match database node ID')
  if (nodeId !== undefined && normalizeNodeId(nodeId) !== store.nodeId) throw new TypeError('Server node ID does not match database node ID')
  if (observerToken !== undefined && !UUID.test(store.nodeId ?? '')) throw new TypeError('A node ID is required for observation')
  const access = network && adminToken && networkAccess(network)
  const dispatcher = new Dispatcher({ store })
  const bindingWatches = new Map()
  // A browser that opens the loopback console receives a short-lived,
  // HttpOnly session cookie. This keeps the console convenient without
  // putting the bearer token in the address bar or asking the user to paste it.
  const consoleSessions = new Map()
  const removeConsoleRevocation = consoleAuth?.onRevoke?.(() => {
    access?.revokeAll()
  })
  const consoleSessionTtlMs = 30 * 60 * 1000
  const pruneConsoleSessions = () => {
    const currentTime = now()
    for (const [session, expiresAt] of consoleSessions) if (expiresAt <= currentTime) consoleSessions.delete(session)
    while (consoleSessions.size > 128) consoleSessions.delete(consoleSessions.keys().next().value)
  }
  const issueConsoleSession = () => {
    pruneConsoleSessions()
    const session = randomUUID()
    consoleSessions.set(session, now() + consoleSessionTtlMs)
    return session
  }
  const cookieForConsoleSession = session => `sesswire_console=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=1800`
  const consoleSessionId = header => {
    pruneConsoleSessions()
    if (typeof header !== 'string') return null
    const match = /(?:^|;\s*)sesswire_console=([^;]+)/.exec(header)
    if (!match) return null
    const expiresAt = consoleSessions.get(match[1])
    return Number.isSafeInteger(expiresAt) && expiresAt > now() ? match[1] : null
  }
  const refreshConsoleSession = session => {
    const expiresAt = consoleSessions.get(session)
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now()) return null
    consoleSessions.set(session, now() + consoleSessionTtlMs)
    return cookieForConsoleSession(session)
  }
  const consoleSessionMatches = header => consoleSessionId(header) !== null
  let stopping = false
  const server = createServer({ maxHeaderSize: 4096 }, (req, res) => {
    const requestConsoleSession = consoleSessionId(req.headers.cookie)
    let renewConsoleSessionOnResponse = false
    const finish = (status, body) => {
      if (res.destroyed || res.writableEnded) return
      const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
      if (status < 400 && renewConsoleSessionOnResponse && requestConsoleSession) {
        const cookie = refreshConsoleSession(requestConsoleSession)
        if (cookie) headers['set-cookie'] = cookie
      }
      res.writeHead(status, headers)
      res.end(JSON.stringify(body))
    }

    const handle = async () => {
      if (stopping) throw new HttpError(503, 'router-stopping')
      const expectedHost = `127.0.0.1:${server.address()?.port}`
      const hostHeaders = req.rawHeaders.filter((_, index) => index % 2 === 0 && req.rawHeaders[index].toLowerCase() === 'host')
      if (req.headers.host !== expectedHost || hostHeaders.length !== 1) throw new HttpError(403, 'local-origin-required')
      const isObserver = req.url === '/v1/observe' && observerToken !== undefined
      const isAdmin = req.url?.startsWith('/v1/admin/') && adminToken !== undefined
      const isNetwork = network && req.url.startsWith('/v1/network/')
      const consoleRoot = observerToken !== undefined && req.method === 'GET' && req.url === '/'
      const asset = observerToken === undefined ? undefined : consoleAssets.get(req.url)
      const browserConsoleSession = isObserver && consoleSessionMatches(req.headers.cookie)
      const browserTicket = access && req.method === 'POST' && req.url === '/v1/admin/network/ticket'
      const browserAdminRename = isAdmin && req.method === 'POST' && req.url === '/v1/admin/session/rename'
      const consoleAdminRoute = req.url?.startsWith('/v1/console/admin/')
      const consoleAdminRename = browserAdminRename && req.headers['x-sesswire-console-session'] !== undefined
      const sameOrigin = 'http://' + expectedHost
      if (isNetwork || consoleAdminRoute || consoleAdminRename ? req.headers.origin !== sameOrigin :
          req.headers.origin !== undefined && ((!isObserver && !asset && !consoleRoot && !browserTicket && !browserAdminRename) || req.headers.origin !== sameOrigin)) throw new HttpError(403, 'local-origin-required')
      renewConsoleSessionOnResponse = requestConsoleSession !== null
      if (consoleRoot) {
        res.writeHead(302, { ...browserHeaders, location: '/console/' })
        return res.end()
      }
      if (asset && req.method === 'GET') {
        const [filename, contentType] = asset
        const data = await readFile(new URL('../console/' + filename, import.meta.url))
        if (res.destroyed || res.writableEnded) return
        const headers = { ...browserHeaders, 'content-type': contentType }
        if (filename === 'index.html' || filename === 'network.html') {
          const cookie = requestConsoleSession ? refreshConsoleSession(requestConsoleSession) : null
          headers['set-cookie'] = cookie ?? cookieForConsoleSession(issueConsoleSession())
        }
        res.writeHead(200, headers)
        return res.end(data)
      }
      if (consoleAdminRoute) {
        if (req.method !== 'POST') throw new HttpError(404, 'not-found')
      } else if (browserAdminRename) {
        if (!authMatches(req.headers.authorization, adminToken) && !consoleAuth?.authorize(req.headers['x-sesswire-console-session'])) throw new HttpError(401, 'unauthorized')
      } else if (!isNetwork && !browserConsoleSession && !authMatches(req.headers.authorization, isObserver ? observerToken : isAdmin ? adminToken : token)) {
        throw new HttpError(401, 'unauthorized')
      }
      if (req.method !== 'POST') throw new HttpError(404, 'not-found')
      if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') throw new HttpError(415, 'json-required')
      const body = await readJson(req)
      if (!isObject(body)) throw new HttpError(400, 'object-required')
      if (consoleAdminRoute) {
        if (!consoleAuth) throw new HttpError(503, 'console-auth-unavailable')
        const session = req.headers['x-sesswire-console-session']
        if (req.url === '/v1/console/admin/unlock') {
          if (!exactKeys(body, ['password']) || typeof body.password !== 'string') throw new HttpError(400, 'invalid-fields')
          return finish(200, await consoleAuth.unlock(body.password, consoleSessionId(req.headers.cookie)))
        }
        if (req.url === '/v1/console/admin/status') {
          if (!exactKeys(body, [])) throw new HttpError(400, 'invalid-fields')
          return finish(200, consoleAuth.status(session))
        }
        if (req.url === '/v1/console/admin/lock') {
          if (!exactKeys(body, [])) throw new HttpError(400, 'invalid-fields')
          return finish(200, consoleAuth.lock(session))
        }
        if (req.url === '/v1/console/admin/password/change') {
          if (!exactKeys(body, ['currentPassword', 'newPassword']) || typeof body.currentPassword !== 'string' || typeof body.newPassword !== 'string') {
            throw new HttpError(400, 'invalid-fields')
          }
          return finish(200, await consoleAuth.changePassword(session, body.currentPassword, body.newPassword))
        }
        throw new HttpError(404, 'not-found')
      }
      // The first activation loads certificate modules, which can exceed the
      // idle limit on a cold disk. The body is complete, so allow the work to finish.
      if (isNetwork || (isAdmin && req.url.startsWith('/v1/admin/network/'))) res.setTimeout(60_000)
      if (isNetwork) {
        const action = req.url.slice('/v1/network/'.length)
        // Never mask an expired management grant with the read-only cookie.
        if (action === 'status' && req.headers.authorization === undefined && !req.headers['x-sesswire-console-session'] && consoleSessionMatches(req.headers.cookie)) {
          if (Object.keys(body).length) throw new HttpError(400, 'invalid-fields')
          const status = await network.execute('status', {})
          // Request IDs become pairing grants. Details require management access.
          return finish(200, { ...status, pending: [], pendingCount: status.pending.length })
        }
        if (consoleAuth?.authorize(req.headers['x-sesswire-console-session'])) {
          if (action === 'exchange') throw new HttpError(401, 'unauthorized')
          if (action !== 'status' && !consoleAuth.authorize(req.headers['x-sesswire-console-session'], { userAction: true })) {
            throw new HttpError(401, 'console-admin-locked')
          }
          return finish(200, await network.execute(action, body))
        }
        if (!access) throw new HttpError(401, 'unauthorized')
        return finish(200, await access.browser(action, body, req.headers.authorization))
      }
      if (isAdmin) {
        if (req.url === '/v1/admin/console/password/reset') {
          if (!exactKeys(body, []) || req.headers['x-sesswire-console-session'] !== undefined) throw new HttpError(400, 'invalid-fields')
          if (!consoleAuth) throw new HttpError(503, 'console-auth-unavailable')
          return finish(200, await consoleAuth.resetPassword())
        }
        if (req.url === '/v1/admin/session/rename') {
          if (!exactKeys(body, ['address', 'nickname']) || !UUID.test(body.address) ||
              !(body.nickname === null || (typeof body.nickname === 'string' && validText(body.nickname) && body.nickname.length <= 256))) {
            throw new HttpError(400, 'invalid-session-nickname')
          }
          if (consoleAuth?.authorize(req.headers['x-sesswire-console-session'], { userAction: true })) {
            if (req.headers.origin !== sameOrigin) throw new HttpError(403, 'local-origin-required')
          } else if (!authMatches(req.headers.authorization, adminToken)) throw new HttpError(401, 'unauthorized')
          return finish(200, store.adminRenameSession(body.address, body.nickname))
        }
        if (req.url === '/v1/admin/nickname/transfer') {
          if (!exactKeys(body, ['nickname', 'holder', 'recipient'])) throw new HttpError(400, 'invalid-fields')
          return finish(200, store.adminTransferNickname(body))
        }
        if (access && req.url.startsWith('/v1/admin/network/')) {
          return finish(200, await access.admin(req.url.slice('/v1/admin/network/'.length), body))
        }
        if (req.url === '/v1/admin/scope/set') {
          if (!exactKeys(body, ['scope', 'expectedVersion', 'members', 'defaults'])) throw new HttpError(400, 'invalid-fields')
          return finish(200, store.setScope(body))
        }
        if (req.url === '/v1/admin/scope/show') {
          if (!exactKeys(body, ['scope'])) throw new HttpError(400, 'invalid-fields')
          return finish(200, store.showScope(body))
        }
        if (req.url === '/v1/admin/name/set') {
          if (!exactKeys(body, ['scope', 'name', 'expectedVersion', 'mode', 'targets'])) throw new HttpError(400, 'invalid-fields')
          return finish(200, store.setName(body))
        }
        if (req.url === '/v1/admin/name/delete') {
          if (!exactKeys(body, ['scope', 'name', 'expectedVersion'])) throw new HttpError(400, 'invalid-fields')
          return finish(200, store.deleteName(body))
        }
        throw new HttpError(404, 'not-found')
      }
      if (req.url === '/v1/health') {
        if (!exactKeys(body, [])) throw new HttpError(400, 'invalid-fields')
        if (!store.health()) throw new HttpError(503, 'storage-unavailable')
        return finish(200, { ready: true })
      }
      if (isObserver) {
        const legacyFields = ['sessionLimit', 'messageLimit', 'messageId']
        const cursorFields = [...legacyFields, 'beforeMessageId']
        const validMessageId = value => value === null || (typeof value === 'string' && UUID.test(value))
        if ((!exactKeys(body, legacyFields) && !exactKeys(body, cursorFields) && !exactKeys(body, [...cursorFields, 'filters'])) ||
            (body.filters !== undefined && !validObservationFilters(body.filters)) ||
            !Number.isInteger(body.sessionLimit) || body.sessionLimit < 1 || body.sessionLimit > 500 ||
            !Number.isInteger(body.messageLimit) || body.messageLimit < 1 || body.messageLimit > 100 ||
            !validMessageId(body.messageId) || !validMessageId(body.beforeMessageId ?? null)) throw new HttpError(400, 'invalid-observation-options')
        return finish(200, { node: { id: store.nodeId }, ...store.observe({ ...body, beforeMessageId: body.beforeMessageId ?? null }) })
      }
      const identity = {}
      for (const key of identityKeys) identity[key] = body[key]
      const checkIdentity = () => { if (!validIdentity(identity)) throw new HttpError(400, 'invalid-identity') }
      const resolveCurrent = () => {
        checkIdentity()
        const session = store.getSessionByNative(identity.product, identity.namespace, identity.nativeId)
        if (!session) throw new HttpError(409, 'session-not-observed')
        if (session.runtimeId !== identity.runtimeId || !session.online) throw new HttpError(409, 'stale-runtime-binding')
        return session
      }
      const requireKeys = keys => { if (!exactKeys(body, keys)) throw new HttpError(400, 'invalid-fields') }
      const path = req.url

      if (path === '/v1/session/resume') {
        requireKeys(identityKeys)
        checkIdentity()
        return finish(200, { session: router.observe({ ...identity, joinedOnly: true }) })
      }

      if (path === '/v1/session/observe') {
        requireKeys([...identityKeys, 'displayName', 'projectPath'])
        checkIdentity()
        if (!(body.displayName === null || validText(body.displayName, 256)) || !(body.projectPath === null || validText(body.projectPath, 1024))) throw new HttpError(400, 'invalid-session-metadata')
        const session = router.observe({ ...identity, displayName: body.displayName, projectPath: body.projectPath })
        return finish(200, { session })
      }

      if (path === '/v1/session/rename') {
        requireKeys([...identityKeys, 'nickname'])
        return finish(200, store.renameSession(resolveCurrent(), body.nickname))
      }

      if (path === '/v1/session/nickname/transfer') {
        requireKeys([...identityKeys, 'recipient'])
        return finish(200, store.transferNickname(resolveCurrent(), body.recipient))
      }

      if (path === '/v1/session/join' || path === '/v1/session/leave') {
        const joining = path.endsWith('/join')
        const automatic = joining && body.automatic === true
        requireKeys(automatic ? [...identityKeys, 'automatic'] : identityKeys)
        const caller = resolveCurrent()
        const session = joining ? router.join(caller.address, { caller, automatic }) : router.leave(caller.address, { caller })
        return finish(200, { session })
      }

      if (path === '/v1/session/offline' || path === '/v1/session/watch') {
        requireKeys([...identityKeys, 'bindingId', 'generation'])
        checkIdentity()
        if (!UUID.test(body.bindingId) || !Number.isSafeInteger(body.generation)) throw new HttpError(400, 'invalid-binding')
        const session = store.getSessionByNative(identity.product, identity.namespace, identity.nativeId)
        if (!session?.online || session.runtimeId !== identity.runtimeId || session.bindingId !== body.bindingId ||
            session.generation !== body.generation) throw new HttpError(409, 'stale-runtime-binding')
        const { address, bindingId, generation } = session
        if (path === '/v1/session/offline') {
          if (!store.setOffline(address, bindingId, generation)) throw new HttpError(409, 'stale-runtime-binding')
          bindingWatches.get(bindingId)?.end()
          return finish(200, { offline: true })
        }
        // Hosts can terminate an adapter before it can post offline. A dedicated
        // loopback connection lets the OS signal exit even in that case.
        if (bindingWatches.has(bindingId)) throw new HttpError(409, 'binding-already-watched')
        if (res.destroyed) return
        bindingWatches.set(bindingId, res)
        res.once('close', () => {
          bindingWatches.delete(bindingId)
          if (stopping || res.writableEnded) return
          // An expired watch must never disconnect a newer generation.
          try { store.setOffline(address, bindingId, generation) } catch { /* lease expiry is the fallback */ }
        })
        res.setTimeout(60_000)
        res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store', connection: 'close' })
        return res.flushHeaders()
      }

      if (path === '/v1/session/heartbeat') {
        requireKeys([...identityKeys, 'bindingId', 'generation'])
        checkIdentity()
        if (!UUID.test(body.bindingId) || !Number.isSafeInteger(body.generation)) throw new HttpError(400, 'invalid-binding')
        const session = store.heartbeatSession({ ...identity, bindingId: body.bindingId, generation: body.generation })
        if (!session) throw new HttpError(409, 'stale-runtime-binding')
        // Keep the response stream alive only while heartbeats are valid.
        const watch = bindingWatches.get(session.bindingId)
        if (watch && !watch.writableEnded && !watch.destroyed) watch.write('\n')
        return finish(200, { session })
      }

      if (path === '/v1/sessions/list') {
        requireKeys([...identityKeys, 'shortcode'])
        const caller = resolveCurrent()
        if (!(body.shortcode === null || (typeof body.shortcode === 'string' && /^@[A-HJ-NP-Z2-9]{5}$/i.test(body.shortcode)))) throw new HttpError(400, 'invalid-shortcode-filter')
        return finish(200, { sessions: router.listSessions(caller.address, body.shortcode) })
      }

      if (path === '/v1/message/send') {
        requireKeys([...identityKeys, 'requestId', 'target', 'body'])
        const caller = resolveCurrent()
        if (!UUID.test(body.requestId) || typeof body.target !== 'string' || body.target.length > 256) throw new HttpError(400, 'invalid-message')
        checkMessageBody(body.body)
        const message = router.send({ senderAddress: caller.address, target: body.target, body: body.body, requestId: body.requestId })
        const { accepted, messageId, recipientCount, queuedCount, failedCount, deliveries, resolution, delivery } = message
        if (queuedCount) network?.wakeDeliveries()
        return finish(202, { accepted, messageId, recipientCount, queuedCount, failedCount, deliveries, resolution, ...(delivery ? { delivery } : {}) })
      }

      if (path === '/v1/message/reply') {
        requireKeys([...identityKeys, 'requestId', 'replyTo', 'body'])
        const caller = resolveCurrent()
        if (!UUID.test(body.requestId) || !UUID.test(body.replyTo)) throw new HttpError(400, 'invalid-message')
        checkMessageBody(body.body)
        const message = router.reply({ senderAddress: caller.address, replyTo: body.replyTo, body: body.body, requestId: body.requestId })
        const { accepted, messageId, recipientCount, queuedCount, failedCount, deliveries, resolution, delivery } = message
        if (queuedCount) network?.wakeDeliveries()
        return finish(202, { accepted, messageId, replyTo: message.replyTo, recipientCount, queuedCount, failedCount, deliveries, resolution, ...(delivery ? { delivery } : {}) })
      }

      if (path === '/v1/message/status') {
        requireKeys([...identityKeys, 'messageId'])
        const caller = resolveCurrent()
        if (!UUID.test(body.messageId)) throw new HttpError(400, 'invalid-message-id')
        const status = router.status({ senderAddress: caller.address, messageId: body.messageId })
        if (!status) throw new HttpError(404, 'message-not-found')
        return finish(200, status)
      }

      if (path === '/v1/adapter/poll') {
        requireKeys(identityKeys)
        const caller = resolveCurrent()
        const result = dispatcher.pollOne(caller)
        return finish(200, result ?? { message: null })
      }

      if (path === '/v1/adapter/claim') {
        requireKeys([...identityKeys, 'requestId', 'bindingId', 'generation'])
        const caller = resolveCurrent()
        if (!UUID.test(body.requestId) || !UUID.test(body.bindingId) || !Number.isSafeInteger(body.generation)) throw new HttpError(400, 'invalid-claim')
        const result = store.claimDelivery({ recipientAddress: caller.address, runtimeId: caller.runtimeId,
          bindingId: body.bindingId, generation: body.generation, requestId: body.requestId })
        return finish(200, result ?? { message: null })
      }

      if (path === '/v1/adapter/start') {
        requireKeys([...identityKeys, 'attemptId', 'bindingId', 'generation'])
        const caller = resolveCurrent()
        if (!UUID.test(body.attemptId) || !UUID.test(body.bindingId) || !Number.isSafeInteger(body.generation)) throw new HttpError(400, 'invalid-start')
        if (!store.startClaim({ attemptId: body.attemptId, recipientAddress: caller.address, runtimeId: caller.runtimeId, bindingId: body.bindingId, generation: body.generation })) throw new HttpError(409, 'attempt-binding-mismatch')
        return finish(200, { started: true })
      }

      if (path === '/v1/adapter/result') {
        requireKeys([...identityKeys, 'attemptId', 'bindingId', 'generation', 'outcome', 'evidence'])
        checkIdentity()
        const session = store.getSessionByNative(identity.product, identity.namespace, identity.nativeId)
        if (!session) throw new HttpError(409, 'session-not-observed')
        if (!UUID.test(body.attemptId) || !UUID.test(body.bindingId) || !Number.isSafeInteger(body.generation) ||
            !['accepted', 'failed', 'unknown'].includes(body.outcome) || !validText(body.evidence, 160)) throw new HttpError(400, 'invalid-result')
        const recorded = dispatcher.recordResult({ attemptId: body.attemptId, recipientAddress: session.address, runtimeId: identity.runtimeId, bindingId: body.bindingId, generation: body.generation, outcome: body.outcome, evidence: body.evidence })
        if (!recorded) throw new HttpError(409, 'attempt-binding-mismatch')
        return finish(200, { recorded: true })
      }

      throw new HttpError(404, 'not-found')
    }

    void handle().catch(error => {
      if (error instanceof ConsoleAuthError) return finish(error.status, { error: error.code,
        ...(error.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: error.retryAfterSeconds }) })
      if (error?.code === 'ambiguous-target') return finish(409, { error: error.code, hint: 'Use an exact short code, qualified by node if needed.' })
      if (Number.isInteger(error?.errcode) || error?.code?.startsWith('SQLITE_') ||
          error?.code?.startsWith('ERR_SQLITE_') || error?.code === 'ERR_INVALID_STATE') return finish(503, { error: 'storage-unavailable' })
      if (/Claim no longer active/.test(error?.message ?? '')) return finish(409, { error: 'claim-no-longer-active' })
      if (/Stale runtime binding/.test(error?.message ?? '')) return finish(409, { error: 'stale-runtime-binding' })
      if (Number.isInteger(error?.status) && typeof error?.code === 'string') return finish(error.status, { error: error.code })
      const status = error instanceof HttpError ? error.status :
        /not joined|was not a recipient|conflicts with|recipient mismatch|active runtime binding/.test(error?.message ?? '') ? 409 :
          /Unknown exact shortcode/.test(error?.message ?? '') ? 404 : 400
      const code = error instanceof HttpError ? error.code :
        /not joined/.test(error?.message ?? '') ? 'session-not-joined' :
          /was not a recipient/.test(error?.message ?? '') ? 'reply-not-authorized' :
            /conflicts with/.test(error?.message ?? '') ? 'request-id-conflict' :
              /active runtime binding/.test(error?.message ?? '') ? 'active-runtime-binding' :
              /Unknown exact shortcode/.test(error?.message ?? '') ? 'target-not-found' : 'invalid-request'
      if (req.readable && !req.readableEnded) req.resume()
      finish(status, { error: code })
    })
  })

  server.requestTimeout = 5000
  server.headersTimeout = 5000
  server.timeout = 5000
  server.keepAliveTimeout = 1000
  // Leave room for simultaneous adapter polls, console requests and health checks.
  server.maxConnections = 128
  server.maxRequestsPerSocket = 16
  return {
    async listen(port = 0) {
      if (port !== 0 && !isRouterPort(port)) throw new TypeError('SESSWIRE_PORT must be a usable local HTTP port')
      for (let attempt = 0; attempt < 16; attempt++) {
        await new Promise((resolve, reject) => {
          const fail = error => { server.off('listening', ready); reject(error) }
          const ready = () => { server.off('error', fail); resolve() }
          server.once('error', fail)
          server.once('listening', ready)
          server.listen(port, '127.0.0.1')
        })
        if (isRouterPort(server.address().port)) return server.address()
        await new Promise(resolve => server.close(resolve))
      }
      throw new Error('No usable local HTTP port assigned; set SESSWIRE_PORT')
    },
    address() { return server.address() },
    async close() {
      removeConsoleRevocation?.()
      if (!server.listening) return
      stopping = true
      server.closeAllConnections()
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  }
}

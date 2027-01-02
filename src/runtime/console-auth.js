import { createHash, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { privateJsonFiles } from './private-json.js'

const scrypt = promisify(scryptCallback)
const DEFAULT_PASSWORD = '9527'
const IDLE_MS = 10 * 60_000
const WINDOW_MS = 10 * 60_000
const KDF = Object.freeze({ algorithm: 'scrypt', N: 32768, r: 8, p: 1, keyLength: 32 })
const COOLDOWN_MS = [60_000, 120_000, 300_000, 900_000]
const MARKER = 'sesswire-console-auth-v1\n'

export class ConsoleAuthError extends Error {
  constructor(code, status, retryAfterSeconds) {
    super(code)
    this.code = code
    this.status = status
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds
  }
}

function fail(code, status = 503, retryAfterSeconds) {
  return new ConsoleAuthError(code, status, retryAfterSeconds)
}

function validPassword(value, minimum = 1) {
  return typeof value === 'string' && value.length > 0 && Array.from(value).length >= minimum &&
    Array.from(value).length <= 128 && Buffer.byteLength(value, 'utf8') <= 512 && !value.includes('\0')
}

function decode(value, bytes) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) return null
  const buffer = Buffer.from(value, 'base64url')
  return buffer.length === bytes && buffer.toString('base64url') === value ? buffer : null
}

function validateState(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'defaultPasswordInUse,kdf,passwordGeneration,passwordHash,salt,schemaVersion' ||
      value.schemaVersion !== 1 || !Number.isSafeInteger(value.passwordGeneration) || value.passwordGeneration < 1 ||
      typeof value.defaultPasswordInUse !== 'boolean' || !value.kdf || typeof value.kdf !== 'object' || Array.isArray(value.kdf) ||
      Object.keys(value.kdf).sort().join(',') !== 'N,algorithm,keyLength,p,r' ||
      value.kdf.algorithm !== KDF.algorithm || value.kdf.N !== KDF.N || value.kdf.r !== KDF.r || value.kdf.p !== KDF.p ||
      value.kdf.keyLength !== KDF.keyLength || !decode(value.salt, 16) || !decode(value.passwordHash, 32)) return null
  return { ...value, saltBytes: decode(value.salt, 16), hashBytes: decode(value.passwordHash, 32) }
}

function compareVersion(id) {
  if (typeof id !== 'string') return null
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-[\w.+-]+)?-[0-9a-f]{12}(?:-[0-9a-f]{8}-dirty)?$/i.exec(id)
  if (!match) return null
  return match.slice(1).map(Number)
}

function versionHasConsoleUnlock(version) {
  for (let index = 0; index < 3; index++) {
    if (version[index] !== [0, 6, 0][index]) return version[index] > [0, 6, 0][index]
  }
  return true
}

function releaseHasConsoleUnlock(record) {
  if (record === null) return false
  if (!record || typeof record !== 'object' || Array.isArray(record) ||
      !(record.current === null || typeof record.current === 'string')) throw new Error('Invalid Sesswire release record')
  if (record.current === null) return false
  const current = compareVersion(record.current)
  if (!current) throw new Error('Invalid Sesswire release version')
  if (!versionHasConsoleUnlock(current)) return false
  if (!Object.hasOwn(record, 'previous') || !(record.previous === null || typeof record.previous === 'string')) {
    throw new Error('Invalid Sesswire previous release')
  }
  if (record.previous === null) return false
  const previous = compareVersion(record.previous)
  if (!previous) throw new Error('Invalid Sesswire previous release')
  return versionHasConsoleUnlock(previous)
}

async function syncDirectory(path) {
  if (process.platform === 'win32') return
  let handle
  try {
    handle = await open(path, 'r')
    await handle.sync()
  } catch { /* Some filesystems do not support syncing directory descriptors. */ }
  finally { await handle?.close().catch(() => {}) }
}

export async function writeAtomic(path, contents) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = path + '.' + randomUUID() + '.tmp'
  let handle
  try {
    handle = await open(temporary, 'wx', 0o600)
    await handle.writeFile(contents, 'utf8')
    await handle.sync()
    await handle.close()
    handle = null
    await rename(temporary, path)
    await syncDirectory(dirname(path))
  } finally {
    await handle?.close().catch(() => {})
    await rm(temporary, { force: true }).catch(() => {})
  }
}

async function derive(password, salt) {
  return Buffer.from(await scrypt(Buffer.from(password, 'utf8'), salt, KDF.keyLength, { N: KDF.N, r: KDF.r, p: KDF.p, maxmem: 64 * 1024 * 1024 }))
}

function makeState(password, generation, salt = randomBytes(16)) {
  return derive(password, salt).then(hashBytes => ({
    schemaVersion: 1,
    passwordGeneration: generation,
    defaultPasswordInUse: password === DEFAULT_PASSWORD,
    kdf: { ...KDF },
    salt: salt.toString('base64url'),
    passwordHash: hashBytes.toString('base64url'),
    saltBytes: salt,
    hashBytes
  }))
}

function tokenDigest(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null
  return createHash('sha256').update(token, 'ascii').digest('hex')
}

export function createConsoleAuth({ root, now = () => performance.now(), writeAtomic: persist = writeAtomic } = {}) {
  if (typeof root !== 'string' || !root || typeof now !== 'function' || typeof persist !== 'function') throw new TypeError('A data root, monotonic clock, and atomic writer are required')
  const appRoot = join(root, 'app')
  const authRoot = join(appRoot, 'console-auth')
  const path = join(authRoot, 'console-auth.json')
  const markerPath = join(authRoot, 'console-auth.initialized')
  const guardPath = join(root, 'console-auth.initialized')
  const releasePath = join(appRoot, 'release.json')
  const grants = new Map()
  const profileGrants = new Map()
  const revocationListeners = new Set()
  let state = null
  let available = false
  let initializationStarted = false
  let failures = []
  let cooldownStage = 0
  let cooldownUntil = 0
  let mutations = Promise.resolve()

  const unavailable = () => fail('console-auth-unavailable')
  const serialized = fn => {
    const result = mutations.then(fn, fn)
    mutations = result.catch(() => {})
    return result
  }
  const writeState = async next => {
    const { saltBytes, hashBytes, ...saved } = next
    await persist(path, JSON.stringify(saved) + '\n')
  }
  const writeMarker = async () => persist(markerPath, MARKER)
  const writeGuard = async () => persist(guardPath, MARKER)

  async function readRegular(pathname) {
    const entry = await lstat(pathname)
    if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('Unexpected console authentication file type')
    return readFile(pathname, 'utf8')
  }

  async function installedFeatureState() {
    let contents
    try { contents = await readRegular(releasePath) }
    catch (error) { if (error.code === 'ENOENT') return false; throw error }
    return releaseHasConsoleUnlock(JSON.parse(contents))
  }

  async function initialize() {
    if (initializationStarted) return { available, defaultPasswordInUse: available ? state.defaultPasswordInUse : null }
    initializationStarted = true
    try {
      await mkdir(appRoot, { recursive: true, mode: 0o700 })
      const appEntry = await lstat(appRoot)
      if (!appEntry.isDirectory() || appEntry.isSymbolicLink()) throw new Error('Unexpected Sesswire application directory')
      await privateJsonFiles(authRoot)
      const installed = await installedFeatureState()
      let marker
      try { marker = await readRegular(markerPath) }
      catch (error) { if (error.code !== 'ENOENT') throw error }
      if (marker !== undefined && marker !== MARKER) throw new Error('Invalid console authentication marker')
      let guard
      try { guard = await readRegular(guardPath) }
      catch (error) { if (error.code !== 'ENOENT') throw error }
      if (guard !== undefined && guard !== MARKER) throw new Error('Invalid console authentication guard')

      let saved
      try { saved = validateState(JSON.parse(await readRegular(path))) }
      catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      if (saved) {
        state = saved
        if (marker === undefined) await writeMarker()
        if (guard === undefined) await writeGuard()
        available = true
        return { available: true, defaultPasswordInUse: state.defaultPasswordInUse }
      }
      if (marker !== undefined || guard !== undefined || installed) throw new Error('Initialized console authentication state is unavailable')

      const initial = await makeState(DEFAULT_PASSWORD, 1)
      await writeState(initial)
      await writeMarker()
      await writeGuard()
      state = initial
      available = true
      return { available: true, defaultPasswordInUse: true }
    } catch {
      state = null
      available = false
      return { available: false, defaultPasswordInUse: null }
    }
  }

  function liveGrant(token) {
    if (!available || !state) return null
    const digest = tokenDigest(token)
    if (!digest) return null
    const grant = grants.get(digest)
    if (!grant || grant.generation !== state.passwordGeneration) return null
    if (grant.profile && profileGrants.get(grant.profile.id) !== grant.profile) {
      grants.delete(digest)
      return null
    }
    const activity = grant.profile?.lastActivity ?? grant.lastActivity
    const elapsed = now() - activity
    if (!Number.isFinite(elapsed) || elapsed >= IDLE_MS || elapsed < 0) {
      if (grant.profile) revokeProfile(grant.profile)
      else grants.delete(digest)
      return null
    }
    return { digest, grant, elapsed }
  }

  function revokeProfile(profile) {
    if (profileGrants.get(profile.id) === profile) profileGrants.delete(profile.id)
    for (const digest of profile.tokens) grants.delete(digest)
    profile.tokens.clear()
  }

  function removeGrant(digest) {
    const grant = grants.get(digest)
    if (!grant) return
    grants.delete(digest)
    if (!grant.profile) return
    grant.profile.tokens.delete(digest)
    if (!grant.profile.tokens.size && profileGrants.get(grant.profile.id) === grant.profile) {
      profileGrants.delete(grant.profile.id)
    }
  }

  function checkCooldown() {
    const current = now()
    if (cooldownUntil > current) throw fail('console-auth-cooldown', 429, Math.ceil((cooldownUntil - current) / 1000))
    if (cooldownUntil && cooldownUntil <= current) cooldownUntil = 0
  }

  function failedAttempt() {
    const current = now()
    failures = failures.filter(timestamp => current - timestamp < WINDOW_MS)
    failures.push(current)
    if (failures.length >= 5) {
      const duration = COOLDOWN_MS[Math.min(cooldownStage, COOLDOWN_MS.length - 1)]
      cooldownStage = Math.min(cooldownStage + 1, COOLDOWN_MS.length - 1)
      failures = []
      cooldownUntil = current + duration
    }
  }

  function successfulAttempt() {
    failures = []
    cooldownStage = 0
    cooldownUntil = 0
  }

  function status(token) {
    if (!available || !state) throw unavailable()
    const found = liveGrant(token)
    const remaining = found ? Math.max(0, IDLE_MS - found.elapsed) : 0
    return { locked: !found, defaultPasswordInUse: state.defaultPasswordInUse,
      ...(found ? { expiresInSeconds: Math.ceil(remaining / 1000) } : {}) }
  }

  async function unlock(password, profileId) {
    if (!available || !state) throw unavailable()
    if (!validPassword(password)) throw fail('invalid-fields', 400)
    checkCooldown()
    const generation = state.passwordGeneration
    const candidate = await derive(password, state.saltBytes)
    if (!available || !state || generation !== state.passwordGeneration ||
        candidate.length !== state.hashBytes.length || !timingSafeEqual(candidate, state.hashBytes)) {
      failedAttempt()
      checkCooldown()
      throw fail('invalid-password', 401)
    }
    successfulAttempt()
    const session = randomBytes(32).toString('base64url')
    let profile = null
    if (typeof profileId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(profileId)) {
      profile = profileGrants.get(profileId) ?? null
      if (profile && profile.generation === generation) {
        const elapsed = now() - profile.lastActivity
        if (!Number.isFinite(elapsed) || elapsed >= IDLE_MS || elapsed < 0) {
          revokeProfile(profile)
          profile = null
        }
      } else if (profile) {
        revokeProfile(profile)
        profile = null
      }
      if (!profile) {
        profile = { id: profileId, generation, lastActivity: now(), tokens: new Set() }
        profileGrants.set(profileId, profile)
      } else profile.lastActivity = now()
    }
    const digest = tokenDigest(session)
    grants.set(digest, { generation, lastActivity: now(), profile })
    profile?.tokens.add(digest)
    while (profile && profile.tokens.size > 16) removeGrant(profile.tokens.values().next().value)
    while (grants.size > 64) removeGrant(grants.keys().next().value)
    return { session, expiresInSeconds: IDLE_MS / 1000 }
  }

  function authorize(token, { userAction = false } = {}) {
    const found = liveGrant(token)
    if (!found) return false
    if (userAction) {
      if (found.grant.profile) found.grant.profile.lastActivity = now()
      else found.grant.lastActivity = now()
    }
    return true
  }

  function lock(token) {
    const digest = tokenDigest(token)
    if (digest) {
      const grant = grants.get(digest)
      if (grant?.profile) revokeProfile(grant.profile)
      else removeGrant(digest)
    }
    return { locked: true }
  }

  function revokeAll() {
    grants.clear()
    profileGrants.clear()
    for (const listener of revocationListeners) {
      try { listener() } catch { /* Revocation listeners must not undo a committed password change. */ }
    }
  }

  function onRevoke(listener) {
    if (typeof listener !== 'function') throw new TypeError('Revocation listener must be a function')
    revocationListeners.add(listener)
    return () => revocationListeners.delete(listener)
  }

  async function changePassword(token, currentPassword, newPassword) {
    return serialized(async () => {
      if (!available || !state) throw unavailable()
      if (!authorize(token, { userAction: true })) throw fail('console-admin-locked', 401)
      if (!validPassword(currentPassword) || !validPassword(newPassword, 12)) throw fail('invalid-password-policy', 400)
      checkCooldown()
      const generation = state.passwordGeneration
      const candidate = await derive(currentPassword, state.saltBytes)
      if (generation !== state.passwordGeneration || !timingSafeEqual(candidate, state.hashBytes)) {
        failedAttempt()
        checkCooldown()
        throw fail('invalid-password', 401)
      }
      const next = await makeState(newPassword, generation + 1)
      try { await writeState(next) } catch { throw unavailable() }
      state = next
      revokeAll()
      successfulAttempt()
      return { changed: true, defaultPasswordInUse: next.defaultPasswordInUse }
    })
  }

  async function resetPassword() {
    return serialized(async () => {
      const generation = state ? state.passwordGeneration + 1 : 1
      const next = await makeState(DEFAULT_PASSWORD, generation)
      try {
        await mkdir(appRoot, { recursive: true, mode: 0o700 })
        const appEntry = await lstat(appRoot)
        if (!appEntry.isDirectory() || appEntry.isSymbolicLink()) throw new Error('Unexpected Sesswire application directory')
        await privateJsonFiles(authRoot)
        await writeMarker()
        await writeGuard()
        await writeState(next)
      } catch { throw unavailable() }
      state = next
      available = true
      initializationStarted = true
      revokeAll()
      successfulAttempt()
      return { reset: true, defaultPasswordInUse: true }
    })
  }

  return Object.freeze({ initialize, unlock, status, authorize, lock, changePassword, resetPassword, onRevoke,
    get available() { return available } })
}

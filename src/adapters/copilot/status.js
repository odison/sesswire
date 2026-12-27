import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, renameSync, unlinkSync } from 'node:fs'
import { unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { UUID } from '../../core/identity.js'
import { localPaths } from '../../runtime/config.js'
import { privateJsonFiles, privateMode } from '../../runtime/private-json.js'

const directory = (env, id) => join(localPaths(env).root, 'copilot-status', id)
const maxAge = 15000
const retryRefreshMs = 5000
const readable = info => process.platform === 'win32' || privateMode(info)

// The wrapper only has a session ID. Prefer the live owner over a second
// extension waiting for that owner, and never fall back to another session.
export function readCopilotStatus(id, env) {
  if (typeof id !== 'string' || !UUID.test(id)) return
  const dir = directory(env, id)
  const now = Date.now()
  let best
  try {
    if (!lstatSync(dirname(dir)).isDirectory()) return
    const folder = lstatSync(dir)
    if (!folder.isDirectory() || !readable(folder)) return
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json') || !UUID.test(name.slice(0, -5))) continue
      try {
        const path = join(dir, name)
        const info = lstatSync(path)
        if (!info.isFile() || info.nlink !== 1 || !readable(info) || info.size > 4096) continue
        const value = JSON.parse(readFileSync(path, 'utf8'))
        if (value.id !== id || (value.session && value.session.nativeId !== id) ||
            !Number.isSafeInteger(value.updatedAt) || value.updatedAt > now || now - value.updatedAt >= maxAge) continue
        const owner = !!value.session && !value.retrying && !value.conflict && !value.disconnected
        if (!best || (owner !== best.owner ? owner : value.updatedAt > best.value.updatedAt)) best = { owner, value }
      } catch { /* The extension may be closing or replacing its file. */ }
    }
  } catch { /* Missing, inaccessible or malformed status is offline. */ }
  return best?.value
}

// One writer per extension. A second window waiting for the same session must
// neither overwrite the active binding nor delete it when that window exits.
export function publishCopilotStatus(id, env, snapshot) {
  if (!UUID.test(id)) return async () => {}
  const dir = directory(env, id)
  const path = join(dir, randomUUID() + '.json')
  const stop = new AbortController()
  let timer, pending, previous, closing

  async function publish() {
    const current = snapshot()
    if (!current) {
      await unlink(path).catch(() => {})
      previous = undefined
      return
    }
    const { session, retrying, conflict, disconnected } = current
    const updatedAt = Date.now()
    // A heartbeat replaces the session object. A stuck client must not refresh
    // a stale online result merely because the extension timer still runs.
    if (previous && previous.session === session && previous.retrying === retrying &&
        previous.conflict === conflict && previous.disconnected === disconnected &&
        (!(retrying || conflict) || updatedAt - previous.updatedAt < retryRefreshMs)) return
    const record = { id, updatedAt, retrying, conflict, disconnected }
    if (session?.nativeId === id) {
      const { nickname, shortcode, online, joined, left } = session
      record.session = { nativeId: id, nickname, shortcode, online, joined, left }
    }
    const temp = path + '.' + randomUUID() + '.tmp'
    let published = false
    try {
      await writeFile(temp, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
      // No publication can race past synchronous stdin.end cleanup.
      if (stop.signal.aborted) return
      renameSync(temp, path)
      published = true
      previous = { session, retrying, conflict, disconnected, updatedAt }
    } finally { if (!published) await unlink(temp).catch(() => {}) }
  }

  function refresh() {
    if (stop.signal.aborted) return
    pending = publish().catch(() => {}).finally(() => {
      if (!stop.signal.aborted) timer = setTimeout(refresh, 500).unref()
    })
  }

  // ACL setup can be slow on Windows. Never hold up joinSession or delivery.
  timer = setTimeout(() => {
    pending = privateJsonFiles(dir, undefined, stop.signal).then(refresh, () => {})
  }, 100).unref()

  return function close() {
    if (closing) return closing
    clearTimeout(timer)
    // The CLI can terminate us immediately after the stdin.end callback.
    if (previous) {
      try { unlinkSync(path); previous = undefined } catch { /* Retry below. */ }
    }
    stop.abort()
    closing = (async () => {
      await pending
      if (previous) await unlink(path).catch(() => {})
    })()
    return closing
  }
}

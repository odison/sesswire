import { randomUUID } from 'node:crypto'
import { rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { UUID } from '../../core/identity.js'
import { localPaths } from '../../runtime/config.js'
import { privateJsonFiles } from '../../runtime/private-json.js'

const directory = (env, id) => join(localPaths(env).root, 'copilot-status', id)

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
    // A heartbeat replaces the session object. A stuck client must not refresh
    // a stale online result merely because the extension timer still runs.
    if (previous && previous.session === session && previous.retrying === retrying &&
        previous.conflict === conflict && previous.disconnected === disconnected) return
    const record = { id, updatedAt: Date.now(), retrying, conflict, disconnected }
    if (session?.nativeId === id) {
      const { nickname, shortcode, online, joined, left } = session
      record.session = { nativeId: id, nickname, shortcode, online, joined, left }
    }
    const temp = path + '.' + randomUUID() + '.tmp'
    try {
      await writeFile(temp, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
      await rename(temp, path)
      previous = current
    } finally { await unlink(temp).catch(() => {}) }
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
    stop.abort()
    closing = (async () => {
      await pending
      if (previous) await unlink(path).catch(() => {})
    })()
    return closing
  }
}

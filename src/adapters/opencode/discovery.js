import { constants } from 'node:fs'
import { lstat, open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { privateJsonFiles, privateMode } from '../../runtime/private-json.js'

const windows = process.platform === 'win32'
const instanceId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const unavailable = () => new Error('OpenCode private endpoint unavailable')
const validInstance = id => typeof id === 'string' && instanceId.test(id)
const validEndpoint = value => validInstance(value?.instance) && Number.isInteger(value.port) && value.port > 0 &&
  value.port <= 65535 && typeof value.secret === 'string' && /^[0-9a-f]{64}$/.test(value.secret)

const same = (a, b) => a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs

function gone(pid) {
  try { process.kill(pid, 0); return false }
  catch (error) { return error.code === 'ESRCH' }
}

async function load(path, instance) {
  const before = await lstat(path)
  if (!before.isFile() || before.nlink !== 1 || before.size > 1024 || (!windows && !privateMode(before))) throw unavailable()
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const info = await handle.stat()
    if (!same(before, info)) throw unavailable()
    const value = JSON.parse(await handle.readFile('utf8'))
    if (!validEndpoint(value) || value.instance !== instance || Object.keys(value).length !== 4 ||
        !Number.isInteger(value.pid) || value.pid < 1 || value.pid > 0x7fffffff) throw unavailable()
    return { value, info }
  } finally { await handle.close() }
}

async function discard(path, info) {
  const current = await lstat(path)
  if (same(current, info) && current.isFile() && current.nlink === 1) await unlink(path)
}

export async function publishEndpoint(directory, endpoint) {
  try {
    if (!validEndpoint(endpoint)) throw unavailable()
    const { instance, port, secret } = endpoint
    for (const name of await privateJsonFiles(directory)) {
      const id = name.slice(0, -5)
      if (!name.endsWith('.json') || !validInstance(id)) continue
      const path = join(directory, name)
      try {
        const { value, info } = await load(path, id)
        if (gone(value.pid)) await discard(path, info)
      } catch { /* Ignore unrelated, partially written or concurrently removed files. */ }
    }
    const path = join(directory, instance + '.json')
    const handle = await open(path, 'wx', 0o600)
    let info
    try {
      info = await handle.stat()
      await handle.writeFile(JSON.stringify({ instance, port, secret, pid: process.pid }))
    } finally { await handle.close() }
    return async () => {
      try { await discard(path, info) }
      catch (error) { if (error.code !== 'ENOENT') throw unavailable() }
    }
  } catch { throw unavailable() }
}

export async function readEndpoint(directory, instance, signal) {
  try {
    signal?.throwIfAborted()
    if (!validInstance(instance)) throw unavailable()
    const name = instance + '.json'
    if (!(await privateJsonFiles(directory, name, signal)).includes(name)) throw unavailable()
    signal?.throwIfAborted()
    const { value } = await load(join(directory, name), instance)
    if (gone(value.pid)) throw unavailable()
    return { instance, port: value.port, secret: value.secret }
  } catch { throw unavailable() }
}

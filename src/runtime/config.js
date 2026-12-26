import { randomBytes } from 'node:crypto'
import { statSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { normalizeNodeId, UUID } from '../core/identity.js'

export { UUID }

function defaultRoot(env, platform, home, inspect) {
  if (platform === 'win32') return win32.join(home, 'AppData', 'Local', 'Sesswire')
  let root
  if (platform === 'darwin') root = posix.join(home, 'Library', 'Application Support', 'Sesswire')
  else if (env.XDG_DATA_HOME && posix.isAbsolute(env.XDG_DATA_HOME)) root = posix.join(env.XDG_DATA_HOME, 'Sesswire')
  else root = posix.join(home, '.local', 'share', 'Sesswire')

  // Only fall back on absence. An inaccessible new directory must not switch node identities.
  if (inspect(root, { throwIfNoEntry: false })) return root
  const legacy = posix.join(home, 'AppData', 'Local', 'Sesswire')
  return inspect(legacy, { throwIfNoEntry: false })?.isDirectory() ? legacy : root
}

export function localPaths(env = process.env, { platform = process.platform, home, stat: inspect = statSync } = {}) {
  const { join } = platform === 'win32' ? win32 : posix
  const root = env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Sesswire') : defaultRoot(env, platform, home ?? homedir(), inspect)
  return { root, tokenPath: join(root, 'router.token'), observerTokenPath: join(root, 'console.token'), adminTokenPath: join(root, 'admin.token'), nodeIdPath: join(root, 'node.id'), databasePath: join(root, 'router.sqlite') }
}

export async function ensureDataDirectory(root) {
  const created = await mkdir(root, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32' && !created && ((await stat(root)).mode & 0o077)) {
    process.stderr.write('Warning: the Sesswire data directory allows group or other access. Check its permissions (recommended 0700).\n')
  }
}

async function readOrCreate(path, generate, valid) {
  try {
    const value = (await readFile(path, 'utf8')).trim()
    if (!valid(value)) throw new Error('Invalid Sesswire local identity file')
    return value
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  const value = generate()
  try { await writeFile(path, value + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 }) }
  catch (error) { if (error.code !== 'EEXIST') throw error; return readOrCreate(path, generate, valid) }
  return value
}

export const readOrCreateToken = path => readOrCreate(path, () => randomBytes(32).toString('hex'), value => /^[0-9a-f]{64}$/i.test(value))

// The installer and supervisor load credentials too. Only the router holding
// the instance lock can reconcile node.id with the database's durable owner.
export async function readNodeId(path) {
  try { return normalizeNodeId((await readFile(path, 'utf8')).trim()) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

export async function ensureNodeId(path, nodeId) {
  const expected = normalizeNodeId(nodeId)
  const recorded = await readOrCreate(path, () => expected, value => UUID.test(value))
  if (recorded.toLowerCase() !== expected) throw new Error('Database node ID does not match configured node ID')
}

export async function loadLocalConfig(env = process.env) {
  const paths = localPaths(env)
  await ensureDataDirectory(paths.root)
  const token = await readOrCreateToken(paths.tokenPath)
  const observerToken = await readOrCreateToken(paths.observerTokenPath)
  const adminToken = await readOrCreateToken(paths.adminTokenPath)
  if (new Set([token, observerToken, adminToken]).size !== 3) throw new Error('Adapter, observation, and administration credentials must be distinct')
  return { ...paths, token, observerToken, adminToken }
}

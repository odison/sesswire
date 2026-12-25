import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { normalizeNodeId, UUID } from '../core/identity.js'

export { UUID }

export function localPaths(env = process.env) {
  const root = env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Sesswire') : join(homedir(), 'AppData', 'Local', 'Sesswire')
  return { root, tokenPath: join(root, 'router.token'), observerTokenPath: join(root, 'console.token'), adminTokenPath: join(root, 'admin.token'), nodeIdPath: join(root, 'node.id'), databasePath: join(root, 'router.sqlite') }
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
  await mkdir(paths.root, { recursive: true })
  const token = await readOrCreateToken(paths.tokenPath)
  const observerToken = await readOrCreateToken(paths.observerTokenPath)
  const adminToken = await readOrCreateToken(paths.adminTokenPath)
  if (new Set([token, observerToken, adminToken]).size !== 3) throw new Error('Adapter, observation, and administration credentials must be distinct')
  return { ...paths, token, observerToken, adminToken }
}

import { createHash } from 'node:crypto'
import { createReadStream, lstatSync } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { readNodeId } from '../runtime/config.js'

const databases = ['router.sqlite', 'network.sqlite']
const files = [...databases, 'router.json', 'node.id', 'network.identity', 'router.token', 'console.token', 'admin.token']

function present(path) {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (entry && !entry.isFile()) throw new Error('Unexpected file type in Sesswire data or backup')
  return Boolean(entry)
}

async function digest(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

export async function copyDatabase(from, to) {
  // The main file alone can omit committed WAL pages. Keep rowids and make the
  // snapshot self-contained so reading it never needs a writable WAL beside it.
  await writeFile(to, '', { mode: 0o600, flag: 'wx' })
  const source = new DatabaseSync(from, { readOnly: true })
  try { await backup(source, to) } finally { source.close() }
  const saved = new DatabaseSync(to)
  try { saved.exec('PRAGMA journal_mode = DELETE') } finally { saved.close() }
}

export async function snapshot(root) {
  const parent = resolve(root, 'backups')
  await mkdir(parent, { mode: 0o700, recursive: true })
  if (!(await lstat(parent)).isDirectory()) throw new Error('Unexpected Sesswire backup directory')
  const dir = await mkdtemp(join(parent, 'database-'))
  try {
    const hashes = {}
    for (const name of files) {
      const from = join(root, name)
      const to = join(dir, name)
      if (!present(from)) { hashes[name] = null; continue }
      if (databases.includes(name)) await copyDatabase(from, to)
      else await writeFile(to, await readFile(from), { flag: 'wx', mode: 0o600, flush: true })
      hashes[name] = await digest(to)
    }
    // Publish the manifest last. Null distinguishes an absent original from a
    // damaged backup, including during rollback of a first-time installation.
    await writeFile(join(dir, 'manifest.json'), JSON.stringify({ version: 1, hashes }), { mode: 0o600, flag: 'wx', flush: true })
    return dir
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw error
  }
}

async function readManifest(dir) {
  const path = join(dir, 'manifest.json')
  if (!present(path)) throw new Error('Incomplete Sesswire backup')
  const manifest = JSON.parse(await readFile(path, 'utf8'))
  if (manifest?.version !== 1 || !manifest.hashes) throw new Error('Unsupported Sesswire backup')
  return manifest.hashes
}

async function unpack(dir, dest) {
  const hashes = await readManifest(dir)
  for (const name of files) {
    const from = join(dir, name)
    if (name === 'router.json' && !Object.hasOwn(hashes, name)) continue // Older snapshots predate router settings.
    const hash = hashes[name]
    if (!present(from)) {
      if (hash !== null) throw new Error('Incomplete Sesswire backup')
      continue
    }
    const to = join(dest, name)
    await copyFile(from, to)
    await chmod(to, 0o600)
    if (await digest(to) !== hash) throw new Error('Damaged Sesswire backup')
  }
}

// Read counts and address pairs in one transaction even when a live adapter
// adds sessions during the post-upgrade check. Never return message bodies.
function readRouter(root, run) {
  const path = join(root, 'router.sqlite')
  if (!present(path)) return run(null)
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec('BEGIN')
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table'").get()) return run(null)
    return run(db)
  } finally { db.close() }
}

function summary(db, upgraded) {
  const hash = createHash('sha256')
  if (!db) return { version: 0, sessions: 0, messages: 0, sessionDigest: hash.digest('hex') }
  const { version } = db.prepare('SELECT version FROM schema_meta').get()
  const { messages } = db.prepare('SELECT count(*) AS messages FROM messages').get()
  const lookup = upgraded?.prepare('SELECT shortcode FROM sessions WHERE address=?')
  let sessions = 0
  for (const { address, shortcode } of db.prepare('SELECT address, shortcode FROM sessions ORDER BY address').iterate()) {
    if (lookup && lookup.get(address)?.shortcode !== shortcode) throw new Error('A session address or short code changed during upgrade')
    hash.update(JSON.stringify([address, shortcode]))
    sessions++
  }
  return { version, sessions, messages, sessionDigest: hash.digest('hex') }
}

export async function inspect(root) {
  return readRouter(root, summary)
}

export async function verify(root, backupDir) {
  const hashes = await readManifest(backupDir)
  const original = join(backupDir, 'router.sqlite')
  if ((present(original) ? await digest(original) : null) !== hashes['router.sqlite']) throw new Error('Damaged Sesswire backup')
  return readRouter(root, db => {
    if (!db) throw new Error('Missing Sesswire database after upgrade')
    const before = readRouter(backupDir, saved => summary(saved, db))
    const after = summary(db)
    if (after.messages < before.messages) throw new Error('Messages missing after upgrade')
    return after
  })
}

export function messageLoss(root, backupDir) {
  return readRouter(root, current => readRouter(backupDir, saved => {
    if (!current) return 0
    const find = saved?.prepare('SELECT 1 FROM messages WHERE id=?')
    let lost = 0
    for (const { id } of current.prepare('SELECT id FROM messages').iterate()) {
      if (!find?.get(id)) lost++
    }
    return lost
  }))
}

export async function migrate(root, releaseDir) {
  const { Store } = await import(pathToFileURL(join(releaseDir, 'src/core/store.js')).href)
  const nodeId = await readNodeId(join(root, 'node.id'))
  const store = new Store(join(root, 'router.sqlite'), { nodeId })
  try {
    if (!store.health()) throw new Error('Migration failed its health check')
  } finally { store.close() }
}

export async function rehearse(backupDir, releaseDir) {
  // Use only the candidate's Store. Starting its router would also restore the
  // copied LAN listener, potentially competing with the live instance.
  const dir = await mkdtemp(join(dirname(backupDir), '.rehearse-'))
  try {
    await unpack(backupDir, dir)
    await migrate(dir, releaseDir)
    return await verify(dir, backupDir)
  } finally { await rm(dir, { recursive: true, force: true }) }
}

// The caller must stop the router and hold both runtime locks through restore.
// Stage all files before touching live data. Every step is safe to repeat from
// the same immutable snapshot after a failed or interrupted replacement.
export async function restore(root, backupDir) {
  if (dirname(await realpath(backupDir)) !== join(await realpath(root), 'backups')) throw new Error('Backup does not belong to this data directory')
  const dir = await mkdtemp(join(root, '.restore-'))
  try {
    await unpack(backupDir, dir)
    for (const name of files) {
      const target = join(root, name)
      if (databases.includes(name)) {
        for (const suffix of ['-wal', '-shm', '-journal']) await rm(target + suffix, { force: true })
      }
      const staged = join(dir, name)
      if (present(staged)) await rename(staged, target)
      else await rm(target, { force: true })
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
}

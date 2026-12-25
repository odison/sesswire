import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// SQLite owns the operating-system lock. A crashed router needs no stale-file
// detection, PID check, or file deletion before another router can start.
function acquireLock(databasePath, filename, errorCode, description) {
  const path = join(dirname(databasePath), filename)
  const database = new DatabaseSync(path)
  try {
    database.exec('PRAGMA busy_timeout = 0; PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE;')
  } catch (cause) {
    database.close()
    if (cause.errcode === 5 || cause.errcode === 6 || /locked|busy/i.test(cause.message)) {
      const error = new Error(description, { cause })
      error.code = errorCode
      throw error
    }
    throw cause
  }
  let closed = false
  return { path, close() {
    if (closed) return
    closed = true
    try { database.exec('ROLLBACK') } finally { database.close() }
  } }
}

export const acquireInstanceLock = databasePath => acquireLock(databasePath, 'router.lock.sqlite',
  'SESSWIRE_INSTANCE_RUNNING', 'Another Sesswire router already owns this data directory')
export const acquireSupervisorLock = databasePath => acquireLock(databasePath, 'supervisor.lock.sqlite',
  'SESSWIRE_SUPERVISOR_RUNNING', 'Another Sesswire supervisor already owns this data directory')

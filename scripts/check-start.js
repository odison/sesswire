// A saved PID can outlive the process or refer to a supervisor in a different checkout.
// Check the same SQLite locks used by the runtime before replacing its PID or logs.
import { localPaths } from '../src/runtime/config.js'
import { acquireInstanceLock, acquireSupervisorLock } from '../src/runtime/instance-lock.js'

const { databasePath } = localPaths()
try {
  const supervisor = acquireSupervisorLock(databasePath)
  try { acquireInstanceLock(databasePath).close() }
  finally { supervisor.close() }
} catch (error) {
  process.stderr.write(error.message + '\n')
  process.exitCode = 1
}

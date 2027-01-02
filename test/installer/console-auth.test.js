import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createConsoleAuth } from '../../src/runtime/console-auth.js'
import { restore, snapshot } from '../../src/installer/database.js'

test('database upgrade and rollback snapshots never replace or remove the console password state', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sesswire-console-auth-rollback-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))

  // This snapshot represents the pre-0.6 data directory, which had no password state.
  const oldRelease = await snapshot(root)
  const auth = createConsoleAuth({ root })
  await auth.initialize()
  const first = await auth.unlock('9527')
  await auth.changePassword(first.session, '9527', 'custom-rollback-passphrase')

  await restore(root, oldRelease)
  const afterRollback = createConsoleAuth({ root })
  assert.deepEqual(await afterRollback.initialize(), { available: true, defaultPasswordInUse: false })
  assert.equal(await readFile(join(root, 'console-auth.initialized'), 'utf8'), 'sesswire-console-auth-v1\n')
  assert.ok((await afterRollback.unlock('custom-rollback-passphrase')).session)
  await assert.rejects(afterRollback.unlock('9527'), { code: 'invalid-password' })
})

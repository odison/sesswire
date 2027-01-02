import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runCli } from '../../src/cli/index.js'
import { startSesswire } from '../../src/runtime/main.js'
import { localPaths } from '../../src/runtime/config.js'

test('console password reset uses the local admin credential without exposing it in arguments or output', async t => {
  const local = await mkdtemp(join(tmpdir(), 'sesswire-console-reset-cli-'))
  const env = { LOCALAPPDATA: local }
  const app = await startSesswire({ env, port: 0 })
  t.after(async () => { await app.close(); await rm(local, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  env.SESSWIRE_URL = app.endpoint
  const output = []
  const errors = []
  const streams = { stdout: { write: value => output.push(value) }, stderr: { write: value => errors.push(value) } }

  const unlocked = await fetch(app.endpoint + '/v1/console/admin/unlock', {
    method: 'POST', headers: { origin: app.endpoint, 'content-type': 'application/json' }, body: JSON.stringify({ password: '9527' })
  })
  const session = (await unlocked.json()).session
  await fetch(app.endpoint + '/v1/console/admin/password/change', {
    method: 'POST', headers: { origin: app.endpoint, 'content-type': 'application/json', 'x-sesswire-console-session': session },
    body: JSON.stringify({ currentPassword: '9527', newPassword: 'custom-cli-reset-passphrase' })
  })
  assert.equal(await runCli(['console', 'password', 'reset'], { env, ...streams }), 0)
  assert.deepEqual(output, ['Local console password reset.\n'])
  assert.deepEqual(errors, [])
  const token = await readFile(localPaths(env).adminTokenPath, 'utf8')
  assert.equal(output.join('').includes(token.trim()), false)

  const next = await fetch(app.endpoint + '/v1/console/admin/unlock', {
    method: 'POST', headers: { origin: app.endpoint, 'content-type': 'application/json' }, body: JSON.stringify({ password: '9527' })
  })
  assert.equal(next.status, 200)
})

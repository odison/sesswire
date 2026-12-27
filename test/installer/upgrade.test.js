import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { withInstallation } from '../../src/installer/releases.js'
import { configure, integrations } from '../../src/installer/products.js'
import { acquireSupervisorLock } from '../../src/runtime/instance-lock.js'
import { inspect, snapshot } from '../../src/installer/database.js'
import { previousRelease, recoverDatabase, upgrade } from '../../src/installer/upgrade.js'

const one = '1.0.0-123456789abc'
const two = '2.0.0-123456789abc'

async function setup(t) {
  const local = await realpath(await mkdtemp(join(tmpdir(), 'sesswire-upgrade-')))
  const root = join(local, 'Sesswire')
  await mkdir(root, { mode: 0o700 })
  t.after(() => rm(local, { recursive: true, force: true, maxRetries: 3 }))
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  const db = new DatabaseSync(join(root, 'router.sqlite'))
  try { db.exec(await readFile(new URL('../fixtures/router-v4.sql', import.meta.url), 'utf8')) } finally { db.close() }
  await withInstallation(root, async paths => {
    for (const id of [one, two]) {
      const dir = join(paths.versions, id)
      await mkdir(dir)
      await writeFile(join(dir, '.installed'), id)
      await writeFile(join(dir, 'package.json'), '{"type":"module"}')
      await cp(resolve(import.meta.dirname, '../../src/core'), join(dir, 'src/core'), { recursive: true })
    }
  })
  const run = (id, values, extra) => withInstallation(root, (paths, state) => upgrade({
    root, paths, state, id, values, port, namespace: 'test', apply: async () => {}, ...extra
  }))
  return { root, run, port }
}

test('an upgrade needs consent, preserves the final snapshot, and restores the old schema after failed startup', async t => {
  const { root, run } = await setup(t)
  const before = await inspect(root)
  await assert.rejects(run(one, {}), /confirm-upgrade/)
  let undone = false
  await assert.rejects(run(one, { 'confirm-upgrade': true }, {
    apply: async () => () => { undone = true }, service: () => { throw new Error('startup failed') }
  }), /startup failed/)
  assert.equal(undone, true)
  assert.deepEqual(await inspect(root), before)
  await withInstallation(root, (paths, state) => assert.equal(state.current, null))
  await run(one, { 'confirm-upgrade': true })
  assert.equal((await inspect(root)).sessionDigest, before.sessionDigest)
})

test('rollback counts new message IDs even when the total is unchanged and requires exact confirmation', async t => {
  const { root, run } = await setup(t)
  await run(one, { 'confirm-upgrade': true })
  const before = await inspect(root)
  await run(two, { 'confirm-upgrade': true })
  const db = new DatabaseSync(join(root, 'router.sqlite'))
  try { db.exec("PRAGMA foreign_keys=OFF; UPDATE messages SET id='new-message' WHERE reply_to IS NOT NULL") } finally { db.close() }
  for (const count of [undefined, '2']) await assert.rejects(run(one, { rollback: true, 'confirm-message-loss': count }), /discard 1 messages/)
  await withInstallation(root, (paths, state) => assert.equal(state.current, two))
  await run(one, { rollback: true, 'confirm-message-loss': '1' })
  assert.deepEqual(await inspect(root), before)
  const restored = new DatabaseSync(join(root, 'router.sqlite'), { readOnly: true })
  try { assert.equal(restored.prepare("SELECT 1 FROM messages WHERE id='new-message'").get(), undefined) }
  finally { restored.close() }
})

test('recovery stops the uncommitted supervisor before reverting its link and restarting the old release', async t => {
  const { root, run, port } = await setup(t)
  await run(one, { 'confirm-upgrade': true })
  const saved = await snapshot(root)
  const before = await inspect(root)
  const app = join(root, 'app')
  const link = join(app, 'current')
  const marker = join(app, 'restore.json')
  await rename(link, join(app, 'current.old'))
  await symlink(join(app, 'versions', two), link, process.platform === 'win32' ? 'junction' : 'dir')
  const entry = { backup: basename(saved), previous: one, release: two, restart: true, phase: 'starting', port }
  const identity = { pid: 1234, started: '638123456789123456', directory: join(app, 'versions', two) }
  await writeFile(join(root, 'supervisor.pid'), '1234')
  const db = new DatabaseSync(join(root, 'router.sqlite'))
  try { db.exec('UPDATE sessions SET shortcode = lower(shortcode)') } finally { db.close() }
  assert.notDeepEqual(await inspect(root), before)
  const candidate = acquireSupervisorLock(join(root, 'router.sqlite'))
  const recover = service => withInstallation(root, async () => {},
    (paths, state, current) => recoverDatabase(root, paths, state, current, service))
  const calls = []
  try {
    for (const bad of [null, { ...identity, pid: 1235 }, { ...identity, started: '' }, { ...identity, directory: root }]) {
      await writeFile(marker, JSON.stringify({ ...entry, candidate: bad }))
      await assert.rejects(recover(() => assert.fail('unverified process')), /Refusing to stop/)
    }
    await writeFile(marker, JSON.stringify({ ...entry, candidate: identity }))
    await assert.rejects(recover(() => { throw new Error('refused stop') }), /refused stop/)
    assert.equal(basename(await realpath(link)), two)
    assert.ok(await readFile(marker))
    await recover(async (action, actualPort, actualIdentity) => {
      if (action === 'stop') assert.deepEqual(actualIdentity, identity)
      calls.push([action, actualPort, basename(await realpath(link))])
      if (action === 'stop') candidate.close()
    })
  } finally { candidate.close() }
  assert.deepEqual(calls, [['stop', port, two], ['start', port, one]])
  assert.deepEqual(await inspect(root), before)
  await assert.rejects(readFile(marker), { code: 'ENOENT' })
  await recover(() => assert.fail('must not restart twice'))
})

test('recovery after the release commit keeps the live process and newer database', async t => {
  const { root, run, port } = await setup(t)
  await run(one, { 'confirm-upgrade': true })
  const state = await run(two, { 'confirm-upgrade': true })
  const marker = join(root, 'app', 'restore.json')
  await writeFile(marker, JSON.stringify({ backup: state.backup, release: two, restart: true, port, namespace: 'test' }))
  const live = acquireSupervisorLock(join(root, 'router.sqlite'))
  try {
    await withInstallation(root, async paths => assert.equal(basename(await realpath(paths.current)), two),
      (paths, state, current) => recoverDatabase(root, paths, state, current, () => assert.fail('already committed')))
  } finally { live.close() }
  await assert.rejects(readFile(marker), { code: 'ENOENT' })
})

test('a running checkout needs an explicit full commit before it can be stopped', async t => {
  const { root } = await setup(t)
  const live = acquireSupervisorLock(join(root, 'router.sqlite'))
  try {
    await withInstallation(root, async (paths, state) => {
      for (const commit of [undefined, 'HEAD', 'abc123']) {
        await assert.rejects(previousRelease(root, paths, state, { 'previous-commit': commit }, root), /previous-commit/)
      }
      assert.equal(state.current, null)
      assert.throws(() => acquireSupervisorLock(join(root, 'router.sqlite')), { code: 'SESSWIRE_SUPERVISOR_RUNNING' })
    })
  } finally { live.close() }
})

test('recovery from a pre-commit interruption needs the exact count of newly received messages', async t => {
  const { root, run, port } = await setup(t)
  await run(one, { 'confirm-upgrade': true })
  const saved = await snapshot(root)
  const app = join(root, 'app')
  const marker = join(app, 'restore.json')
  const link = join(app, 'current')
  await rename(link, join(app, 'current.old'))
  await symlink(join(app, 'versions', two), link, process.platform === 'win32' ? 'junction' : 'dir')
  await writeFile(marker, JSON.stringify({ previous: one, release: two, phase: 'starting', port, backup: basename(saved) }))
  const db = new DatabaseSync(join(root, 'router.sqlite'))
  try { db.exec("PRAGMA foreign_keys=OFF; UPDATE messages SET id='received' WHERE reply_to IS NOT NULL") } finally { db.close() }
  const recover = count => withInstallation(root, async () => {},
    (paths, state, current) => recoverDatabase(root, paths, state, current, undefined, count))
  for (const count of [undefined, '0', '2']) {
    await assert.rejects(recover(count), /discard 1 messages/)
    assert.equal(basename(await realpath(link)), two)
    assert.ok(await readFile(marker))
  }
  await recover('1')
  assert.equal(basename(await realpath(link)), one)
  await assert.rejects(readFile(marker), { code: 'ENOENT' })
})

test('first migration records the verified program before switching and restores it on failure and explicit rollback', async t => {
  const { root, run, port } = await setup(t)
  const app = join(root, 'app')
  const previous = 'previous-' + 'a'.repeat(40)
  const old = join(app, 'versions', previous)
  await rename(join(app, 'versions', one), old)
  await writeFile(join(old, '.installed'), previous)
  const before = await inspect(root)
  const plan = { added: ['codex'] }
  const options = { previous, migration: plan, apply: async () => {
    const journal = JSON.parse(await readFile(join(app, 'restore.json')))
    assert.equal(journal.previous, previous)
    assert.equal(journal.release, two)
    assert.ok(journal.backup)
    assert.equal(journal.candidate, null)
    throw new Error('invalid profile')
  } }
  await assert.rejects(run(two, { 'confirm-upgrade': true }, options), /invalid profile/)
  assert.equal(await realpath(join(app, 'current')), old)
  assert.deepEqual(await inspect(root), before)
  const state = await run(two, { 'confirm-upgrade': true })
  assert.equal(state.previous, previous)
  assert.equal(state.port, port)
  await run(previous, { rollback: true })
  assert.equal(await realpath(join(app, 'current')), old)
})

test('rollback withdraws release-specific settings before switching and undoes both stages in reverse order', async t => {
  const { root, run } = await setup(t)
  const events = []
  const log = async event => { events.push([event, basename(await realpath(join(root, 'app', 'current')))]) }
  const beforeRollback = async () => { await log('withdraw'); return () => log('restore') }
  const apply = async () => { await log('apply'); return () => log('undo') }
  await run(one, { 'confirm-upgrade': true }, { beforeRollback })
  await run(two, { 'confirm-upgrade': true }, { beforeRollback })
  await assert.rejects(run(one, { rollback: true }, {
    beforeRollback, apply, service: () => { throw new Error('startup failed') }
  }), /startup failed/)
  assert.deepEqual(events, [['withdraw', two], ['apply', one], ['undo', two], ['restore', two]])
  events.length = 0
  await run(one, { rollback: true }, { beforeRollback, apply })
  assert.deepEqual(events, [['withdraw', two], ['apply', one]])
})

// Exit the installer process directly so neither catch/finally nor the in-memory
// undo callback can help. The simulated product needs no external CLI or profile.
const interrupt = `
  import { dirname, join } from 'node:path'
  import { startSesswire } from './src/runtime/main.js'
  import { readFile } from 'node:fs/promises'
  import { configure, integrations, migrationChanges } from './src/installer/products.js'
  import { withInstallation } from './src/installer/releases.js'
  import { upgrade } from './src/installer/upgrade.js'
  const [root, id, port, stage] = process.argv.slice(1)
  const rollback = stage.startsWith('rollback-')
  const record = await integrations(root)
  const selection = { install: { codex: { autoJoin: true }, qoder: { autoJoin: false } }, remove: [] }
  const migration = migrationChanges(record, selection)
  await withInstallation(root, (paths, state) => upgrade({
    root, paths, state, id, port: Number(port), namespace: 'test', migration, values: { 'confirm-upgrade': true, rollback },
    beforeRollback: async prepare => {
      const undo = await configure({ root, current: paths.current, record, prepare, selection: { install: {}, remove: ['qoder'] } })
      if (stage === 'rollback-withdrawn') process.exit(73)
      return undo
    },
    apply: async prepare => {
      if (rollback) {
        await configure({ root, current: paths.current, record: await integrations(root), prepare,
          selection: { install: { qoder: { autoJoin: true } }, remove: [] } })
        process.exit(73)
      }
      if (stage === 'marker') {
        await readFile(join(paths.app, 'restore.json'))
        process.exit(73)
      }
      const undo = await configure({ root, selection, record, current: paths.current, prepare,
        run: () => '[{"name":"sesswire"}]' })
      if (stage === 'applied') process.exit(73)
      return undo
    },
    service: async action => {
      if (action !== 'start' || stage !== 'starting') throw new Error('unexpected service command')
      const router = await startSesswire({ env: { LOCALAPPDATA: dirname(root) }, port: Number(port) })
      if (router.databasePath !== join(root, 'router.sqlite')) throw new Error('unexpected database')
      process.exit(73)
    }
  }))
`

for (const stage of ['rollback-withdrawn', 'rollback-applied']) {
  test('rollback restores the original product registration after interruption at ' + stage, async t => {
    const { root, run, port } = await setup(t)
    await run(one, { 'confirm-upgrade': true })
    await run(two, { 'confirm-upgrade': true })
    const current = join(root, 'app', 'current')
    await configure({ root, current, record: await integrations(root), selection: { install: { qoder: { autoJoin: false } }, remove: [] } })
    const original = await integrations(root)
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', interrupt, root, one, String(port), stage],
      { cwd: resolve(import.meta.dirname, '../..'), encoding: 'utf8', env: { ...process.env, LOCALAPPDATA: root } })
    assert.equal(child.status, 73, child.stderr)
    const withdrawn = stage === 'rollback-withdrawn'
    assert.equal(basename(await realpath(current)), withdrawn ? two : one)
    const interrupted = await integrations(root)
    assert.equal(interrupted.data.products.qoder?.autoJoin, withdrawn ? undefined : true)
    if (!withdrawn) assert.notEqual(interrupted.data.changes[0].installationId, original.data.changes[0].installationId)
    const marker = join(root, 'app', 'restore.json')
    const recover = () => withInstallation(root, (paths, state) => assert.equal(state.current, two),
      (paths, state, current) => recoverDatabase(root, paths, state, current))
    if (!withdrawn) {
      // Interrupt between the two undo steps. Recovery must not replay an
      // already undone edit when the earlier backup becomes available again.
      const { withdrawnProducts } = JSON.parse(await readFile(marker))
      const first = join(root, 'backups', withdrawnProducts.backup)
      await rename(first, first + '.saved')
      await assert.rejects(recover(), /Damaged product backup/)
      assert.equal((await integrations(root)).data.products.qoder, undefined)
      assert.equal(JSON.parse(await readFile(marker)).products, null)
      await rename(first + '.saved', first)
    }
    await recover()
    await recover()
    assert.equal((await integrations(root)).original, original.original)
    assert.ok(await readFile(join(root, 'bin', 'sesswire-qoder.mjs')))
    await assert.rejects(readFile(marker), { code: 'ENOENT' })
  })
}

for (const stage of ['marker', 'applied', 'starting', 'repeat']) {
  test('a new installer reverses interrupted product configuration at ' + stage, async t => {
    const { root, run, port } = await setup(t)
    if (stage === 'repeat') await run(one, { 'confirm-upgrade': true })
    const before = await inspect(root)
    const marker = join(root, 'app', 'restore.json')
    const config = join(root, 'config.toml')
    const original = '# private-value\r\n[tui]\r\n'
    await writeFile(config, original)
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', interrupt, root, one, String(port),
      stage === 'repeat' ? 'applied' : stage], { cwd: resolve(import.meta.dirname, '../..'), encoding: 'utf8',
      env: { ...process.env, LOCALAPPDATA: root, CODEX_HOME: root, CLAUDE_CONFIG_DIR: root, COPILOT_HOME: root } })
    assert.equal(child.status, 73, child.stderr)
    const journal = await readFile(marker, 'utf8')
    assert.doesNotMatch(journal, /private-value/)
    if (stage === 'starting') {
      assert.equal(JSON.parse(journal).phase, 'starting')
      assert.ok(await readFile(join(root, 'router.token')))
    }
    const actual = await readFile(config, 'utf8')
    assert.equal(actual.includes('[mcp_servers.sesswire]'), stage !== 'marker')
    assert.equal(actual.includes('tui_extensions_statusline = true'), stage !== 'marker')
    assert.equal(actual.includes('tool = "sesswire_statusline"'), stage !== 'marker')
    // The next invocation must also keep a user's unrelated comment.
    await writeFile(config, '# user\r\n' + actual)
    const recover = () => withInstallation(root, (paths, state) => assert.equal(state.current, stage === 'repeat' ? one : null),
      (paths, state, current) => recoverDatabase(root, paths, state, current))
    const home = process.env.CODEX_HOME
    try {
      process.env.CODEX_HOME = root
      if (stage === 'applied' || stage === 'repeat') {
        const { backup, products } = JSON.parse(journal)
        const directory = join(root, 'backups', products.backup)
        const manifest = join(directory, 'files.json')
        const contents = await readFile(manifest)
        await writeFile(manifest, 'private-damage')
        const live = stage === 'repeat' ? acquireSupervisorLock(join(root, 'router.sqlite')) : null
        try {
          const expectGuidance = () => assert.rejects(recover(), ({ message }) => {
            assert.match(message, /Damaged product backup/)
            assert.ok(message.includes(marker))
            assert.ok(message.includes(directory))
            assert.match(message, /verify.*rerun the installer/i)
            assert.doesNotMatch(message, /private-value|private-damage|mcp_servers/)
            if (live) assert.doesNotMatch(message, /stopped/i)
            else {
              assert.match(message, /router is stopped/i)
              assert.ok(message.includes(join(root, 'backups', backup)))
            }
            return true
          })
          await expectGuidance()
          await rename(directory, directory + '.saved')
          await expectGuidance()
          await writeFile(directory, 'private-damage')
          await expectGuidance()
          await rm(directory)
          await rename(directory + '.saved', directory)
        } finally { live?.close() }
        assert.ok(await readFile(marker))
        assert.equal(await readFile(config, 'utf8'), '# user\r\n' + actual)
        await writeFile(manifest, contents)
      }
      await recover()
      await recover()
    } finally {
      if (home === undefined) delete process.env.CODEX_HOME
      else process.env.CODEX_HOME = home
    }
    assert.equal(await readFile(config, 'utf8'), '# user\r\n' + original)
    for (const file of [marker, join(root, 'bin', 'sesswire-qoder.mjs'), join(root, 'integrations.json')]) {
      await assert.rejects(readFile(file), { code: 'ENOENT' })
    }
    assert.deepEqual(await inspect(root), before)
  })
}

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configure, integrations, migrationChanges, recoverProducts, reverseMigration } from '../../src/installer/products.js'
import { known, installed } from '../../src/installer/plugins.js'
import { readJson } from '../../src/installer/json.js'

const market = 'sesswire-local'
const plugin = 'sesswire@' + market
const enabled = { autoJoin: true }
const install = { codex: enabled, copilot: enabled, claude: { autoJoin: false }, qoder: enabled }
async function fixture(t, { linked = false } = {}) {
  const base = await mkdtemp(join(tmpdir(), 'sesswire products '))
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 3 }))
  const local = linked ? join(base, 'link') : base
  if (linked) {
    await mkdir(join(base, 'real'))
    await symlink(join(base, 'real'), local, 'junction')
  }
  const root = join(local, 'Sesswire')
  const current = join(root, 'app', 'current')
  const env = { CODEX_HOME: join(local, 'code'), COPILOT_HOME: join(local, 'cp'), CLAUDE_CONFIG_DIR: join(local, 'cc'), SESSWIRE_TOKEN: 'private-value' }
  for (const name of [env.CODEX_HOME, env.COPILOT_HOME, env.CLAUDE_CONFIG_DIR]) await mkdir(name)
  const codex = join(env.CODEX_HOME, 'config.toml')
  const copilot = join(env.COPILOT_HOME, 'settings.json')
  const claude = join(env.CLAUDE_CONFIG_DIR, 'settings.json')
  const launcher = join(root, 'bin', 'sesswire-qoder.mjs')
  const warnings = []
  const calls = []
  const run = async (product, args, home) => {
    calls.push(args)
    assert.ok(!Object.values(env).includes(home))
    if (product === 'codex') return (await readFile(join(home, 'config.toml'), 'utf8')).includes('[mcp_servers.sesswire]') ? '[{"name":"sesswire"}]' : '[]'
    const settings = join(home, 'settings.json')
    if (args[1] === 'install') {
      const source = { source: 'directory', path: current }
      await writeFile(settings, JSON.stringify({ experimental: true, extraKnownMarketplaces: { [market]: { source } }, enabledPlugins: { [plugin]: true } }))
      if (product === 'claude') {
        await mkdir(join(home, 'plugins'))
        await writeFile(join(home, known), JSON.stringify({ [market]: { source, installLocation: current, lastUpdated: 'now' } }))
        await writeFile(join(home, installed), JSON.stringify({ version: 2, plugins: { [plugin]: [{ scope: 'user', version: '1', installedAt: 'now', lastUpdated: 'now' }] } }))
      }
    }
    if (args[1] === 'list') {
      const raw = await readFile(settings, 'utf8').catch(() => '')
      if (!readJson(raw).enabledPlugins?.[plugin]) return '[]'
      return JSON.stringify([{ id: plugin, name: 'sesswire', marketplace: market, enabled: true, source: 'live',
        rootPath: join(current, 'src', 'adapters', 'copilot'), readFromFolder: join(current, 'src', 'adapters', 'claude-code') }])
    }
  }
  const apply = async (install, remove = [], options = {}) => configure({ root, current, record: await integrations(root),
    env, run, warn: message => warnings.push(message), selection: { install, remove, experimental: true }, ...options })
  return { root, env, apply, codex, copilot, claude, launcher, calls, warnings }
}

test('selected products, private backups, repeated install, single and complete removal preserve exact input', async t => {
  const { root, apply, codex, copilot, claude, launcher, calls } = await fixture(t)
  const toml = '# preserve\r\n[features]\r\n[tui]'
  const json = '{\n  // keep\n  "experimental" : false, "other": 1,\n}'
  await writeFile(codex, toml)
  await writeFile(copilot, json)
  await apply(install)
  const record = await integrations(root)
  assert.deepEqual(record.data.products, install)
  assert.ok((await readdir(join(root, 'backups'))).length)
  for (const file of [codex, copilot, claude, launcher, record.path]) assert.doesNotMatch(await readFile(file, 'utf8'), /private-value|SESSWIRE_TOKEN/)
  const count = calls.length
  await apply(install)
  assert.equal(calls.length, count)
  assert.equal((await integrations(root)).original, record.original)
  await apply({}, ['codex'])
  assert.equal(await readFile(codex, 'utf8'), toml)
  assert.equal(readJson(await readFile(copilot, 'utf8')).experimental, true)
  await apply({}, ['claude', 'copilot', 'qoder'])
  assert.equal(await readFile(copilot, 'utf8'), json)
  for (const path of [claude, launcher]) await assert.rejects(readFile(path), { code: 'ENOENT' })
  assert.deepEqual((await integrations(root)).data, { version: 1, products: {}, changes: [] })
})

test('validation failure, consent denial and namespace conflict do not replace user files', async t => {
  const { apply, root, codex, copilot } = await fixture(t)
  await writeFile(codex, '# keep')
  await assert.rejects(apply(install, [], { run: () => 'invalid private-value' }), /Codex could not validate/)
  await assert.rejects(apply({}, [], { selection: { install: { copilot: enabled }, remove: [] } }), /consent/)
  await writeFile(copilot, '{"enabledPlugins":{"sesswire@other":true}}')
  await assert.rejects(apply(install), /already has/)
  assert.equal(await readFile(codex, 'utf8'), '# keep')
  assert.equal((await integrations(root)).original, undefined)
})

test('activation failure rolls back and uninstall preserves later changes with a warning', async t => {
  const { apply, root, codex, copilot, warnings } = await fixture(t)
  const undo = await apply(install)
  await undo()
  assert.equal((await integrations(root)).original, undefined)
  await assert.rejects(readFile(codex), { code: 'ENOENT' })
  await apply(install)
  const changed = (await readFile(codex, 'utf8')).replace('"node"', '"custom"')
  await writeFile(codex, changed)
  await writeFile(copilot, (await readFile(copilot, 'utf8')).replace('"experimental": true', '"experimental": false'))
  await apply({}, ['codex', 'copilot'])
  // The modified MCP stays, but the two independent status settings go away.
  assert.equal(await readFile(codex, 'utf8'), changed.slice(0, changed.indexOf('[features]')))
  assert.deepEqual(readJson(await readFile(copilot, 'utf8')), { experimental: false })
  assert.equal(warnings.length, 2)
})

async function migrate(root, apply, install) {
  const selection = { install, remove: [], experimental: true }
  const plan = migrationChanges(await integrations(root), selection)
  await apply({}, [], { selection })
  return JSON.parse(JSON.stringify(plan))
}

test('first migration rollback removes only new products and restores prior auto-join settings', async t => {
  const { root, apply, codex, copilot, claude, launcher } = await fixture(t)
  const original = '{"theme":"dark", "experimental":false}\r\n'
  await writeFile(copilot, original)
  await apply({ codex: { autoJoin: false }, qoder: enabled })
  const before = await integrations(root)
  const plan = await migrate(root, apply, install)
  assert.deepEqual(plan.added, ['copilot', 'claude'])
  assert.deepEqual(plan.updated, { codex: { before: false, after: true } })
  assert.doesNotMatch(JSON.stringify(plan), /private-value|SESSWIRE_TOKEN/)
  const selection = reverseMigration(await integrations(root), plan)
  await apply({}, [], { selection })
  assert.deepEqual((await integrations(root)).data, before.data)
  assert.equal(await readFile(copilot, 'utf8'), original)
  await assert.rejects(readFile(claude), { code: 'ENOENT' })
  for (const file of [codex, launcher]) assert.ok(await readFile(file, 'utf8'))
})

test('migration rollback preserves later auto-join choices, removals and subsequent installs', async t => {
  const { root, apply, warnings, launcher } = await fixture(t)
  await apply({ codex: { autoJoin: false } })
  const plan = await migrate(root, apply, { codex: enabled, copilot: enabled, claude: enabled })
  await apply({ codex: { autoJoin: false }, copilot: { autoJoin: false }, qoder: enabled }, ['claude'])
  const latest = await integrations(root)
  const selection = reverseMigration(latest, plan, message => warnings.push(message))
  await apply({}, [], { selection })
  assert.equal((await integrations(root)).original, latest.original)
  assert.ok(await readFile(launcher, 'utf8'))
  assert.equal(warnings.length, 2)
})

test('reinstalling an identical product breaks ownership of both additions and auto-join changes', async t => {
  const { root, apply, warnings, launcher } = await fixture(t)
  await apply({ codex: { autoJoin: false } })
  const both = { codex: enabled, qoder: enabled }
  const plan = await migrate(root, apply, both)
  await apply({}, ['codex', 'qoder'])
  await apply(both)
  const record = await integrations(root)
  const selection = reverseMigration(record, plan, message => warnings.push(message))
  await apply({}, [], { selection })
  assert.equal((await integrations(root)).original, record.original)
  assert.ok(await readFile(launcher, 'utf8'))
  assert.equal(warnings.length, 2)
})

test('migration rollback removes unchanged entries and preserves a user-modified plugin setting', async t => {
  const { root, apply, warnings, copilot } = await fixture(t)
  const plan = await migrate(root, apply, { copilot: enabled })
  const changed = readJson(await readFile(copilot, 'utf8'))
  changed.enabledPlugins[plugin] = { enabled: true, custom: true }
  changed.theme = 'dark'
  await writeFile(copilot, JSON.stringify(changed))
  const selection = reverseMigration(await integrations(root), plan)
  await apply({}, [], { selection })
  assert.deepEqual(readJson(await readFile(copilot, 'utf8')), { theme: 'dark', enabledPlugins: changed.enabledPlugins })
  assert.equal(warnings.length, 1)
  assert.deepEqual((await integrations(root)).data.products, {})
})

test('migration rollback works with older integration records and retains unrelated product fields', async t => {
  const { root, apply } = await fixture(t)
  await apply({ codex: { autoJoin: false } })
  const { path, data } = await integrations(root)
  delete data.changes[0].installationId
  data.products.codex.extra = 'unchanged'
  await writeFile(path, JSON.stringify(data))
  const plan = await migrate(root, apply, { codex: enabled })
  const selection = reverseMigration(await integrations(root), plan)
  await apply({}, [], { selection })
  assert.deepEqual((await integrations(root)).data, data)
})

test('a partial write before integrations.json can be undone without a running product CLI', async t => {
  const { apply, root, env, codex, copilot, launcher, warnings } = await fixture(t)
  const original = '# private-value\r\n[tui]'
  await writeFile(codex, original)
  let saved
  await apply(install, [], { prepare: async plan => {
    saved = plan
    assert.equal(await readFile(codex, 'utf8'), original)
    assert.equal((await integrations(root)).original, undefined)
  } })
  assert.ok(saved)
  const registry = await integrations(root)
  await rm(registry.path)
  await rm(launcher)
  const changed = readJson(await readFile(copilot, 'utf8'))
  changed.enabledPlugins[plugin] = { custom: true }
  changed.theme = 'dark'
  await writeFile(copilot, JSON.stringify(changed))
  const manifest = join(root, 'backups', saved.backup, 'files.json')
  assert.doesNotMatch(await readFile(manifest, 'utf8'), /private-value/)
  const restore = () => recoverProducts(root, saved, { env, warn: message => warnings.push(message) })
  await restore()
  await restore()
  assert.equal(await readFile(codex, 'utf8'), original)
  assert.deepEqual(readJson(await readFile(copilot, 'utf8')), { theme: 'dark', enabledPlugins: changed.enabledPlugins })
  assert.ok(warnings.some(warning => warning.includes('copilot')))
  for (const path of [join(env.CLAUDE_CONFIG_DIR, 'settings.json'), join(env.CLAUDE_CONFIG_DIR, known),
    join(env.CLAUDE_CONFIG_DIR, installed), registry.path, launcher]) {
    await assert.rejects(readFile(path), { code: 'ENOENT' })
  }
})

test('a damaged product backup or a different profile prevents recovery before any replacement', async t => {
  const { apply, root, env, codex, launcher } = await fixture(t)
  await writeFile(codex, '# before')
  let saved
  await apply({ qoder: enabled, codex: enabled }, [], { prepare: plan => { saved = plan } })
  assert.ok(saved)
  const after = await readFile(codex, 'utf8')
  const other = { ...env, CODEX_HOME: join(root, 'other') }
  await assert.rejects(recoverProducts(root, saved, { env: other }), /profile/i)
  const file = join(root, 'backups', saved.backup, '1.bak')
  await writeFile(file, 'private-value')
  await assert.rejects(recoverProducts(root, saved, { env }), /backup/i)
  assert.equal(await readFile(codex, 'utf8'), after)
  assert.ok(await readFile(launcher))
  await writeFile(file, '# before')
  await recoverProducts(root, saved, { env })
  assert.equal(await readFile(codex, 'utf8'), '# before')
})

test('recovery respects a later registration and restores only unchanged auto-join choices', async t => {
  const { apply, root, env, launcher } = await fixture(t)
  await apply({ codex: { autoJoin: false }, claude: enabled })
  let saved
  await apply({ codex: enabled, claude: { autoJoin: false }, qoder: enabled }, [], { prepare: plan => { saved = plan } })
  assert.ok(saved)
  await apply({ claude: enabled }, ['qoder'])
  await apply({ qoder: enabled })
  const latest = await integrations(root)
  await recoverProducts(root, saved, { env, warn: () => {} })
  const result = await integrations(root)
  assert.deepEqual(result.data.products, { codex: { autoJoin: false }, claude: enabled, qoder: enabled })
  assert.deepEqual(result.data.changes, latest.data.changes)
  assert.ok(await readFile(launcher))
})

test('interrupted removal restores the original integration and launcher byte for byte', async t => {
  const { apply, root, env, launcher } = await fixture(t)
  await apply({ qoder: enabled })
  const before = await integrations(root)
  const command = await readFile(launcher)
  let saved
  await apply({}, ['qoder'], { prepare: plan => { saved = plan } })
  assert.ok(saved)
  await recoverProducts(root, saved, { env })
  assert.equal((await integrations(root)).original, before.original)
  assert.deepEqual(await readFile(launcher), command)
})

test('partial writes are still undone when the user changed a different integration', async t => {
  const { apply, root, env, launcher } = await fixture(t)
  await apply({ codex: enabled })
  const before = await integrations(root)
  let saved
  await apply({ qoder: enabled }, [], { prepare: plan => { saved = plan } })
  before.data.products.codex.autoJoin = false
  await writeFile(before.path, JSON.stringify(before.data))
  await recoverProducts(root, saved, { env })
  await assert.rejects(readFile(launcher), { code: 'ENOENT' })
  assert.deepEqual((await integrations(root)).data, before.data)
})

test('interrupted removal reinstates missing entries alongside newer user settings', async t => {
  const { apply, root, env, codex, copilot, warnings } = await fixture(t, { linked: true })
  await writeFile(codex, '# before\n')
  await apply({ codex: enabled, copilot: enabled })
  const before = await integrations(root)
  let saved
  await apply({}, ['codex', 'copilot'], { prepare: plan => { saved = plan } })
  await writeFile(codex, '# user\n# before\n')
  await writeFile(copilot, '{"theme":"dark","experimental":false}')
  await recoverProducts(root, saved, { env, warn: message => warnings.push(message) })
  assert.equal((await integrations(root)).original, before.original)
  assert.match(await readFile(codex, 'utf8'), /^# user\n# before\n\[mcp_servers\.sesswire\]/)
  const settings = readJson(await readFile(copilot, 'utf8'))
  assert.equal(settings.enabledPlugins[plugin], true)
  assert.equal(settings.theme, 'dark')
  assert.equal(settings.experimental, false)
  assert.ok(warnings.some(warning => warning.includes('copilot')))
  await apply({}, ['codex', 'copilot'])
  assert.equal(await readFile(codex, 'utf8'), '# user\n# before\n')
  assert.deepEqual(readJson(await readFile(copilot, 'utf8')), { theme: 'dark', experimental: false })
})

test('a prepared transaction cannot undo user edits to a file it never reached', async t => {
  const { root, apply, env, copilot } = await fixture(t)
  let saved
  await assert.rejects(apply(install, [], { prepare: plan => {
    saved = plan
    throw new Error('interrupted before any replacement')
  } }), /interrupted/)
  const user = '{"experimental":true,"theme":"dark"}'
  await writeFile(copilot, user)
  await recoverProducts(root, saved, { env })
  assert.equal(await readFile(copilot, 'utf8'), user)
})

test('a replacement refused after a concurrent edit leaves the other writer in control', async t => {
  const { root, apply, env, copilot } = await fixture(t)
  let saved
  const user = '{"experimental":true,"theme":"dark"}'
  await assert.rejects(apply({ copilot: enabled }, [], { prepare: async plan => {
    saved = plan
    await writeFile(copilot, user)
  } }), /changed during installation/)
  await recoverProducts(root, saved, { env })
  assert.equal(await readFile(copilot, 'utf8'), user)
})

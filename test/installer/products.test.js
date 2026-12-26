import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configure, integrations } from '../../src/installer/products.js'
import { known, installed } from '../../src/installer/plugins.js'
import { readJson } from '../../src/installer/json.js'

const market = 'sesswire-local'
const plugin = 'sesswire@' + market
const enabled = { autoJoin: true }
const install = { codex: enabled, copilot: enabled, claude: { autoJoin: false }, qoder: enabled }
async function fixture(t) {
  const local = await mkdtemp(join(tmpdir(), 'sesswire products '))
  t.after(() => rm(local, { recursive: true, force: true, maxRetries: 3 }))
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
  return { root, apply, codex, copilot, claude, launcher, calls, warnings }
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
  assert.equal(await readFile(codex, 'utf8'), changed)
  assert.deepEqual(readJson(await readFile(copilot, 'utf8')), { experimental: false })
  assert.equal(warnings.length, 2)
})

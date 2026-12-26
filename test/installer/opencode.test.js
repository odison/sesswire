import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { configure, integrations, migrationChanges, recoverProducts, reverseMigration } from '../../src/installer/products.js'
import { activate, withInstallation } from '../../src/installer/releases.js'
import { selectProducts } from '../../src/installer/selection.js'

const manual = { opencode: { autoJoin: false } }
const other = { qoder: { autoJoin: false } }
const missing = path => assert.rejects(readFile(path), { code: 'ENOENT' })
const first = '0.1.0-012345abcdef'
const second = '0.1.0-012345abcdee'

async function fixture(t, custom = false) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sw oc # ')))
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 3 }))
  const root = join(base, 'Sesswire')
  const env = { XDG_CONFIG_HOME: join(base, 'config'), SESSWIRE_TOKEN: 'private-value' }
  if (custom) env.OPENCODE_CONFIG_DIR = join(base, 'custom')
  const config = env.OPENCODE_CONFIG_DIR || join(env.XDG_CONFIG_HOME, 'opencode')
  const plugin = join(config, 'plugins', 'sesswire')
  const server = join(plugin, 'server.ts')
  const tui = join(plugin, 'tui.ts')
  const current = join(root, 'app', 'current')
  const adapters = join('src', 'adapters', 'opencode')
  const warnings = []
  const run = t.mock.fn(async (command, args, home) => {
    assert.equal(command, 'opencode')
    assert.deepEqual(args, ['plugin', 'list', '--standalone'])
    const path = join(home, 'config', 'plugins', 'sesswire')
    for (const file of ['server.ts', 'tui.ts']) assert.match(await readFile(join(path, file), 'utf8'), /Plugin.define/)
    return 'ID  VERSION  SOURCE\n-   local    ' + path + '\n'
  })
  const apply = async (install = {}, remove = [], options = {}) => configure({ root, current, env, run,
    record: await integrations(root), selection: { install, remove }, warn: value => warnings.push(value), ...options })
  const change = (id, options) => withInstallation(root, (paths, state) => activate(paths, state, id, {
    check: () => apply({}, [], options)
  }))
  await mkdir(config, { recursive: true })
  await withInstallation(root, async (paths, state) => {
    for (const id of [first, second]) {
      const dir = join(paths.versions, id)
      await cp(join(import.meta.dirname, '../..', adapters), join(dir, adapters), { recursive: true })
      await writeFile(join(dir, '.installed'), id)
    }
    await activate(paths, state, first)
  })
  return { root, config, plugin, server, tui, current, env, change, apply, run, warnings }
}

test('OpenCode installs both local entries, repeats without writes and removes only its own files', async t => {
  const { root, config, server, tui, current, apply, run, plugin } = await fixture(t)
  const json = join(config, 'opencode.jsonc')
  const original = '// keep\r\n{"plugin":["some-other-plugin"], "key":"private-value",}\r\n'
  await writeFile(json, original)
  await mkdir(dirname(plugin))
  const user = join(dirname(plugin), 'other.ts')
  await writeFile(user, 'user plugin')
  await apply({ ...manual, ...other })
  const record = await integrations(root)
  assert.deepEqual(record.data.products, { ...manual, ...other })
  assert.doesNotMatch(record.original, /private-value|SESSWIRE_TOKEN/)
  for (const [file, name] of [[tui, 'window'], [server, 'service']]) {
    const text = await readFile(file, 'utf8')
    assert.ok(text.includes(pathToFileURL(join(current, 'src/adapters/opencode', name + '.js')).href))
    assert.match(text, /from '@opencode\/plugin/)
    assert.doesNotMatch(text, /private-value|SESSWIRE_TOKEN/)
  }
  await apply(manual, [], { prepare: () => assert.fail('redundant write') })
  assert.equal((await integrations(root)).original, record.original)
  assert.equal(run.mock.callCount(), 1)
  const remove = uninstall => selectProducts({ uninstall }, { existing: record.data.products })
  await apply({}, [], { selection: await remove('opencode'), run: () => assert.fail('requires removed CLI') })
  await assert.rejects(realpath(plugin), { code: 'ENOENT' })
  assert.deepEqual((await integrations(root)).data.products, other)
  await apply(manual)
  await apply({}, [], { selection: await remove('all') })
  assert.deepEqual((await integrations(root)).data.products, {})
  await missing(server)
  await missing(tui)
  assert.equal(await readFile(user, 'utf8'), 'user plugin')
  assert.equal(await readFile(json, 'utf8'), original)
})

test('an OpenCode plugin or registration conflict leaves the entire install untouched', async t => {
  const { root, config, plugin, apply, server } = await fixture(t, true)
  await mkdir(plugin, { recursive: true })
  await writeFile(server, 'private-value')
  await assert.rejects(apply({ ...other, ...manual }), /OpenCode.*conflict.*sesswire/i)
  assert.equal(await readFile(server, 'utf8'), 'private-value')
  await missing(join(root, 'bin/sesswire-qoder.mjs'))
  await rm(plugin, { recursive: true })
  for (const file of ['opencode.json', 'tui.jsonc']) {
    const path = join(config, file)
    await writeFile(path, '{"plugin":[["sesswire@latest",{"credential":"private-value"}]]}')
    await assert.rejects(apply(manual), /OpenCode.*conflict.*sesswire/i)
    await rm(path)
  }
  const legacy = join(config, 'plugin')
  await mkdir(legacy)
  await writeFile(join(legacy, 'sesswire.ts'), 'user plugin')
  await assert.rejects(apply(manual), /OpenCode.*conflict.*sesswire/i)
  await rm(join(legacy, 'sesswire.ts'))
  await writeFile(plugin + '.js', 'user plugin')
  await assert.rejects(apply(manual), /OpenCode.*conflict.*sesswire/i)
  assert.equal((await integrations(root)).original, undefined)
})

test('OpenCode inline registrations are checked without disclosing settings', async t => {
  const { env, apply, server, root } = await fixture(t)
  for (const content of ['{"plugin":["sesswire@latest"],"secret":"private-value"}', '{"secret":"private-value"']) {
    env.OPENCODE_CONFIG_CONTENT = content
    await assert.rejects(apply(manual), error => {
      assert.match(error.message, /conflict.*OPENCODE_CONFIG_CONTENT/i)
      assert.doesNotMatch(error.message, /private-value/)
      return true
    })
    await missing(server)
    assert.equal((await integrations(root)).original, undefined)
  }
})

test('OpenCode validation rejects missing candidates before writes without exposing CLI output', async t => {
  const { root, server, apply } = await fixture(t)
  await assert.rejects(apply(manual, [], { run: () => 'private-value' }), /OpenCode.*validate/i)
  await missing(server)
  assert.equal((await integrations(root)).original, undefined)
})

test('OpenCode upgrade and rollback refresh only changed entry points through current', async t => {
  const { change, root, apply, current, server, tui, run } = await fixture(t, true)
  await apply(manual)
  const before = await readFile(tui, 'utf8')
  const source = join(root, 'app/versions', second, 'src/adapters/opencode/tui.ts')
  await writeFile(source, (await readFile(source, 'utf8')) + '\n// version two\n')
  await change(second)
  assert.equal(await readFile(tui, 'utf8'), before + '\n// version two\n')
  assert.equal(await realpath(current), join(root, 'app/versions', second))
  await change(first)
  assert.equal(await readFile(tui, 'utf8'), before)
  assert.equal(run.mock.callCount(), 3)
  await writeFile(server, 'custom')
  await assert.rejects(change(second), /OpenCode.*conflict/i)
  assert.equal(await realpath(current), join(root, 'app/versions', first))
  assert.equal(await readFile(server, 'utf8'), 'custom')
  await apply({}, ['opencode'])
  await missing(tui)
  assert.equal(await readFile(server, 'utf8'), 'custom')
})

test('OpenCode rollback to a pre-adapter release removes owned entries and preserves user edits', async t => {
  const { apply, change, root, tui, server, warnings } = await fixture(t)
  await change(second)
  await apply({ ...other, ...manual })
  await rm(join(root, 'app/versions', first, 'src/adapters/opencode'), { recursive: true })
  await assert.rejects(change(first), /OpenCode.*missing/i)
  assert.match(await readFile(server, 'utf8'), /Plugin.define/)
  await writeFile(tui, 'user modified')
  await change(first, { rollback: true })
  await missing(server)
  assert.equal(await readFile(tui, 'utf8'), 'user modified')
  assert.deepEqual((await integrations(root)).data.products, other)
  assert.match(warnings.join(' '), /preserved.*opencode/i)
})

test('OpenCode recovery restores the matching entry records while keeping unrelated changes', async t => {
  const { apply, root, env, tui, change } = await fixture(t)
  await apply({ ...manual, ...other })
  const original = await readFile(tui, 'utf8')
  const before = await integrations(root)
  const source = join(root, 'app/versions', second, 'src/adapters/opencode/tui.ts')
  await writeFile(source, (await readFile(source, 'utf8')) + '\n// version two\n')
  let saved
  await change(second, { prepare: value => { saved = value } })
  const record = await integrations(root)
  record.data.products.qoder.autoJoin = true
  await writeFile(record.path, JSON.stringify(record.data))
  await recoverProducts(root, saved, { env })
  assert.equal(await readFile(tui, 'utf8'), original)
  const recovered = await integrations(root)
  assert.equal(recovered.data.products.qoder.autoJoin, true)
  assert.deepEqual(recovered.data.changes, before.data.changes)
  await apply({}, ['opencode'])
  await missing(tui)
})

test('OpenCode migration rollback, partial writes and interrupted uninstalls respect newer edits', async t => {
  const { apply, env, root, server, tui, warnings } = await fixture(t)
  const selection = { install: manual, remove: [] }
  const plan = migrationChanges(await integrations(root), selection)
  let saved
  const prepare = value => { saved = value }
  await apply({}, [], { selection, prepare })
  const record = await integrations(root)
  await apply({}, [], { selection: reverseMigration(record, plan), prepare })
  await missing(tui)
  await missing(server)
  const recover = () => recoverProducts(root, saved, { env, warn: message => warnings.push(message) })
  await recover()
  assert.equal((await integrations(root)).original, record.original)
  assert.match(await readFile(server, 'utf8'), /Plugin.define/)
  await apply({}, ['opencode'], { prepare })
  await mkdir(dirname(server), { recursive: true })
  await writeFile(server, 'mine')
  await recover()
  assert.equal(await readFile(server, 'utf8'), 'mine')
  assert.match(await readFile(tui, 'utf8'), /Plugin.define/)
  assert.match(warnings.join(' '), /preserved.*opencode/i)
  await apply({}, ['opencode'])
  await rm(server)
  await rm(dirname(server), { recursive: true, force: true })
  await apply(manual, [], { prepare })
  await rm(tui)
  await rm(record.path)
  await writeFile(join(root, 'backups', saved.backup, 'writing'), '0')
  await recover()
  await recover()
  await missing(server)
  await missing(tui)
})

test('OpenCode uninstall protects the original profile and files added or emptied by the user', async t => {
  const { root, apply, server, tui, plugin, env, warnings } = await fixture(t)
  await apply(manual)
  await assert.rejects(apply({}, ['opencode'], { env: { ...env, OPENCODE_CONFIG_DIR: join(root, 'other') } }), /profile changed/i)
  await writeFile(server, '')
  const otherPlugin = join(plugin, 'notes.txt')
  await writeFile(otherPlugin, 'keep')
  await apply({}, ['opencode'])
  await missing(tui)
  assert.equal(await readFile(server, 'utf8'), '')
  assert.equal(await readFile(otherPlugin, 'utf8'), 'keep')
  assert.match(warnings.join(' '), /preserved.*opencode/i)
})

test('an OpenCode plugin directory link cannot redirect installation or recovery', async t => {
  const { root, env, apply, plugin, server } = await fixture(t)
  const moved = join(root, 'moved')
  let saved
  await apply(manual, [], { prepare: value => { saved = value } })
  await rename(plugin, moved)
  await symlink(moved, plugin, 'junction')
  await assert.rejects(recoverProducts(root, saved, { env }), /OpenCode.*link|OpenCode.*conflict/i)
  await assert.rejects(apply({}, ['opencode']), /OpenCode.*link|OpenCode.*conflict/i)
  assert.match(await readFile(server, 'utf8'), /Plugin.define/)
})

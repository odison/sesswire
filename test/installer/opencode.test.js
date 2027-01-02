import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import toml from 'toml'
import { configure, integrations, migrationChanges, recoverProducts, reverseMigration, withdrawIncompatible } from '../../src/installer/products.js'
import { activate, withInstallation } from '../../src/installer/releases.js'
import { snapshot } from '../../src/installer/database.js'
import { applyProducts, recoverDatabase } from '../../src/installer/upgrade.js'
import { selectProducts } from '../../src/installer/selection.js'
import { desktopDirectory, supportsDesktop } from '../../src/installer/opencode-desktop.js'

const manual = { opencode: { autoJoin: false } }
const other = { qoder: { autoJoin: false } }
const missing = path => assert.rejects(readFile(path), { code: 'ENOENT' })
const first = '0.1.0-012345abcdef'
const second = '0.2.0-rc.1-012345abcdee'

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
      const version = id.slice(0, id.lastIndexOf('-'))
      await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'sesswire', version }))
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
  assert.equal(run.mock.callCount(), 2)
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
  await assert.rejects(apply(manual), /OpenCode.*conflict/i)
  await change(second)
  assert.equal(await realpath(current), join(root, 'app/versions', second))
  assert.equal(await readFile(server, 'utf8'), 'custom')
  await apply({}, ['opencode'])
  await missing(tui)
  assert.equal(await readFile(server, 'utf8'), 'custom')
})

for (const issue of ['edited file', 'deleted file', 'missing CLI', 'invalid JSON', 'duplicate registration', 'linked directory']) {
  test('OpenCode ' + issue + ' blocks explicit setup only, not other products, upgrade, rollback or recovery', async t => {
    const { apply, config, current, change, root, plugin, server, tui, warnings, run } = await fixture(t)
    await apply(manual)
    const original = await integrations(root)
    const settings = join(config, 'opencode.json')
    const source = join(root, 'app/versions', second, 'src/adapters/opencode/tui.ts')
    await writeFile(source, (await readFile(source, 'utf8')) + '\n// candidate\n')
    if (issue === 'edited file') await writeFile(server, 'my plugin')
    if (issue === 'deleted file') await rm(tui)
    if (issue === 'missing CLI') run.mock.mockImplementation(() => { throw new Error('Could not run the opencode CLI') })
    if (issue === 'invalid JSON') await writeFile(settings, '{"secret":"private-value"')
    if (issue === 'duplicate registration') await writeFile(settings, '{"plugin":["sesswire@latest"]}')
    if (issue === 'linked directory') {
      const moved = join(root, 'moved')
      await rename(plugin, moved)
      await symlink(moved, plugin, 'junction')
    }
    const contents = () => Promise.all([server, tui, settings].map(path => readFile(path).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })))
    const before = await contents()
    const unchanged = async version => {
      assert.equal(basename(await realpath(current)), version)
      assert.deepEqual(await contents(), before)
      const { data } = await integrations(root)
      assert.deepEqual(data.products.opencode, manual.opencode)
      assert.deepEqual(data.changes.filter(item => item.product === 'opencode'), original.data.changes)
      const warning = warnings.pop()
      assert.match(warning, /OpenCode.*-Uninstall opencode.*reinstall/i)
      assert.doesNotMatch(warning, /private-value/)
    }
    await change(second)
    await unchanged(second)
    await change(first, { rollback: true })
    await unchanged(first)
    const selection = { install: other, remove: [] }
    const migration = migrationChanges(original, selection)
    await apply({}, [], { selection })
    assert.deepEqual((await integrations(root)).data.products.qoder, other.qoder)
    await unchanged(first)

    // Pre-journal releases use the migration plan to undo a partial install.
    const marker = join(root, 'app/restore.json')
    await writeFile(marker, JSON.stringify({ previous: first, release: second, phase: 'migrating',
      backup: basename(await snapshot(root)), migration }))
    await withInstallation(root, () => {}, (paths, state, active) =>
      recoverDatabase(root, paths, state, active, undefined, undefined, async plan =>
        apply({}, [], { selection: reverseMigration(await integrations(root), plan), rollback: true })))
    await missing(marker)
    await missing(join(root, 'bin/sesswire-qoder.mjs'))
    await unchanged(first)
    const explicit = await selectProducts({ products: 'opencode' }, { existing: manual })
    await assert.rejects(apply({}, [], { selection: explicit }), /opencode.*(conflict|CLI)/i)
    assert.deepEqual(await contents(), before)
    assert.equal((await integrations(root)).original, original.original)
  })
}

test('OpenCode rollback to a pre-adapter release removes only an intact integration', async t => {
  const { apply, change, root, tui, server, warnings } = await fixture(t)
  await change(second)
  await apply({ ...other, ...manual })
  await rm(join(root, 'app/versions', first, 'src/adapters/opencode'), { recursive: true })
  const original = await readFile(tui)
  const registered = await integrations(root)
  await writeFile(tui, 'user modified')
  await change(first, { rollback: true })
  assert.match(await readFile(server, 'utf8'), /Plugin.define/)
  assert.equal(await readFile(tui, 'utf8'), 'user modified')
  assert.equal((await integrations(root)).original, registered.original)
  assert.match(warnings.join(' '), /-Uninstall opencode/i)
  await writeFile(tui, original)
  await change(first, { rollback: true })
  await missing(server)
  await missing(tui)
  assert.deepEqual((await integrations(root)).data.products, other)
})

for (const issue of ['edited file', 'deleted file', 'missing CLI', 'linked directory']) {
  test('interrupted OpenCode refresh preserves both entries and their registration on ' + issue, async t => {
    const { apply, change, root, server, tui, plugin, env, run } = await fixture(t)
    await apply(manual)
    const source = join(root, 'app/versions', second, 'src/adapters/opencode/tui.ts')
    await writeFile(source, (await readFile(source, 'utf8')) + '\n// candidate\n')
    let saved
    await change(second, { selection: { install: other, remove: [] }, prepare: value => { saved = value } })
    const candidate = await integrations(root)
    const text = await readFile(tui)
    if (issue === 'edited file') await writeFile(server, 'mine')
    if (issue === 'deleted file') await rm(server)
    if (issue === 'missing CLI') run.mock.mockImplementation(() => { throw new Error('Could not run the opencode CLI') })
    if (issue === 'linked directory') {
      const moved = join(root, 'moved')
      await rename(plugin, moved)
      await symlink(moved, plugin, 'junction')
    }
    const warnings = []
    await recoverProducts(root, saved, { env, run, warn: message => warnings.push(message) })
    assert.match(warnings.join(' '), /OpenCode.*-Uninstall opencode.*reinstall/i)
    await missing(join(root, 'bin/sesswire-qoder.mjs'))
    const { data } = await integrations(root)
    assert.deepEqual(data.products, manual)
    assert.deepEqual(data.changes, candidate.data.changes.filter(item => item.product === 'opencode'))
    assert.deepEqual(await readFile(tui), text)
    if (issue === 'deleted file') await missing(server)
    if (issue === 'edited file') assert.equal(await readFile(server, 'utf8'), 'mine')
  })
}

test('OpenCode recovery restores the matching entry records while keeping unrelated changes', async t => {
  const { apply, root, env, tui, change, run } = await fixture(t)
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
  await recoverProducts(root, saved, { env, run })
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
  const before = await integrations(root)
  const warnings = []
  await recoverProducts(root, saved, { env, warn: message => warnings.push(message) })
  assert.match(warnings.join(' '), /-Uninstall opencode/i)
  assert.equal((await integrations(root)).original, before.original)
  await assert.rejects(apply(manual), /OpenCode.*link|OpenCode.*conflict/i)
  await assert.rejects(apply({}, ['opencode']), /OpenCode.*link|OpenCode.*conflict/i)
  assert.match(await readFile(server, 'utf8'), /Plugin.define/)
})

const desktop = 'opencode-desktop'
const both = { ...manual, [desktop]: { autoJoin: false } }
async function desktopFixture(t, rooted = false) {
  const f = await fixture(t)
  f.env.HOME = f.env.USERPROFILE = join(f.root, 'user')
  f.env.APPDATA = process.platform === 'darwin' ? join(f.env.HOME, 'Library/Application Support') : join(f.root, 'roaming')
  if (rooted) f.env.RUNE_DIRS_ROOT = join(f.root, 'sandbox')
  const profile = rooted ? join(f.env.RUNE_DIRS_ROOT, 'data/rune-opencode') : join(f.env.APPDATA, 'rune-opencode.stable')
  const directory = join(profile, 'plugins/sesswire-desktop')
  return { ...f, profile, directory, init: join(directory, 'init.js'), manifest: join(directory, 'plugin.toml') }
}

test('macOS adds Desktop to CLI, refreshes, recovers and uninstalls only the window plugin', async t => {
  const { root, env, apply, change, server, tui, current, run } = await fixture(t)
  const mac = { platform: 'darwin' }
  env.HOME = join(root, 'Mac 用户')
  const profile = join(env.HOME, 'Library/Application Support/rune-opencode.stable')
  const directory = join(profile, 'plugins/sesswire-desktop')
  const init = join(directory, 'init.js')
  const manifest = join(directory, 'plugin.toml')
  await apply(manual)
  await change(second, mac)
  await missing(init)
  const cli = await integrations(root)
  let plan
  await apply(both, [], { ...mac, prepare: p => { plan = p } })
  assert.equal(toml.parse(await readFile(manifest, 'utf8')).version, '0.2.0-rc.1')
  assert.ok((await readFile(init, 'utf8')).includes(JSON.stringify(join(current, 'src/adapters/opencode/desktop-helper.js'))))
  assert.deepEqual((await integrations(root)).data.products, both)
  await apply(both, [], { ...mac, prepare: () => assert.fail('repeat install wrote files') })
  await recoverProducts(root, plan, { ...mac, env, run })
  assert.equal((await integrations(root)).original, cli.original)
  await missing(manifest)
  await apply(both, [], mac)
  await change(first, { ...mac, rollback: true })
  assert.equal(toml.parse(await readFile(manifest, 'utf8')).version, '0.1.0')
  await assert.rejects(apply({}, [desktop], { ...mac, env: { ...env, HOME: root } }), /profile changed/i)
  await apply({}, [desktop], mac)
  await missing(init)
  await missing(manifest)
  for (const path of [server, tui]) assert.match(await readFile(path, 'utf8'), /Plugin.define/)
  assert.deepEqual((await integrations(root)).data.products, manual)
})

test('macOS checks the native profile and CLI fallback for duplicate Desktop registrations', async t => {
  const { root, env, apply, server } = await fixture(t)
  env.HOME = join(root, 'home')
  env.APPDATA = join(root, 'not-mac')
  const base = join(env.HOME, 'Library/Application Support')
  const folder = join(base, 'rune-opencode.stable/plugins/sesswire-desktop')
  assert.equal(desktopDirectory(env, 'darwin'), folder)
  assert.throws(() => desktopDirectory({ HOME: 'relative' }, 'darwin'), /absolute/)
  assert.throws(() => desktopDirectory({}, 'darwin'), /HOME/)
  assert.equal(desktopDirectory({ RUNE_DIRS_ROOT: root }, 'darwin'), join(root, 'data/rune-opencode/plugins/sesswire-desktop'))
  for (const parent of [join(env.HOME, '.config/opencode/plugins'), join(base, 'rune-opencode/plugins'),
    join(base, 'rune-opencode.stable/plugins-override')]) {
    const dir = join(parent, 'other')
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'plugin.toml')
    await writeFile(file, 'id = "sesswire-desktop"')
    await assert.rejects(apply(both, [], { platform: 'darwin' }), /duplicate manifest ID/)
    await missing(server)
    await rm(file)
  }
})

test('macOS refuses a redirected Library and gives shell instructions if Desktop refresh is skipped', async t => {
  const { root, env, apply, warnings, server } = await fixture(t)
  const mac = { platform: 'darwin' }
  env.HOME = join(root, 'home')
  const library = join(env.HOME, 'Library')
  const target = join(root, 'other')
  await mkdir(env.HOME)
  await mkdir(target)
  await symlink(target, library, 'junction')
  await assert.rejects(apply(both, [], mac), /link|conflict/i)
  await missing(server)
  await rm(library, { recursive: true })
  await apply(both, [], mac)
  await writeFile(server, 'edited')
  await apply({}, [], mac)
  assert.match(warnings.at(-1), /--products opencode-desktop/)
})

test('Desktop adds a separate window plugin to an existing CLI and keeps its stable current path', async t => {
  const { root, apply, current, server, init, manifest, directory, env } = await desktopFixture(t)
  await apply(manual)
  const prior = await integrations(root)
  await apply()
  await missing(init)
  const selection = { install: both, remove: [] }
  const plan = migrationChanges(prior, selection)
  assert.deepEqual(plan.added, [desktop])
  await apply({}, [], { selection })
  const record = await integrations(root)
  assert.deepEqual(record.data.products, both)
  assert.deepEqual(record.data.changes.slice(0, 2), prior.data.changes)
  const code = await readFile(init, 'utf8')
  assert.ok(code.includes(JSON.stringify(join(current, 'src/adapters/opencode/desktop-helper.js'))))
  assert.ok(code.includes(JSON.stringify(process.execPath)))
  assert.doesNotMatch(code, /SESSWIRE_HELPER_SPEC|private-value|versions[\\/]/)
  assert.match(await readFile(manifest, 'utf8'), /capabilities = \["process", "server-write"\]/)
  await apply(both, [], { prepare: () => assert.fail('repeat wrote files') })
  await apply({}, [], { selection: reverseMigration(record, plan) })
  assert.equal((await integrations(root)).original, prior.original)
  await assert.rejects(realpath(directory), { code: 'ENOENT' })
  assert.match(await readFile(server, 'utf8'), /Plugin.define/)
  await apply(both)
  const reinstall = await integrations(root)
  assert.deepEqual(reverseMigration(reinstall, plan, () => {}).remove, [])
  await assert.rejects(apply({}, [desktop], { env: { ...env, HOME: root, APPDATA: join(root, 'elsewhere') } }), /profile changed/i)
  await apply({}, [], { selection: await selectProducts({ uninstall: 'opencode' }, { existing: both }) })
  await missing(init)
  await missing(manifest)
  await missing(server)
  assert.deepEqual((await integrations(root)).data.products, {})
})

test('Desktop respects the isolated Rune data root and removes the manifest first without a CLI', async t => {
  const { root, apply, init, manifest, directory, env, server } = await desktopFixture(t, true)
  await apply(both)
  await missing(join(env.APPDATA, 'rune-opencode.stable/plugins/sesswire-desktop/init.js'))
  const old = await integrations(root)
  const contents = await readFile(init)
  let saved
  await apply({}, [desktop], { prepare: plan => { saved = plan }, run: () => assert.fail('requires CLI') })
  const files = JSON.parse(await readFile(join(root, 'backups', saved.backup, 'files.json'))).files
  assert.deepEqual(files.slice(0, 2).map(file => file.path), [manifest, init])
  await recoverProducts(root, saved, { env })
  assert.deepEqual(await readFile(init), contents)
  assert.equal((await integrations(root)).original, old.original)
  await writeFile(init, 'my edits')
  await writeFile(join(directory, 'notes'), 'keep')
  await apply({}, [desktop])
  await missing(manifest)
  assert.equal(await readFile(init, 'utf8'), 'my edits')
  assert.equal(await readFile(join(directory, 'notes'), 'utf8'), 'keep')
  assert.match(await readFile(server, 'utf8'), /Plugin.define/)
})

test('Desktop checks the CLI, candidate and conflicting manifests before writing any product', async t => {
  const { root, apply, profile, init, server, directory, current } = await desktopFixture(t)
  const setup = () => apply({ ...other, ...both })
  await mkdir(directory, { recursive: true })
  await writeFile(init, 'my plugin')
  await assert.rejects(setup(), /Desktop.*conflict/i)
  await missing(server)
  await missing(join(root, 'bin/sesswire-qoder.mjs'))
  await rm(directory, { recursive: true })
  for (const folder of ['plugins', 'plugins-override']) {
    const other = join(profile, folder, 'other')
    await mkdir(other, { recursive: true })
    await writeFile(join(other, 'plugin.toml'), "id='sesswire-desktop' # comment\n")
    await assert.rejects(setup(), /Desktop.*conflict/i)
    await missing(init)
    await rm(other, { recursive: true })
  }
  await rm(join(current, 'src/adapters/opencode/desktop-helper.js'))
  await assert.rejects(setup(), /Desktop.*missing/i)
  await missing(server)
  await apply(manual)
  await writeFile(server, 'user modified')
  await assert.rejects(apply(both), /OpenCode.*conflict/i)
  await missing(init)
})

test('Desktop manifest follows the selected release through upgrade and rollback', async t => {
  const { apply, manifest, change } = await desktopFixture(t)
  const version = async () => toml.parse(await readFile(manifest, 'utf8')).version
  await apply(both)
  assert.equal(await version(), '0.1.0')
  await change(second)
  assert.equal(await version(), '0.2.0-rc.1')
  await change(first, { rollback: true })
  assert.equal(await version(), '0.1.0')
})

test('Desktop rejects invalid release metadata before writing either plugin', async t => {
  const { apply, current, manifest, init, server } = await desktopFixture(t)
  await writeFile(join(current, 'package.json'), JSON.stringify({ name: 'sesswire', version: '1.0.0"\nextra = "x' }))
  await assert.rejects(apply(both), /Invalid Sesswire release/)
  await missing(manifest)
  await missing(init)
  await missing(server)
})

test('Desktop upgrades and rolls back through current, preserving edited pairs during automatic refresh and recovery', async t => {
  const { root, apply, init, manifest, change, warnings, env, run } = await desktopFixture(t)
  await apply(both)
  const before = await readFile(init, 'utf8')
  const source = join(root, 'app/versions', second, 'src/adapters/opencode/desktop-window.cjs')
  await writeFile(source, await readFile(source, 'utf8') + '\n// new window\n')
  await change(second)
  assert.equal(await readFile(init, 'utf8'), before + '\n// new window\n')
  await change(first, { rollback: true })
  assert.equal(await readFile(init, 'utf8'), before)
  let saved
  await change(second, { selection: { install: other, remove: [] }, prepare: value => { saved = value } })
  const updated = await integrations(root)
  await writeFile(manifest, 'changed')
  await recoverProducts(root, saved, { env, run, warn: msg => warnings.push(msg) })
  await missing(join(root, 'bin/sesswire-qoder.mjs'))
  assert.deepEqual((await integrations(root)).data.changes, updated.data.changes.filter(c => c.product !== 'qoder'))
  await assert.rejects(apply(both), /Desktop.*conflict/i)
  await change(first, { rollback: true })
  assert.equal(await readFile(init, 'utf8'), before + '\n// new window\n')
  assert.equal(await readFile(manifest, 'utf8'), 'changed')
  assert.match(warnings.join(' '), /Skipped OpenCode Desktop/)
})

for (const priorCli of [false, true]) for (const edited of [false, true]) {
  test('Desktop failed first install with ' + (priorCli ? 'existing' : 'new') + ' CLI and ' +
    (edited ? 'edited' : 'unchanged') + ' manifest', async t => {
    const { root, apply, init, manifest, directory, server, tui, env, config } = await desktopFixture(t, true)
    // applyProducts reopens the journal with the installer's process environment.
    const original = process.env
    process.env = { ...original, OPENCODE_CONFIG_DIR: config, RUNE_DIRS_ROOT: env.RUNE_DIRS_ROOT }
    t.after(() => { process.env = original })
    const warnings = t.mock.method(console, 'warn', () => {})
    if (priorCli) await apply(manual)
    const before = await integrations(root)
    const cli = () => Promise.all([server, tui].map(file => readFile(file)))
    const existing = priorCli && await cli()
    let entry, custom
    await assert.rejects(withInstallation(root, paths => applyProducts(root, paths,
      prepare => apply({ ...both, ...other }, [], { prepare }), async () => {
        entry = await readFile(init)
        custom = await readFile(manifest, 'utf8') + '# private-value\n'
        if (edited) await writeFile(manifest, custom)
        throw new Error('finish failed')
      })), /finish failed/)
    await missing(join(root, 'app/restore.json'))
    await missing(join(root, 'bin/sesswire-qoder.mjs'))
    assert.equal((await integrations(root)).original, before.original)
    if (priorCli) assert.deepEqual(await cli(), existing)
    else { await missing(server); await missing(tui) }
    if (edited) {
      assert.equal(await readFile(manifest, 'utf8'), custom)
      assert.deepEqual(await readFile(init), entry)
      const log = warnings.mock.calls.map(call => call.arguments[0]).join(' ')
      assert.match(log, /Preserved.*plugin.toml.*init.js/i)
      assert.doesNotMatch(log, /private-value/)
      await assert.rejects(apply(both), /Desktop.*conflict/i)
      await rename(directory, join(root, 'custom-plugin'))
    } else {
      await missing(init)
      await missing(manifest)
    }
    await apply(both)
    assert.deepEqual((await integrations(root)).data.products, both)
  })
}

test('Desktop recovery preserves a custom manifest and entry before the first registration was written', async t => {
  const { root, apply, env, manifest, init, server, tui } = await desktopFixture(t)
  let saved
  await apply(both, [], { prepare: plan => { saved = plan } })
  const entry = await readFile(init)
  const custom = await readFile(manifest, 'utf8') + '# edited\n'
  await writeFile(manifest, custom)
  await rm((await integrations(root)).path)
  await writeFile(join(root, 'backups', saved.backup, 'writing'), '3')
  for (let i = 0; i < 2; i++) {
    await recoverProducts(root, saved, { env, warn: () => {} })
    assert.equal((await integrations(root)).original, undefined)
    assert.equal(await readFile(manifest, 'utf8'), custom)
    assert.deepEqual(await readFile(init), entry)
    await missing(server)
    await missing(tui)
  }
})

test('Desktop immediate undo leaves the entry for a concurrent manifest it did not write', async t => {
  const { root, apply, directory, manifest, init, server } = await desktopFixture(t)
  const custom = 'entry = "init.js"\n'
  await assert.rejects(apply(both, [], { prepare: async () => {
    await mkdir(directory, { recursive: true })
    await writeFile(manifest, custom)
  } }), /changed during installation/)
  assert.equal(await readFile(manifest, 'utf8'), custom)
  assert.match(await readFile(init, 'utf8'), /defineWindow/)
  await missing(server)
  assert.equal((await integrations(root)).original, undefined)
})

test('Desktop interrupted installation rolls back only attempted files and never follows a redirected profile', async t => {
  const { root, apply, init, manifest, env, profile, warnings } = await desktopFixture(t)
  await apply(manual)
  const original = await integrations(root)
  let saved
  const prepare = value => { saved = value }
  await apply(both, [], { prepare })
  await rm(manifest)
  await writeFile(original.path, original.original)
  await writeFile(join(root, 'backups', saved.backup, 'writing'), '0')
  await recoverProducts(root, saved, { env })
  await missing(init)
  await apply(both, [], { prepare })
  const candidate = await integrations(root)
  const moved = join(root, 'redirected')
  await rename(profile, moved)
  await symlink(moved, profile, 'junction')
  await recoverProducts(root, saved, { env, warn: msg => warnings.push(msg) })
  assert.equal((await integrations(root)).original, candidate.original)
  await assert.rejects(apply({}, [desktop]), /link|conflict/i)
  await assert.rejects(apply(both), /link|conflict/i)
  assert.match(await readFile(init, 'utf8'), /defineWindow/)
  assert.match(warnings.join(' '), /Skipped OpenCode Desktop/)
})

test('rollback withdraws Desktop before switching to a release with a helper but no registry support', async t => {
  const { root, apply, init, manifest, env, current, server } = await desktopFixture(t)
  await apply(both)
  const record = await integrations(root)
  const target = join(root, 'app/versions', second)
  const plans = []
  const withdraw = () => withdrawIncompatible({ root, current, target, env, record, prepare: plan => plans.push(plan) })
  await withdraw()
  assert.equal(plans.length, 1)
  await missing(manifest)
  await missing(init)
  assert.deepEqual((await integrations(root)).data.products, manual)
  assert.match(await readFile(server, 'utf8'), /Plugin.define/)
  await recoverProducts(root, plans[0], { env })
  assert.equal((await integrations(root)).original, record.original)
  assert.match(await readFile(init, 'utf8'), /defineWindow/)
  await writeFile(init, 'modified')
  await assert.rejects(withdraw(), /Desktop.*conflict/i)
  assert.equal((await integrations(root)).original, record.original)
  await mkdir(join(target, 'src/installer'))
  await writeFile(join(target, 'src/installer/opencode-desktop.js'), '// supported')
  assert.equal(await supportsDesktop(target, 'win32'), true)
  assert.equal(await supportsDesktop(target, 'darwin'), false)
  await writeFile(join(target, 'src/installer/opencode-macos.js'), '// macOS support')
  assert.equal(await supportsDesktop(target, 'darwin'), true)
  await withdraw()
  assert.equal(plans.length, 1)
})

test('macOS rollback to 0.4.0 withdraws only Desktop and can recover both window files', async t => {
  const { root, current, env, apply, server, tui, run } = await fixture(t)
  const platform = 'darwin'
  env.HOME = join(root, 'home')
  const directory = desktopDirectory(env, platform)
  const target = join(root, 'app/versions', second)
  await mkdir(join(target, 'src/installer'))
  await writeFile(join(target, 'src/installer/opencode-desktop.js'), '// Windows only')
  const contents = paths => Promise.all(paths.map(path => readFile(path)))
  await apply(manual, [], { platform })
  const cli = await integrations(root)
  const cliFiles = await contents([server, tui])
  await apply(both, [], { platform })
  const record = await integrations(root)
  const files = ['init.js', 'plugin.toml'].map(name => join(directory, name))
  const desktopFiles = await contents(files)
  let plan
  await withdrawIncompatible({ root, current, target, env, platform, record, prepare: value => { plan = value } })
  for (const path of files) await missing(path)
  assert.equal((await integrations(root)).original, cli.original)
  assert.deepEqual(await contents([server, tui]), cliFiles)
  await recoverProducts(root, plan, { env, run, platform })
  assert.equal((await integrations(root)).original, record.original)
  assert.deepEqual(await contents(files), desktopFiles)
})

test('a later Desktop opt-in keeps the CLI dependency during migration rollback and recovery', async t => {
  const { root, env, apply, init, server } = await desktopFixture(t)
  const selection = { install: manual, remove: [] }
  const plan = migrationChanges(await integrations(root), selection)
  let saved
  await apply({}, [], { selection, prepare: value => { saved = value } })
  await apply(both)
  const registered = await integrations(root)
  await apply({}, [], { rollback: true, selection: reverseMigration(registered, plan) })
  assert.equal((await integrations(root)).original, registered.original)
  await recoverProducts(root, saved, { env })
  assert.equal((await integrations(root)).original, registered.original)
  assert.match(await readFile(server, 'utf8'), /Plugin.define/)
  assert.match(await readFile(init, 'utf8'), /defineWindow/)
})

for (const reason of ['reinstalled window', 'redirected Rune data']) {
  test('recovering a joint first install preserves the server for a ' + reason, async t => {
    const { root, env, apply, init, manifest, server } = await desktopFixture(t, true)
    let saved
    await apply(both, [], { prepare: value => { saved = value } })
    if (reason === 'reinstalled window') {
      await apply({}, [desktop])
      await apply(both)
    } else {
      const data = join(env.RUNE_DIRS_ROOT, 'data')
      const elsewhere = join(root, 'elsewhere')
      await rename(data, elsewhere)
      await symlink(elsewhere, data, 'junction')
      await assert.rejects(apply({}, [desktop]), /link|conflict/i)
    }
    const registered = await integrations(root)
    await recoverProducts(root, saved, { env, warn: () => {} })
    assert.equal((await integrations(root)).original, registered.original)
    for (const file of [init, manifest, server]) assert.ok((await readFile(file)).length)
  })
}

test('interrupted CLI refresh recommends the Desktop installer when both plugins are registered', async t => {
  const { root, apply, change, server, env, run, warnings } = await desktopFixture(t)
  await apply(both)
  const source = join(root, 'app/versions', second, 'src/adapters/opencode/tui.ts')
  await writeFile(source, await readFile(source, 'utf8') + '\n// candidate\n')
  let saved
  await change(second, { prepare: value => { saved = value } })
  await rm(server)
  await recoverProducts(root, saved, { env, run, warn: msg => warnings.push(msg) })
  assert.deepEqual((await integrations(root)).data.products, both)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /CLI.*-(Products|-products) opencode-desktop/)
  assert.doesNotMatch(warnings[0], /-Uninstall opencode|-Products opencode(?!-desktop)/)
})

test('a damaged CLI prevents automatic Desktop updates and an edited manifest keeps its entry on uninstall', async t => {
  const { root, apply, change, init, manifest, server, warnings } = await desktopFixture(t)
  await apply(both)
  const source = join(root, 'app/versions', second, 'src/adapters/opencode/desktop-window.cjs')
  await writeFile(source, await readFile(source, 'utf8') + '\n// new window\n')
  const content = await readFile(init)
  await rm(server)
  await change(second)
  assert.deepEqual(await readFile(init), content)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /Skipped OpenCode Desktop.*CLI.*-(Products|-products) opencode-desktop/)
  assert.doesNotMatch(warnings[0], /-Uninstall opencode|-Products opencode(?!-desktop)/)
  const edited = await readFile(manifest, 'utf8') + '# custom\n'
  await writeFile(manifest, edited)
  await apply({}, [desktop])
  assert.equal(await readFile(manifest, 'utf8'), edited)
  assert.deepEqual(await readFile(init), content)
  assert.match(warnings.join(' '), /preserved.*manifest/i)
})

test('Desktop also detects a duplicate ID in the legacy data and CLI configuration folders', async t => {
  const { apply, env, init, server } = await desktopFixture(t)
  for (const folder of [join(env.APPDATA, 'rune-opencode'), join(env.USERPROFILE, '.config/opencode'), join(env.USERPROFILE, 'custom')]) {
    if (folder.endsWith('custom')) env.OPENCODE_CONFIG_DIR = folder
    const plugin = join(folder, 'plugins/renamed')
    await mkdir(plugin, { recursive: true })
    await writeFile(join(plugin, 'plugin.toml'), 'id = "sesswire-desktop"\n')
    await assert.rejects(apply(both), /Desktop.*conflict/i)
    await missing(server)
    await missing(init)
    await rm(plugin, { recursive: true })
  }
})

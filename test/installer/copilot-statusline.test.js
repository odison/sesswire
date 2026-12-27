import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { configure, integrations, recoverProducts } from '../../src/installer/products.js'
import { readJson } from '../../src/installer/json.js'

const market = 'sesswire-local'
const plugin = 'sesswire@' + market
const install = { copilot: { autoJoin: true } }
const original = '{\r\n  // preserve\r\n  "statusLine": {"command" : "echo private-\\u0076alue", "padding": 2,},\r\n  "theme": "light"\r\n}\r\n'
const read = path => readFile(path, 'utf8')
const absent = path => assert.rejects(read(path), { code: 'ENOENT' })

async function setup(t, text = original, legacy = false) {
  const base = await mkdtemp(join(tmpdir(), "sw & 'cp "))
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 3 }))
  const root = join(base, 'Sesswire'), current = join(root, 'app', 'current')
  const env = { COPILOT_HOME: join(base, 'profile') }
  const settings = join(env.COPILOT_HOME, 'settings.json')
  const saved = join(root, 'copilot-statusline.json')
  const wrapper = join(current, 'src', 'adapters', 'copilot', 'statusline.js')
  const release = () => writeFile(wrapper, 'console.log("wrapper")')
  await mkdir(env.COPILOT_HOME)
  await mkdir(dirname(wrapper), { recursive: true })
  if (!legacy) await release()
  if (text !== undefined) await writeFile(settings, text)
  const warnings = []
  const run = async (_, args, home) => {
    const path = join(home, 'settings.json')
    if (args[1] === 'install') await writeFile(path, JSON.stringify({ experimental: true,
      extraKnownMarketplaces: { [market]: { source: { source: 'directory', path: current } } }, enabledPlugins: { [plugin]: true } }))
    if (args[1] === 'list') return readJson(await read(path).catch(() => '')).enabledPlugins?.[plugin]
      ? JSON.stringify([{ name: 'sesswire', marketplace: market, enabled: true, source: 'live', rootPath: dirname(wrapper) }]) : '[]'
  }
  const warn = m => warnings.push(m)
  let plan
  const apply = async (products = {}, options = {}) => configure({ root, current, env, run, warn, record: await integrations(root),
    selection: { install: products, remove: [], experimental: true }, prepare: saved => { plan = saved }, ...options })
  const uninstall = () => apply({}, { selection: { install: {}, remove: ['copilot'] } })
  const rollback = async () => { await rm(wrapper, { force: true }); return apply({}, { rollback: true }) }
  const recover = () => recoverProducts(root, plan, { env, warn })
  const info = async () => readJson(await read(settings))
  return { root, current, settings, saved, wrapper, warnings, apply, uninstall, rollback, recover, release, info,
    backup: () => join(root, 'backups', plan.backup) }
}

async function checkPrivate(path) {
  if (process.platform !== 'win32') return assert.equal((await stat(path)).mode & 0o777, 0o600)
  const check = '$rules = [IO.FileInfo]::new($env:SW_CHECK).GetAccessControl().Access; ' +
    'if ($rules.Count -ne 1 -or $rules[0].IdentityReference.Translate([Security.Principal.SecurityIdentifier]) -ne [Security.Principal.WindowsIdentity]::GetCurrent().User) { exit 1 }'
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', check], {
    env: { ...process.env, SW_CHECK: path }, windowsHide: true
  })
}

test('Copilot privately saves the precise original command once and restores JSONC byte for byte', async t => {
  const { apply, uninstall, root, settings, saved, info, warnings, backup } = await setup(t)
  await apply(install)
  const { statusLine } = await info()
  assert.equal(statusLine.refreshInterval, 1)
  assert.equal(statusLine.padding, 2)
  assert.match(statusLine.command, /app[\\/]current[\\/]src[\\/]adapters[\\/]copilot[\\/]statusline\.js/)
  const result = spawnSync(statusLine.command, { shell: true, windowsHide: true, encoding: 'utf8' })
  assert.equal(result.stdout.trim(), 'wrapper')
  assert.equal(JSON.parse(await read(saved)).command, 'echo private-value')
  const after = await read(settings), command = await read(saved), record = await integrations(root)
  assert.match(warnings.join(' '), /original.*every (1 second|second)/i)
  assert.doesNotMatch(record.original + warnings.join(' ') + await read(join(backup(), 'files.json')) + after, /private-/)
  await checkPrivate(saved)
  for (const name of await readdir(backup())) {
    if (name.endsWith('.bak') && (await read(join(backup(), name))).includes('private-')) await checkPrivate(join(backup(), name))
  }
  await apply(install)
  assert.equal(await read(settings), after)
  assert.equal(await read(saved), command)
  assert.equal((await integrations(root)).original, record.original)
  await uninstall()
  assert.equal(await read(settings), original)
  await absent(saved)
})

for (const text of ['{}', '{"statusLine":{}}', '{"statusLine":{"padding":0,"refreshInterval":12}}']) {
  test('Copilot preserves existing options without an original command in ' + text, async t => {
    const { apply, uninstall, settings, info, saved } = await setup(t, text)
    await apply(install)
    const line = (await info()).statusLine
    assert.equal(line.type, 'command')
    assert.match(line.command, /statusline\.js/)
    assert.equal(line.refreshInterval, JSON.parse(text).statusLine?.refreshInterval ?? 1)
    await absent(saved)
    await uninstall()
    assert.equal(await read(settings), text)
  })
}

for (const [reason, extra] of [
  ['hidden', { footer: { showCustom: false } }], ['unknown type', { statusLine: { type: 'script' } }],
  ['bad command', { statusLine: { command: 7 } }], ['bad interval', { statusLine: { refreshInterval: '3' } }],
  ['malformed', { statusLine: [] }], ['unregistered wrapper', { statusLine: { command: 'node /old/src/adapters/copilot/statusline.js' } }],
  ['existing backup', {}], ['linked backup', {}]
]) {
  test('Copilot skips only the status line for ' + reason, async t => {
    const text = JSON.stringify({ statusLine: { command: 'private-value' }, ...extra })
    const { apply, settings, saved, info, warnings, uninstall, root } = await setup(t, text)
    if (reason === 'existing backup') await writeFile(saved, 'user')
    if (reason === 'linked backup') await symlink(join(root, 'app'), saved, 'junction')
    await apply(install)
    assert.ok((await info()).enabledPlugins[plugin])
    assert.deepEqual((await info()).statusLine, JSON.parse(text).statusLine)
    assert.match(warnings.join(' '), /sesswire_identity/)
    assert.doesNotMatch(warnings.join(' '), /private-value/)
    await apply({ qoder: { autoJoin: false } })
    assert.ok((await integrations(root)).data.products.qoder)
    await uninstall()
    assert.equal(await read(settings), text)
    if (reason === 'existing backup') assert.equal(await read(saved), 'user')
    else if (reason === 'linked backup') assert.ok((await stat(saved)).isDirectory())
    else await absent(saved)
  })
}

test('a legacy plugin gains the Copilot line, rolls back without losing the plugin, then upgrades again', async t => {
  const { apply, rollback, settings, release, saved, root, info } = await setup(t, original, true)
  await apply(install)
  const installed = await read(settings)
  const { data } = await integrations(root)
  await release()
  await apply()
  assert.match((await info()).statusLine.command, /statusline\.js/)
  await rollback()
  assert.equal(await read(settings), installed)
  assert.deepEqual((await integrations(root)).data, data)
  await absent(saved)
  await release()
  await apply()
  assert.match((await info()).statusLine.command, /statusline\.js/)
})

test('automatic Copilot refresh tolerates a missing CLI, profile change or broken file and still updates other products', async t => {
  const { apply, settings, release, saved, root, warnings } = await setup(t, original, true)
  await apply(install)
  const installed = await read(settings)
  await release()
  const before = (await integrations(root)).data.changes
  await apply({}, { run: () => { throw new Error('private-value') } })
  await apply({}, { env: { COPILOT_HOME: join(root, 'different') } })
  assert.equal(await read(settings), installed)
  await writeFile(settings, '{broken')
  await apply({ ...install, qoder: { autoJoin: true } })
  assert.equal(await read(settings), '{broken')
  assert.deepEqual((await integrations(root)).data.changes.filter(c => c.product === 'copilot'), before)
  assert.ok((await integrations(root)).data.products.qoder)
  assert.ok(warnings.length >= 3)
  assert.doesNotMatch(warnings.join(' '), /private-value/)
  await absent(saved)
})

for (const action of ['recover', 'uninstall', 'rollback']) {
  test('Copilot ' + action + ' respects later user edits independently and never adopts a new command', async t => {
    const f = await setup(t)
    await f.apply(install)
    const settings = await f.info()
    assert.match(settings.statusLine.command, /statusline\.js/)
    settings.statusLine.command = 'my new command'
    settings.statusLine.refreshInterval = 8
    await writeFile(f.settings, JSON.stringify(settings))
    if (action !== 'recover') await f.apply(install)
    await f[action]()
    assert.deepEqual((await f.info()).statusLine, { command: 'my new command', padding: 2, refreshInterval: 8 })
    await absent(f.saved)
    if (action === 'rollback') {
      await f.release()
      await f.apply()
      assert.equal((await f.info()).statusLine.command, 'my new command')
    }
  })
}

for (const action of ['install', 'uninstall', 'rollback']) {
  test('interrupted Copilot ' + action + ' restores the command and registration alongside unrelated edits', async t => {
    const f = await setup(t)
    if (action !== 'install') await f.apply(install)
    const before = await read(f.settings)
    const record = await integrations(f.root)
    if (action === 'install') await f.apply(install)
    else await f[action]()
    assert.notEqual((await f.info()).statusLine.command, readJson(before).statusLine.command)
    await writeFile(f.settings, (await read(f.settings)).replace('"light"', '"dark"'))
    await f.recover()
    await f.recover()
    assert.deepEqual(await f.info(), { ...readJson(before), theme: 'dark' })
    assert.equal((await integrations(f.root)).original, record.original)
    if (action === 'install') await absent(f.saved)
    else assert.equal(JSON.parse(await read(f.saved)).command, 'echo private-value')
  })
}

test('Copilot preserves a user-edited command file and restores the verified original settings', async t => {
  const f = await setup(t)
  await f.apply(install)
  assert.match((await f.info()).statusLine.command, /statusline\.js/)
  await writeFile(f.saved, 'user change')
  await f.uninstall()
  assert.equal(await read(f.settings), original)
  assert.equal(await read(f.saved), 'user change')
  assert.doesNotMatch(f.warnings.join(' '), /private-|user change/)
})

test('a modified command still referencing the wrapper keeps its backup and prevents a broken rollback', async t => {
  const f = await setup(t)
  await f.apply(install)
  const settings = await f.info()
  settings.statusLine.command += ' --mine'
  const edited = JSON.stringify(settings)
  await writeFile(f.settings, edited)
  await assert.rejects(f.rollback(), /Copilot/)
  assert.equal(await read(f.settings), edited)
  await f.uninstall()
  assert.equal((await f.info()).statusLine.command, settings.statusLine.command)
  assert.equal(JSON.parse(await read(f.saved)).command, 'echo private-value')
})

test('the installer release-withdrawal path refuses to strand a user-edited wrapper command', async t => {
  const f = await setup(t)
  await f.apply(install)
  const settings = await f.info()
  settings.statusLine.command += ' --mine'
  const edited = JSON.stringify(settings)
  await writeFile(f.settings, edited)
  const record = await integrations(f.root)
  await rm(f.wrapper)
  await assert.rejects(f.apply({}, { withdrawCopilot: true }), /Copilot/)
  assert.equal(await read(f.settings), edited)
  assert.equal((await integrations(f.root)).original, record.original)
  assert.equal(JSON.parse(await read(f.saved)).command, 'echo private-value')
})

test('Copilot never removes a saved command that appeared after validation', async t => {
  const f = await setup(t)
  await assert.rejects(f.apply(install, { prepare: async () => writeFile(f.saved, 'other') }), /changed during/)
  assert.equal(await read(f.saved), 'other')
  assert.equal(await read(f.settings), original)
  assert.equal((await integrations(f.root)).original, undefined)
})

test('Copilot keeps user edits to an originally absent profile during interrupted installation', async t => {
  const f = await setup(t)
  await rm(f.settings)
  await f.apply(install)
  const after = await f.info()
  after.theme = 'new'
  await writeFile(f.settings, JSON.stringify(after))
  await f.recover()
  assert.deepEqual(await f.info(), { theme: 'new' })
})

test('interrupted install preserves a changed command file and restores the original command beside a user edit', async t => {
  const f = await setup(t)
  await f.apply(install)
  await writeFile(f.saved, 'new command file')
  await writeFile(f.settings, (await read(f.settings)).replace('"light"', '"dark"'))
  await f.recover()
  assert.equal(await read(f.settings), original.replace('"light"', '"dark"'))
  assert.equal(await read(f.saved), 'new command file')
})

for (const issue of ['different home', 'invalid settings']) {
  test('Copilot refuses rollback if the owned wrapper cannot be located due to ' + issue, async t => {
    const f = await setup(t)
    await f.apply(install)
    await rm(f.wrapper)
    if (issue === 'invalid settings') await writeFile(f.settings, '{broken')
    const options = issue === 'different home' ? { env: { COPILOT_HOME: join(f.root, 'other') } } : {}
    await assert.rejects(f.apply({}, { rollback: true, ...options }), /Copilot|profile/i)
    assert.equal(JSON.parse(await read(f.saved)).command, 'echo private-value')
  })
}

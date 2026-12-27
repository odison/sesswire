import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { addCodex } from '../../src/installer/codex.js'
import { configure, integrations, recoverProducts } from '../../src/installer/products.js'

const install = { codex: { autoJoin: true } }
const flag = 'tui_extensions_statusline = true'
const provider = '{ server = "sesswire", tool = "sesswire_statusline" }'
const mcp = '[mcp_servers.sesswire]'

for (const operation of ['uninstall', 'recover', 'rollback']) {
  test('Codex normalizing CRLF and adding screen reader detection does not prevent ' + operation, async t => {
    const original = '# preserve\r\n[features] # existing\r\ndaemon_updates=false\r\n[tui]\r\nstatus_line=["model"]'
    const { apply, read, path, uninstall, recover, warnings } = await fixture(t, original)
    await apply(install)
    const normalize = text => text.replaceAll('\r\n', '\n').replace('[tui]\n', '[tui]\nscreen_reader_detection_done = true\n')
    const edited = normalize(await read())
    await writeFile(path, edited)
    if (operation === 'uninstall') await uninstall()
    if (operation === 'recover') await recover()
    if (operation === 'rollback') await apply({}, { rollback: true })
    const expected = normalize(original) + (operation === 'rollback' ? '\n' + edited.slice(edited.indexOf(mcp)) : '')
    assert.equal(await read(), expected)
    assert.deepEqual(warnings, [])
  })
}

test('a clean checkout imports the installer before npm ci and uses the prepared release for Codex', async t => {
  const { root, current, path, read } = await fixture(t)
  const source = join(root, 'checkout')
  await cp(join(import.meta.dirname, '../../src'), join(source, 'src'), { recursive: true })
  await writeFile(join(source, 'package.json'), '{"type":"module"}')
  await import(pathToFileURL(join(source, 'src/installer/index.js')))
  const products = await import(pathToFileURL(join(source, 'src/installer/products.js')))
  await cp(join(import.meta.dirname, '../../node_modules/toml'), join(current, 'node_modules/toml'), { recursive: true })
  await products.configure({ root, current, record: await products.integrations(root), env: { CODEX_HOME: join(path, '..') },
    selection: { install, remove: [] }, run: () => '[{"name":"sesswire"}]' })
  assert.ok((await read()).includes(provider))
})

async function fixture(t, original = '') {
  const base = await mkdtemp(join(tmpdir(), 'sesswire status '))
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 3 }))
  const root = join(base, 'Sesswire')
  const current = join(root, 'app', 'current')
  const env = { CODEX_HOME: join(base, 'custom home'), SESSWIRE_TOKEN: 'private-value' }
  const path = join(env.CODEX_HOME, 'config.toml')
  await mkdir(env.CODEX_HOME)
  await mkdir(current, { recursive: true })
  await writeFile(path, original)
  const read = () => readFile(path, 'utf8')
  const warnings = [], candidates = []
  const warn = message => warnings.push(message)
  const run = async (command, args, home) => {
    assert.equal(command, 'codex')
    assert.notEqual(home, env.CODEX_HOME)
    const text = await readFile(join(home, 'config.toml'), 'utf8')
    candidates.push(text)
    return text.includes(mcp) ? '[{"name":"sesswire"}]' : '[]'
  }
  let saved
  const apply = async (products = {}, options = {}) => configure({ root, current, env, run, warn,
    selection: { install: products, remove: [] }, record: await integrations(root), prepare: plan => { saved = plan }, ...options })
  const uninstall = () => apply({}, { selection: { install: {}, remove: ['codex'] } })
  const recover = () => recoverProducts(root, saved, { env, warn })
  const legacy = async () => {
    const { text, change } = addCodex(original, current)
    await writeFile(path, text)
    const record = { version: 1, products: install, changes: [{ product: 'codex', file: 'config.toml',
      path, installationId: 'old', existed: true, edits: [change] }] }
    await writeFile(join(root, 'integrations.json'), JSON.stringify(record))
    return text
  }
  return { root, path, read, warnings, candidates, apply, uninstall, recover, legacy, current }
}

for (const [form, original] of Object.entries({
  empty: '',
  tables: '\ufeff# hello\r\n[features] # keep\r\nother=true\r\n["tui"]\r\nstatus_line = [\r\n "model", # ok\r\n "project",\r\n]',
  inline: 'features = { other = true }\ntui = { status_line=["model"] } # keep',
  dotted: 'features.other=true\n"tui".status_line=["current-dir"]\n',
  default: "[features]\n[tui]\n'status_line_provider'  =  'default' # preserve this\n",
  multiline: 'notes = """\n[features]\ntui_extensions_statusline = false\n[tui]\nstatus_line=["task-progress"]\n"""\n[features]\n[tui]'
})) {
  test('Codex validates and reverses the complete status line configuration for ' + form, async t => {
    const { root, read, apply, candidates, uninstall, warnings } = await fixture(t, original)
    await apply(install)
    const text = await read()
    assert.ok(text.includes(mcp) && text.includes('"CODEX_HOME"'))
    assert.ok(text.includes(flag) && text.includes(provider))
    if (original.includes('\r\n')) assert.doesNotMatch(text, /(?<!\r)\n/)
    const record = await integrations(root)
    assert.deepEqual(record.data.changes[0].edits.map(edit => edit.key),
      ['mcp_servers.sesswire', 'features.tui_extensions_statusline', 'tui.status_line_provider'])
    assert.doesNotMatch(text + record.original, /private-value|SESSWIRE_TOKEN/)
    await apply(install)
    assert.equal(await read(), text)
    assert.deepEqual(candidates, original ? [original, text] : [text])
    await uninstall()
    assert.equal(await read(), original)
    assert.deepEqual(warnings, [])
  })
}

for (const [name, original, reason] of [
  ['disabled', 'features = { tui_extensions_statusline=false }', /tui_extensions_statusline.*false/],
  ['other provider', '[tui.status_line_provider]\nserver = "private-value"\ntool="custom"', /provider/],
  ['unsupported items', 'tui.status_line = ["model", "task-progress", "new-widget"]', /task-progress.*new-widget/],
  ['invalid items', '[tui]\nstatus_line = 42', /invalid/i],
  ['invalid feature', '[features]\ntui_extensions_statusline = "private-value"', /invalid/i]
]) {
  test('Codex keeps MCP only for ' + name + ' and explains manual join', async t => {
    const { read, apply, current, warnings, uninstall } = await fixture(t, original)
    await apply(install)
    assert.equal(await read(), addCodex(original, current).text)
    assert.match(warnings.join(' '), reason)
    assert.match(warnings.join(' '), /sesswire_join/)
    assert.doesNotMatch(warnings.join(' '), /private-value/)
    await uninstall()
    assert.equal(await read(), original)
  })
}

test('pre-existing matching Codex settings remain user-owned with auto-join off', async t => {
  const original = '[features]\n' + flag + '\n[tui]\nstatus_line_provider = ' + provider + '\n'
  const { root, read, apply, uninstall } = await fixture(t, original)
  await apply({ codex: { autoJoin: false } })
  const { data } = await integrations(root)
  assert.equal(data.products.codex.autoJoin, false)
  assert.equal(data.changes[0].edits.length, 1)
  await uninstall()
  assert.equal(await read(), original)
})

test('upgrading a legacy profile adds only status edits and rollback to a pre-resource version retains MCP', async t => {
  const { root, read, apply, legacy, uninstall, recover, path } = await fixture(t, '# keep\n[tui]\n')
  const before = await legacy()
  await apply()
  const after = await read()
  assert.ok(after.includes(provider) && after.includes(flag))
  assert.equal((await integrations(root)).data.changes[0].installationId, 'old')
  await apply({}, { rollback: true })
  assert.equal(await read(), before)
  assert.equal((await integrations(root)).data.changes[0].edits.length, 1)
  await writeFile(path, '# new\n' + before)
  await recover()
  assert.equal(await read(), '# new\n' + after)
  await uninstall()
  assert.equal(await read(), '# new\n# keep\n[tui]\n')
})

test('automatic upgrade preserves an incompatible legacy profile and does not abort other installs', async t => {
  const { apply, read, legacy, warnings, root } = await fixture(t, '[tui]\nstatus_line = ["task-progress"]')
  const before = await legacy()
  await apply({ qoder: { autoJoin: false } })
  assert.equal(await read(), before)
  assert.match(warnings.join(' '), /task-progress/)
  assert.ok((await integrations(root)).data.products.qoder)
})

test('Codex CLI rejection falls back to a separately validated MCP candidate and does not block refresh', async t => {
  const { apply, read, warnings, root } = await fixture(t)
  const seen = []
  await apply(install, { run: async (_, args, home) => {
    const text = await readFile(join(home, 'config.toml'), 'utf8')
    seen.push(text)
    if (text.includes(provider)) throw new Error('private-value')
    return '[{"name":"sesswire"}]'
  } })
  assert.equal(seen.length, 2)
  assert.equal(await read(), seen[1])
  const before = await integrations(root)
  await apply({}, { run: () => { throw new Error('private-value') } })
  assert.equal(await read(), seen[1])
  assert.equal((await integrations(root)).original, before.original)
  assert.match(warnings.join(' '), /sesswire_join/)
  assert.doesNotMatch(warnings.join(' '), /private-value/)
})

for (const operation of ['uninstall', 'rollback', 'recover']) {
  test('Codex ' + operation + ' keeps user changes and reverses only the owned status setting', async t => {
    const { apply, read, legacy, path, warnings, uninstall, recover } = await fixture(t)
    await legacy()
    await apply()
    const edited = (await read()).replace(flag, 'tui_extensions_statusline = false # mine') + 'theme = "mine"\n'
    await writeFile(path, edited)
    if (operation === 'uninstall') await uninstall()
    if (operation === 'rollback') await apply({}, { rollback: true })
    if (operation === 'recover') await recover()
    const result = await read()
    assert.equal(result.includes(mcp), operation !== 'uninstall')
    assert.ok(result.endsWith('[features]\ntui_extensions_statusline = false # mine\n[tui]\ntheme = "mine"\n'))
    assert.match(warnings.join(' '), /changed/i)
  })
}

test('upgrading later never recreates a deleted provider or touches a different profile', async t => {
  const { apply, read, path, warnings } = await fixture(t)
  await apply(install)
  const edited = (await read()).replace('status_line_provider = ' + provider + '\n', '')
  await writeFile(path, edited)
  await apply()
  assert.equal(await read(), edited)
  assert.match(warnings.join(' '), /sesswire_join/)
  const other = join(path, '..', 'other')
  await apply({}, { env: { CODEX_HOME: other } })
  await assert.rejects(readFile(join(other, 'config.toml')), { code: 'ENOENT' })
  await rm(path)
  await apply()
  await assert.rejects(readFile(path), { code: 'ENOENT' })
})

for (const [issue, reason, code] of [
  ['missing CLI', /CLI was not found/, 'ENOENT'],
  ['CLI timeout', /CLI timed out/, 'ETIMEDOUT'],
  ['invalid config', /rejected the existing config/, 'CODEX_CONFIG'],
  ['different home', /original CODEX_HOME/],
  ['removed config', /config\.toml was removed/],
  ['missing registration entry', /existing Codex registration/]
]) {
  test('Codex saves explicit auto-join changes when status refresh is skipped for ' + issue, async t => {
    const { root, path, read, legacy, apply, warnings } = await fixture(t)
    const installed = await legacy()
    const options = {}
    if (code) options.run = () => { throw Object.assign(new Error(), { code }) }
    if (issue === 'invalid config') await writeFile(path, installed + '[tui]\nstatus_line = [?\n')
    if (issue === 'different home') options.env = { CODEX_HOME: join(root, 'other') }
    if (issue === 'removed config') await rm(path)
    if (issue === 'missing registration entry') {
      const record = await integrations(root)
      await writeFile(record.path, JSON.stringify({ ...record.data, changes: [] }))
    }
    const { data: before } = await integrations(root)
    const original = issue === 'removed config' ? undefined : await read()
    for (const autoJoin of [false, true]) {
      await apply({ codex: { autoJoin } }, options)
      assert.match(warnings.pop(), reason)
      const { data } = await integrations(root)
      assert.equal(data.products.codex.autoJoin, autoJoin)
      assert.deepEqual(data.changes, before.changes)
      if (original === undefined) await assert.rejects(read(), { code: 'ENOENT' })
      else assert.equal(await read(), original)
      if (options.env) await assert.rejects(readFile(join(options.env.CODEX_HOME, 'config.toml')), { code: 'ENOENT' })
    }
  })
}

test('a rollback with a status resource keeps the installed settings', async t => {
  const { current, apply, read } = await fixture(t)
  await mkdir(join(current, 'src', 'adapters'), { recursive: true })
  await writeFile(join(current, 'src', 'adapters', 'codex-statusline.js'), '')
  await apply(install)
  const installed = await read()
  await apply({}, { rollback: true })
  assert.equal(await read(), installed)
})

test('rollback cannot strand the status provider when Codex validation is unavailable', async t => {
  const { root, apply, read } = await fixture(t)
  await apply(install)
  const registered = await integrations(root)
  const installed = await read()
  await assert.rejects(apply({}, { rollback: true, run: () => { throw Object.assign(new Error(), { code: 'ENOENT' }) } }), /Codex CLI/)
  assert.equal(await read(), installed)
  assert.equal((await integrations(root)).original, registered.original)
})

test('rollback followed by another upgrade respects a user-deleted provider', async t => {
  const { apply, path, read, warnings, uninstall } = await fixture(t)
  await apply(install)
  await writeFile(path, (await read()).replace('status_line_provider = ' + provider + '\n', ''))
  await apply({}, { rollback: true })
  const rolledBack = await read()
  assert.ok(rolledBack.includes(mcp) && !rolledBack.includes(flag) && !rolledBack.includes(provider))
  await apply()
  assert.equal(await read(), rolledBack)
  assert.match(warnings.join(' '), /changed/)
  await uninstall()
  assert.equal(await read(), '[tui]\n')
})

test('MCP-only validation failure never writes the candidate or its registration', async t => {
  const { apply, read, root } = await fixture(t, '# original')
  const seen = []
  const run = async (_, args, home) => {
    const text = await readFile(join(home, 'config.toml'), 'utf8')
    seen.push(text)
    if (text.includes(mcp)) throw Object.assign(new Error('private-value'), { code: 'CODEX_CONFIG' })
    return '[]'
  }
  await assert.rejects(apply(install, { run }), /proposed config\.toml/)
  assert.equal(seen.length, 3)
  assert.ok(seen[1].includes(provider) && !seen[2].includes(provider))
  assert.equal(await read(), '# original')
  assert.equal((await integrations(root)).original, undefined)
})

test('a user-edited provider survives an interrupted removal while untouched settings return', async t => {
  const { path, read, apply, uninstall, recover, warnings } = await fixture(t, '[tui]\nstatus_line_provider="default"\n')
  await apply(install)
  await uninstall()
  const user = '[tui]\nstatus_line_provider={server="user",tool="custom"}\n'
  await writeFile(path, user)
  await recover()
  const restored = await read()
  assert.ok(restored.startsWith(user) && restored.includes(mcp) && !restored.includes(flag))
  assert.match(warnings.join(' '), /provider/)
  await uninstall()
  assert.equal(await read(), user)
})

for (const [name, original, changed] of [
  ['deleted original provider', '[tui]\nstatus_line_provider="default"\n', '[tui]\n'],
  ['new inline table', '', 'tui={status_line=["model"]}\n'],
  ['unsupported items', '', '[tui]\nstatus_line=["task-progress"]\n']
]) {
  test('an interrupted removal preserves ' + name + ' through recovery and a later uninstall', async t => {
    const { read, path, apply, uninstall, recover, warnings } = await fixture(t, original)
    await apply(install)
    await uninstall()
    await writeFile(path, changed)
    await recover()
    assert.ok((await read()).includes(mcp))
    assert.ok(!(await read()).includes(provider))
    assert.ok(warnings.length > 0)
    await uninstall()
    assert.equal(await read(), changed)
  })
}

test('an invalid user edit after interruption cannot block recovery or leak to warnings', async t => {
  const { apply, read, path, recover, warnings, root } = await fixture(t)
  await apply(install)
  const broken = (await read()) + 'private-value = [??\n'
  await writeFile(path, broken)
  await recover()
  assert.equal(await read(), broken)
  assert.equal((await integrations(root)).original, undefined)
  assert.match(warnings.join(' '), /config\.toml/)
  assert.doesNotMatch(warnings.join(' '), /private-value/)
})

test('deleting a previously user-owned feature flag does not cause an upgrade to enable it again', async t => {
  const { apply, read, path, warnings } = await fixture(t, '[features]\n' + flag + '\n')
  await apply(install)
  const edited = (await read()).replace(flag + '\n', '')
  await writeFile(path, edited)
  await apply()
  assert.equal(await read(), edited)
  assert.match(warnings.join(' '), /sesswire_join/)
})

test('legacy upgrade never writes a removed config or a modified MCP entry', async t => {
  const { path, read, apply, legacy, warnings } = await fixture(t)
  const changed = (await legacy()).replace('"node"', '"custom"')
  await writeFile(path, changed)
  await apply()
  assert.equal(await read(), changed)
  await rm(path)
  await apply()
  await assert.rejects(readFile(path), { code: 'ENOENT' })
  assert.equal(warnings.length, 2)
})

test('an invalid original is diagnosed by Codex before editing, with only its location disclosed', async t => {
  const original = '# private-value\n[tui]\nstatus_line = [?'
  const { root, apply, read } = await fixture(t, original)
  let validated
  await assert.rejects(apply({ qoder: { autoJoin: false }, ...install }, { run: async (_, args, home) => {
    validated = await readFile(join(home, 'config.toml'), 'utf8')
    throw Object.assign(new Error('private-value'), { code: 'CODEX_CONFIG', location: '3:16' })
  } }), error => /existing.*config\.toml:3:16/i.test(error.message) && !error.message.includes('private-value'))
  assert.equal(validated, original)
  assert.equal(await read(), original)
  assert.equal((await integrations(root)).original, undefined)
  await assert.rejects(readFile(join(root, 'bin', 'sesswire-qoder.mjs')), { code: 'ENOENT' })
})

test('invalid legacy configuration leaves registration intact until fixed and retried', async t => {
  const { root, apply, legacy, read, path, warnings } = await fixture(t)
  const installed = await legacy()
  const broken = installed + '[tui]\nstatus_line = [?\n'
  await writeFile(path, broken)
  const prior = await integrations(root)
  await apply({}, { run: () => { throw Object.assign(new Error('private-value'), { code: 'CODEX_CONFIG', location: '6:16' }) } })
  assert.equal((await integrations(root)).original, prior.original)
  assert.equal(await read(), broken)
  assert.match(warnings.join(' '), /6:16/)
  assert.doesNotMatch(warnings.join(' '), /private-value/)
  await writeFile(path, installed)
  await apply()
  assert.ok((await read()).includes(provider))
})

for (const code of ['ENOENT', 'ETIMEDOUT', 'EACCES']) {
  test('Codex CLI ' + code + ' is distinct from invalid configuration', async t => {
    const { root, apply, read } = await fixture(t, '# original')
    const run = () => { throw Object.assign(new Error('private-value'), { code }) }
    await assert.rejects(apply(install, { run }), error => /Codex CLI/.test(error.message) &&
      !/invalid|private-value|config\.toml/i.test(error.message))
    assert.equal(await read(), '# original')
    assert.equal((await integrations(root)).original, undefined)
  })
}

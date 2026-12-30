import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { productCommand, selectProducts, selectWindowsStartup } from '../../src/installer/selection.js'

const none = { install: {}, remove: [], all: false, experimental: false }
const existing = { codex: { autoJoin: false }, claude: { autoJoin: true } }
const noPrompt = () => assert.fail('Unexpected interactive prompt')

test('Windows sign-in defaults to yes and accepts an explicit no even without detected products', async () => {
  const questions = []
  const answers = ['', 'invalid', ' N ', 'yes']
  const ask = question => { questions.push(question); return answers.shift() }
  assert.equal(await selectWindowsStartup({}, ask), true)
  assert.match(questions[0], /Windows.*\[Y\/n\]/)
  assert.equal(await selectWindowsStartup({}, ask), false)
  assert.match(questions[2], /\[Y\/n\]/)
  assert.equal(await selectWindowsStartup({}, ask), true)
  assert.deepEqual(answers, [])
})

test('Windows startup stays unspecified outside interactive installs unless explicitly requested', async () => {
  assert.equal(await selectWindowsStartup({}), undefined)
  for (const values of [{ 'non-interactive': true }, { products: 'claude' }, { 'no-auto-join': 'codex' },
    { rollback: true }, { uninstall: 'codex' }, { uninstall: 'all' }]) {
    assert.equal(await selectWindowsStartup(values, noPrompt), undefined)
  }
  for (const values of [{}, { products: 'codex' }, { 'non-interactive': true }, { rollback: true }]) {
    assert.equal(await selectWindowsStartup({ ...values, startup: true }, noPrompt), true)
    assert.equal(await selectWindowsStartup({ ...values, 'no-startup': true }, noPrompt), false)
  }
})

test('non-interactive installs leave products alone unless explicitly selected', async () => {
  assert.deepEqual(await selectProducts({}, { existing }), none)
  assert.deepEqual(await selectProducts({ 'non-interactive': true }, { ask: noPrompt, detected: ['copilot'] }), none)
  assert.deepEqual(await selectProducts({ products: 'codex, Claude' }, { existing, ask: noPrompt }), none)
  assert.deepEqual(await selectProducts({ products: 'codex,claude,copilot', 'no-auto-join': 'claude' }, { existing, ask: noPrompt }),
    { ...none, install: { claude: { autoJoin: false }, copilot: { autoJoin: true } } })
  assert.deepEqual(await selectProducts({ 'no-auto-join': 'codex' }), { ...none, install: { codex: { autoJoin: false } } })
  assert.deepEqual(await selectProducts({ products: 'copilot', 'accept-experimental': true }),
    { ...none, install: { copilot: { autoJoin: true } }, experimental: true })
  assert.equal(existing.claude.autoJoin, true)
})

test('Qoder explicitly selected on the command line reports the potential model call', async t => {
  const warning = t.mock.method(console, 'warn', () => {})
  const choice = await selectProducts({ products: 'qoder' }, { ask: noPrompt })
  assert.deepEqual(choice.install.qoder, { autoJoin: true })
  assert.match(warning.mock.calls[0].arguments[0], /one model call/)
})

test('interactive OpenCode selection explains explicit join and never prompts about automatic joining', async t => {
  const ask = t.mock.fn(() => 'yes')
  const manual = { opencode: { autoJoin: false } }
  const options = { ask, detected: ['opencode'] }
  assert.deepEqual(await selectProducts({}, options), { ...none, install: manual })
  assert.equal(ask.mock.callCount(), 1)
  assert.deepEqual(await selectProducts({}, { ...options, existing: manual }), { ...none, install: manual })
  assert.deepEqual(await selectProducts({}, { ...options, existing: manual, ask: () => 'n' }), none)
  assert.match(ask.mock.calls[0].arguments[0], /sesswire_join.*Configure opencode.*y\/N/)
  assert.deepEqual(await selectProducts({}, { ...options, ask: () => '' }), none)
})

test('OpenCode command line selections retain manual joining across installs and support removal', async t => {
  const warning = t.mock.method(console, 'warn', () => {})
  const manual = { opencode: { autoJoin: false } }
  assert.deepEqual(await selectProducts({ products: 'OpenCode, claude' }, { ask: noPrompt }),
    { ...none, install: { ...manual, claude: { autoJoin: true } } })
  assert.match(warning.mock.calls[0].arguments[0], /OpenCode.*sesswire_join/i)
  assert.deepEqual(await selectProducts({ products: 'opencode', 'no-auto-join': 'opencode' }, { existing: manual }), { ...none, install: manual })
  assert.match(warning.mock.calls[1].arguments[0], /OpenCode.*sesswire_join/i)
  assert.deepEqual(await selectProducts({ products: 'opencode' }, { existing: { opencode: { autoJoin: true } } }),
    { ...none, install: manual })
  assert.deepEqual(await selectProducts({ uninstall: 'opencode' }, { existing: manual }), { ...none, remove: ['opencode'] })
  assert.deepEqual(await selectProducts({ uninstall: 'all' }, { existing: manual }), { ...none, remove: ['opencode'], all: true })
})

test('OpenCode Desktop is a separate Windows opt-in with the shared manual CLI registration', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const manual = { opencode: { autoJoin: false } }
  const both = { ...manual, 'opencode-desktop': { autoJoin: false } }
  const options = { platform: 'win32', detected: Object.keys(both) }
  for (const products of ['opencode-desktop', 'opencode-desktop,opencode']) {
    assert.deepEqual(await selectProducts({ products }, { ...options, existing: manual }), { ...none, install: both })
  }
  assert.match(warn.mock.calls[0].arguments[0], /OpenCode Desktop.*process.*server-write.*sesswire_join/)
  const answers = ['y', '', 'y', 'yes']
  const ask = t.mock.fn(() => answers.shift())
  assert.deepEqual(await selectProducts({}, { ...options, ask }), { ...none, install: manual })
  assert.match(ask.mock.calls[1].arguments[0], /OpenCode Desktop.*y\/N/)
  assert.deepEqual(await selectProducts({}, { ...options, ask }), { ...none, install: both })
  assert.equal(ask.mock.callCount(), 4)
  assert.deepEqual(await selectProducts({ uninstall: 'opencode-desktop' }, { existing: both }),
    { ...none, remove: ['opencode-desktop'] })
  assert.deepEqual(await selectProducts({ uninstall: 'opencode' }, { existing: both }),
    { ...none, remove: ['opencode-desktop', 'opencode'] })
  await assert.rejects(selectProducts({ products: 'opencode-desktop' }, { platform: 'linux' }), /Windows.*macOS/)
})

test('macOS offers Desktop separately and never adds it during a CLI-only upgrade', async t => {
  t.mock.method(console, 'warn', () => {})
  const existing = { opencode: { autoJoin: false } }
  const both = { ...existing, 'opencode-desktop': { autoJoin: false } }
  const options = { platform: 'darwin', existing, detected: Object.keys(both) }
  assert.deepEqual(await selectProducts({ 'non-interactive': true }, options), none)
  assert.deepEqual((await selectProducts({ products: 'opencode' }, options)).install, existing)
  assert.deepEqual((await selectProducts({ products: 'opencode-desktop' }, options)).install, both)
  const answers = ['', '', '', 'y']
  const ask = () => answers.shift()
  assert.deepEqual((await selectProducts({}, { ...options, ask })).install, existing)
  assert.deepEqual((await selectProducts({}, { ...options, ask })).install, both)
  assert.equal(answers.length, 0)
})

test('macOS detects the stable OpenCode bundle in user and system Applications', async t => {
  const home = await mkdtemp(join(tmpdir(), 'sw mac app '))
  t.after(() => rm(home, { recursive: true, force: true }))
  const system = join(home, 'system/Applications')
  const find = () => productCommand('opencode-desktop', { platform: 'darwin', env: { HOME: home }, applications: system })
  assert.equal(find(), undefined)
  for (const folder of [system, join(home, 'Applications')]) {
    const app = join(folder, 'OpenCode.app')
    await mkdir(join(app, 'Contents'), { recursive: true })
    await writeFile(join(app, 'Contents/Info.plist'), '')
    assert.equal(find(), app)
  }
})

test('macOS skips inaccessible Desktop candidates and still offers other products', async t => {
  const home = await mkdtemp(join(tmpdir(), 'sw mac probe '))
  t.after(() => rm(home, { recursive: true, force: true }))
  const user = join(home, 'Applications')
  const system = join(home, 'system')
  const app = join(system, 'OpenCode.app')
  // A link loop makes stat fail on POSIX even if the tests run as root.
  await symlink(user, user, 'junction')
  await mkdir(join(app, 'Contents'), { recursive: true })
  await writeFile(join(app, 'Contents/Info.plist'), '')
  const options = { platform: 'darwin', env: { HOME: home, PATH: home }, applications: system }
  assert.equal(productCommand('opencode-desktop', options), app)
  await rm(app, { recursive: true })
  await symlink(app, app, 'junction')
  await writeFile(join(home, 'codex'), '', { mode: 0o700 })
  const detected = ['codex', 'opencode-desktop'].filter(name => productCommand(name, options))
  assert.deepEqual(detected, ['codex'])
  const choice = await selectProducts({}, { platform: 'darwin', detected, ask: () => 'yes' })
  assert.deepEqual(choice.install, { codex: { autoJoin: true } })
})

test('interactive choices default to no new integrations and automatic joining where available', async () => {
  const questions = []
  const answers = [' ', 'bad', 'YES', '', 'y', 'N', '', 'Y', 'no']
  const ask = question => { questions.push(question); return answers.shift() }
  const selection = await selectProducts({}, { ask, detected: ['codex', 'claude', 'copilot', 'qoder'] })
  assert.deepEqual(answers, [])
  assert.match(questions[0], /codex.*y\/N/i)
  assert.match(questions[3], /auto.*Y\/n/i)
  assert.match(questions[6], /experimental.*y\/N/i)
  assert.match(questions[7], /model call/i)
  assert.deepEqual(selection, { ...none, install: { claude: { autoJoin: true }, copilot: { autoJoin: false }, qoder: { autoJoin: false } } })
  const accepted = await selectProducts({}, { ask: () => 'yes', detected: ['copilot'] })
  assert.equal(accepted.experimental, true)
})

test('interactive defaults keep previous choices, including disabled auto-join and undetected integrations', async () => {
  const detected = ['codex', 'copilot']
  assert.deepEqual(await selectProducts({}, { ask: () => '', detected, existing }), none)
  const answers = ['', 'yes', 'n']
  assert.deepEqual(await selectProducts({}, { ask: () => answers.shift(), detected, existing }),
    { ...none, install: { codex: { autoJoin: true } } })
})

test('uninstall and rollback never prompt to install anything', async () => {
  const options = { ask: noPrompt, existing }
  assert.deepEqual(await selectProducts({ rollback: true }, options), none)
  assert.deepEqual(await selectProducts({ uninstall: 'claude' }, options), { ...none, remove: ['claude'] })
  assert.deepEqual(await selectProducts({ uninstall: 'claude, codex' }, options), { ...none, remove: ['claude', 'codex'] })
  assert.deepEqual(await selectProducts({ uninstall: 'all' }, options), { ...none, all: true, remove: ['codex', 'claude'] })
  assert.deepEqual(await selectProducts({ uninstall: 'all' }), { ...none, all: true })
})

test('invalid, duplicate and conflicting options fail before prompting', async () => {
  for (const values of [
    { products: 'unknown' }, { products: '' }, { products: 'codex,' }, { products: 'codex,Codex' },
    { products: 'constructor' }, { 'no-auto-join': 'toString' }, { uninstall: 'all,codex' }, { uninstall: '' },
    { products: 'codex', 'no-auto-join': 'claude' }, { products: 'claude', 'accept-experimental': true },
    { rollback: true, products: 'claude' }, { rollback: true, uninstall: 'all' },
    { uninstall: 'codex', products: 'claude' }, { uninstall: 'all', 'accept-experimental': true }
  ]) await assert.rejects(selectProducts(values, { ask: noPrompt }), /--/)
})

test('interactive detection checks only PATH executables and uses qodercli for Qoder', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sesswire-path-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ext = process.platform === 'win32' ? '.exe' : ''
  await mkdir(join(directory, 'codex' + ext))
  await writeFile(join(directory, 'qodercli' + ext), '', { mode: 0o700 })
  await writeFile(join(directory, 'opencode' + ext), '', { mode: 0o700 })
  if (!ext) await writeFile(join(directory, 'claude'), '', { mode: 0o600 })
  const questions = []
  const old = process.env.PATH
  try {
    process.env.PATH = directory
    await selectProducts({}, { ask: question => { questions.push(question); return 'n' } })
  } finally { process.env.PATH = old }
  assert.equal(questions.length, 2)
  assert.match(questions[0], /qoder/i)
  assert.match(questions[1], /opencode/i)
})

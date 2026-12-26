import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { selectProducts } from '../../src/installer/selection.js'

const none = { install: {}, remove: [], all: false, experimental: false }
const existing = { codex: { autoJoin: false }, claude: { autoJoin: true } }
const noPrompt = () => assert.fail('Unexpected interactive prompt')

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

test('interactive choices default to no new integrations and automatic joining for each selected product', async () => {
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
  if (!ext) await writeFile(join(directory, 'claude'), '', { mode: 0o600 })
  const questions = []
  const old = process.env.PATH
  try {
    process.env.PATH = directory
    await selectProducts({}, { ask: question => { questions.push(question); return 'n' } })
  } finally { process.env.PATH = old }
  assert.equal(questions.length, 1)
  assert.match(questions[0], /qoder/i)
})

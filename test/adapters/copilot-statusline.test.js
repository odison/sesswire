import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { publishCopilotStatus, readCopilotStatus } from '../../src/adapters/copilot/status.js'

const cli = fileURLToPath(new URL('../../src/adapters/copilot/statusline.js', import.meta.url))
const disconnected = '○ SW 已断开\n'

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'sw copilot status '))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const root = join(home, 'Sesswire')
  const dir = join(root, 'copilot-status')
  const id = randomUUID()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const env = { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home }
  const session = { nativeId: id, nickname: '始皇', shortcode: '@ABCDE', online: true, joined: true, left: false }
  function save(data, sid = id, name = '00000000-0000-4000-8000-000000000001') {
    const path = join(dir, sid)
    mkdirSync(path, { recursive: true, mode: 0o700 })
    writeFileSync(join(path, name + '.json'), JSON.stringify({ id: sid, updatedAt: Date.now(), ...data }), { mode: 0o600 })
  }
  function original(code, arg = '') {
    writeFileSync(join(home, 'original command.cjs'), code)
    const command = '"' + process.execPath + '" "' + join(home, 'original command.cjs') + '" ' + arg
    writeFileSync(join(root, 'copilot-statusline.json'), JSON.stringify({ command }), { mode: 0o600 })
  }
  function render(input = JSON.stringify({ session_id: id })) {
    assert.ok(existsSync(cli), 'missing Copilot status line wrapper')
    const run = spawnSync(process.execPath, [cli], { input, env, cwd: home, timeout: 6000, windowsHide: true })
    assert.equal(run.error, undefined)
    assert.equal(run.status, 0, run.stderr.toString())
    assert.equal(run.stderr.length, 0)
    return run.stdout
  }
  return { id, session, dir, home, save, original, render, env, root }
}

test('only retrying and conflicting Copilot snapshots renew without a fresh heartbeat', async t => {
  const { id, session, home } = fixture(t)
  const env = { LOCALAPPDATA: home }
  let now = Date.now(), state = { session, retrying: true }, polls = 0
  t.mock.method(Date, 'now', () => now)
  const close = publishCopilotStatus(id, env, () => { polls++; return { ...state } })
  try {
    // Wait for the next check to finish, including Windows directory setup.
    async function tick(ms) {
      now += ms
      const start = polls
      for (let i = 0; i < 600 && polls < start + 2; i++) await delay(30)
      assert.ok(polls >= start + 2)
      return readCopilotStatus(id, env)
    }
    const first = await tick(0)
    assert.equal(first.retrying, true)
    assert.equal((await tick(4500)).updatedAt, first.updatedAt)
    assert.equal((await tick(500)).updatedAt, now)
    assert.equal((await tick(15000)).session.nickname, session.nickname)
    state = { session, conflict: true }
    assert.equal((await tick(0)).conflict, true)
    assert.equal((await tick(20000)).conflict, true)
    state = { session }
    assert.equal((await tick(0)).session.online, true)
    assert.equal(await tick(15000), undefined)
    state = { session: { ...session } }
    assert.equal((await tick(0)).session.shortcode, session.shortcode)
  } finally { await close() }
})

test('Copilot CLI renders all five states and strips terminal controls from display data', t => {
  const { render, save, session } = fixture(t)
  assert.equal(render().toString(), disconnected)
  for (const [data, expected] of [
    [{}, '◌ SW 连接中'],
    [{ session }, '● SW 始皇 @ABCDE'],
    [{ session, conflict: true, retrying: true }, '◌ SW 始皇 @ABCDE 连接中'],
    [{ session, retrying: true }, '○ SW 始皇 @ABCDE 已断开'],
    [{ session: { ...session, joined: false, left: true } }, '– SW 始皇 @ABCDE 已退出'],
    [{ session: { ...session, joined: false } }, '– SW 未加入'],
    [{ session: { ...session, nickname: null } }, '● SW @ABCDE'],
    [{ session: { ...session, nickname: '\x1b[31m始\r\n皇\u202e\x07' } }, '● SW 始皇 @ABCDE']
  ]) {
    save(data)
    assert.equal(render().toString(), expected + '\n')
  }
})

test('Copilot /clear and /resume read only the exact UUID, never stale or mismatched records', t => {
  const { render, save, id, session, dir } = fixture(t)
  const other = randomUUID()
  save({ session })
  save({ session: { ...session, nativeId: other, nickname: '滕王', shortcode: '@R4D5P' } }, other)
  const read = value => render(JSON.stringify({ session_id: value })).toString()
  assert.equal(read(id), '● SW 始皇 @ABCDE\n')
  assert.equal(read(other), '● SW 滕王 @R4D5P\n')
  assert.equal(read(id), '● SW 始皇 @ABCDE\n')
  for (const bad of [null, [id], '../copilot-status/' + id, '..\\copilot-status\\' + id, id + ':stream', randomUUID()]) {
    assert.equal(read(bad), disconnected)
  }
  assert.equal(render('{').toString(), disconnected)
  save({ session: { ...session, nativeId: other } })
  assert.equal(read(id), disconnected)
  save({ session, id: other })
  assert.equal(read(id), disconnected)
  for (const updatedAt of [Date.now() - 16000, Date.now() + 60000, null]) {
    save({ session, updatedAt })
    assert.equal(read(id), disconnected)
  }
  const linked = randomUUID()
  save({ id: linked, session: { ...session, nativeId: linked } })
  symlinkSync(join(dir, id), join(dir, linked), process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(read(linked), disconnected)
})

test('a waiting second Copilot window cannot hide a live owner or restore an expired snapshot', t => {
  const { save, session, render, id } = fixture(t)
  save({ session, updatedAt: Date.now() - 2000 })
  save({ retrying: true, conflict: true }, id, randomUUID())
  assert.equal(render().toString(), '● SW 始皇 @ABCDE\n')
  save({ session, updatedAt: Date.now() - 16000 })
  assert.equal(render().toString(), '◌ SW 连接中\n')
})

test('Copilot wrapper passes raw JSON bytes once and keeps original stdout including ANSI, spaces and CRLF', t => {
  const { id, original, render, home } = fixture(t)
  const input = Buffer.from(' { "session_id" : "' + id + '","message":"你好" } \r\n')
  const first = '\x1b[35m原来\x1b[0m  \r\nsecond  \r\n'
  original('const fs=require("node:fs");fs.appendFileSync("input.bin",fs.readFileSync(0));process.stdout.write(' + JSON.stringify(first) + ')')
  assert.deepEqual(render(input), Buffer.from(first + disconnected))
  assert.deepEqual(readFileSync(join(home, 'input.bin')), input)
  original('process.stdout.write("A  ")')
  assert.equal(render('{').toString(), 'A  \n' + disconnected)
  original('process.stdout.write(process.argv[2])', '"$HOME"')
  assert.equal(render().toString(), home + '\n' + disconnected)
})

test('Copilot resolves environment references once before running the platform shell', t => {
  const { env, original, render } = fixture(t)
  Object.assign(env, { SW_LABEL: 'test', SW_EMPTY: '', SW_NESTED: '$SW_LABEL' })
  const quote = process.platform === 'win32' ? '"' : "'"
  const args = ['$SW_LABEL', '${SW_EMPTY:-fallback}', '${SW_MISSING:-two words}', '${SW_MISSING}', '$SW_NESTED', '~/x']
  original('process.stdout.write(JSON.stringify(process.argv.slice(2)))', args.map(a => quote + a + quote).join(' '))
  assert.equal(render().toString(), JSON.stringify(['test', '', 'two words', '${SW_MISSING}', '$SW_LABEL', '~/x']) + '\n' + disconnected)
})

test('Copilot uses the Windows profile for a leading tilde even when HOME differs', { skip: process.platform !== 'win32' }, t => {
  const { root, home, render, env } = fixture(t)
  env.HOME = join(home, 'different')
  env.SW_PROFILE = '~'
  env.USERPROFILE = join(process.env.SystemRoot, 'System32')
  writeFileSync(join(root, 'copilot-statusline.json'), JSON.stringify({ command: '$SW_PROFILE\\cmd.exe /d /c echo original' }))
  assert.equal(render().toString(), 'original\r\n' + disconnected)
})

test('Copilot directly executes an existing POSIX path with spaces', { skip: process.platform === 'win32' }, t => {
  const { root, home, render } = fixture(t)
  writeFileSync(join(home, 'line with spaces'), '#!/bin/sh\necho original\n', { mode: 0o700 })
  writeFileSync(join(root, 'copilot-statusline.json'), JSON.stringify({ command: '~/line with spaces' }))
  assert.equal(render().toString(), 'original\n' + disconnected)
})

test('a failed, missing or hung original command cannot suppress the Copilot session line', t => {
  const { save, session, original, render } = fixture(t)
  save({ session })
  const expected = '● SW 始皇 @ABCDE\n'
  original('console.error("private failure");process.exit(1)')
  assert.equal(render().toString(), expected)
  original('setInterval(()=>{},500)')
  const started = Date.now()
  assert.equal(render().toString(), expected)
  assert.ok(Date.now() - started < 5000, 'original command outlived its deadline')
})

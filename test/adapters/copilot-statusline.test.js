import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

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
  return { id, session, dir, home, save, original, render }
}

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

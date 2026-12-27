import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureStartup, removeStartup } from '../../src/installer/startup.js'

const windows = process.platform === 'win32'
const source = join(import.meta.dirname, '..', '..')

function shortcut(path, values) {
  const action = values
    ? '$s.TargetPath=$env:target; $s.Arguments=$env:args; $s.Description=$env:description; $s.WorkingDirectory=$env:cwd; $s.Save()'
    : '[Console]::OutputEncoding=[Text.Encoding]::UTF8; @{args=$s.Arguments;cwd=$s.WorkingDirectory} | ConvertTo-Json -Compress'
  const result = execFileSync('powershell.exe', ['-NoProfile', '-Command',
    '$ErrorActionPreference="Stop"; $s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:shortcut); ' + action], {
    windowsHide: true, encoding: 'utf8', env: { ...process.env, shortcut: path, ...values }
  })
  if (!values) return JSON.parse(result.trim())
}

async function fixture(t) {
  const local = await realpath(await mkdtemp(join(tmpdir(), 'sesswire startup & ')))
  t.after(() => rm(local, { recursive: true, force: true }))
  const root = join(local, 'Sesswire')
  const startupDirectory = join(local, 'Startup')
  await mkdir(startupDirectory)
  const path = join(startupDirectory, 'Sesswire.lnk')
  const warnings = []
  const options = { startupDirectory, warn: message => warnings.push(message) }
  const remove = () => removeStartup(root, options)
  const install = enabled => configureStartup(root, { ...options, enabled })
  const target = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const description = 'Start the Sesswire local router supervisor'
  const command = script => '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + script + '"'
  const legacy = (cwd = join(root, 'app', 'current'), changes = {}) => shortcut(path,
    { target, description, cwd, args: command(join(cwd, 'scripts', 'start.ps1')), ...changes })
  const cwd = join(root, 'bin')
  const args = command(join(cwd, 'start.ps1'))
  const check = () => assert.deepEqual(shortcut(path), { cwd, args })
  return { root, warnings, path, install, remove, legacy, check, args }
}

test('unspecified startup preserves bin/start.ps1 and never creates a missing shortcut', { skip: !windows }, async t => {
  const { warnings, path, install, remove, check } = await fixture(t)
  install(true)
  check()
  const bytes = await readFile(path)
  install()
  assert.deepEqual(await readFile(path), bytes)
  remove()
  await assert.rejects(readFile(path), { code: 'ENOENT' })
  remove()
  install()
  await assert.rejects(readFile(path), { code: 'ENOENT' })
  assert.deepEqual(warnings, [])
})

test('declining sign-in removes only a matching installed shortcut and is idempotent', { skip: !windows }, async t => {
  const { warnings, path, install, legacy } = await fixture(t)
  for (const create of [() => install(true), () => legacy()]) {
    create()
    await readFile(path)
    install(false)
    await assert.rejects(readFile(path), { code: 'ENOENT' })
  }
  install(false)
  await assert.rejects(readFile(path), { code: 'ENOENT' })
  assert.deepEqual(warnings, [])
})

test('the former app/current shortcut is automatically migrated or removed on uninstall', { skip: !windows }, async t => {
  const { warnings, path, install, remove, legacy, check } = await fixture(t)
  legacy()
  install()
  check()
  legacy()
  remove()
  await assert.rejects(readFile(path), { code: 'ENOENT' })
  assert.deepEqual(warnings, [])
})

test('a matching checkout shortcut migrates only with explicit startup consent', { skip: !windows }, async t => {
  const { warnings, path, install, remove, legacy, check } = await fixture(t)
  legacy(source)
  const bytes = await readFile(path)
  remove()
  assert.deepEqual(await readFile(path), bytes)
  assert.match(warnings.pop(), /Sesswire\.lnk/)
  install()
  assert.deepEqual(await readFile(path), bytes)
  assert.match(warnings.pop(), /Sesswire\.lnk/)
  install(true)
  check()
  assert.deepEqual(warnings, [])
})

test('keeps user changes and unrelated checkouts on both installation and removal', { skip: !windows }, async t => {
  const { root, warnings, path, install, remove, legacy, args } = await fixture(t)
  for (const [directory, changes] of [
    [undefined, { description: 'My shortcut' }], [undefined, { target: process.execPath }],
    [undefined, { cwd: source }], [join(root, 'other checkout')], [join(root, 'bin'), { args: args + ' -Other' }]
  ]) {
    legacy(directory, changes)
    const bytes = await readFile(path)
    for (const action of [() => install(true), () => install(false), remove]) {
      action()
      assert.deepEqual(await readFile(path), bytes)
      assert.match(warnings.pop(), /Sesswire\.lnk/)
    }
  }
})

test('retains an unrecognized shortcut file with a warning', { skip: !windows }, async t => {
  const { path, remove, warnings } = await fixture(t)
  await writeFile(path, 'unrecognized data')
  remove()
  assert.equal(await readFile(path, 'utf8'), 'unrecognized data')
  assert.match(warnings.pop(), /Sesswire\.lnk/)
})

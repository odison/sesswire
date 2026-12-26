import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { removeStartup } from '../../src/installer/startup.js'

const windows = process.platform === 'win32'

async function fixture(t) {
  const local = await mkdtemp(join(tmpdir(), 'sesswire startup & '))
  t.after(() => rm(local, { recursive: true, force: true }))
  const root = join(local, 'Sesswire')
  const startupDirectory = join(local, 'Startup')
  await mkdir(startupDirectory)
  const path = join(startupDirectory, 'Sesswire.lnk')
  const warnings = []
  const remove = () => removeStartup(root, { startupDirectory, warn: message => warnings.push(message) })
  return { root, startupDirectory, warnings, path, remove }
}

test('removes the installer shortcut from an isolated startup folder and tolerates repeated removal', { skip: !windows }, async t => {
  const { root, startupDirectory, warnings, path, remove } = await fixture(t)
  const script = join(import.meta.dirname, '..', '..', 'scripts', 'startup.ps1')
  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-DataRoot', root, '-StartupDirectory', startupDirectory], { windowsHide: true })
  assert.ok((await readFile(path)).length)
  await remove()
  await assert.rejects(readFile(path), { code: 'ENOENT' })
  await remove()
  assert.deepEqual(warnings, [])
})

test('preserves shortcuts with changed descriptions, executables or script arguments and warns', { skip: !windows }, async t => {
  const { root, warnings, path, remove } = await fixture(t)
  const target = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const description = 'Start the Sesswire local router supervisor'
  const args = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + join(root, 'app', 'current', 'scripts', 'start.ps1') + '"'
  for (const changes of [
    { description: 'My shortcut' }, { target: process.execPath },
    { args: args.replace('current', 'current.old') }, { args: args + ' -Other' }
  ]) {
    execFileSync('powershell.exe', ['-NoProfile', '-Command',
      '$ErrorActionPreference="Stop"; $s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:shortcut); ' +
      '$s.TargetPath=$env:target; $s.Arguments=$env:args; $s.Description=$env:description; $s.Save()'], {
      windowsHide: true, env: { ...process.env, shortcut: path, target, args, description, ...changes }
    })
    const bytes = await readFile(path)
    await remove()
    assert.deepEqual(await readFile(path), bytes)
    assert.match(warnings.pop(), /Sesswire\.lnk/)
  }
})

test('retains an unrecognized shortcut file with a warning', { skip: !windows }, async t => {
  const { path, remove, warnings } = await fixture(t)
  await writeFile(path, 'unrecognized data')
  await remove()
  assert.equal(await readFile(path, 'utf8'), 'unrecognized data')
  assert.match(warnings.pop(), /Sesswire\.lnk/)
})

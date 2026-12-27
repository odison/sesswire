import { execFileSync } from 'node:child_process'
import { lstat, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWrite } from './files.js'

const source = join(import.meta.dirname, '../..')

// Keep the same launch scripts and router.json reader even when current points
// to a checkout predating the installer. Never patch a verified release.
export async function installLaunchers(root, platform = process.platform) {
  const bin = join(root, 'bin')
  for (const name of ['', 'src', 'src/core', 'src/runtime', 'src/installer']) {
    const dir = join(bin, name)
    await mkdir(dir, { recursive: true })
    if (!(await lstat(dir)).isDirectory()) throw new Error('Expected a launcher directory, not a link')
  }
  await atomicWrite(join(bin, 'src/package.json'), '{"type":"module"}\n')
  for (const file of ['core/text.js', 'runtime/is-main.js', 'runtime/port.js', 'installer/files.js', 'installer/router-settings.js']) {
    await atomicWrite(join(bin, 'src', file), await readFile(join(source, 'src', file)))
  }
  const scripts = platform === 'darwin' ? ['mac-supervisor.mjs'] : ['resolve-install.ps1', 'stop.ps1', 'start.ps1']
  for (const file of scripts) {
    await atomicWrite(join(bin, file), await readFile(join(source, 'scripts', file)))
  }
}

function updateStartup(root, mode, { startupDirectory, warn = console.warn }) {
  if (process.platform !== 'win32') return
  const script = join(source, 'scripts', 'startup.ps1')
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-DataRoot', root]
  if (mode) args.push(mode)
  if (startupDirectory !== undefined) args.push('-StartupDirectory', startupDirectory)
  let result
  try {
    result = execFileSync('powershell.exe', args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
  } catch { throw new Error('Failed to update Sesswire.lnk in the Windows Startup folder.') }
  if (result.trim() === 'preserved') warn('Preserved Sesswire.lnk because it does not match this installation. Check the Windows Startup folder.')
}

export function configureStartup(root, options = {}) {
  if (options.enabled === false) return removeStartup(root, options)
  updateStartup(root, options.enabled ? undefined : '-MigrateOnly', options)
}

export function removeStartup(root, options = {}) {
  updateStartup(root, '-Remove', options)
}

import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

export function removeStartup(root, { startupDirectory, warn = console.warn } = {}) {
  if (process.platform !== 'win32') return
  const script = join(import.meta.dirname, '..', '..', 'scripts', 'startup.ps1')
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Remove', '-DataRoot', root]
  if (startupDirectory !== undefined) args.push('-StartupDirectory', startupDirectory)
  let result
  try {
    result = execFileSync('powershell.exe', args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
  } catch { throw new Error('Failed to remove Sesswire.lnk from the Windows Startup folder.') }
  if (result.trim() === 'preserved') warn('Preserved Sesswire.lnk because it does not match this installation. Check the Windows Startup folder.')
}

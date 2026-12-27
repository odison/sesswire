import { execFileSync } from 'node:child_process'
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { isMain } from '../src/runtime/is-main.js'

export async function service(args, { platform = process.platform, run = execFileSync, manageMac } = {}) {
  const [action] = args
  if (args.length !== 1 || !['start', 'stop', 'enable', 'disable', 'status'].includes(action)) {
    throw new Error('Usage: npm run service -- start|stop|enable|disable|status')
  }
  if (platform === 'win32' && (action === 'start' || action === 'stop')) {
    run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      join(import.meta.dirname, action + '.ps1'), ...(action === 'start' ? ['-Wait'] : [])],
    { windowsHide: true, stdio: 'inherit' })
    return
  }
  if (platform !== 'darwin') throw new Error('This service command requires macOS. On Windows use install.ps1 -Startup or -NoStartup.')
  const { localPaths } = await import('../src/runtime/config.js')
  const { readOptional } = await import('../src/installer/files.js')
  const { macService } = await import('../src/installer/mac-service.js')
  const { DatabaseSync } = await import('node:sqlite')
  const { root } = localPaths()
  const app = join(root, 'app')
  try { await access(join(root, 'bin/mac-supervisor.mjs')) }
  catch { throw new Error('Install this version with sh ./install.sh before managing the macOS service.') }
  // Serialize with installation, without triggering the installer's recovery logic.
  const db = new DatabaseSync(join(app, 'install.lock.sqlite'))
  try {
    db.exec('BEGIN EXCLUSIVE')
    if (await readOptional(join(app, 'restore.json')) !== undefined) throw new Error('Run the installer to recover the interrupted installation first.')
    const result = await (manageMac ?? macService)(root, action)
    if (action === 'status') {
      console.log('Login startup: ' + (result.enabled ? 'configured' : 'off'))
      console.log('Background service: ' + (result.running ? 'healthy' : 'stopped or unhealthy'))
    } else if (action === 'disable') console.log('Login startup disabled. Background service stopped.')
    else if (action === 'stop') console.log('Background service stopped. Login startup unchanged.')
    else console.log('Sesswire background service is healthy.' + (action === 'enable' ? ' Login startup configured.' : ''))
  } finally { db.close() }
}

if (isMain(import.meta)) {
  try { await service(process.argv.slice(2)) }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}

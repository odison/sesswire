import { spawnSync } from 'node:child_process'
import { lstat, mkdir, readFile, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { atomicWrite, readOptional } from './files.js'
import { routerSettings } from './router-settings.js'
import { healthy as checkHealth, offline } from './upgrade.js'

const label = 'io.github.odison.sesswire'
const preserved = 'Unrecognized Sesswire LaunchAgent. Preserved the existing entry. Check ~/Library/LaunchAgents.'

function xml(value) {
  if (!isAbsolute(value) || /[\x00-\x1f\ufffe\uffff]/.test(value)) throw new Error('Invalid LaunchAgent path')
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function plist(root, node) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    '  <key>Label</key><string>' + label + '</string>',
    '  <key>ProgramArguments</key><array>',
    '    <string>' + xml(node) + '</string>',
    '    <string>' + xml(join(root, 'bin/mac-supervisor.mjs')) + '</string>',
    '  </array>',
    '  <key>RunAtLoad</key><true/>',
    '  <key>StandardOutPath</key><string>' + xml(join(root, 'supervisor.log')) + '</string>',
    '  <key>StandardErrorPath</key><string>' + xml(join(root, 'supervisor.error.log')) + '</string>',
    '</dict></plist>', ''
  ].join('\n')
}

// Accept a changed Node installation, but never adopt another data root or user edits.
async function ownedFile(path, root) {
  let stat
  try { stat = await lstat(path) } catch (error) { if (error.code === 'ENOENT') return; throw error }
  if (!stat.isFile() || stat.size > 65536) throw new Error(preserved)
  const text = await readFile(path, 'utf8')
  const node = /<array>\s*<string>([^<]+)<\/string>/.exec(text)?.[1]
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
  if (!node || text !== plist(root, node)) throw new Error(preserved)
  return text
}

function run(command, ...args) {
  const result = spawnSync('/bin/launchctl', [command, ...args], { encoding: 'utf8', timeout: 15000 })
  if (result.status === 0) return result.stdout
  if (command === 'print' && [3, 113].includes(result.status)) return null
  throw new Error('launchctl ' + command + ' failed. Check the macOS graphical login session and Login Items settings.')
}

async function waitFor(check, timeout, message) {
  const end = Date.now() + timeout
  do {
    if (await check()) return
    if (Date.now() >= end) throw new Error(message)
    await delay(150)
  } while (true)
}

// One label per GUI user. A one-session plist lives outside Library/LaunchAgents.
export async function macService(root, action, {
  startupDirectory = join(homedir(), 'Library/LaunchAgents'), uid = process.getuid(),
  node = process.execPath, launchctl = run, healthy = checkHealth, timeout = 15000, write = atomicWrite
} = {}) {
  if (!['enable', 'disable', 'start', 'stop', 'status', 'refresh'].includes(action)) throw new Error('Invalid service action')
  const login = join(startupDirectory, label + '.plist')
  const temporary = join(root, 'bin', label + '.plist')
  const domain = 'gui/' + uid
  const target = domain + '/' + label
  const saved = await ownedFile(login, root)
  if (action === 'refresh' && !saved) return
  const session = await ownedFile(temporary, root)
  if (!saved && !session && (action === 'stop' || action === 'disable')) return
  function current() {
    const output = launchctl('print', target)
    if (output == null) return
    const path = /^\s*path = (.+)$/m.exec(output)?.[1]
    if (path !== login && path !== temporary) throw new Error('Another launchd job uses the Sesswire label.')
    return { path, active: /^\s*pid = [1-9]\d*$/m.test(output) }
  }
  const loaded = current()
  if (loaded && !(loaded.path === login ? saved : session)) throw new Error(preserved)
  const stop = async () => {
    launchctl('bootout', target)
    await waitFor(async () => {
      if (current()) return false
      try { return await offline(root, () => true) }
      catch (error) {
        if (['SESSWIRE_INSTANCE_RUNNING', 'SESSWIRE_SUPERVISOR_RUNNING'].includes(error.code)) return false
        throw error
      }
    }, timeout, 'Sesswire has not stopped. Wait before upgrading.')
  }
  if (action === 'stop' || action === 'disable') {
    if (loaded) await stop()
    if (session) await unlink(temporary)
    if (action === 'disable' && saved) await unlink(login)
    return
  }
  const { port } = await routerSettings(root, {})
  if (action === 'status') return { enabled: !!saved, running: !!loaded?.active && await healthy(root, port) }
  if (await readOptional(join(root, 'app/restore.json')) !== undefined) throw new Error('Run the installer to recover the interrupted installation first.')
  const path = saved || action === 'enable' ? login : temporary
  const before = path === login ? saved : session
  const content = plist(root, node)
  const wasHealthy = loaded?.active && await healthy(root, port)
  if (wasHealthy && loaded.path === path && before === content) return true
  const waitReady = expected => waitFor(async () => {
    const job = current()
    return job?.path === expected && job.active && await healthy(root, port)
  }, timeout, 'Sesswire failed its health check. Check supervisor.error.log and the configured port.')
  if (path === login) await mkdir(startupDirectory, { recursive: true, mode: 0o700 })
  if (loaded) await stop()
  let writeAttempted = false, submitted = false
  try {
    await offline(root, () => {})
    if (before !== content) {
      writeAttempted = true
      await write(path, content)
    }
    launchctl('bootstrap', domain, path)
    submitted = true
    await waitReady(path)
  } catch (error) {
    if (submitted && current()?.path === path) await stop()
    if (current()) throw error
    if (writeAttempted && await ownedFile(path, root) === content) {
      if (before) await write(path, before)
      else await unlink(path)
    }
    if (wasHealthy) {
      const original = loaded.path === login ? saved : session
      await offline(root, () => {})
      if (await ownedFile(loaded.path, root) !== original || current()) throw new Error(preserved)
      launchctl('bootstrap', domain, loaded.path)
      await waitReady(loaded.path)
    }
    throw error
  }
  if (path === login && session) await unlink(temporary)
  return true
}

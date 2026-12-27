import { execFile, spawn } from 'node:child_process'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { localPaths } from '../../runtime/config.js'
import { isMain } from '../../runtime/is-main.js'
import { addressLine } from '../claude-code/hooks/address-line.js'
import { readCopilotStatus } from './status.js'

const windows = process.platform === 'win32'
const timeoutMs = 2000

function plain(value) {
  if (typeof value !== 'string') return ''
  return stripVTControlCharacters(value.slice(0, 4096)).replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, '').toWellFormed()
}

// Only the installer's saved command is executable. The current statusLine
// points back here and the incoming JSON belongs exclusively on stdin.
function savedCommand(env) {
  if (env.SESSWIRE_COPILOT_STATUS_ACTIVE) return
  try {
    const path = join(localPaths(env).root, 'copilot-statusline.json')
    const info = lstatSync(path)
    if (!info.isFile() || info.nlink !== 1 || info.size > 128 * 1024) return
    const { command } = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof command !== 'string' || !command.trim() || command.includes('\0')) return
    // Copilot 1.0.129 expands variables once, before the leading tilde and shell.
    return command.replace(/\$\{([A-Za-z_]\w*)(?::-([^}]*))?\}|\$([A-Za-z_]\w*)/g,
      (match, name, fallback, bare) => Object.hasOwn(env, name ?? bare) ? env[name ?? bare] : fallback ?? match)
      .replace(/^~(?=[\\/]|$)/, () => homedir())
  } catch { /* The original command is optional. */ }
}

function stopTree(child) {
  if (!child.pid) return
  if (windows) {
    const kill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
    execFile(kill, ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, timeout: 1000 }, error => {
      if (error) child.kill()
    })
  } else {
    try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill() }
  }
}

function originalOutput(command, input) {
  return new Promise(resolve => {
    const child = spawn(command, {
      shell: windows || !existsSync(command), detached: !windows, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, SESSWIRE_COPILOT_STATUS_ACTIVE: '1' }
    })
    const chunks = []
    const timer = setTimeout(() => {
      child.stdin.destroy()
      child.stdout.destroy()
      stopTree(child)
      child.unref()
      resolve()
    }, timeoutMs)
    child.once('error', () => { clearTimeout(timer); resolve() })
    child.stdin.on('error', () => {}) // The command may not consume stdin.
    child.stdout.on('data', chunk => chunks.push(chunk))
    child.once('close', code => {
      clearTimeout(timer)
      resolve(code === 0 ? Buffer.concat(chunks) : undefined)
    })
    child.stdin.end(input)
  })
}

if (isMain(import.meta)) {
  let input = Buffer.alloc(0), id
  try {
    input = readFileSync(0)
    id = JSON.parse(input.toString('utf8')).session_id
  } catch { /* Still pass the original bytes through on a malformed snapshot. */ }
  const command = savedCommand(process.env)
  const output = command && await originalOutput(command, input).catch(() => undefined)
  if (output?.length) {
    process.stdout.write(output)
    if (output.at(-1) !== 10) process.stdout.write('\n')
  }
  const current = readCopilotStatus(id, process.env) ?? { disconnected: true }
  process.stdout.write(addressLine(id, current, plain) + '\n')
}

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const probeOptions = { windowsHide: true, timeout: 2500, maxBuffer: 8192 }

// This checks only for the managed queue backend. The parent cannot identify
// a thread or a window. Never log command lines, even on probe failure.
export async function hasManagedDaemon() {
  const pid = process.ppid
  if (!Number.isSafeInteger(pid) || pid <= 1) return false
  if (process.platform === 'win32') {
    const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const script = [
      '$p = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=' + pid + '" -Property Name,CommandLine',
      'if ($p.Name -eq "codex.exe" -and $p.CommandLine -match \'^(?:"[^"]+"|\\S+)\\s+app-server\\s+(?:.*\\s)?--managed-daemon(?:\\s|$)\') { "managed" }'
    ].join('\n')
    const { stdout } = await run(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], probeOptions)
    return stdout.trim() === 'managed'
  }
  if (process.platform === 'linux') {
    const [command, subcommand, ...args] = (await readFile('/proc/' + pid + '/cmdline', 'utf8')).split('\0')
    return /(?:^|\/)codex$/.test(command) && subcommand === 'app-server' && args.includes('--managed-daemon')
  }
  const { stdout } = await run('/bin/ps', ['-ww', '-p', String(pid), '-o', 'command='], probeOptions)
  return /^(?:\/[^\n]*\/)?codex\s+app-server\s+(?:.*\s)?--managed-daemon(?:\s|$)/.test(stdout.trim())
}

// Keep draining stderr to avoid blocking the child, but retain only a small,
// complete diagnostic. A partial line cannot prove a definite rejection.
export function watchQueueRejection(child, nativeId) {
  const limit = 4096
  let diagnostic = ''
  let bytes = 0
  child.stderr?.on('data', chunk => {
    bytes += Buffer.byteLength(chunk)
    if (bytes <= limit) diagnostic += chunk.toString()
  })
  child.stderr?.on('error', () => { bytes = Infinity })
  return () => {
    if (bytes > limit) return false
    const match = /^(?:Error: failed to queue session message: thread\/queue\/add failed: failed to read thread: invalid thread-store request: )?no rollout found for thread id ([\da-f-]+)(?: \(code -32603\))?$/i.exec(diagnostic.trim())
    return match?.[1].toLowerCase() === nativeId.toLowerCase()
  }
}

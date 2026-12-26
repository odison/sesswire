import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

const windows = process.platform === 'win32'
const execute = promisify(execFile)
const instanceId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const unavailable = () => new Error('OpenCode private endpoint unavailable')
const validInstance = id => typeof id === 'string' && instanceId.test(id)
const validEndpoint = value => validInstance(value?.instance) && Number.isInteger(value.port) && value.port > 0 &&
  value.port <= 65535 && typeof value.secret === 'string' && /^[0-9a-f]{64}$/.test(value.secret)

// Windows ignores POSIX modes. Create the directory with a protected, inheritable
// DACL from the outset. Only return names, never send credentials to the helper.
const permissions = String.raw`
$ErrorActionPreference = 'Stop'
$dir = $env:SW_DIR
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
function Check-Private($entry) {
  if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { return $false }
  $acl = $entry.GetAccessControl()
  $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
  # Files created by an elevated process belong to Administrators, not the user.
  # The directory owner is always set explicitly.
  $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier])
  $elevated = $entry -is [IO.FileInfo] -and $owner.Value -eq 'S-1-5-32-544'
  if (($owner -ne $sid -and !$elevated) -or $rules.Count -ne 1) { return $false }
  $rule = $rules[0]
  if ($rule.IdentityReference -ne $sid -or $rule.AccessControlType -ne 'Allow' -or $rule.FileSystemRights -ne 'FullControl') { return $false }
  if ($entry -is [IO.DirectoryInfo]) {
    return $acl.AreAccessRulesProtected -and $rule.InheritanceFlags -eq 'ContainerInherit, ObjectInherit' -and $rule.PropagationFlags -eq 'None'
  }
  return $true
}
if (!$env:SW_FILE) {
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($sid)
  $acl.SetAccessRuleProtection($true, $false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
  [void][IO.Directory]::CreateDirectory($dir, $acl)
}
$root = [IO.DirectoryInfo]::new($dir)
if (!(Check-Private $root)) { exit 1 }
$filter = if ($env:SW_FILE) { $env:SW_FILE } else { '*.json' }
foreach ($item in $root.EnumerateFiles($filter)) {
  if ($item.Name -cmatch '^[0-9a-f-]{36}\.json$') {
    try { if (Check-Private $item) { $item.Name } } catch { }
  }
}
`

async function privateFiles(directory, filename, signal) {
  if (!isAbsolute(directory)) throw unavailable()
  const parent = dirname(directory)
  if (!filename) await mkdir(parent, { recursive: true, mode: 0o700 })
  if (!(await lstat(parent)).isDirectory()) throw unavailable()
  if (windows) {
    const root = process.env.SystemRoot || 'C:\\Windows'
    const shell = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    // A cold PowerShell start can exceed 10 seconds. Publishing is not retried,
    // so a timeout disables Sesswire until the OpenCode service restarts.
    const { stdout } = await execute(shell, ['-NoProfile', '-NonInteractive', '-Command', permissions], {
      env: { SystemRoot: root, SW_DIR: directory, SW_FILE: filename ?? '' }, windowsHide: true, timeout: 30000, signal
    })
    return stdout.trim().split(/\r?\n/).filter(Boolean)
  }
  if (!filename) {
    try { await mkdir(directory, { mode: 0o700 }) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  const info = await lstat(directory)
  if (!info.isDirectory() || !privateMode(info)) throw unavailable()
  return filename ? [filename] : readdir(directory)
}

const privateMode = info => info.uid === process.getuid() && !(info.mode & 0o077)
const same = (a, b) => a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs

function gone(pid) {
  try { process.kill(pid, 0); return false }
  catch (error) { return error.code === 'ESRCH' }
}

async function load(path, instance) {
  const before = await lstat(path)
  if (!before.isFile() || before.nlink !== 1 || before.size > 1024 || (!windows && !privateMode(before))) throw unavailable()
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const info = await handle.stat()
    if (!same(before, info)) throw unavailable()
    const value = JSON.parse(await handle.readFile('utf8'))
    if (!validEndpoint(value) || value.instance !== instance || Object.keys(value).length !== 4 ||
        !Number.isInteger(value.pid) || value.pid < 1 || value.pid > 0x7fffffff) throw unavailable()
    return { value, info }
  } finally { await handle.close() }
}

async function discard(path, info) {
  const current = await lstat(path)
  if (same(current, info) && current.isFile() && current.nlink === 1) await unlink(path)
}

export async function publishEndpoint(directory, endpoint) {
  try {
    if (!validEndpoint(endpoint)) throw unavailable()
    const { instance, port, secret } = endpoint
    for (const name of await privateFiles(directory)) {
      const id = name.slice(0, -5)
      if (!name.endsWith('.json') || !validInstance(id)) continue
      const path = join(directory, name)
      try {
        const { value, info } = await load(path, id)
        if (gone(value.pid)) await discard(path, info)
      } catch { /* Ignore unrelated, partially written or concurrently removed files. */ }
    }
    const path = join(directory, instance + '.json')
    const handle = await open(path, 'wx', 0o600)
    let info
    try {
      info = await handle.stat()
      await handle.writeFile(JSON.stringify({ instance, port, secret, pid: process.pid }))
    } finally { await handle.close() }
    return async () => {
      try { await discard(path, info) }
      catch (error) { if (error.code !== 'ENOENT') throw unavailable() }
    }
  } catch { throw unavailable() }
}

export async function readEndpoint(directory, instance, signal) {
  try {
    signal?.throwIfAborted()
    if (!validInstance(instance)) throw unavailable()
    const name = instance + '.json'
    if (!(await privateFiles(directory, name, signal)).includes(name)) throw unavailable()
    signal?.throwIfAborted()
    const { value } = await load(join(directory, name), instance)
    if (gone(value.pid)) throw unavailable()
    return { instance, port: value.port, secret: value.secret }
  } catch { throw unavailable() }
}

import { execFile } from 'node:child_process'
import { lstat, mkdir, readdir } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

const windows = process.platform === 'win32'
const execute = promisify(execFile)
const unavailable = () => new Error('Private directory unavailable')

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

export async function privateJsonFiles(directory, filename, signal) {
  if (!isAbsolute(directory)) throw unavailable()
  const parent = dirname(directory)
  if (!filename) await mkdir(parent, { recursive: true, mode: 0o700 })
  if (!(await lstat(parent)).isDirectory()) throw unavailable()
  if (windows) {
    const root = process.env.SystemRoot || 'C:\\Windows'
    const shell = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    // A cold PowerShell start can exceed 10 seconds.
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

export const privateMode = info => info.uid === process.getuid() && !(info.mode & 0o077)

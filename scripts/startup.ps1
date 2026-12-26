param(
  [switch]$Remove,
  [ValidateNotNullOrEmpty()][string]$StartupDirectory = [Environment]::GetFolderPath('Startup'),
  [ValidateNotNullOrEmpty()][string]$DataRoot = (Join-Path $env:LOCALAPPDATA 'Sesswire')
)
$ErrorActionPreference = 'Stop'
$path = Join-Path $StartupDirectory 'Sesswire.lnk'
$current = Join-Path $DataRoot 'app\current'
$target = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""$(Join-Path $current 'scripts\start.ps1')"""
$description = 'Start the Sesswire local router supervisor'
$exists = Test-Path -LiteralPath $path
if ($Remove -and -not $exists) { return }

$shell = New-Object -ComObject WScript.Shell
if ($Remove) {
  # Old checkout-based installers used the same description. Verify the entire command.
  try {
    $item = Get-Item -LiteralPath $path -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return 'preserved' }
    $shortcut = $shell.CreateShortcut($path)
    $owned = [string]::Equals($shortcut.Description, $description, [StringComparison]::Ordinal) -and
      [string]::Equals($shortcut.TargetPath, $target, [StringComparison]::OrdinalIgnoreCase) -and
      [string]::Equals($shortcut.Arguments, $arguments, [StringComparison]::OrdinalIgnoreCase)
  } catch { $owned = $false }
  if (-not $owned) { return 'preserved' }
  Remove-Item -LiteralPath $path
  return
}

$shortcut = $shell.CreateShortcut($path)
if ($exists -and $shortcut.Description -ne $description) {
  throw 'Existing Sesswire.lnk does not belong to this installer.'
}
$shortcut.TargetPath = $target
$shortcut.Arguments = $arguments
$shortcut.WorkingDirectory = $current
$shortcut.Description = $description
$shortcut.Save()

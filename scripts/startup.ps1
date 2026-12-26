param(
  [switch]$Remove,
  [switch]$MigrateOnly,
  [ValidateNotNullOrEmpty()][string]$StartupDirectory = [Environment]::GetFolderPath('Startup'),
  [ValidateNotNullOrEmpty()][string]$DataRoot = (Join-Path $env:LOCALAPPDATA 'Sesswire')
)
$ErrorActionPreference = 'Stop'
$path = Join-Path $StartupDirectory 'Sesswire.lnk'
$bin = Join-Path $DataRoot 'bin'
$target = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$description = 'Start the Sesswire local router supervisor'
$exists = Test-Path -LiteralPath $path
if (-not $exists -and ($Remove -or $MigrateOnly)) { return }

function Get-StartupArguments([string]$Directory, [string]$Script) {
  return "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""$(Join-Path $Directory $Script)"""
}

function Test-StartupCommand($Shortcut, [string]$Directory, [string]$Script) {
  $expected = Get-StartupArguments $Directory $Script
  return [string]::Equals($Shortcut.WorkingDirectory, $Directory, [StringComparison]::OrdinalIgnoreCase) -and
    [string]::Equals($Shortcut.Arguments, $expected, [StringComparison]::OrdinalIgnoreCase)
}

$shell = New-Object -ComObject WScript.Shell
if ($exists) {
  try {
    $item = Get-Item -LiteralPath $path -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return 'preserved' }
    $shortcut = $shell.CreateShortcut($path)
    if (-not [string]::Equals($shortcut.Description, $description, [StringComparison]::Ordinal) -or
        -not [string]::Equals($shortcut.TargetPath, $target, [StringComparison]::OrdinalIgnoreCase)) { return 'preserved' }
    $stable = Test-StartupCommand $shortcut $bin 'start.ps1'
    $legacy = Test-StartupCommand $shortcut (Join-Path $DataRoot 'app\current') 'scripts\start.ps1'
    # Only explicit -Startup can replace a matching launcher from this checkout.
    $checkout = -not ($Remove -or $MigrateOnly) -and
      (Test-StartupCommand $shortcut (Split-Path -Parent $PSScriptRoot) 'scripts\start.ps1')
    if (-not ($stable -or $legacy -or $checkout)) { return 'preserved' }
  } catch { return 'preserved' }
  if ($Remove) { Remove-Item -LiteralPath $path; return }
  if ($stable) { return }
} else {
  $shortcut = $shell.CreateShortcut($path)
}
$shortcut.TargetPath = $target
$shortcut.Arguments = Get-StartupArguments $bin 'start.ps1'
$shortcut.WorkingDirectory = $bin
$shortcut.Description = $description
$shortcut.Save()

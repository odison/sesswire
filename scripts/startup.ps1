$ErrorActionPreference = 'Stop'
$startup = [Environment]::GetFolderPath('Startup')
$path = Join-Path $startup 'Sesswire.lnk'
$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
if ((Test-Path -LiteralPath $path) -and $shortcut.Description -ne 'Start the Sesswire local router supervisor') {
  throw 'Existing Sesswire.lnk does not belong to this installer.'
}
$current = Join-Path $env:LOCALAPPDATA 'Sesswire\app\current'
$shortcut.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$shortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""$(Join-Path $current 'scripts\start.ps1')"""
$shortcut.WorkingDirectory = $current
$shortcut.Description = 'Start the Sesswire local router supervisor'
$shortcut.Save()

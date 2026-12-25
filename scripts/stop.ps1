$ErrorActionPreference = 'Stop'
$pidPath = Join-Path $env:LOCALAPPDATA 'Sesswire\supervisor.pid'
if (-not (Test-Path -LiteralPath $pidPath)) { Write-Host 'Sesswire supervisor is not running.'; exit 0 }
$supervisorPid = 0
[int]::TryParse((Get-Content -LiteralPath $pidPath -Raw).Trim(), [ref]$supervisorPid) | Out-Null
if ($supervisorPid -le 0) {
  Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue
  Write-Host 'Sesswire supervisor is not running.'
  exit 0
}
try {
  $repo = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
  $supervisorScript = Join-Path $repo 'src\runtime\supervisor.js'
  try { $process = Get-CimInstance Win32_Process -Filter "ProcessId=$supervisorPid" -ErrorAction Stop }
  catch {
    Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue
    Write-Host 'Sesswire supervisor is not running.'
    exit 0
  }
  if ($process.Name -ne 'node.exe' -or -not $process.CommandLine -or $process.CommandLine.IndexOf($supervisorScript, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) { Write-Host 'The saved Sesswire PID is no longer the Sesswire supervisor.'; exit 1 }
  # Stop the supervisor and its owned router child together. Windows does not
  # reliably deliver a catchable SIGTERM through Stop-Process, so taskkill /T
  # is used only after the command line has been verified above.
  & taskkill.exe /PID $supervisorPid /T /F | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'taskkill failed' }
  Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue
  Write-Host 'Sesswire supervisor stopped.'
} catch [System.Management.Automation.ActionPreferenceStopException] {
  Write-Host 'Sesswire supervisor is not running.'
} catch {
  Write-Host 'Sesswire supervisor could not be stopped cleanly. Check the Sesswire processes and supervisor.log.'
  exit 1
}

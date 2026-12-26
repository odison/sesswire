param([int]$ExpectedPid, [string]$ExpectedStarted, [string]$ExpectedDirectory)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'resolve-install.ps1')
$pidPath = Join-Path $env:LOCALAPPDATA 'Sesswire\supervisor.pid'
if ($ExpectedPid -and (-not (Test-Path -LiteralPath $pidPath))) { throw 'Cannot verify the candidate PID.' }
if (-not (Test-Path -LiteralPath $pidPath)) { Write-Host 'Sesswire supervisor is not running.'; exit 0 }
$supervisorPid = 0
[int]::TryParse((Get-Content -LiteralPath $pidPath -Raw).Trim(), [ref]$supervisorPid) | Out-Null
if ($ExpectedPid -and $supervisorPid -ne $ExpectedPid) { throw 'Candidate PID changed. Refusing to stop.' }
if ($supervisorPid -le 0) {
  Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue
  Write-Host 'Sesswire supervisor is not running.'
  exit 0
}
function Open-SesswireProcess($info, $scriptPath) {
  if (-not $info) { return }
  # Match the complete script argument, including paths with spaces.
  $pattern = '^\s*(?:"[^"]+"|\S+)\s+(?:"{0}"|{0})\s*$' -f [regex]::Escape($scriptPath)
  if ($info.Name -ne 'node.exe' -or -not $info.CommandLine -or $info.CommandLine -notmatch $pattern) {
    throw 'Unexpected Sesswire process command line. Refusing to stop the process tree.'
  }
  try { $owned = [System.Diagnostics.Process]::GetProcessById($info.ProcessId) }
  catch [System.ArgumentException] { return } # Already exited during discovery.
  try {
    # Pin the process before checking for PID reuse. CIM timestamps have microsecond precision.
    $null = $owned.Handle
    if ([Math]::Abs($owned.StartTime.Ticks - $info.CreationDate.Ticks) -ge 10) {
      throw 'Sesswire process identity changed. Refusing to stop the process tree.'
    }
    return $owned
  } catch {
    $owned.Dispose()
    if (-not (Get-CimInstance Win32_Process -Filter "ProcessId=$($info.ProcessId)")) { return }
    throw
  }
}

$processes = [System.Collections.Generic.List[System.Diagnostics.Process]]::new()
try {
  $repo = Get-SesswireRoot (Split-Path -Parent $PSScriptRoot)
  $info = Get-CimInstance Win32_Process -Filter "ProcessId=$supervisorPid"
  $supervisor = Open-SesswireProcess $info (Join-Path $repo 'src\runtime\supervisor.js')
  if ($supervisor) {
    $processes.Add($supervisor)
    if ($ExpectedPid -and ($ExpectedDirectory -ne $repo -or [string]$supervisor.StartTime.ToUniversalTime().Ticks -cne $ExpectedStarted)) {
      throw 'Candidate start time or release directory changed. Refusing to stop.'
    }
    # There may be no router during restart backoff.
    foreach ($child in (Get-CimInstance Win32_Process -Filter "ParentProcessId=$supervisorPid")) {
      # A dead parent's PID can be reused. An older process is an unrelated orphan.
      if ($child.CreationDate -lt $info.CreationDate) { continue }
      # Windows can attach a console host to a hidden supervisor.
      if ($child.ExecutablePath -eq (Join-Path ([Environment]::SystemDirectory) 'conhost.exe')) { continue }
      $router = Open-SesswireProcess $child (Join-Path $repo 'src\runtime\main.js')
      if ($router) { $processes.Add($router) }
    }
    $killCode = 0
    # Stop the supervisor first so it cannot restart the router. Do not use /T:
    # it also follows parent PIDs. The open handles keep these PIDs from being reused.
    foreach ($owned in $processes) {
      if ($owned.WaitForExit(0)) { continue }
      # The router can exit on its own first. Windows PowerShell must not treat that
      # message as a failure. The handles determine whether shutdown completed.
      & { $ErrorActionPreference = 'Continue'; & taskkill.exe /PID $owned.Id /F 2>$null | Out-Null }
      $killCode = $LASTEXITCODE
    }
    # taskkill can return while the router still owns its port and SQLite locks.
    $timer = [System.Diagnostics.Stopwatch]::StartNew()
    foreach ($owned in $processes) {
      $remaining = [Math]::Max(0L, 10000L - $timer.ElapsedMilliseconds)
      if (-not $owned.WaitForExit([int]$remaining)) {
        throw "Timed out waiting for Sesswire process $($owned.Id) to exit (taskkill code $killCode). Kept supervisor.pid."
      }
    }
  }
  if ((Test-Path -LiteralPath $pidPath) -and (Get-Content -LiteralPath $pidPath -Raw).Trim() -eq [string]$supervisorPid) {
    Remove-Item -LiteralPath $pidPath -Force
  }
  if ($supervisor) { Write-Host 'Sesswire supervisor stopped.' }
  else { Write-Host 'Sesswire supervisor is not running.' }
} catch {
  [Console]::Error.WriteLine("Sesswire supervisor could not be stopped cleanly. $($_.Exception.Message)")
  exit 1
} finally {
  foreach ($owned in $processes) { $owned.Dispose() }
}

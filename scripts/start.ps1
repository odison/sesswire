param([switch]$Wait, [switch]$RecordCandidate)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'resolve-install.ps1')
$repo = Get-SesswireRoot (Split-Path -Parent $PSScriptRoot)
$supervisorScript = Join-Path $repo 'src\runtime\supervisor.js'
$dataDir = Join-Path $env:LOCALAPPDATA 'Sesswire'
if ((Test-Path -LiteralPath (Join-Path $dataDir 'app\restore.json')) -and $env:SESSWIRE_INSTALL_START -ne '1') {
  throw 'An interrupted installation needs recovery. Run the installer first.'
}
$pidPath = Join-Path $dataDir 'supervisor.pid'
$logPath = Join-Path $dataDir 'supervisor.log'
$errorLogPath = Join-Path $dataDir 'supervisor.error.log'
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
$startLockPath = Join-Path $dataDir 'supervisor.start.lock'
try { $startLock = [System.IO.File]::Open($startLockPath, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None) }
catch { throw 'Another Sesswire start is already in progress.' }
try {
  $env:SESSWIRE_URL = Get-SesswireUrl
  try {
    $routerUri = [System.Uri]$env:SESSWIRE_URL
    if ($routerUri.Scheme -ne 'http' -or $routerUri.Host -ne '127.0.0.1' -or $routerUri.AbsolutePath -notin @('/', '') -or $routerUri.Query -or $routerUri.Fragment -or $routerUri.Port -lt 1 -or $routerUri.Port -gt 65535) { throw 'invalid-url' }
    $env:SESSWIRE_URL = "http://127.0.0.1:$($routerUri.Port)"
    $env:SESSWIRE_PORT = [string]$routerUri.Port
  } catch { throw 'SESSWIRE_URL must be a fixed local HTTP URL such as http://127.0.0.1:43129.' }

  $existingPid = 0
  if (Test-Path -LiteralPath $pidPath) {
    [int]::TryParse((Get-Content -LiteralPath $pidPath -Raw), [ref]$existingPid) | Out-Null
  }
  $existing = $null
  if ($existingPid -gt 0) {
    $existing = Get-CimInstance Win32_Process -Filter "ProcessId=$existingPid" -ErrorAction Stop
  }
  if ($existing -and $existing.Name -eq 'node.exe' -and $existing.CommandLine -and $existing.CommandLine.IndexOf($supervisorScript, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
    Write-Host "Sesswire supervisor is already running (PID $existingPid)."
    if (-not $Wait) { return }
    # Probe with the same local credential the supervisor uses, even in a stale terminal.
    $token = (Get-Content -LiteralPath (Join-Path $dataDir 'router.token') -Raw).Trim()
    for ($attempt = 0; $attempt -lt 40; $attempt++) {
      try {
        $response = Invoke-RestMethod -Method Post -Uri ($env:SESSWIRE_URL + '/v1/health') -Headers @{ Authorization = "Bearer $token" } -Body '{}' -ContentType 'application/json' -TimeoutSec 2 -MaximumRedirection 0
        if ($response.ready -eq $true) {
          Write-Host "Sesswire router healthy at $env:SESSWIRE_URL"
          return
        }
      } catch {}
      Start-Sleep -Milliseconds 250
    }
    throw "Sesswire supervisor is running but the router is not healthy. See $logPath"
  }

  $node = Get-Command node -ErrorAction Stop
  # A moved checkout or a reused PID alone cannot establish ownership.
  & $node.Source --disable-warning=ExperimentalWarning (Join-Path $repo 'scripts\check-start.js')
  if ($LASTEXITCODE -ne 0) { throw 'Cannot start Sesswire. Stop the previous instance from its original directory before upgrading.' }

  if ($RecordCandidate) {
    $marker = Join-Path $dataDir 'app\restore.json'
    $journal = Get-Content -LiteralPath $marker -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($journal.release -ne (Split-Path -Leaf $repo) -or $journal.candidate -or $journal.phase -ne 'starting') {
      throw 'Unexpected candidate in installation journal.'
    }
  }
  $process = Start-Process -FilePath $node.Source -ArgumentList @('"' + $supervisorScript + '"') -WorkingDirectory $repo -WindowStyle Hidden -RedirectStandardOutput $logPath -RedirectStandardError $errorLogPath -PassThru
  Set-Content -LiteralPath $pidPath -Value $process.Id -Encoding ascii
  if ($RecordCandidate) {
    $journal.candidate = @{ pid = $process.Id; started = [string]$process.StartTime.ToUniversalTime().Ticks; directory = $repo }
    $temporary = $marker + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
    try {
      [IO.File]::WriteAllText($temporary, ($journal | ConvertTo-Json -Depth 20), [Text.UTF8Encoding]::new($false))
      [IO.File]::Replace($temporary, $marker, ($temporary + '.old'))
    } finally {
      [IO.File]::Delete($temporary)
      [IO.File]::Delete($temporary + '.old')
    }
  }
  Write-Host "Sesswire supervisor started (PID $($process.Id))."

  if ($Wait) {
    # The supervisor emits this line only after its own child reports ready and passes the authenticated probe.
    $readyLine = "Sesswire router healthy at $env:SESSWIRE_URL"
    for ($attempt = 0; $attempt -lt 40; $attempt++) {
      if ($process.HasExited) { break }
      if ((Get-Content -LiteralPath $logPath -Tail 1 -ErrorAction SilentlyContinue) -eq $readyLine) {
        Write-Host $readyLine
        return
      }
      Start-Sleep -Milliseconds 250
    }
    if (-not $RecordCandidate) {
      try { & (Join-Path $PSScriptRoot 'stop.ps1') | Out-Null } catch {}
    }
    throw "Sesswire did not become healthy. See $errorLogPath"
  }
} finally {
  $startLock.Dispose()
}

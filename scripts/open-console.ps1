$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'resolve-install.ps1')
$repo = Get-SesswireRoot (Split-Path -Parent $PSScriptRoot)
Set-Location $repo
$url = if ($env:SESSWIRE_URL) { $env:SESSWIRE_URL.TrimEnd('/') } else { 'http://127.0.0.1:43129' }
$token = $env:SESSWIRE_TOKEN
if (-not $token) {
  $tokenPath = Join-Path $env:LOCALAPPDATA 'Sesswire\router.token'
  if (Test-Path -LiteralPath $tokenPath) { $token = (Get-Content -LiteralPath $tokenPath -Raw).Trim() }
}
try {
  $health = Invoke-RestMethod -Method Post -Uri ($url + '/v1/health') -Headers @{ Authorization = "Bearer $token" } -Body '{}' -ContentType 'application/json' -TimeoutSec 2
  if ($health.ready -ne $true) { throw 'router-not-ready' }
} catch {
  & (Join-Path $repo 'scripts\start.ps1') -Wait
  if (-not $?) { exit 1 }
}
$node = Get-Command node -ErrorAction Stop
& $node.Source (Join-Path $repo 'src\cli\index.js') console

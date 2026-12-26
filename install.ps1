param(
  [int]$Port = 43129,
  [string]$Namespace = 'local',
  [switch]$Startup,
  [switch]$SkipTests
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $MyInvocation.MyCommand.Path

function Fail([string]$Message) { throw $Message }

if ($Port -lt 1 -or $Port -gt 65535) { Fail 'Port must be between 1 and 65535.' }
if ([string]::IsNullOrWhiteSpace($Namespace) -or $Namespace.Length -gt 128) { Fail 'Namespace must be 1 to 128 characters.' }

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Fail 'Node.js was not found. Install Node.js 24 or newer, then run install.ps1 again.' }
$nodeVersion = (& $node.Source --version).Trim()
if ($nodeVersion -notmatch '^v(\d+)') { Fail 'Unable to determine the installed Node.js version.' }
if ([int]$Matches[1] -lt 24) { Fail "Sesswire requires Node.js 24 or newer. Found $nodeVersion." }

Push-Location $repo
try {
  Write-Host 'Installing Sesswire dependencies...'
  npm ci
  if ($LASTEXITCODE -ne 0) { Fail 'npm ci failed.' }

  if (-not $SkipTests) {
    Write-Host 'Running Sesswire self-check...'
    npm test
    if ($LASTEXITCODE -ne 0) { Fail 'Sesswire tests failed.' }
  }

  $token = (& $node.Source --input-type=module -e "import('./src/runtime/config.js').then(async ({loadLocalConfig}) => { const config = await loadLocalConfig(process.env); process.stdout.write(config.token) })").Trim()
  if ($LASTEXITCODE -ne 0 -or $token -notmatch '^[0-9a-fA-F]{64}$') { Fail 'Sesswire local configuration could not be initialized.' }

  $url = "http://127.0.0.1:$Port"
  # Preserve the previous installation when another checkout still owns the router.
  $previousUrl = $env:SESSWIRE_URL
  $previousPort = $env:SESSWIRE_PORT
  try {
    $env:SESSWIRE_URL = $url
    & (Join-Path $repo 'scripts\start.ps1') -Wait
    if (-not $?) { Fail 'Sesswire supervisor could not be started.' }
  } catch {
    $env:SESSWIRE_URL = $previousUrl
    $env:SESSWIRE_PORT = $previousPort
    throw
  }

  [Environment]::SetEnvironmentVariable('SESSWIRE_URL', $url, 'User')
  [Environment]::SetEnvironmentVariable('SESSWIRE_TOKEN', $token, 'User')
  [Environment]::SetEnvironmentVariable('SESSWIRE_NAMESPACE', $Namespace, 'User')
  $env:SESSWIRE_TOKEN = $token
  $env:SESSWIRE_NAMESPACE = $Namespace

  if ($Startup) {
    $startupDir = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'
    New-Item -ItemType Directory -Force -Path $startupDir | Out-Null
    $shortcutPath = Join-Path $startupDir 'Sesswire.lnk'
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($shortcutPath)
    $shortcut.TargetPath = $powershell
    $shortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$(Join-Path $repo 'scripts\start.ps1')`""
    $shortcut.WorkingDirectory = $repo
    $shortcut.Description = 'Start the Sesswire local router supervisor'
    $shortcut.Save()
    Write-Host "Startup shortcut enabled: $shortcutPath"
  }

  Write-Host ''
  Write-Host 'Sesswire is installed and running.'
  Write-Host "Router: $url"
  Write-Host "Web console: $url/console/ (npm run open-console)"
  Write-Host 'Terminal status: npm run status'
  Write-Host 'Codex and Claude inherit SESSWIRE_URL, SESSWIRE_TOKEN, and SESSWIRE_NAMESPACE from new terminals.'
  if (-not $Startup) { Write-Host 'To start automatically at Windows logon, run: .\install.ps1 -Startup' }
} finally {
  Pop-Location
}

# The public launchers cannot participate in an unfinished version switch.
$installedLauncher = (Split-Path -Leaf $PSScriptRoot) -eq 'bin'
if ($installedLauncher -and (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'Sesswire\app\restore.json'))) {
  throw 'An interrupted installation needs recovery. Run the installer first.'
}

# Resolve the same immutable root before launching or checking an exact command line.
function Get-SesswireRoot([string]$Checkout) {
  $app = Join-Path $env:LOCALAPPDATA 'Sesswire\app'
  $candidate = Join-Path $app 'current'
  if (-not (Test-Path -LiteralPath $candidate)) {
    if ($installedLauncher) { throw 'Missing Sesswire installation link. Run the installer to recover.' }
    $candidate = Join-Path $app 'current.old'
    if (-not (Test-Path -LiteralPath $candidate)) {
      if (Test-Path -LiteralPath (Join-Path $app 'release.json')) { throw 'Missing Sesswire installation link. Run the installer to recover.' }
      $candidate = $Checkout
    }
  }
  $encoding = [Console]::OutputEncoding
  try {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $target = & node.exe -e "console.log(require('node:fs').realpathSync.native(process.argv[1]))" -- $candidate
    if ($LASTEXITCODE -ne 0 -or -not $target) { throw 'Cannot resolve Sesswire program directory.' }
    return $target
  } finally { [Console]::OutputEncoding = $encoding }
}

function Get-SesswireUrl {
  # Resolve lazily so stop.ps1 can still use the root helper on its own.
  $checkout = if ($installedLauncher) { $PSScriptRoot } else { Split-Path -Parent $PSScriptRoot }
  $reader = Join-Path $checkout 'src\installer\router-settings.js'
  if (-not $installedLauncher -and -not (Test-Path -LiteralPath $reader -PathType Leaf)) {
    $reader = Join-Path (Get-SesswireRoot $checkout) 'src\installer\router-settings.js'
  }
  $url = & node.exe $reader (Join-Path $env:LOCALAPPDATA 'Sesswire')
  if ($LASTEXITCODE -ne 0 -or -not $url -or $url -cnotmatch '^http://127\.0\.0\.1:([1-9][0-9]{0,4})$' -or [int]$Matches[1] -gt 65535) {
    throw 'Invalid Sesswire loopback address or router settings.'
  }
  return $url
}

# Resolve the same immutable root before launching or checking an exact command line.
function Get-SesswireRoot([string]$Checkout) {
  $app = Join-Path $env:LOCALAPPDATA 'Sesswire\app'
  $candidate = Join-Path $app 'current'
  if (-not (Test-Path -LiteralPath $candidate)) {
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

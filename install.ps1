param(
  [int]$Port,
  [string]$Namespace,
  [switch]$Startup,
  [switch]$NoStartup,
  [switch]$AllowDirty,
  [switch]$Rollback,
  [string[]]$Products,
  [string[]]$NoAutoJoin,
  [switch]$AcceptExperimental,
  [switch]$NonInteractive,
  [string]$Uninstall,
  [switch]$ConfirmUpgrade,
  [string]$PreviousCommit,
  [long]$ConfirmMessageLoss
)
$ErrorActionPreference = 'Stop'
if (-not (Get-Command node.exe -ErrorAction SilentlyContinue) -or -not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) {
  throw 'Install Node.js 24 or newer and npm first.'
}
$arguments = @()
foreach ($key in $PSBoundParameters.Keys) {
  $value = $PSBoundParameters[$key]
  $flag = '--' + ($key -creplace '(?<=[a-z])([A-Z])', '-$1').ToLowerInvariant()
  if ($value -is [switch]) { if ($value) { $arguments += $flag } }
  else { $arguments += ($flag + '=' + ($value -join ',')) }
}
& node.exe (Join-Path $PSScriptRoot 'scripts\install.js') @arguments
exit $LASTEXITCODE

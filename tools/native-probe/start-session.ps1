[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$ProbeRoot,
    [Parameter(Mandatory = $true)][ValidateSet('codex', 'claude')][string]$Product,
    [ValidateSet('a', 'b')][string]$Slot = 'a',
    [ValidatePattern('^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')][string]$Resume,
    [ValidateSet('isolated', 'current')][string]$ProfileMode = 'isolated'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$probeRootPath = [IO.Path]::GetFullPath($ProbeRoot).TrimEnd([IO.Path]::DirectorySeparatorChar)
$markerPath = Join-Path $probeRootPath 'prepared.json'
if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf)) {
    throw 'ProbeRoot must be an existing directory created by prepare.ps1.'
}
$marker = Get-Content -LiteralPath $markerPath -Raw | ConvertFrom-Json
$probeDirectory = [IO.Path]::GetFullPath($PSScriptRoot)
if ($marker.name -ne 'sesswire-native-probe' -or $marker.version -ne 1 -or
    $marker.root -ne $probeRootPath -or $marker.probeDirectory -ne $probeDirectory) {
    throw 'ProbeRoot marker does not match this checkout. Run prepare.ps1 again.'
}
foreach ($directory in @('workspace', 'codex-home', 'cc-config')) {
    if (-not (Test-Path -LiteralPath (Join-Path $probeRootPath $directory) -PathType Container)) {
        throw "Prepared directory is missing: $directory"
    }
}
$nodePath = $marker.nodePath
if (-not [IO.Path]::IsPathRooted($nodePath) -or -not (Test-Path -LiteralPath $nodePath -PathType Leaf)) {
    throw 'Prepared Node executable is missing. Run prepare.ps1 again.'
}
$workspace = Join-Path $probeRootPath 'workspace'
# Application lookup bypasses PowerShell functions and aliases. Current mode inherits
# exported environment; it does not reproduce environment setup inside shell wrappers.
$commandPath = (Get-Command $Product -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source

if ($Product -eq 'codex') {
    $codexProbe = Join-Path $probeDirectory 'codex.mjs'
    if (-not (Test-Path -LiteralPath $codexProbe -PathType Leaf)) { throw 'Codex probe is missing.' }
    $commandConfig = 'mcp_servers.sesswire_probe.command=' + ($nodePath.Replace('\', '/') | ConvertTo-Json -Compress)
    $argumentConfig = 'mcp_servers.sesswire_probe.args=' + (
        @($codexProbe.Replace('\', '/'), (Join-Path $probeRootPath "codex-$Slot.jsonl").Replace('\', '/')) | ConvertTo-Json -Compress)
    $nativeArguments = @('--no-daemon', '--no-alt-screen', '-C', $workspace, '-s', 'read-only', '-a', 'on-request',
        '-c', $commandConfig, '-c', $argumentConfig, '-c', 'mcp_servers.sesswire_probe.required=true')
    if ($Resume) { $nativeArguments += @('resume', $Resume) }
    $profileName = 'CODEX_HOME'
    $profilePath = Join-Path $probeRootPath 'codex-home'
} else {
    $configPath = Join-Path $probeRootPath "mcp-$Slot.json"
    if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) { throw 'Prepared MCP config is missing.' }
    $nativeArguments = @('--strict-mcp-config', '--mcp-config', $configPath, '--plugin-dir',
        (Join-Path $probeDirectory 'cc-mod'), '--dangerously-load-development-channels', 'server:sesswire-probe-channel')
    if ($Resume) { $nativeArguments += @('--resume', $Resume) }
    $profileName = 'CLAUDE_CONFIG_DIR'
    $profilePath = Join-Path $probeRootPath 'cc-config'
}

# Preserve JSON quotes with the Windows argv rules, including in Windows PowerShell 5.
function ConvertTo-NativeArgument {
    param([AllowEmptyString()][string]$Value)
    if ($Value.Length -gt 0 -and $Value -notmatch '[\s"]') { return $Value }
    $builder = New-Object System.Text.StringBuilder
    [void]$builder.Append('"')
    $slashes = 0
    foreach ($character in $Value.ToCharArray()) {
        if ($character -eq '\') { $slashes++; continue }
        if ($character -eq '"') {
            [void]$builder.Append(('\' * (2 * $slashes + 1)))
            [void]$builder.Append('"')
        } else {
            [void]$builder.Append(('\' * $slashes))
            [void]$builder.Append($character)
        }
        $slashes = 0
    }
    [void]$builder.Append(('\' * (2 * $slashes)))
    [void]$builder.Append('"')
    return $builder.ToString()
}

$environmentNames = @($profileName, 'OPENAI_API_KEY', 'CODEX_ACCESS_TOKEN',
    'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN')
$savedEnvironment = @{}
$locationPushed = $false
$nativeProcess = $null
$nativeExitCode = 1
try {
    if ($ProfileMode -eq 'isolated') {
        foreach ($name in $environmentNames) {
            $savedEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
            [Environment]::SetEnvironmentVariable($name, $null, 'Process')
        }
        [Environment]::SetEnvironmentVariable($profileName, $profilePath, 'Process')
    }
    Push-Location -LiteralPath $workspace
    $locationPushed = $true
    $startInfo = New-Object System.Diagnostics.ProcessStartInfo
    $startInfo.FileName = $commandPath
    $startInfo.Arguments = ($nativeArguments | ForEach-Object { ConvertTo-NativeArgument $_ }) -join ' '
    $startInfo.WorkingDirectory = $workspace
    $startInfo.UseShellExecute = $false
    $nativeProcess = New-Object System.Diagnostics.Process
    $nativeProcess.StartInfo = $startInfo
    if (-not $nativeProcess.Start()) { throw 'Native process did not start.' }
    $nativeProcess.WaitForExit()
    $nativeExitCode = $nativeProcess.ExitCode
} finally {
    if ($nativeProcess) { $nativeProcess.Dispose() }
    if ($locationPushed) { Pop-Location }
    foreach ($name in $savedEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($name, $savedEnvironment[$name], 'Process')
    }
}
exit $nativeExitCode

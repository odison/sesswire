[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    throw 'LOCALAPPDATA is required for a disposable native-probe directory.'
}
$probeDirectory = [IO.Path]::GetFullPath($PSScriptRoot)
$nodePath = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
foreach ($scriptName in @('codex.mjs', 'channel.mjs')) {
    if (-not (Test-Path -LiteralPath (Join-Path $probeDirectory $scriptName) -PathType Leaf)) {
        throw "Missing probe script: $scriptName"
    }
}

$baseDirectory = Join-Path $env:LOCALAPPDATA 'Sesswire/native-probe'
$probeRoot = Join-Path $baseDirectory ([guid]::NewGuid().ToString('N'))
$directories = @($probeRoot, (Join-Path $probeRoot 'workspace'),
    (Join-Path $probeRoot 'codex-home'), (Join-Path $probeRoot 'cc-config'))
New-Item -ItemType Directory -Path $directories -ErrorAction Stop | Out-Null
$utf8 = New-Object System.Text.UTF8Encoding($false)

foreach ($slot in @('a', 'b')) {
    $server = [ordered]@{
        type = 'stdio'
        command = $nodePath
        args = @((Join-Path $probeDirectory 'channel.mjs'),
            (Join-Path $probeRoot "cc-$slot.jsonl"), (Join-Path $probeRoot "ready-$slot.json"))
    }
    $config = @{ mcpServers = @{ 'sesswire-probe-channel' = $server } } | ConvertTo-Json -Depth 6
    [IO.File]::WriteAllText((Join-Path $probeRoot "mcp-$slot.json"), $config, $utf8)
}
$marker = [ordered]@{
    name = 'sesswire-native-probe'
    version = 1
    root = $probeRoot
    probeDirectory = $probeDirectory
    nodePath = $nodePath
    createdAt = (Get-Date).ToString('o')
} | ConvertTo-Json
[IO.File]::WriteAllText((Join-Path $probeRoot 'prepared.json'), $marker, $utf8)

Write-Output $probeRoot
Write-Host 'Prepared workspace, codex-home, cc-config and separate A/B Channel configurations.'
Write-Host 'In a NEW PowerShell with your existing provider environment, follow README.md and use -ProfileMode current.'
Write-Host 'Keep inherited profile/auth/provider settings in current mode. Isolated profile authentication is optional.'
Write-Host ('Optional isolated Codex profile: ' + (Join-Path $probeRoot 'codex-home'))
Write-Host ('Optional isolated Claude profile: ' + (Join-Path $probeRoot 'cc-config'))
Write-Host ('Optional start: & "' + (Join-Path $probeDirectory 'start-session.ps1') + '" -ProbeRoot "' + $probeRoot + '" -Product codex -Slot a -ProfileMode current')
Write-Host 'Use the same root and -Slot b in a second PowerShell. No windows or native sessions were opened.'

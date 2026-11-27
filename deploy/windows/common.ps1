$ErrorActionPreference = 'Stop'
$DimoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$DimoNode = Get-Command node.exe -CommandType Application | Select-Object -First 1 -ExpandProperty Source
$DimoCli = Join-Path $DimoRoot 'src/cli.mjs'
$DimoOptions = @()
if ($Live) { $DimoOptions += '--live' }
if ($DataDir) { $DimoOptions += @('--data-dir', $DataDir) }
$DimoMode = if ($Live) { 'live' } else { 'mock' }
$DimoTask = "DIMO Zalo Intelligence ($DimoMode)"

function Invoke-Dimo {
    & $DimoNode $DimoCli @args @DimoOptions
    if ($LASTEXITCODE -ne 0) { throw "DIMO failed with exit code $LASTEXITCODE" }
}

function Get-DimoPaths {
    Invoke-Dimo paths | ConvertFrom-Json
}

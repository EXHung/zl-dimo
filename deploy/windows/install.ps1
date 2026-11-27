param([switch]$Live, [string]$DataDir, [string]$Account, [switch]$RegisterMcp, [switch]$InstallTask, [switch]$SkipShortcut)
. "$PSScriptRoot/common.ps1"
$DimoVersion = [version](& $DimoNode -p 'process.versions.node')
if ($DimoVersion.Major -ne 24 -or $DimoVersion -lt [version]'24.14.0') { throw 'DIMO requires Node.js 24.14 or newer in the 24.x series.' }
$DimoNpm = Get-Command npm.cmd -CommandType Application | Select-Object -First 1 -ExpandProperty Source
Push-Location -LiteralPath $DimoRoot
try {
    & $DimoNpm ci --ignore-scripts --no-fund
    if ($LASTEXITCODE -ne 0) { throw 'npm ci failed.' }
} finally { Pop-Location }
if ($Live) {
    if ($Account) { Invoke-Dimo setup --account $Account --confirmed }
    else { Invoke-Dimo setup --confirmed }
} else { Invoke-Dimo setup }
$DimoPaths = Get-DimoPaths
if ($InstallTask) {
    $DimoIdentity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $DimoRunner = Join-Path $PSScriptRoot 'hidden-runner.vbs'
    $DimoWscript = Get-Command wscript.exe -CommandType Application | Select-Object -First 1 -ExpandProperty Source
    $DimoParts = @($DimoRunner, $DimoNode, $DimoCli, 'collect') + $DimoOptions
    if ($DimoParts | Where-Object { $_.Contains('"') -or $_.Contains('%') }) { throw 'A scheduled-task path includes a character Windows Script Host expands.' }
    $DimoArguments = '//B //nologo ' + (($DimoParts | ForEach-Object { '"' + $_ + '"' }) -join ' ')
    $DimoTaskAction = New-ScheduledTaskAction -Execute $DimoWscript -Argument $DimoArguments -WorkingDirectory $DimoRoot
    $DimoTrigger = New-ScheduledTaskTrigger -AtLogOn -User $DimoIdentity
    $DimoPrincipal = New-ScheduledTaskPrincipal -UserId $DimoIdentity -LogonType Interactive -RunLevel Limited
    $DimoSettingsOptions = @{
        Hidden = $true; StartWhenAvailable = $true; AllowStartIfOnBatteries = $true
        DontStopIfGoingOnBatteries = $true; RestartCount = 3; RestartInterval = (New-TimeSpan -Minutes 2)
        ExecutionTimeLimit = [TimeSpan]::Zero; MultipleInstances = 'IgnoreNew'
    }
    $DimoSettings = New-ScheduledTaskSettingsSet @DimoSettingsOptions
    if (Get-ScheduledTask -TaskName $DimoTask -ErrorAction SilentlyContinue) { throw 'Uninstall the existing DIMO task first.' }
    Register-ScheduledTask -TaskName $DimoTask -Action $DimoTaskAction -Trigger $DimoTrigger -Principal $DimoPrincipal -Settings $DimoSettings | Out-Null
}
if ($RegisterMcp) {
    $DimoCodex = Get-Command codex.exe -CommandType Application | Select-Object -First 1 -ExpandProperty Source
    $DimoCodexDir = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path ([Environment]::GetFolderPath('UserProfile')) '.codex' }
    $DimoConfig = Join-Path $DimoCodexDir 'config.toml'
    & $DimoCodex mcp get dimo-zalo 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) { throw 'The dimo-zalo MCP entry already exists. Switch it explicitly before registering a different store.' }
    if (Test-Path -LiteralPath $DimoConfig) {
        $DimoConfigBackup = Join-Path $DimoPaths.root ("codex-config-" + [guid]::NewGuid() + '.toml')
        Copy-Item -LiteralPath $DimoConfig -Destination $DimoConfigBackup -ErrorAction Stop
    }
    & $DimoCodex mcp add dimo-zalo -- $DimoNode $DimoCli mcp @DimoOptions
    if ($LASTEXITCODE -ne 0) { throw 'Codex MCP registration failed.' }
}
if (-not $SkipShortcut) {
    $DimoShortcutParams = @{}
    if ($Live) { $DimoShortcutParams.Live = $true }
    if ($DataDir) { $DimoShortcutParams.DataDir = $DataDir }
    & "$PSScriptRoot/create-shortcut.ps1" @DimoShortcutParams | Out-Null
}
Invoke-Dimo doctor

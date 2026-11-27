param([switch]$Live, [string]$DataDir)
& "$PSScriptRoot/stop.ps1" @PSBoundParameters
. "$PSScriptRoot/common.ps1"
if (Get-ScheduledTask -TaskName $DimoTask -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $DimoTask -Confirm:$false
}
$DimoShortcutPath = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Dimo Travel.lnk'
if (Test-Path -LiteralPath $DimoShortcutPath) { Remove-Item -LiteralPath $DimoShortcutPath -Force }

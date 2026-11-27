param([switch]$Live, [string]$DataDir)
. "$PSScriptRoot/common.ps1"
Get-ScheduledTask -TaskName $DimoTask | Out-Null
Invoke-Dimo enable
Start-ScheduledTask -TaskName $DimoTask

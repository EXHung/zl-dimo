param([switch]$Live, [string]$DataDir)
. "$PSScriptRoot/common.ps1"
Invoke-Dimo status
Get-ScheduledTask -TaskName $DimoTask -ErrorAction SilentlyContinue | Select-Object TaskName,State

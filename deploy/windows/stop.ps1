param([switch]$Live, [string]$DataDir)
. "$PSScriptRoot/common.ps1"
Invoke-Dimo stop
$DimoDeadline = (Get-Date).AddSeconds(60)
while ((Get-ScheduledTask -TaskName $DimoTask -ErrorAction SilentlyContinue).State -eq 'Running') {
    if ((Get-Date) -ge $DimoDeadline) { throw 'Collector has not exited. Check its status before forcing the task to stop.' }
    Start-Sleep -Seconds 1
}

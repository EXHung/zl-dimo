param([switch]$Live, [string]$DataDir)
& "$PSScriptRoot/stop.ps1" @PSBoundParameters
& "$PSScriptRoot/start.ps1" @PSBoundParameters

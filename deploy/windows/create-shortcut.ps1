param([switch]$Live, [string]$DataDir, [string]$ShortcutDir)
. "$PSScriptRoot/common.ps1"

$DimoDesktop = if ($ShortcutDir) { $ShortcutDir } else { [Environment]::GetFolderPath('Desktop') }
if (-not (Test-Path -LiteralPath $DimoDesktop)) { New-Item -ItemType Directory -Path $DimoDesktop -Force | Out-Null }

$DimoWscript = Get-Command wscript.exe -CommandType Application | Select-Object -First 1 -ExpandProperty Source
$DimoRunner = Join-Path $PSScriptRoot 'hidden-runner.vbs'
$DimoParts = @($DimoRunner, $DimoNode, $DimoCli, 'open') + $DimoOptions
if ($DimoParts | Where-Object { $_.Contains('"') -or $_.Contains('%') }) {
    throw 'A shortcut path includes a character Windows Script Host expands.'
}
$DimoArguments = '//B //nologo ' + (($DimoParts | ForEach-Object { '"' + $_ + '"' }) -join ' ')
$DimoShortcutPath = Join-Path $DimoDesktop 'Dimo Travel.lnk'

$DimoShell = New-Object -ComObject WScript.Shell
$DimoShortcut = $DimoShell.CreateShortcut($DimoShortcutPath)
$DimoShortcut.TargetPath = $DimoWscript
$DimoShortcut.Arguments = $DimoArguments
$DimoShortcut.WorkingDirectory = $DimoRoot
$DimoShortcut.WindowStyle = 7
$DimoShortcut.Description = 'Dimo Travel - Sổ giá phòng Zalo'
$DimoChrome = @(
    (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'),
    (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
if ($DimoChrome) { $DimoShortcut.IconLocation = "$DimoChrome,0" }
$DimoShortcut.Save()
Write-Output $DimoShortcutPath

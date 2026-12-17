[CmdletBinding(DefaultParameterSetName = 'Status', SupportsShouldProcess)]
param(
    [Parameter(Mandatory, ParameterSetName = 'Install')][switch]$Install,
    [Parameter(Mandatory, ParameterSetName = 'Remove')][switch]$Remove,
    [Parameter(ParameterSetName = 'Status')][switch]$Status
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$registryPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$valueName = 'CodexStats'
$exePath = Join-Path $PSScriptRoot 'CodexStats.exe'
$command = '"{0}" --tray' -f $exePath

function Get-CodexStatsStartupCommand {
    if (Test-Path -LiteralPath $registryPath) {
        (Get-Item -LiteralPath $registryPath).GetValue($valueName, $null)
    }
}

if ($Install) {
    if (-not (Test-Path -LiteralPath $exePath -PathType Leaf)) { throw "Missing $exePath" }
    if ($command.Length -gt 260) { throw 'Windows Run command exceeds 260 characters. Use a shorter folder path.' }
    if ($PSCmdlet.ShouldProcess($command, 'Register Codex Stats for the current user')) {
        if (-not (Test-Path -LiteralPath $registryPath)) { New-Item -Path $registryPath | Out-Null }
        New-ItemProperty -LiteralPath $registryPath -Name $valueName -Value $command -PropertyType String -Force | Out-Null
    }
}
if ($Remove -and $null -ne (Get-CodexStatsStartupCommand)) {
    if ($PSCmdlet.ShouldProcess("$registryPath\$valueName", 'Remove Codex Stats autostart')) {
        Remove-ItemProperty -LiteralPath $registryPath -Name $valueName
    }
}
$current = Get-CodexStatsStartupCommand
$exists = $false
if ($current -match '^"([^"]+)" --tray$') { $exists = Test-Path -LiteralPath $Matches[1] -PathType Leaf }
[pscustomobject]@{
    Registered = ($null -ne $current)
    Command = $current
    ExecutableExists = $exists
    MatchesThisFolder = ($current -eq $command)
}

[CmdletBinding()]
param(
    [switch]$SkipBuild,
    [switch]$Preview,
    [ValidatePattern('\A(0|[1-9][0-9]{0,9})\.(0|[1-9][0-9]{0,9})\.(0|[1-9][0-9]{0,9})\z')]
    [string]$MinLauncherVersion = '0.4.0'
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$taskRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$taskDistRoot = [IO.Path]::GetFullPath((Join-Path $taskRoot 'dist'))
$taskDesktop = Join-Path $taskDistRoot 'desktop'
if ($Preview) { $taskDesktop = Join-Path $taskDistRoot 'desktop-preview' }
$taskApp = [IO.Path]::GetFullPath((Join-Path $taskDesktop 'app'))
$taskUtf8 = New-Object Text.UTF8Encoding($false)

function Get-DesktopFileSha256([string]$FilePath) {
    $taskAlgorithm = [Security.Cryptography.SHA256]::Create()
    $taskStream = $null
    try {
        $taskStream = [IO.File]::OpenRead($FilePath)
        return ([BitConverter]::ToString($taskAlgorithm.ComputeHash($taskStream))).Replace('-', '').ToLowerInvariant()
    }
    finally { if ($null -ne $taskStream) { $taskStream.Dispose() }; $taskAlgorithm.Dispose() }
}

function Get-TextSha256([string]$Value) {
    $taskSha = [Security.Cryptography.SHA256]::Create()
    try { return (($taskSha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Value)) | ForEach-Object { $_.ToString('x2') }) -join '') }
    finally { $taskSha.Dispose() }
}
if (-not $SkipBuild) {
    $buildOptions = @()
    if ($Preview) { $buildOptions += '-Preview' }
    & powershell.exe -NoProfile -File (Join-Path $PSScriptRoot 'build-desktop.ps1') @buildOptions
    if ($LASTEXITCODE -ne 0) { throw 'Desktop build failed.' }
}
if (-not (Test-Path -LiteralPath (Join-Path $taskDesktop 'CodexStats.exe'))) { throw 'Build the desktop host before packaging.' }
# This is the only recursive deletion: a verified generated app folder under
# this repository's dist. No source, user runtime or statistics are touched.
if (-not $taskApp.StartsWith($taskDistRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -or $taskApp -eq $taskDistRoot) { throw 'Refusing to replace a folder outside the build output.' }
if (Test-Path -LiteralPath $taskApp) { Remove-Item -LiteralPath $taskApp -Recurse -Force }
New-Item -ItemType Directory -Force -Path (Join-Path $taskApp 'dist') | Out-Null
foreach ($taskPart in @('server','shared','client')) {
    $taskSource = Join-Path $taskDistRoot $taskPart
    if (-not (Test-Path -LiteralPath $taskSource)) { throw "Missing compiled payload: $taskPart" }
    Copy-Item -LiteralPath $taskSource -Destination (Join-Path $taskApp 'dist') -Recurse
}
Copy-Item -LiteralPath (Join-Path $taskRoot 'package.json'), (Join-Path $taskRoot 'package-lock.json') -Destination $taskApp
$taskNotices = "Codex Stats`nApplication icon: Icons8 (https://icons8.com/), supplied as app_logo.png.`nMicrosoft WebView2 SDK: Microsoft Corporation, BSD-3-Clause. https://www.nuget.org/packages/Microsoft.Web.WebView2`nNode.js dependencies retain their individual license files after npm ci.`n"
[IO.File]::WriteAllText((Join-Path $taskApp 'THIRD_PARTY_NOTICES.txt'), $taskNotices, $taskUtf8)
[string[]]$taskPaths = @(Get-ChildItem -LiteralPath $taskApp -Recurse -File | ForEach-Object { $_.FullName.Substring($taskApp.Length + 1).Replace('\','/') })
[Array]::Sort($taskPaths, [StringComparer]::Ordinal)
$taskHashes = New-Object Text.StringBuilder
foreach ($taskPath in $taskPaths) {
    $taskHash = Get-DesktopFileSha256 (Join-Path $taskApp $taskPath)
    [void]$taskHashes.Append($taskPath).Append("`n").Append($taskHash).Append("`n")
}
$taskPackageInfo = Get-Content -LiteralPath (Join-Path $taskApp 'package.json') -Raw | ConvertFrom-Json
$taskPackedLauncher = [Reflection.AssemblyName]::GetAssemblyName((Join-Path $taskDesktop 'CodexStats.exe')).Version
if ([version]$MinLauncherVersion -gt [version]($taskPackedLauncher.ToString(3))) { throw 'The packaged launcher is older than the payload requires.' }
$taskManifest = [ordered]@{
    version = $taskPackageInfo.version
    minLauncherVersion = $MinLauncherVersion
    payloadHash = Get-TextSha256 $taskHashes.ToString()
    lockHash = Get-DesktopFileSha256 (Join-Path $taskApp 'package-lock.json')
}
[IO.File]::WriteAllText((Join-Path $taskApp 'desktop-manifest.json'), ($taskManifest | ConvertTo-Json), $taskUtf8)
$taskZipPath = Join-Path $taskDistRoot ("CodexStats-" + $taskPackageInfo.version + '-win-x64.zip')
if ($Preview) { $taskZipPath = Join-Path $taskDistRoot ("CodexStats-" + $taskPackageInfo.appVersion + '-preview-win-x64.zip') }
Compress-Archive -Path (Join-Path $taskDesktop '*') -DestinationPath $taskZipPath -Force
$taskPayloadBytes = (Get-ChildItem -LiteralPath $taskDesktop -Recurse -File | Measure-Object -Property Length -Sum).Sum
Write-Host "Ready to run: $taskDesktop\CodexStats.exe"
Write-Host ('Unpacked release: {0:N2} MiB' -f ($taskPayloadBytes / 1MB))
Write-Host ('ZIP release: {0} ({1:N2} MiB)' -f $taskZipPath, ((Get-Item -LiteralPath $taskZipPath).Length / 1MB))
Write-Host 'node_modules is intentionally absent. The launcher installs production dependencies on first use.'

[CmdletBinding()]
param([switch]$SkipWebBuild, [switch]$Preview)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$taskRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$taskDist = Join-Path $taskRoot 'dist\desktop'
if ($Preview) { $taskDist = Join-Path $taskRoot 'dist\desktop-preview' }
$taskVersion = '1.0.4258.31'
$taskSdkHash = '56f7f4b8bf9aee4b8efefbbdd4f67d5f74ebd1b100ed0806da71bf76af481aa9'
$taskCache = Join-Path $taskRoot '.local\desktop-sdk'
$taskPackage = Join-Path $taskCache "Microsoft.Web.WebView2.$taskVersion.nupkg"
$taskSdk = Join-Path $taskCache "Microsoft.Web.WebView2.$taskVersion"
$taskCompiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'

function Get-DesktopFileSha256([string]$FilePath) {
    $taskAlgorithm = [Security.Cryptography.SHA256]::Create()
    $taskStream = $null
    try {
        $taskStream = [IO.File]::OpenRead($FilePath)
        return ([BitConverter]::ToString($taskAlgorithm.ComputeHash($taskStream))).Replace('-', '').ToLowerInvariant()
    }
    finally { if ($null -ne $taskStream) { $taskStream.Dispose() }; $taskAlgorithm.Dispose() }
}

if (-not (Test-Path -LiteralPath $taskCompiler)) { throw '.NET Framework C# compiler was not found. Windows with .NET Framework 4.8 is required.' }
Push-Location $taskRoot
try {
    & powershell.exe -NoProfile -File (Join-Path $PSScriptRoot 'convert-icon.ps1')
    if ($LASTEXITCODE -ne 0) { throw 'Icon conversion failed.' }
    Copy-Item -LiteralPath (Join-Path $taskRoot 'app_logo.png') -Destination (Join-Path $taskRoot 'public\app_logo.png') -Force
    Copy-Item -LiteralPath (Join-Path $taskRoot 'app_logo.png') -Destination (Join-Path $taskRoot 'desktop\splash\app_logo.png') -Force
    Copy-Item -LiteralPath (Join-Path $taskRoot 'desktop\app.ico') -Destination (Join-Path $taskRoot 'public\favicon.ico') -Force
    if (-not $SkipWebBuild) {
        & npm.cmd run build
        if ($LASTEXITCODE -ne 0) { throw 'The web/server build failed.' }
    }
    New-Item -ItemType Directory -Force -Path $taskCache | Out-Null
    if (-not (Test-Path -LiteralPath $taskPackage)) {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $taskUrl = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$taskVersion/microsoft.web.webview2.$taskVersion.nupkg"
        Write-Host "Downloading Microsoft WebView2 SDK $taskVersion..."
        Invoke-WebRequest -UseBasicParsing -Uri $taskUrl -OutFile ($taskPackage + '.download')
        if ((Get-DesktopFileSha256 ($taskPackage + '.download')) -ne $taskSdkHash) { throw 'WebView2 SDK checksum does not match the pinned release.' }
        Move-Item -LiteralPath ($taskPackage + '.download') -Destination $taskPackage
    }
    if ((Get-DesktopFileSha256 $taskPackage) -ne $taskSdkHash) { throw 'Cached WebView2 SDK checksum is invalid.' }
    if (-not (Test-Path -LiteralPath (Join-Path $taskSdk 'lib\net462\Microsoft.Web.WebView2.WinForms.dll'))) {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [IO.Compression.ZipFile]::ExtractToDirectory($taskPackage, $taskSdk)
    }
    New-Item -ItemType Directory -Force -Path $taskDist | Out-Null
    $taskCore = Join-Path $taskSdk 'lib\net462\Microsoft.Web.WebView2.Core.dll'
    $taskForms = Join-Path $taskSdk 'lib\net462\Microsoft.Web.WebView2.WinForms.dll'
    $taskArgs = @('/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/utf8output',
        ('/out:' + (Join-Path $taskDist 'CodexStats.exe')),
        ('/win32icon:' + (Join-Path $taskRoot 'desktop\app.ico')),
        ('/win32manifest:' + (Join-Path $taskRoot 'desktop\app.manifest')),
        '/r:System.dll', '/r:System.Core.dll', '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', '/r:System.Net.Http.dll', '/r:System.Web.Extensions.dll',
        '/r:System.IO.Compression.dll', '/r:System.IO.Compression.FileSystem.dll',
        ('/r:' + $taskCore), ('/r:' + $taskForms))
    $taskSources = @(Get-ChildItem -LiteralPath (Join-Path $taskRoot 'desktop') -Filter '*.cs' -File | Select-Object -ExpandProperty FullName)
    if ($taskSources.Count -eq 0) { throw 'Launcher source files were not found.' }
    & $taskCompiler @taskArgs @taskSources
    if ($LASTEXITCODE -ne 0) { throw 'The C# launcher build failed.' }
    Copy-Item -LiteralPath $taskCore, $taskForms -Destination $taskDist -Force
    Copy-Item -LiteralPath (Join-Path $taskSdk 'runtimes\win-x64\native\WebView2Loader.dll') -Destination $taskDist -Force
    Copy-Item -LiteralPath (Join-Path $taskRoot 'desktop\CodexStats.exe.config') -Destination $taskDist -Force
    Copy-Item -LiteralPath (Join-Path $taskRoot 'desktop\Autostart.ps1') -Destination $taskDist -Force
    New-Item -ItemType Directory -Force -Path (Join-Path $taskDist 'licenses') | Out-Null
    Copy-Item -LiteralPath (Join-Path $taskSdk 'LICENSE.txt') -Destination (Join-Path $taskDist 'licenses\WebView2-LICENSE.txt') -Force
    New-Item -ItemType Directory -Force -Path (Join-Path $taskDist 'splash') | Out-Null
    Copy-Item -Path (Join-Path $taskRoot 'desktop\splash\*') -Destination (Join-Path $taskDist 'splash') -Recurse -Force
    Write-Host "Desktop host built: $taskDist\CodexStats.exe"
} finally { Pop-Location }

[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Force -Path $dist | Out-Null
$previous = @{}
foreach ($name in @('GOOS','GOARCH','GOARM','CGO_ENABLED')) {
    $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}
Push-Location (Join-Path $root 'server')
try {
    $env:GOOS = 'linux'
    $env:GOARM = '7'
    $env:CGO_ENABLED = '0'
    foreach ($arch in @('arm','arm64')) {
        $env:GOARCH = $arch
        $target = if ($arch -eq 'arm') { 'armv7' } else { 'arm64' }
        $file = Join-Path $dist "codex-stats-server-linux-$target"
        & go build -trimpath -ldflags '-s -w' -o $file .
        if ($LASTEXITCODE -ne 0) { throw "Go build failed for $target." }
        Get-FileHash -LiteralPath $file -Algorithm SHA256
    }
}
finally {
    Pop-Location
    foreach ($entry in $previous.GetEnumerator()) {
        [Environment]::SetEnvironmentVariable($entry.Key, $entry.Value, 'Process')
    }
}

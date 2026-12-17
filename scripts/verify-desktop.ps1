[CmdletBinding()]
param(
    [string]$DistributionPath,
    [string]$ZipPath
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$taskRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
if (-not $DistributionPath) { $DistributionPath = Join-Path $taskRoot 'dist\desktop' }
$taskDesktop = [IO.Path]::GetFullPath($DistributionPath)
$taskApp = Join-Path $taskDesktop 'app'
$taskExe = Join-Path $taskDesktop 'CodexStats.exe'
$taskOutput = Join-Path $taskRoot ('.local\desktop-verification\' + [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $taskOutput -Force | Out-Null
$taskUtf8 = New-Object Text.UTF8Encoding($false)
$taskOriginalHome = [Environment]::GetEnvironmentVariable('CODEX_STATS_DESKTOP_HOME', 'Process')
$taskFixture = $null
$taskRecordedProcesses = @()

function Assert-Condition([bool]$Condition, [string]$Message) {
    if (-not $Condition) { throw $Message }
}
function Get-HashText([string]$Value) {
    $taskAlgorithm = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($taskAlgorithm.ComputeHash([Text.Encoding]::UTF8.GetBytes($Value)))).Replace('-', '').ToLowerInvariant() }
    finally { $taskAlgorithm.Dispose() }
}
function Get-DesktopFileSha256([string]$FilePath) {
    $taskAlgorithm = [Security.Cryptography.SHA256]::Create()
    $taskStream = $null
    try {
        $taskStream = [IO.File]::OpenRead($FilePath)
        return ([BitConverter]::ToString($taskAlgorithm.ComputeHash($taskStream))).Replace('-', '').ToLowerInvariant()
    }
    finally { if ($null -ne $taskStream) { $taskStream.Dispose() }; $taskAlgorithm.Dispose() }
}
function Get-RelativeFiles([string]$Directory) {
    $taskResult = New-Object 'System.Collections.Generic.Dictionary[string,string]' ([StringComparer]::Ordinal)
    foreach ($taskFolder in @(Get-ChildItem -LiteralPath $Directory -Recurse -Directory -Force)) {
        Assert-Condition ($taskFolder.Name -ne 'node_modules') ('node_modules directory leaked into release: ' + $taskFolder.FullName)
    }
    foreach ($taskFile in @(Get-ChildItem -LiteralPath $Directory -Recurse -File -Force)) {
        $taskRelative = $taskFile.FullName.Substring($Directory.Length + 1).Replace('\', '/')
        Assert-Condition (-not ($taskRelative.Split('/') -contains 'node_modules')) ('node_modules leaked into release: ' + $taskRelative)
        $taskResult.Add($taskRelative, $taskFile.FullName)
    }
    return ,$taskResult
}
function Invoke-NativeProbe([string]$Name, [string]$Argument) {
    $taskStdout = Join-Path $taskOutput ($Name + '.stdout.json')
    $taskStderr = Join-Path $taskOutput ($Name + '.stderr.txt')
    $taskProbe = Start-Process -FilePath $taskExe -ArgumentList $Argument -WorkingDirectory $taskDesktop -WindowStyle Hidden -PassThru -RedirectStandardOutput $taskStdout -RedirectStandardError $taskStderr
    try {
        $null = $taskProbe.Handle
        if (-not $taskProbe.WaitForExit(45000)) { $taskProbe.Kill(); $taskProbe.WaitForExit(); throw ($Name + ' timed out; see ' + $taskOutput) }
        # The parameterless wait also drains redirected streams on .NET Framework.
        $taskProbe.WaitForExit()
        $taskJson = Get-Content -LiteralPath $taskStdout -Raw | ConvertFrom-Json
        Assert-Condition ($taskProbe.ExitCode -eq 0 -and $taskJson.ok -eq $true) ($Name + ' failed; see ' + $taskOutput)
        return $taskJson
    }
    finally { $taskProbe.Dispose() }
}
function Wait-ProcessGone([Diagnostics.Process]$Process, [int]$Milliseconds = 10000) {
    try { if ($Process.HasExited) { return $true }; return $Process.WaitForExit($Milliseconds) }
    catch [InvalidOperationException] { return $true }
}

try {
    Assert-Condition ([Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT) 'Desktop verification requires Windows.'
    foreach ($taskRequired in @('CodexStats.exe', 'CodexStats.exe.config', 'Autostart.ps1', 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll', 'splash\loading.html', 'splash\app_logo.png', 'app\desktop-manifest.json', 'app\dist\server\main.js', 'app\dist\client\index.html')) {
        Assert-Condition (Test-Path -LiteralPath (Join-Path $taskDesktop $taskRequired) -PathType Leaf) ('Missing release file: ' + $taskRequired)
    }
    $taskManifest = Get-Content -LiteralPath (Join-Path $taskApp 'desktop-manifest.json') -Raw | ConvertFrom-Json
    $taskPackage = Get-Content -LiteralPath (Join-Path $taskApp 'package.json') -Raw | ConvertFrom-Json
    Assert-Condition ($taskManifest.version -eq $taskPackage.version) 'Manifest version differs from package.json.'
    Assert-Condition ($taskManifest.minLauncherVersion -cmatch '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$') 'Manifest must declare a stable minimum launcher version.'
    Assert-Condition ($taskManifest.payloadHash -cmatch '^[a-f0-9]{64}$' -and $taskManifest.lockHash -cmatch '^[a-f0-9]{64}$') 'Manifest hashes must be lowercase SHA256.'
    $taskPayload = Get-RelativeFiles $taskApp
    [string[]]$taskPayloadNames = @($taskPayload.Keys | Where-Object { $_ -ne 'desktop-manifest.json' })
    [Array]::Sort($taskPayloadNames, [StringComparer]::Ordinal)
    $taskHashList = New-Object Text.StringBuilder
    foreach ($taskName in $taskPayloadNames) {
        $taskHash = Get-DesktopFileSha256 $taskPayload[$taskName]
        [void]$taskHashList.Append($taskName).Append("`n").Append($taskHash).Append("`n")
    }
    Assert-Condition ((Get-HashText $taskHashList.ToString()) -ceq $taskManifest.payloadHash) 'Payload content does not match desktop-manifest.json.'
    Assert-Condition ((Get-DesktopFileSha256 (Join-Path $taskApp 'package-lock.json')) -ceq $taskManifest.lockHash) 'package-lock.json does not match lockHash.'
    # Windows PowerShell 5.1's ConvertFrom-Json rejects npm's empty root key.
    Add-Type -AssemblyName System.Web.Extensions
    $taskSerializer = New-Object Web.Script.Serialization.JavaScriptSerializer
    $taskLock = $taskSerializer.DeserializeObject([IO.File]::ReadAllText((Join-Path $taskApp 'package-lock.json')))
    Assert-Condition ($taskLock['packages']['']['version'] -eq $taskPackage.version) 'Lock file root version differs from package.json.'
    Write-Host ('PASS manifest contract: ' + $taskPayloadNames.Length + ' payload files')

    if (-not $ZipPath) { $ZipPath = Join-Path $taskRoot ('dist\CodexStats-' + $taskPackage.version + '-win-x64.zip') }
    $taskZipPath = [IO.Path]::GetFullPath($ZipPath)
    Assert-Condition (Test-Path -LiteralPath $taskZipPath -PathType Leaf) ('Missing release ZIP: ' + $taskZipPath)
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $taskReleaseFiles = Get-RelativeFiles $taskDesktop
    $taskSeen = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
    $taskArchive = [IO.Compression.ZipFile]::OpenRead($taskZipPath)
    try {
        foreach ($taskEntry in $taskArchive.Entries) {
            $taskName = $taskEntry.FullName.Replace('\', '/')
            Assert-Condition (-not ($taskName.Split('/') -contains 'node_modules')) ('node_modules leaked into ZIP: ' + $taskName)
            Assert-Condition (-not [IO.Path]::IsPathRooted($taskName) -and -not ($taskName.Split('/') -contains '..')) ('Unsafe ZIP path: ' + $taskName)
            if ($taskName.EndsWith('/')) { continue }
            Assert-Condition ($taskSeen.Add($taskName)) ('Duplicate ZIP file: ' + $taskName)
            Assert-Condition ($taskReleaseFiles.ContainsKey($taskName)) ('Unexpected ZIP file: ' + $taskName)
            $taskStream = $taskEntry.Open()
            $taskAlgorithm = [Security.Cryptography.SHA256]::Create()
            try { $taskZipHash = ([BitConverter]::ToString($taskAlgorithm.ComputeHash($taskStream))).Replace('-', '').ToLowerInvariant() }
            finally { $taskStream.Dispose(); $taskAlgorithm.Dispose() }
            $taskDiskHash = Get-DesktopFileSha256 $taskReleaseFiles[$taskName]
            Assert-Condition ($taskZipHash -ceq $taskDiskHash) ('ZIP differs from current release: ' + $taskName + '. Run package-desktop.ps1 -SkipBuild again.')
        }
        Assert-Condition ($taskSeen.Count -eq $taskReleaseFiles.Count) 'ZIP omits files from dist/desktop.'
    }
    finally { $taskArchive.Dispose() }
    Write-Host ('PASS ZIP content and absence of node_modules: ' + $taskSeen.Count + ' files')

    # Never read or modify the user's real desktop runtime/profile/statistics.
    [Environment]::SetEnvironmentVariable('CODEX_STATS_DESKTOP_HOME', (Join-Path $taskOutput 'isolated-home'), 'Process')
    $taskEnvironment = Invoke-NativeProbe 'environment' '--check-environment'
    Assert-Condition ([int](($taskEnvironment.node -replace '^v', '').Split('.')[0]) -ge 24) 'Environment probe accepted Node below 24.'
    Assert-Condition (-not [string]::IsNullOrWhiteSpace($taskEnvironment.webview)) 'WebView2 version is missing.'
    Write-Host ('PASS native environment: Node ' + $taskEnvironment.node + ', ABI ' + $taskEnvironment.abi + ', WebView2 ' + $taskEnvironment.webview)
    $taskSelfTest = Invoke-NativeProbe 'self-test' '--self-test'
    Assert-Condition ($taskSelfTest.quoting -eq $true -and $taskSelfTest.stdin -eq $true -and $taskSelfTest.descendantCleanup -eq $true -and $taskSelfTest.releaseUpdater -eq $true) 'Native self-test skipped a required check.'
    Write-Host 'PASS native self-test: argument quoting, stdin, recursive Job Object cleanup, release staging and rollback'

    $taskFixturePath = Join-Path $taskOutput 'job-fixture.json'
    # Toolhelp reads ancestry without requiring the WMI/CIM service or elevated
    # access. It never opens or modifies unrelated processes.
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CodexStatsFixtureProcesses {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Entry {
        public uint size, usage, pid;
        public UIntPtr heap;
        public uint module, threads, parent;
        public int priority;
        public uint flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string image;
    }
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool Process32FirstW(IntPtr snapshot, ref Entry entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool Process32NextW(IntPtr snapshot, ref Entry entry);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    public static uint Parent(uint pid) {
        IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
        if (snapshot == new IntPtr(-1)) throw new System.ComponentModel.Win32Exception();
        try {
            Entry entry = new Entry(); entry.size = (uint)Marshal.SizeOf(typeof(Entry));
            if (Process32FirstW(snapshot, ref entry)) do { if (entry.pid == pid) return entry.parent; } while (Process32NextW(snapshot, ref entry));
            throw new InvalidOperationException("Fixture PID disappeared before ancestry verification.");
        } finally { CloseHandle(snapshot); }
    }
}
'@
    $taskFixture = Start-Process -FilePath $taskExe -ArgumentList @('--job-fixture', ('"' + $taskFixturePath + '"')) -WorkingDirectory $taskDesktop -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $taskOutput 'fixture.stdout.json') -RedirectStandardError (Join-Path $taskOutput 'fixture.stderr.txt')
    $taskUntil = [DateTime]::UtcNow.AddSeconds(30)
    $taskIds = $null
    while ([DateTime]::UtcNow -lt $taskUntil) {
        if ($taskFixture.HasExited) { throw ('Job fixture exited before readiness; see ' + $taskOutput) }
        if (Test-Path -LiteralPath $taskFixturePath) {
            try { $taskIds = Get-Content -LiteralPath $taskFixturePath -Raw | ConvertFrom-Json; break } catch { }
        }
        Start-Sleep -Milliseconds 100
    }
    Assert-Condition ($null -ne $taskIds) 'Job fixture did not report its process IDs.'
    Assert-Condition ([int]$taskIds.launcher -eq $taskFixture.Id) 'Fixture launcher PID differs from the process started by this test.'
    Assert-Condition ([int]$taskIds.child -gt 0 -and [int]$taskIds.grandchild -gt 0 -and $taskIds.child -ne $taskIds.grandchild) 'Fixture returned invalid descendant IDs.'
    foreach ($taskPair in @(@([int]$taskIds.child, $taskFixture.Id), @([int]$taskIds.grandchild, [int]$taskIds.child))) {
        $taskProcess = [Diagnostics.Process]::GetProcessById($taskPair[0])
        # Retain an OS handle, so subsequent checks cannot accidentally refer to
        # an unrelated process after PID reuse.
        $null = $taskProcess.Handle
        $taskRecordedProcesses += $taskProcess
        Assert-Condition ([CodexStatsFixtureProcesses]::Parent($taskPair[0]) -eq $taskPair[1]) 'Fixture process ancestry does not match the owned launcher tree.'
        Assert-Condition ([string]::Equals($taskProcess.MainModule.FileName, $taskEnvironment.nodePath, [StringComparison]::OrdinalIgnoreCase)) 'Fixture descendant is not the detected Node executable.'
        Assert-Condition (-not $taskProcess.HasExited) 'Fixture descendant exited before the hard-kill test.'
    }
    # This is a hard termination of our exact test process, not graceful close.
    # Windows must terminate both descendants without managed cleanup running.
    $taskFixture.Kill()
    Assert-Condition ($taskFixture.WaitForExit(10000)) 'Fixture launcher survived hard termination.'
    foreach ($taskProcess in $taskRecordedProcesses) {
        Assert-Condition (Wait-ProcessGone $taskProcess) ('Job Object left an owned descendant alive: PID ' + $taskProcess.Id)
    }
    Write-Host ('PASS hard kill: launcher ' + $taskIds.launcher + ', Node ' + $taskIds.child + ', grandchild ' + $taskIds.grandchild + ' all terminated')
    $taskReport = [ordered]@{
        ok = $true
        verifiedAt = [DateTime]::UtcNow.ToString('o')
        distribution = $taskDesktop
        zip = $taskZipPath
        releaseFiles = $taskReleaseFiles.Count
        payloadFiles = $taskPayloadNames.Length
        payloadHash = $taskManifest.payloadHash
        lockHash = $taskManifest.lockHash
        node = $taskEnvironment.node
        abi = $taskEnvironment.abi
        webview = $taskEnvironment.webview
        selfTest = $taskSelfTest
        hardKill = @{ launcher = $taskIds.launcher; child = $taskIds.child; grandchild = $taskIds.grandchild; descendantsGone = $true }
    }
    [IO.File]::WriteAllText((Join-Path $taskOutput 'report.json'), ($taskReport | ConvertTo-Json -Depth 8), $taskUtf8)
    Write-Host ('Desktop verification passed. Evidence: ' + $taskOutput)
}
finally {
    if ($null -ne $taskFixture) {
        try { if (-not $taskFixture.HasExited) { $taskFixture.Kill(); $null = $taskFixture.WaitForExit(10000) } } catch { }
        $taskFixture.Dispose()
    }
    foreach ($taskProcess in $taskRecordedProcesses) {
        # On failure, cleanup is restricted to retained handles from the proven
        # fixture tree. No name-based process enumeration or global stop occurs.
        try { if (-not $taskProcess.HasExited) { $taskProcess.Kill(); $null = $taskProcess.WaitForExit(10000) } } catch { }
        $taskProcess.Dispose()
    }
    [Environment]::SetEnvironmentVariable('CODEX_STATS_DESKTOP_HOME', $taskOriginalHome, 'Process')
}

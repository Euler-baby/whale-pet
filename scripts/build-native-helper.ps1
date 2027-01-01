<#
.SYNOPSIS
  Build the 0.4.3 A1 native mouse-button helper (native/mouse-state/mouse-state.exe).

.DESCRIPTION
  Uses only the Windows-bundled .NET Framework 4.x csc.exe. No npm/native dependencies,
  no PATH changes, no administrator rights, no network. After compiling, two self-checks run:
  1) READY + request/reply line protocol (queries the primary mouse button only; never moves it);
  2) invalid request must fail closed with a non-zero exit code.
  Outputs and build-info.json go to native/mouse-state/bin/ and are not committed.

.PARAMETER Clean
  Delete bin/ output before building.

.PARAMETER SkipVerify
  Skip post-build self-checks (troubleshooting only; do not skip for normal builds).

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-native-helper.ps1
#>
param(
  [switch]$Clean,
  [switch]$SkipVerify
)

$ErrorActionPreference = 'Stop'

$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$sourcePath = Join-Path $repoRoot 'native/mouse-state/MouseState.cs'
$outputDir = Join-Path $repoRoot 'native/mouse-state/bin'
$outputExe = Join-Path $outputDir 'mouse-state.exe'
$buildInfoPath = Join-Path $outputDir 'build-info.json'

if (-not (Test-Path -LiteralPath $sourcePath)) {
  throw "MouseState.cs not found: $sourcePath"
}

function Find-Csc {
  $windir = $env:WINDIR
  if (-not $windir) { $windir = 'C:\Windows' }
  $candidates = @(
    (Join-Path $windir 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
    (Join-Path $windir 'Microsoft.NET/Framework/v4.0.30319/csc.exe')
  )
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate) { return $candidate }
  }
  return $null
}

$csc = Find-Csc
if (-not $csc) {
  throw 'csc.exe from .NET Framework 4.x not found (Windows-bundled compiler required; this script installs nothing).'
}

if ($Clean -and (Test-Path -LiteralPath $outputDir)) {
  Remove-Item -LiteralPath $outputDir -Recurse -Force
}
New-Item -ItemType Directory -Path $outputDir -Force | Out-Null

Write-Output "Compiling $sourcePath -> $outputExe"
& $csc /nologo /target:exe /platform:x64 /optimize+ /warnaserror+ /codepage:65001 "/out:$outputExe" $sourcePath
if ($LASTEXITCODE -ne 0) {
  throw "csc.exe compile failed (exit code $LASTEXITCODE)"
}
if (-not (Test-Path -LiteralPath $outputExe)) {
  throw 'Compile finished but mouse-state.exe was not found'
}

$selfCheckStatus = if ($SkipVerify) { 'skipped-by-flag' } else { 'skipped-medium-unavailable' }
$selfCheckExe = $null
if (-not $SkipVerify) {
  try {
    if (-not $env:LOCALAPPDATA -or -not [IO.Path]::IsPathRooted($env:LOCALAPPDATA)) {
      throw 'LOCALAPPDATA is unavailable'
    }
    $compiledHash = (Get-FileHash -LiteralPath $outputExe -Algorithm SHA256).Hash
    $selfCheckDir = Join-Path $env:LOCALAPPDATA "whale-pet-native-build\$($compiledHash.Substring(0, 16))"
    $selfCheckExe = Join-Path $selfCheckDir 'mouse-state.exe'
    New-Item -ItemType Directory -Path $selfCheckDir -Force | Out-Null
    Copy-Item -LiteralPath $outputExe -Destination $selfCheckExe -Force
    if ((Get-FileHash -LiteralPath $selfCheckExe -Algorithm SHA256).Hash -ne $compiledHash) {
      throw 'Medium self-check copy hash mismatch'
    }
  } catch {
    $selfCheckExe = $null
    Write-Warning "Self-check skipped: cannot prepare Medium helper copy ($($_.Exception.Message))."
  }
}

function Start-HelperProcess {
  $startInfo = [Diagnostics.ProcessStartInfo]::new()
  $startInfo.FileName = $selfCheckExe
  $startInfo.Arguments = ''
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardInput = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $process = [Diagnostics.Process]::new()
  $process.StartInfo = $startInfo
  if (-not $process.Start()) { throw 'Failed to start helper process' }
  return $process
}

function Read-LineWithTimeout($reader, [int]$timeoutMs) {
  $task = $reader.ReadLineAsync()
  if (-not $task.Wait($timeoutMs)) { return $null }
  return $task.Result
}

function Stop-Helper($process) {
  if ($null -eq $process) { return }
  try {
    if (-not $process.HasExited) { $process.Kill() }
  } catch {
    # Already exited / already reclaimed: ignore.
  }
}

if ($null -ne $selfCheckExe) {
  Write-Output 'Self-check: protocol (READY + one request/response)'
  $protocolProcess = $null
  try {
    $protocolProcess = Start-HelperProcess
    $ready = Read-LineWithTimeout $protocolProcess.StandardOutput 5000
    if ($null -eq $ready) { throw 'helper did not emit READY within 5s (fail closed)' }
    if ($ready -notmatch '^READY:[01]$') { throw "Unexpected helper READY line: $ready" }

    $protocolProcess.StandardInput.WriteLine('1')
    $protocolProcess.StandardInput.Flush()
    $reply = Read-LineWithTimeout $protocolProcess.StandardOutput 2000
    if ($null -eq $reply) { throw 'helper did not reply within 2s (fail closed)' }
    if ($reply -notmatch '^1:[01]$') { throw "Unexpected helper reply: $reply" }

    $protocolProcess.StandardInput.Close()
    if (-not $protocolProcess.WaitForExit(2000)) { throw 'helper did not exit within 2s after EOF' }
    if ($protocolProcess.ExitCode -ne 0) {
      throw "helper EOF exit code should be 0, got $($protocolProcess.ExitCode)"
    }
  } finally {
    Stop-Helper $protocolProcess
  }

  Write-Output 'Self-check: invalid request must fail closed (non-zero exit)'
  $invalidProcess = $null
  try {
    $invalidProcess = Start-HelperProcess
    $ready = Read-LineWithTimeout $invalidProcess.StandardOutput 5000
    if ($null -eq $ready -or $ready -notmatch '^READY:[01]$') {
      throw 'invalid-request self-check did not get READY'
    }
    $invalidProcess.StandardInput.WriteLine('not-a-request')
    $invalidProcess.StandardInput.Flush()
    if (-not $invalidProcess.WaitForExit(2000)) { throw 'helper did not exit after invalid input (fail closed)' }
    if ($invalidProcess.ExitCode -eq 0) { throw 'helper accepted invalid input (fail closed violated)' }
    $invalidStderr = $invalidProcess.StandardError.ReadToEnd()
    if ($invalidStderr -notmatch 'PROTOCOL_ERROR') {
      throw 'helper did not print PROTOCOL_ERROR for invalid input'
    }
  } finally {
    Stop-Helper $invalidProcess
  }
  Write-Output 'Self-check: passed (protocol + fail-closed). Physical press/release remains a host-only gate.'
  $selfCheckStatus = 'passed-protocol-and-fail-closed'
}

$exeHash = (Get-FileHash -LiteralPath $outputExe -Algorithm SHA256).Hash
$sourceHash = (Get-FileHash -LiteralPath $sourcePath -Algorithm SHA256).Hash
$compilerVersion = (Get-Item -LiteralPath $csc).VersionInfo.FileVersion
$buildInfo = [ordered]@{
  helper = 'mouse-state'
  protocol = 'READY + id:state line protocol'
  target = 'win-x64'
  output = 'native/mouse-state/bin/mouse-state.exe'
  sizeBytes = (Get-Item -LiteralPath $outputExe).Length
  exeSha256 = $exeHash
  sourceSha256 = $sourceHash
  source = 'native/mouse-state/MouseState.cs'
  compiler = "csc.exe $compilerVersion"
  builtAtUtc = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
  selfCheck = $selfCheckStatus
  physicalReleaseGate = 'not-tested'
  notes = 'Only primary mouse button via GetAsyncKeyState; no keyboard, no input injection, no file access.'
}
$json = $buildInfo | ConvertTo-Json -Depth 4
# Windows PowerShell 5.1 ConvertTo-Json uses 4-space indent and two spaces after ':';
# normalize to prettier-compatible 2-space / LF JSON (build must not depend on node_modules).
$json = $json -replace '":  ', '": '
$normalizedLines = foreach ($line in ($json -replace "`r`n", "`n").Split("`n")) {
  $text = $line
  $depth = 0
  while ($text.StartsWith('    ')) {
    $text = $text.Substring(4)
    $depth += 1
  }
  ('  ' * $depth) + $text
}
$normalized = ($normalizedLines -join "`n").TrimEnd() + "`n"
[IO.File]::WriteAllText($buildInfoPath, $normalized, [Text.UTF8Encoding]::new($false))
Write-Output "Build info: $buildInfoPath"
Write-Output "exeSha256: $exeHash"
if ($selfCheckStatus -ne 'passed-protocol-and-fail-closed') {
  throw "Native helper is not verified: $selfCheckStatus. Restore the Medium self-check environment."
}

# Shared runtime discovery and recovery. Dot-source from env.ps1 and diagnostics.
function Test-WhaleElectronFiles([string]$Path, [string]$Version) {
  if (-not $Path -or -not [IO.Path]::IsPathRooted($Path)) { return $false }
  foreach ($file in @('electron.exe', 'version', 'resources.pak', 'icudtl.dat', 'locales\en-US.pak')) {
    if (-not (Test-Path -LiteralPath (Join-Path $Path $file) -PathType Leaf)) { return $false }
  }
  return ((Get-Content -LiteralPath (Join-Path $Path 'version') -Raw).Trim() -eq $Version)
}

function Test-WhaleElectronLaunch([string]$Dist, [string]$RepoRoot, [string]$ProbeRoot) {
  $profile = Join-Path $ProbeRoot ([guid]::NewGuid().ToString('N'))
  [void](New-Item -ItemType Directory -Path $profile -Force)
  $probe = Join-Path $RepoRoot 'scripts\spike-electron-minimal.cjs'
  $args = '"{0}" --stage=2 --user-data-dir="{1}"' -f $probe, $profile
  $process = $null
  try {
    $process = Start-Process -FilePath (Join-Path $Dist 'electron.exe') -ArgumentList $args `
      -WorkingDirectory $RepoRoot -WindowStyle Hidden -PassThru `
      -RedirectStandardOutput (Join-Path $profile 'stdout.log') `
      -RedirectStandardError (Join-Path $profile 'stderr.log')
    # Retain the process handle before exit (Windows PowerShell 5.1 otherwise loses ExitCode).
    $null = $process.Handle
    if (-not $process.WaitForExit(20000)) {
      Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
      return $false
    }
    $process.Refresh()
    return ($process.ExitCode -eq 0)
  } catch {
    Write-Warning "Electron probe failed: $($_.Exception.Message)"
    return $false
  } finally {
    if ($null -ne $process) { $process.Dispose() }
  }
}

# Electron-builder copyfile cannot copy EFS files into an unencrypted Public directory.
# Stage decrypted byte streams in a fresh build directory; leave recovery copies untouched.
function Get-WhalePackagingElectronDist([string]$Dist, [string]$Version, [string]$RepoRoot,
  [string]$RuntimeRoot) {
  $files = @(Get-ChildItem -LiteralPath $Dist -Recurse -File -Force)
  $encrypted = @($files | Where-Object { ($_.Attributes -band [IO.FileAttributes]::Encrypted) -ne 0 })
  if ($encrypted.Count -eq 0) { return $Dist }

  $target = Join-Path $RuntimeRoot ("electron-package-" + [guid]::NewGuid().ToString('N'))
  [void](New-Item -ItemType Directory -Path $target)
  foreach ($file in $files) {
    $relative = $file.FullName.Substring($Dist.TrimEnd('\').Length + 1)
    $destination = Join-Path $target $relative
    [void](New-Item -ItemType Directory -Path (Split-Path -Parent $destination) -Force)
    $sourceStream = [IO.File]::OpenRead($file.FullName)
    try {
      $destinationStream = [IO.File]::Open($destination, [IO.FileMode]::CreateNew)
      try { $sourceStream.CopyTo($destinationStream) } finally { $destinationStream.Dispose() }
    } finally { $sourceStream.Dispose() }
    if (((Get-Item -LiteralPath $destination).Attributes -band [IO.FileAttributes]::Encrypted) -ne 0 -or
      (Get-FileHash -LiteralPath $file.FullName).Hash -ne (Get-FileHash -LiteralPath $destination).Hash) {
      throw "Electron packaging stage is encrypted or differs from source: $destination"
    }
  }
  if (-not (Test-WhaleElectronFiles $target $Version) -or
    -not (Test-WhaleElectronLaunch $target $RepoRoot (Join-Path $RuntimeRoot 'electron-probes'))) {
    throw "Electron packaging stage could not launch: $target"
  }
  Write-Host "[isolated] unencrypted packaging electron=$target"
  return $target
}

function Resolve-WhaleElectron([string]$RepoRoot, [string]$Version, [string]$CacheRoot,
  [string]$RecordPath, [string[]]$Candidates, [switch]$ForceCopy, [string]$ExplicitDist) {
  $probeRoot = Join-Path $RepoRoot 'spike-output\runtime\electron-probes'
  $versionCache = Join-Path $CacheRoot $Version
  $known = @()
  if ($ExplicitDist) { $known += $ExplicitDist }
  if (Test-Path -LiteralPath $RecordPath) {
    try {
      $record = Get-Content -LiteralPath $RecordPath -Raw | ConvertFrom-Json
      if ($record.OverrideDist -and @($record.Results).Count -gt 0 -and
        @($record.Results | Where-Object { $_.ExitCode -ne 0 }).Count -eq 0) {
        $known += [string]$record.OverrideDist
      }
    } catch { Write-Warning 'Invalid Electron recovery record; checking remaining sources.' }
  }
  if (Test-Path -LiteralPath $versionCache) {
    $known += @(Get-ChildItem -LiteralPath $versionCache -Directory | ForEach-Object { $_.FullName })
  }
  if (-not $ForceCopy) {
    foreach ($candidate in @($known | Where-Object { Test-WhaleElectronFiles $_ $Version } | Select-Object -Unique)) {
      if (Test-WhaleElectronLaunch $candidate $RepoRoot $probeRoot) { return $candidate }
    }
  }
  $known += @($Candidates)
  $valid = @($known | Where-Object { Test-WhaleElectronFiles $_ $Version } | Select-Object -Unique)
  if ($valid.Count -eq 0) {
    throw "No complete Electron $Version source. Restore the protected recovery copy, or run pnpm install --frozen-lockfile followed by node -e require('electron') (quote the expression). Checked: $($known -join ', ')"
  }
  # Never replace an existing copy. A failed recovery leaves all previous copies intact.
  $target = Join-Path $versionCache ([guid]::NewGuid().ToString('N'))
  [void](New-Item -ItemType Directory -Path $target -Force)
  & robocopy $valid[0] $target /E /NFL /NDL /NJH /NJS /NP /R:1 /W:1 | Out-Null
  if ($LASTEXITCODE -ge 8 -or -not (Test-WhaleElectronFiles $target $Version) -or
    (Get-FileHash -LiteralPath (Join-Path $target 'electron.exe')).Hash -ne
    (Get-FileHash -LiteralPath (Join-Path $valid[0] 'electron.exe')).Hash -or
    -not (Test-WhaleElectronLaunch $target $RepoRoot $probeRoot)) {
    throw "Electron $Version recovery failed from $($valid[0]) to $target. Check write access and Windows integrity labels. Previous copies were preserved."
  }
  $record = @{ OverrideDist = $target; Version = $Version; Results = @(@{ Label = 'sandbox-window'; ExitCode = 0 }) }
  $tempRecord = "$RecordPath.$([guid]::NewGuid().ToString('N')).tmp"
  [void](New-Item -ItemType Directory -Path (Split-Path -Parent $RecordPath) -Force)
  [IO.File]::WriteAllText($tempRecord, ($record | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))
  if (Test-Path -LiteralPath $RecordPath) {
    [IO.File]::Replace($tempRecord, $RecordPath, "$tempRecord.previous")
  }
  else { [IO.File]::Move($tempRecord, $RecordPath) }
  return $target
}

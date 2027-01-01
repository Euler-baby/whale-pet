param(
  [switch]$Quiet,
  [switch]$RequireElectron
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:WhaleRepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

function Add-WhalePath([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path) -or -not (Test-Path -LiteralPath $Path)) { return }
  $parts = @($env:PATH -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
  $env:PATH = (@($Path) + @($parts | Where-Object { $_ -ne $Path })) -join ';'
}

# Merge all PSModulePath scopes because restricted hosts can omit the user/machine values.
$modulePaths = @()
$windowsModulePaths = @(
  (Join-Path $env:USERPROFILE 'Documents\WindowsPowerShell\Modules'),
  (Join-Path $env:ProgramFiles 'WindowsPowerShell\Modules'),
  (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\Modules')
)
foreach ($scope in @('Process', 'User', 'Machine')) {
  $value = [Environment]::GetEnvironmentVariable('PSModulePath', $scope)
  if (-not [string]::IsNullOrWhiteSpace($value)) { $modulePaths += $value -split ';' }
}
$env:PSModulePath = (@(
  $windowsModulePaths + $modulePaths | Where-Object { $_ } | Select-Object -Unique
) -join ';')

Add-WhalePath (Join-Path $script:WhaleRepoRoot 'node_modules\.bin')
$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if ($null -ne $nodeCommand) { Add-WhalePath (Split-Path -Parent $nodeCommand.Source) }

$pnpmCandidates = @(
  (Join-Path $env:APPDATA 'npm\pnpm.cmd'),
  (Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\pnpm.cmd')
)
$pnpmCommand = Get-Command pnpm -ErrorAction SilentlyContinue
if ($null -ne $pnpmCommand) { $pnpmCandidates += $pnpmCommand.Source }
$script:WhalePnpm = $pnpmCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if ([string]::IsNullOrWhiteSpace($script:WhalePnpm)) { throw 'pnpm was not found.' }
Add-WhalePath (Split-Path -Parent $script:WhalePnpm)
$expectedPnpm = ((Get-Content -LiteralPath (Join-Path $script:WhaleRepoRoot 'package.json') -Raw | ConvertFrom-Json).packageManager -split '@')[-1]
$actualPnpm = (& $script:WhalePnpm --version | Select-Object -Last 1)
if ($LASTEXITCODE -ne 0 -or $actualPnpm -ne $expectedPnpm) {
  throw "Expected pnpm $expectedPnpm, got $actualPnpm. Install the pinned package manager and retry."
}

Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
$env:pnpm_config_verify_deps_before_run = 'false'

$script:WhaleElectronDist = $null
if ($RequireElectron) {
  . (Join-Path $PSScriptRoot 'electron-runtime.ps1')
  $version = (Get-Content -LiteralPath (Join-Path $script:WhaleRepoRoot 'package.json') -Raw | ConvertFrom-Json).devDependencies.electron
  $copyResultPath = Join-Path $script:WhaleRepoRoot 'spike-output\integrity-copy-results.json'
  $electronCandidates = @(
    $env:ELECTRON_OVERRIDE_DIST_PATH
    (Join-Path $script:WhaleRepoRoot 'spike-output\electron-build-bytes-team-20261020')
    (Join-Path $script:WhaleRepoRoot 'node_modules\electron\dist')
  )
  $script:WhaleElectronDist = Resolve-WhaleElectron $script:WhaleRepoRoot $version `
    (Join-Path $env:LOCALAPPDATA 'whale-pet-electron-cache') $copyResultPath $electronCandidates `
    -ExplicitDist $env:ELECTRON_OVERRIDE_DIST_PATH
}
if (-not [string]::IsNullOrWhiteSpace($script:WhaleElectronDist)) {
  $env:ELECTRON_OVERRIDE_DIST_PATH = $script:WhaleElectronDist
  $env:ELECTRON_EXEC_PATH = Join-Path $script:WhaleElectronDist 'electron.exe'
}

if (-not $Quiet) {
  Write-Host "[env] repo: $script:WhaleRepoRoot"
  Write-Host "[env] pnpm: $script:WhalePnpm"
  if (-not [string]::IsNullOrWhiteSpace($script:WhaleElectronDist)) {
    Write-Host "[env] electron: $env:ELECTRON_EXEC_PATH"
  }
}

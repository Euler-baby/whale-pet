[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('dev', 'start', 'build', 'verify', 'smoke', 'dist', 'check')]
  [string]$Mode
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$needsElectron = $Mode -in @('dev', 'start', 'smoke', 'dist')
if ($needsElectron) {
  . (Join-Path $PSScriptRoot 'env.ps1') -Quiet -RequireElectron
} else {
  . (Join-Path $PSScriptRoot 'env.ps1') -Quiet
}
Set-Location -LiteralPath $script:WhaleRepoRoot

$packageVersion = (Get-Content -LiteralPath (Join-Path $script:WhaleRepoRoot 'package.json') -Raw |
  ConvertFrom-Json).version
$approvedRoot = Join-Path $script:WhaleRepoRoot 'spike-output\0.5.0-data'
$dataRoot = Join-Path $approvedRoot "local-$Mode"
$buildRoot = Join-Path $env:PUBLIC 'whale-pet-build'
$runtimeRoot = if ($Mode -eq 'dist') {
  Join-Path $buildRoot "$packageVersion\runtime"
} else {
  Join-Path $script:WhaleRepoRoot "spike-output\runtime\$Mode"
}
$appDataRoot = Join-Path $runtimeRoot 'appdata'
$tempRoot = Join-Path $runtimeRoot 'temp'
foreach ($path in @($approvedRoot, $dataRoot, $runtimeRoot, $appDataRoot, $tempRoot)) {
  [void](New-Item -ItemType Directory -Force -Path $path)
}

$markerPath = Join-Path $dataRoot '.whale-pet-0.5-isolated.json'
$marker = '{"kind":"whale-pet-isolated-data","schemaVersion":1,"tasksVersion":4}'
[IO.File]::WriteAllText($markerPath, $marker, [Text.UTF8Encoding]::new($false))

# Isolate task/settings/placement/temp data. Keep host LOCALAPPDATA Medium for the native helper.
$env:WHALE_050_APPROVED_ROOT = $approvedRoot
$env:WHALE_050_DATA_ROOT = $dataRoot
$env:APPDATA = $appDataRoot
$env:TEMP = $tempRoot
$env:TMP = $tempRoot
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue

Write-Host "[isolated] mode=$Mode"
Write-Host "[isolated] data=$dataRoot"
Write-Host "[isolated] appdata=$appDataRoot"
if ($needsElectron) { Write-Host "[isolated] electron=$env:ELECTRON_EXEC_PATH" }

$scriptName = switch ($Mode) {
  'dev' { 'dev:raw' }
  'start' { 'start:raw' }
  'build' { 'build:raw' }
  'verify' { 'verify:raw' }
  'smoke' { 'smoke:raw' }
  'check' { 'check:state' }
  default { $null }
}

if ($Mode -eq 'dist') {
  $legacyBuilderCache = Join-Path $env:PUBLIC 'whale-pet-b7-builder-cache'
  $env:ELECTRON_BUILDER_CACHE = if (Test-Path -LiteralPath $legacyBuilderCache) {
    $legacyBuilderCache
  } else {
    Join-Path $buildRoot 'cache'
  }
  [void](New-Item -ItemType Directory -Force -Path $env:ELECTRON_BUILDER_CACHE)
  $electronVersion = (Get-Content -LiteralPath (Join-Path $script:WhaleRepoRoot 'package.json') -Raw |
    ConvertFrom-Json).devDependencies.electron
  $packagingElectron = Get-WhalePackagingElectronDist $script:WhaleElectronDist $electronVersion `
    $script:WhaleRepoRoot $runtimeRoot
  & $script:WhalePnpm run build:raw
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  $distRoot = Join-Path $buildRoot "$packageVersion\dist"
  [void](New-Item -ItemType Directory -Force -Path $distRoot)
  Write-Host "[isolated] dist=$distRoot"
  & $script:WhalePnpm exec electron-builder "--config.directories.output=$distRoot" `
    "--config.electronDist=$packagingElectron" '--config.npmRebuild=false'
  exit $LASTEXITCODE
}

& $script:WhalePnpm run $scriptName
exit $LASTEXITCODE

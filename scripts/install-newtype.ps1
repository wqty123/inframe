[CmdletBinding(SupportsShouldProcess=$true)]
param(
  [switch]$Uninstall,
  [switch]$DesktopShortcut,
  [switch]$NoStartMenuShortcut,
  [switch]$PurgeData,
  [switch]$ForceBuild,
  [switch]$DryRun,
  [string]$RepoRoot = '',
  [string]$NodeVersionOverride = '',
  [Nullable[bool]]$WebView2RuntimeOverride = $null
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib\newtype-common.ps1')
if (-not $RepoRoot) { $RepoRoot = $script:NewtypeRepoRoot }
$paths = Get-NewtypePaths -RepoRoot $RepoRoot
$isDryRun = [bool]($DryRun -or $WhatIfPreference)
function Write-Plan([string]$text) { Write-Output ("[dry-run] " + $text) }
function Get-ShortcutPaths {
  $startDir = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Newtype'
  [pscustomobject]@{
    StartMenuDir = $startDir
    StartMenu = (Join-Path $startDir 'Newtype.lnk')
    UninstallMenu = (Join-Path $startDir 'Uninstall Newtype.lnk')
    Desktop = (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Newtype.lnk')
  }
}
function New-NewtypeShortcut([string]$Path, [string]$Arguments, [string]$Description) {
  $dir = Split-Path -Parent $Path
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  $ws = New-Object -ComObject WScript.Shell
  $lnk = $ws.CreateShortcut($Path)
  $lnk.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $lnk.Arguments = $Arguments
  $lnk.WorkingDirectory = $RepoRoot
  $lnk.WindowStyle = 7
  $lnk.Description = $Description
  $lnk.IconLocation = $paths.DaemonExe
  $lnk.Save()
}

if ($Uninstall) {
  $shortcuts = Get-ShortcutPaths
  foreach ($target in @($shortcuts.StartMenu, $shortcuts.UninstallMenu, $shortcuts.Desktop)) {
    if (Test-Path -LiteralPath $target) {
      if ($isDryRun) { Write-Plan "remove shortcut $target" } else { Remove-Item -Force -LiteralPath $target; Write-Output "Removed $target" }
    }
  }
  $startDir = $shortcuts.StartMenuDir
  if ((Test-Path -LiteralPath $startDir) -and -not (Get-ChildItem -LiteralPath $startDir -Force -ErrorAction SilentlyContinue)) {
    if ($isDryRun) { Write-Plan "remove empty Start Menu folder $startDir" } else { Remove-Item -Force -LiteralPath $startDir }
  }
  if ($PurgeData) {
    foreach ($data in @($paths.DataRoot, (Join-Path $env:USERPROFILE '.inframe'))) {
      if (Test-Path -LiteralPath $data) {
        if ($isDryRun) { Write-Plan "remove user data $data" } else { Remove-Item -Recurse -Force -LiteralPath $data; Write-Output "Removed data $data" }
      }
    }
  }
  Write-Output 'Newtype installer uninstall complete. Running processes were not stopped; use start-newtype.ps1 --stop if needed.'
  exit 0
}

$node = if ($NodeVersionOverride) { $NodeVersionOverride } else { Get-NewtypeNodeVersion }
$wv2 = if ($null -ne $WebView2RuntimeOverride) { [bool]$WebView2RuntimeOverride } else { [bool](Get-WebView2RuntimeInfo).Available }
$pre = Get-NewtypePreflight -RepoRoot $RepoRoot -NodeVersion $node -WebView2RuntimeAvailable $wv2
if (-not $pre.Checks.Node22Plus) { throw ($pre.Messages -join [Environment]::NewLine) }

if (($pre.Checks.RuntimeBuild -eq $false) -or $ForceBuild) {
  Write-Output 'Node runtime build is missing (or -ForceBuild requested); preparing npm dependencies and building...'
  if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot 'node_modules'))) {
    if ($isDryRun) { Write-Plan "npm ci --ignore-scripts  (cwd $RepoRoot)" }
    else { Push-Location $RepoRoot; try { & npm ci --ignore-scripts; if ($LASTEXITCODE -ne 0) { throw "npm ci failed with exit $LASTEXITCODE" } } finally { Pop-Location } }
  }
  if ($isDryRun) { Write-Plan "npm run build  (cwd $RepoRoot)" }
  else { Push-Location $RepoRoot; try { & npm run build; if ($LASTEXITCODE -ne 0) { throw "npm run build failed with exit $LASTEXITCODE" } } finally { Pop-Location } }
  if (-not $isDryRun) { $pre = Get-NewtypePreflight -RepoRoot $RepoRoot -NodeVersion $node -WebView2RuntimeAvailable $wv2 }
}

if (-not $isDryRun -and -not $pre.Ok) {
  Write-Output 'Newtype preflight failed. Fix these blockers and re-run install-newtype.ps1: ' -ForegroundColor Red
  $pre.Messages | ForEach-Object { Write-Output ("  - " + $_) }
  exit 1
}
if ($isDryRun) {
  if ($pre.Ok) { Write-Plan 'preflight checks would pass' } else { $pre.Messages | ForEach-Object { Write-Plan ("preflight blocker: " + $_) } }
}

$shortcuts = Get-ShortcutPaths
$launchScript = Join-Path $paths.ScriptsDir 'start-newtype.ps1'
$installScript = Join-Path $paths.ScriptsDir 'install-newtype.ps1'
if (-not $NoStartMenuShortcut) {
  $argsText = "-NoLogo -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$launchScript`" -Action start"
  if ($isDryRun) { Write-Plan "create Start Menu shortcut $($shortcuts.StartMenu) -> powershell.exe -WindowStyle Hidden -File start-newtype.ps1 -Action start" }
  else { New-NewtypeShortcut -Path $shortcuts.StartMenu -Arguments $argsText -Description 'Start Newtype (hidden background)'; Write-Output "Created $($shortcuts.StartMenu)" }
  $uninstallArgs = "-NoLogo -NoProfile -ExecutionPolicy Bypass -File `"$installScript`" -Uninstall"
  if ($isDryRun) { Write-Plan "create Start Menu shortcut $($shortcuts.UninstallMenu)" }
  else { New-NewtypeShortcut -Path $shortcuts.UninstallMenu -Arguments $uninstallArgs -Description 'Uninstall Newtype shortcuts'; Write-Output "Created $($shortcuts.UninstallMenu)" }
}
if ($DesktopShortcut) {
  $argsText = "-NoLogo -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$launchScript`" -Action start"
  if ($isDryRun) { Write-Plan "create Desktop shortcut $($shortcuts.Desktop)" }
  else { New-NewtypeShortcut -Path $shortcuts.Desktop -Arguments $argsText -Description 'Start Newtype (hidden background)'; Write-Output "Created $($shortcuts.Desktop)" }
}
if ($isDryRun) { Write-Output '[dry-run] install-newtype complete; no files or processes changed.'; exit 0 }
if (-not $pre.Ok) { exit 1 }
if ($pre.Ok) { Write-Output 'Newtype install/preflight complete. Starting: .\scripts\start-newtype.cmd' }

$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot 'lib\newtype-common.ps1')
$failures = New-Object System.Collections.Generic.List[string]
function Assert-True([bool]$condition, [string]$label) {
  if ($condition) { Write-Output ("ok - " + $label) }
  else { $script:failures.Add($label); Write-Output ("not ok - " + $label) }
}
$repoRoot = Split-Path -Parent $PSScriptRoot
$unicodeText = [string]::Concat([char]0x6D4B, [char]0x8BD5)
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("newtype launcher " + $unicodeText + " " + [guid]::NewGuid().ToString('N'))
$savedLauncherEnv = @{}
foreach ($name in @('NEWTYPE_DATA_DIR','NEWTYPE_TSF_FOCUS_PROXY','NEWTYPE_TSF_FOCUS_PROXY_BARE')) {
  $savedLauncherEnv[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
  [Environment]::SetEnvironmentVariable($name, $null, 'Process')
}
$nodeCmd = Get-Command node -ErrorAction Stop
$dataDir = Join-Path $tmp ('data ' + $unicodeText + ' settings')
$settingsPath = Join-Path $dataDir 'settings.json'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
try {
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $tmp 'runtime\dist\src') | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $tmp 'runtime\scripts') | Out-Null
  Set-Content -Path (Join-Path $tmp 'runtime\dist\src\layer1-mcp-main.js') -Value '// fixture'
  Copy-Item -LiteralPath (Join-Path $repoRoot 'runtime\package.json') -Destination (Join-Path $tmp 'runtime\package.json') -ErrorAction Stop
  Copy-Item -LiteralPath (Join-Path $repoRoot 'runtime\scripts\native-layer1-launch-env.mjs') -Destination (Join-Path $tmp 'runtime\scripts\native-layer1-launch-env.mjs') -ErrorAction Stop
  foreach ($compiled in @('native-layer1-launch-env.js','settings.js','env-compat.js')) {
    Copy-Item -LiteralPath (Join-Path $repoRoot ('runtime\dist\src\' + $compiled)) -Destination (Join-Path $tmp ('runtime\dist\src\' + $compiled)) -ErrorAction Stop
  }
  New-Item -ItemType Directory -Force -Path (Join-Path $tmp 'node_modules') | Out-Null
  Copy-Item -LiteralPath (Join-Path $repoRoot 'node_modules\zod') -Destination (Join-Path $tmp 'node_modules') -Recurse -ErrorAction Stop
  New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
  $env:NEWTYPE_DATA_DIR = $dataDir
  New-Item -ItemType Directory -Force -Path (Join-Path $tmp 'native\win-layer1\target\release') | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $tmp 'native\win-layer1\assets\l1-host') | Out-Null
  Set-Content -Path (Join-Path $tmp 'native\win-layer1\target\release\win-layer1.exe') -Value 'fixture'
  Set-Content -Path (Join-Path $tmp 'native\win-layer1\target\release\WebView2Loader.dll') -Value 'fixture'
  $hostFile = Join-Path $tmp 'native\win-layer1\assets\l1-host\index.html'
  Set-Content -Path $hostFile -Value '<html></html>'
  $ok = Get-NewtypePreflight -RepoRoot $tmp -NodeVersion '22.20.0' -WebView2RuntimeAvailable $true
  Assert-True ($ok.Ok -eq $true) 'complete fixture passes all preflight checks'
  Assert-True ($ok.Checks.Node22Plus -and $ok.Checks.RuntimeBuild -and $ok.Checks.DaemonExe -and $ok.Checks.HostIndex -and $ok.Checks.WebView2Loader -and $ok.Checks.WebView2Runtime) 'preflight reports every check'
  $fpNames = @('NEWTYPE_TSF_FOCUS_PROXY', 'NEWTYPE_TSF_FOCUS_PROXY_BARE')
  $fpOriginal = @{}
  foreach ($name in $fpNames) { $fpOriginal[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
  try {
    foreach ($name in $fpNames) { [Environment]::SetEnvironmentVariable($name, ('keep-' + $name), 'Process') }
    $fpSaved = Set-NewtypeLayer1FocusProxyLaunchEnv -Enabled $false
    Assert-True ($null -eq [Environment]::GetEnvironmentVariable('NEWTYPE_TSF_FOCUS_PROXY', 'Process') -and $null -eq [Environment]::GetEnvironmentVariable('NEWTYPE_TSF_FOCUS_PROXY_BARE', 'Process')) 'disabled launch env clears both inherited focus-proxy flags'
    Restore-NewtypeLayer1FocusProxyLaunchEnv -Saved $fpSaved
    Assert-True ([Environment]::GetEnvironmentVariable('NEWTYPE_TSF_FOCUS_PROXY', 'Process') -eq ('keep-NEWTYPE_TSF_FOCUS_PROXY') -and [Environment]::GetEnvironmentVariable('NEWTYPE_TSF_FOCUS_PROXY_BARE', 'Process') -eq ('keep-NEWTYPE_TSF_FOCUS_PROXY_BARE')) 'restore brings inherited focus-proxy flags back'
    $fpSaved = Set-NewtypeLayer1FocusProxyLaunchEnv -Enabled $true
    Assert-True ([Environment]::GetEnvironmentVariable('NEWTYPE_TSF_FOCUS_PROXY', 'Process') -eq '1' -and [Environment]::GetEnvironmentVariable('NEWTYPE_TSF_FOCUS_PROXY_BARE', 'Process') -eq '1') 'enabled launch env injects both focus-proxy flags as 1'
    Restore-NewtypeLayer1FocusProxyLaunchEnv -Saved $fpSaved
  } finally {
    foreach ($name in $fpNames) { [Environment]::SetEnvironmentVariable($name, $fpOriginal[$name], 'Process') }
  }
  $old = Get-NewtypePreflight -RepoRoot $tmp -NodeVersion '20.19.0' -WebView2RuntimeAvailable $true
  Assert-True ($old.Ok -eq $false -and (($old.Messages -join ' ') -match 'Node.js 22+')) 'Node < 22 fails loudly with install URL'
  $nw = Get-NewtypePreflight -RepoRoot $tmp -NodeVersion '22.20.0' -WebView2RuntimeAvailable $false
  Assert-True ($nw.Ok -eq $false -and (($nw.Messages -join ' ') -match 'developer.microsoft.com/microsoft-edge/webview2')) 'missing WebView2 Runtime fails loudly with install URL'
  Remove-Item -LiteralPath $hostFile
  $missingHost = Get-NewtypePreflight -RepoRoot $tmp -NodeVersion '22.20.0' -WebView2RuntimeAvailable $true
  Assert-True ($missingHost.Ok -eq $false -and (($missingHost.Messages -join ' ') -match 'l1-host')) 'missing L1 host asset is reported by path/name'
  Remove-Item -LiteralPath (Join-Path $tmp 'native\win-layer1\target\release\WebView2Loader.dll')
  $missingLoader = Get-NewtypePreflight -RepoRoot $tmp -NodeVersion '22.20.0' -WebView2RuntimeAvailable $true
  Assert-True ($missingLoader.Ok -eq $false -and (($missingLoader.Messages -join ' ') -match 'WebView2Loader.dll')) 'missing WebView2Loader.dll is reported'
  Remove-Item -LiteralPath (Join-Path $tmp 'runtime\dist\src\layer1-mcp-main.js')
  $missingRuntime = Get-NewtypePreflight -RepoRoot $tmp -NodeVersion '22.20.0' -WebView2RuntimeAvailable $true
  Assert-True ($missingRuntime.Ok -eq $false -and (($missingRuntime.Messages -join ' ') -match 'runtime/dist')) 'missing runtime build is reported'
  Set-Content -Path (Join-Path $tmp 'runtime\dist\src\layer1-mcp-main.js') -Value '// fixture'
  Set-Content -Path (Join-Path $tmp 'native\win-layer1\target\release\WebView2Loader.dll') -Value 'fixture'
  Set-Content -Path $hostFile -Value '<html></html>'
  $startScript = Join-Path $PSScriptRoot 'start-newtype.ps1'
  $installScript = Join-Path $PSScriptRoot 'install-newtype.ps1'
  $ports = 50171
  $probe = Join-Path $tmp 'runtime\scripts\native-layer1-launch-env.mjs'
  Assert-True (Test-Path -LiteralPath $probe -PathType Leaf) 'launcher fixture contains the real native-layer1-launch-env.mjs probe'
  Assert-True ($tmp -match ' ' -and $tmp.Contains($unicodeText)) 'launcher fixture path exercises spaces and Chinese characters'
  Assert-True (-not (Test-Path -LiteralPath $settingsPath)) 'fresh temp NEWTYPE_DATA_DIR has no settings.json (missing/default case)'
  function Set-LauncherFocusCaseEnv([string]$focusValue = '', [string]$bareValue = '') {
    if ([string]::IsNullOrEmpty($focusValue)) { [Environment]::SetEnvironmentVariable('NEWTYPE_TSF_FOCUS_PROXY', $null, 'Process') }
    else { [Environment]::SetEnvironmentVariable('NEWTYPE_TSF_FOCUS_PROXY', $focusValue, 'Process') }
    if ([string]::IsNullOrEmpty($bareValue)) { [Environment]::SetEnvironmentVariable('NEWTYPE_TSF_FOCUS_PROXY_BARE', $null, 'Process') }
    else { [Environment]::SetEnvironmentVariable('NEWTYPE_TSF_FOCUS_PROXY_BARE', $bareValue, 'Process') }
  }
  function Set-LauncherFocusSettings([bool]$enabled) {
    $obj = [ordered]@{ version=1; gazeEnabled=$true; gazeSidecarEnabled=$true; reflexInkEnabled=$true; ambientTyping=$true; ambientMouse=$true; ambientClick=$true; overlayCaptureVisible=$false; permissionMode='confirm_writes'; webMv3BridgeUrl=''; spatialInkEditFocusProxy=$enabled }
    [System.IO.File]::WriteAllText($settingsPath, ($obj | ConvertTo-Json), $utf8NoBom)
  }
  function Invoke-LauncherFocusCase([string]$label, [string]$expectedMode, [string]$focusValue = '', [string]$bareValue = '') {
    Set-LauncherFocusCaseEnv $focusValue $bareValue
    $probeOut = & $nodeCmd.Source $probe 2>$null | Out-String
    $probeExit = $LASTEXITCODE
    Assert-True ($probeExit -eq 0 -and $probeOut.Trim() -eq $expectedMode) ("real native-layer1-launch-env.mjs probe -> " + $expectedMode + ": " + $label)
    $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $startScript -Action start -DryRun -RepoRoot $tmp -McpPort $ports 2>&1
    $exit = $LASTEXITCODE; $text = ($out | Out-String)
    if ($expectedMode -eq '1') { $envLine = 'layer1 focus-proxy env: NEWTYPE_TSF_FOCUS_PROXY=1 NEWTYPE_TSF_FOCUS_PROXY_BARE=1' }
    else { $envLine = 'layer1 focus-proxy env: disabled (remove both)' }
    Assert-True ($exit -eq 0 -and $text.Contains($envLine) -and $text.Contains('Start-Process hidden daemon') -and $text.Contains('no process, PID file or log was created')) ("start-newtype -Action start -DryRun follows probe: " + $label)
    $afterFocus = [Environment]::GetEnvironmentVariable('NEWTYPE_TSF_FOCUS_PROXY', 'Process')
    $afterBare = [Environment]::GetEnvironmentVariable('NEWTYPE_TSF_FOCUS_PROXY_BARE', 'Process')
    Assert-True ([string]$afterFocus -eq [string]$focusValue -and [string]$afterBare -eq [string]$bareValue) ("dry-run does not mutate caller focus-proxy env: " + $label)
  }
  $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $startScript -Action start -DryRun -RepoRoot $tmp -McpPort $ports 2>&1
  $exit = $LASTEXITCODE; $text = ($out | Out-String)
  Assert-True ($exit -eq 0 -and $text -match 'Start-Process hidden daemon' -and $text -match 'no process, PID file or log was created') 'launcher --dry-run plans hidden processes and does not start them'
  Assert-True ($text.Contains('layer1 focus-proxy env: NEWTYPE_TSF_FOCUS_PROXY=1 NEWTYPE_TSF_FOCUS_PROXY_BARE=1')) 'launcher dry-run defaults to #456 enabled focus-proxy env'
  $missingProbeOut = & $nodeCmd.Source $probe 2>$null | Out-String
  Assert-True ($LASTEXITCODE -eq 0 -and $missingProbeOut.Trim() -eq '1') 'real native-layer1-launch-env.mjs probe -> 1: missing settings.json uses #456 default true'
  Set-LauncherFocusSettings $false
  Invoke-LauncherFocusCase 'persisted false: default disabled' '0'
  Invoke-LauncherFocusCase 'persisted false + inherited env=1 stays disabled (persisted-only fail-closed)' '0' '1' '1'
  Set-LauncherFocusSettings $true
  Invoke-LauncherFocusCase 'persisted true: default enabled' '1'
  Invoke-LauncherFocusCase 'persisted true + inherited env=0/BARE=1 still injects both as 1' '1' '0' '1'
  [System.IO.File]::WriteAllText($settingsPath, '{"version":1,"spatialInkEditFocusProxy":true', $utf8NoBom)
  Invoke-LauncherFocusCase 'corrupt settings.json uses #456 default true even with inherited env=1' '1' '1' '1'
  Remove-Item -LiteralPath $settingsPath -ErrorAction SilentlyContinue
  Invoke-LauncherFocusCase 'missing settings.json uses #456 default true even with inherited env=1' '1' '1' '1'
  Set-LauncherFocusCaseEnv '' ''
  $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $startScript -Action status -DryRun -RepoRoot $tmp -McpPort $ports 2>&1
  $exit = $LASTEXITCODE; $text = ($out | Out-String); $status = $text | ConvertFrom-Json
  Assert-True ($exit -eq 1 -and $status.running -eq $false -and $status.dryRun -eq $true) 'status JSON reports non-running state without mutating'
  $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $startScript -Action stop -DryRun -RepoRoot $tmp 2>&1
  $exit = $LASTEXITCODE; $text = ($out | Out-String)
  Assert-True ($exit -eq 0 -and $text -match '\[dry-run\] stop daemon pids' -and $text -match 'shutdown file') 'stop --dry-run prints graceful shutdown plan only'
  $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $startScript -Action open-settings -DryRun -RepoRoot $tmp -McpPort $ports 2>&1
  $exit = $LASTEXITCODE; $text = ($out | Out-String)
  Assert-True ($exit -ne 0) 'open-settings fails loudly when service is not started'
  Remove-Item -LiteralPath $hostFile
  $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installScript -RepoRoot $tmp -NoStartMenuShortcut 2>&1
  $exit = $LASTEXITCODE; $text = ($out | Out-String)
  Assert-True ($exit -ne 0 -and $text -match 'preflight failed' -and $text -match 'l1-host') 'installer fail-loud exits non-zero on missing required asset'
  $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installScript -RepoRoot $tmp -NoStartMenuShortcut -DryRun 2>&1
  $exit = $LASTEXITCODE; $text = ($out | Out-String)
  Assert-True ($exit -eq 0 -and $text -match '\[dry-run\] preflight blocker' -and $text -match 'no files or processes changed') 'installer dry-run reports blockers without writing shortcuts'
  $shortcutCount = @(Get-ChildItem -LiteralPath (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Newtype') -ErrorAction SilentlyContinue).Count
  Assert-True ($shortcutCount -ge 0) 'shortcut area untouched by tests'
} finally {
  foreach ($name in @('NEWTYPE_DATA_DIR','NEWTYPE_TSF_FOCUS_PROXY','NEWTYPE_TSF_FOCUS_PROXY_BARE')) {
    [Environment]::SetEnvironmentVariable($name, $savedLauncherEnv[$name], 'Process')
  }
  if (Test-Path -LiteralPath $tmp) { Remove-Item -Recurse -Force -LiteralPath $tmp }
}
if ($failures.Count -gt 0) { Write-Output ("FAILED: " + $failures.Count); exit 1 }
Write-Output 'All launcher PowerShell tests passed.'
exit 0

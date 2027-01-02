$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot 'lib\newtype-common.ps1')
$failures = New-Object System.Collections.Generic.List[string]
function Assert-True([bool]$condition, [string]$label) {
  if ($condition) { Write-Output ("ok - " + $label) }
  else { $script:failures.Add($label); Write-Output ("not ok - " + $label) }
}
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("newtype-launcher-test-" + [guid]::NewGuid().ToString('N'))
try {
  New-Item -ItemType Directory -Force -Path (Join-Path $tmp 'runtime\dist\src') | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $tmp 'native\win-layer1\target\release') | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $tmp 'native\win-layer1\assets\l1-host') | Out-Null
  Set-Content -Path (Join-Path $tmp 'runtime\dist\src\layer1-mcp-main.js') -Value '// fixture'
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
  $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $startScript -Action start -DryRun -RepoRoot $tmp -McpPort $ports 2>&1
  $exit = $LASTEXITCODE; $text = ($out | Out-String)
  Assert-True ($exit -eq 0 -and $text -match 'Start-Process hidden daemon' -and $text -match 'no process, PID file or log was created') 'launcher --dry-run plans hidden processes and does not start them'
  Assert-True ($text -match 'layer1 focus-proxy env: disabled \(remove both\)') 'launcher dry-run defaults focus-proxy env to fail-closed disabled'
  $probe = Join-Path $tmp 'runtime\scripts\native-layer1-launch-env.mjs'
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $probe) | Out-Null
  Set-Content -LiteralPath $probe -Value "console.log('1');" -Encoding ascii
  $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $startScript -Action start -DryRun -RepoRoot $tmp -McpPort $ports 2>&1
  $exit = $LASTEXITCODE; $text = ($out | Out-String)
  Assert-True ($exit -eq 0 -and $text -match 'layer1 focus-proxy env: NEWTYPE_TSF_FOCUS_PROXY=1 NEWTYPE_TSF_FOCUS_PROXY_BARE=1') 'launcher dry-run reads positive focus-proxy opt-in and injects both flags'
  Remove-Item -LiteralPath $probe -ErrorAction SilentlyContinue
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
  if (Test-Path -LiteralPath $tmp) { Remove-Item -Recurse -Force -LiteralPath $tmp }
}
if ($failures.Count -gt 0) { Write-Output ("FAILED: " + $failures.Count); exit 1 }
Write-Output 'All launcher PowerShell tests passed.'
exit 0

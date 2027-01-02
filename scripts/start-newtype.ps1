[CmdletBinding(SupportsShouldProcess=$true)]
param(
  [ValidateSet('start','stop','status','open-settings')][string]$Action = 'start',
  [switch]$DryRun,
  [int]$McpPort = 39271,
  [int]$HealthTimeoutSec = 30,
  [int]$ShutdownTimeoutSec = 15,
  [string]$RepoRoot = ''
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib\newtype-common.ps1')
if (-not $RepoRoot) { $RepoRoot = $script:NewtypeRepoRoot }
$paths = Get-NewtypePaths -RepoRoot $RepoRoot
$isDryRun = [bool]($DryRun -or $WhatIfPreference)
$settingsUrl = "http://127.0.0.1:$McpPort/settings"

function Get-StatusObject {
  $state = Get-NewtypeProcessState -RepoRoot $RepoRoot
  $pipeOk = Test-NewtypeNamedPipe
  $settingsOk = Test-NewtypeSettingsHealth -SettingsPort $McpPort
  $running = (@($state.DaemonPids).Count -gt 0) -and (@($state.RuntimePids).Count -gt 0) -and $pipeOk -and $settingsOk
  [pscustomobject]@{
    action = 'status'; repoRoot = $RepoRoot; running = $running;
    daemonPids = @($state.DaemonPids); runtimePids = @($state.RuntimePids);
    pipeAvailable = $pipeOk; settingsHealthy = $settingsOk; settingsUrl = $settingsUrl;
    dryRun = $isDryRun
  }
}
function Wait-ProcessExit {
  param([int[]]$Pids, [int]$TimeoutSec)
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    $alive = @($Pids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
    if ($alive.Count -eq 0) { return $true }
    Start-Sleep -Milliseconds 200
  }
  $alive = @($Pids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
  return ($alive.Count -eq 0)
}
function Wait-Condition {
  param([scriptblock]$Condition, [int]$TimeoutSec)
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) { if (& $Condition) { return $true }; Start-Sleep -Milliseconds 200 }
  return [bool](& $Condition)
}
function Send-Layer1Shutdown {
  param([int]$TimeoutMs = 800)
  $client = $null; $writer = $null
  try {
    $client = New-Object System.IO.Pipes.NamedPipeClientStream('.', 'inframe-layer1-v2', [System.IO.Pipes.PipeDirection]::InOut, [System.IO.Pipes.PipeOptions]::None)
    $client.Connect($TimeoutMs)
    $writer = New-Object System.IO.StreamWriter($client, [System.Text.UTF8Encoding]::new($false))
    $writer.AutoFlush = $true
    $req = @{ jsonrpc = '2.0'; id = 1; method = 'layer1.shutdown'; params = @{} } | ConvertTo-Json -Compress -Depth 5
    $writer.WriteLine($req); $writer.Flush()
    return $true
  } catch { return $false } finally { if ($writer) { $writer.Dispose() }; if ($client) { $client.Dispose() } }
}
function Show-LogTail([string]$path) {
  if (Test-Path -LiteralPath $path) { Get-Content -LiteralPath $path -Tail 6 -ErrorAction SilentlyContinue | ForEach-Object { Write-Error ("  " + $_) } }
}

if ($Action -eq 'status') {
  $status = Get-StatusObject
  Write-Output ($status | ConvertTo-Json -Depth 6)
  if ($status.running) { exit 0 } else { exit 1 }
}

if ($Action -eq 'open-settings') {
  $status = Get-StatusObject
  if (-not $status.settingsHealthy) { Write-Error "Newtype settings server is not healthy. Run start-newtype.cmd first (or start-newtype.cmd --status)."; exit 1 }
  if ($isDryRun) { Write-Output ("[dry-run] open $settingsUrl"); exit 0 }
  Start-Process $settingsUrl
  Write-Output "Opened $settingsUrl"; exit 0
}

if ($Action -eq 'stop') {
  $state = Get-NewtypeProcessState -RepoRoot $RepoRoot
  $pipeWasUp = Test-NewtypeNamedPipe
  if ($isDryRun) {
    Write-Output ("[dry-run] stop daemon pids: " + (@($state.DaemonPids) -join ', '))
    Write-Output ("[dry-run] stop runtime pids: " + (@($state.RuntimePids) -join ', '))
    Write-Output ("[dry-run] graceful layer1.shutdown RPC=$pipeWasUp; runtime shutdown file=$($paths.ShutdownFile); timeout=${ShutdownTimeoutSec}s")
    exit 0
  }
  $rpcSent = $false
  if ($pipeWasUp) { $rpcSent = Send-Layer1Shutdown }
  if (@($state.DaemonPids).Count -gt 0) {
    if (-not (Wait-ProcessExit -Pids $state.DaemonPids -TimeoutSec $ShutdownTimeoutSec)) {
      $state.DaemonPids | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }; Write-Error "Daemon did not exit gracefully within ${ShutdownTimeoutSec}s; force-stopped."
    }
  } elseif ($pipeWasUp) {
    $null = Wait-Condition -Condition { -not (Test-NewtypeNamedPipe) } -TimeoutSec ([Math]::Min($ShutdownTimeoutSec, 5))
  }
  if (@($state.RuntimePids).Count -gt 0) {
    New-Item -ItemType Directory -Force -Path $paths.RunDir | Out-Null
    Set-Content -LiteralPath $paths.ShutdownFile -Value (Get-Date).ToUniversalTime().ToString('o') -Encoding ascii
    if (-not (Wait-ProcessExit -Pids $state.RuntimePids -TimeoutSec $ShutdownTimeoutSec)) {
      $state.RuntimePids | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }; Write-Error "Runtime did not exit gracefully within ${ShutdownTimeoutSec}s; force-stopped."
    }
    Remove-Item -Force -LiteralPath $paths.ShutdownFile -ErrorAction SilentlyContinue
  }
  Remove-Item -Force -LiteralPath $paths.DaemonPidFile -ErrorAction SilentlyContinue
  Remove-Item -Force -LiteralPath $paths.RuntimePidFile -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 250
  $after = Get-NewtypeProcessState -RepoRoot $RepoRoot
  $pipeAfter = Test-NewtypeNamedPipe
  $left = @($after.DaemonPids) + @($after.RuntimePids)
  if ($left.Count -gt 0 -or $pipeAfter) {
    Write-Error ("Newtype stop left residuals: daemonPids=" + (@($after.DaemonPids) -join ',') + " runtimePids=" + (@($after.RuntimePids) -join ',') + " pipe=" + $pipeAfter)
    exit 1
  }
  Write-Output ('Newtype stopped cleanly; no daemon/runtime process or pipe remains.')
  exit 0
}

# start
$pre = Get-NewtypePreflight -RepoRoot $RepoRoot
if (-not $pre.Ok) {
  Write-Error ('Newtype preflight failed.' + [Environment]::NewLine + (($pre.Messages | ForEach-Object { ' - ' + $_ }) -join [Environment]::NewLine))
  exit 1
}
try { $nodeCmd = Get-Command node -ErrorAction Stop } catch { $nodeCmd = $null }
$layer1FocusProxyEnabled = $false
$layer1FocusProxyProbe = Join-Path $RepoRoot 'runtime\scripts\native-layer1-launch-env.mjs'
if ($nodeCmd -and (Test-Path -LiteralPath $layer1FocusProxyProbe -PathType Leaf)) {
  try {
    $probeOut = & $nodeCmd.Source $layer1FocusProxyProbe 2>$null
    $layer1FocusProxyEnabled = ($LASTEXITCODE -eq 0 -and (($probeOut | Out-String).Trim() -eq '1'))
  } catch { $layer1FocusProxyEnabled = $false }
}
$existing = Get-NewtypeProcessState -RepoRoot $RepoRoot
$pipeNow = Test-NewtypeNamedPipe
$settingsNow = Test-NewtypeSettingsHealth -SettingsPort $McpPort
$ownedDaemon = (@($existing.DaemonPids).Count -gt 0)
$ownedRuntime = (@($existing.RuntimePids).Count -gt 0)
if ($ownedDaemon -and $ownedRuntime -and $pipeNow -and $settingsNow) {
  Write-Output 'Newtype is already running (owned daemon/runtime, pipe and /settings are healthy).'
  Write-Output ("Settings: " + $settingsUrl)
  exit 0
}
if ($ownedDaemon -or $ownedRuntime) {
  Write-Error 'Partial-owned Newtype instance detected. Run start-newtype.cmd --stop, then start again.'
  exit 1
}
if (-not $isDryRun) {
  if ($pipeNow) { Write-Error 'The layer1 named pipe is already in use by another daemon (not this repo). Run start-newtype.cmd --stop only after identifying it, or stop that daemon first.'; exit 1 }
  if ($settingsNow) { Write-Error "MCP port $McpPort already answers /settings from another process. Stop it or start with another -McpPort."; exit 1 }
}
if ($isDryRun) {
  if ($pipeNow -or $settingsNow) { Write-Output '[dry-run] warning: a foreign daemon/settings listener currently uses the default port; a real start would fail unless the port is free.' }
  Write-Output ("[dry-run] Start-Process hidden daemon: $($paths.DaemonExe) cwd=$RepoRoot")
  Write-Output ("[dry-run] Start-Process hidden runtime: node `"$($paths.RuntimeEntry)`" --port $McpPort")
  Write-Output ("[dry-run] environment for runtime: INFRAME_SHUTDOWN_FILE=$($paths.ShutdownFile)")
  if ($layer1FocusProxyEnabled) { Write-Output '[dry-run] layer1 focus-proxy env: NEWTYPE_TSF_FOCUS_PROXY=1 NEWTYPE_TSF_FOCUS_PROXY_BARE=1' } else { Write-Output '[dry-run] layer1 focus-proxy env: disabled (remove both)' }
  Write-Output ("[dry-run] Health wait <=${HealthTimeoutSec}s: named pipe inframe-layer1-v2 and GET $settingsUrl = 200")
  Write-Output ('[dry-run] no process, PID file or log was created.')
  exit 0
}
New-Item -ItemType Directory -Force -Path $paths.RunDir | Out-Null
Remove-Item -Force -LiteralPath $paths.ShutdownFile -ErrorAction SilentlyContinue
$daemon = $null; $runtime = $null
try {
  $focusProxyEnvNames = @('NEWTYPE_TSF_FOCUS_PROXY', 'NEWTYPE_TSF_FOCUS_PROXY_BARE')
  $previousFocusProxyEnv = @{}
  foreach ($name in $focusProxyEnvNames) { $previousFocusProxyEnv[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
  try {
    foreach ($name in $focusProxyEnvNames) { [Environment]::SetEnvironmentVariable($name, $null, 'Process') }
    if ($layer1FocusProxyEnabled) {
      foreach ($name in $focusProxyEnvNames) { [Environment]::SetEnvironmentVariable($name, '1', 'Process') }
    }
    $daemon = Start-Process -FilePath $paths.DaemonExe -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $paths.DaemonOutLog -RedirectStandardError $paths.DaemonErrLog -PassThru
  } finally {
    foreach ($name in $focusProxyEnvNames) { [Environment]::SetEnvironmentVariable($name, $previousFocusProxyEnv[$name], 'Process') }
  }
  Set-Content -LiteralPath $paths.DaemonPidFile -Value ([string]$daemon.Id) -Encoding ascii
  if (-not (Wait-Condition -Condition { Test-NewtypeNamedPipe } -TimeoutSec $HealthTimeoutSec)) {
    Write-Error "Newtype daemon did not expose the named pipe within ${HealthTimeoutSec}s."; Show-LogTail $paths.DaemonErrLog; throw 'daemon health failed'
  }
  $oldShutdown = $env:INFRAME_SHUTDOWN_FILE
  $env:INFRAME_SHUTDOWN_FILE = $paths.ShutdownFile
  try {
    $runtimeArgs = @('"' + $paths.RuntimeEntry + '"', '--port', [string]$McpPort)
    $runtime = Start-Process -FilePath $nodeCmd.Source -ArgumentList $runtimeArgs -WorkingDirectory $paths.RuntimeDir -WindowStyle Hidden -RedirectStandardOutput $paths.RuntimeOutLog -RedirectStandardError $paths.RuntimeErrLog -PassThru
  } finally { $env:INFRAME_SHUTDOWN_FILE = $oldShutdown }
  Set-Content -LiteralPath $paths.RuntimePidFile -Value ([string]$runtime.Id) -Encoding ascii
  if (-not (Wait-Condition -Condition { Test-NewtypeSettingsHealth -SettingsPort $McpPort } -TimeoutSec $HealthTimeoutSec)) {
    Write-Error "Newtype settings server did not answer 200 within ${HealthTimeoutSec}s."; Show-LogTail $paths.RuntimeErrLog; throw 'runtime health failed'
  }
  if (-not (Test-NewtypeNamedPipe)) { Write-Error 'Named pipe disappeared after runtime start.'; throw 'pipe health failed' }
} catch {
  if ($runtime) { Stop-Process -Id $runtime.Id -Force -ErrorAction SilentlyContinue }
  if ($daemon) {
    if (Test-NewtypeNamedPipe) { $null = Send-Layer1Shutdown }
    Start-Sleep -Milliseconds 500
    if (Get-Process -Id $daemon.Id -ErrorAction SilentlyContinue) { Stop-Process -Id $daemon.Id -Force -ErrorAction SilentlyContinue }
  }
  Remove-Item -Force -LiteralPath $paths.DaemonPidFile -ErrorAction SilentlyContinue
  Remove-Item -Force -LiteralPath $paths.RuntimePidFile -ErrorAction SilentlyContinue
  Write-Error ("Newtype start failed: " + $_.Exception.Message)
  exit 1
}
Write-Output ("Newtype started: daemon pid=$($daemon.Id), runtime pid=$($runtime.Id).")
Write-Output ("Settings: " + $settingsUrl)
Write-Output 'Use start-newtype.cmd --status, --stop, or --open-settings.'
exit 0

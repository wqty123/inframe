# Shared PowerShell 5.1+ helpers for the Newtype/Inframe one-click installer and launcher.
# Keep this file side-effect free: scripts and offline tests dot-source it.
$script:NewtypeScriptsDir = Split-Path -Parent $PSScriptRoot
$script:NewtypeRepoRoot = Split-Path -Parent $script:NewtypeScriptsDir
$script:NewtypeMessages = @{
  NodeMissing = "未找到 Node.js 22+ / Node.js 22+ was not found. Install from https://nodejs.org/ and re-run."
  RuntimeMissing = "缺少 runtime/dist 构建产物 / Node runtime build missing. Run install-newtype.ps1 (it can build it with npm ci && npm run build)."
  DaemonMissing = "缺少 win-layer1.exe / native daemon binary missing. Build release first: cargo build --release --manifest-path native/win-layer1/Cargo.toml (not done by this installer)."
  HostMissing = "缺少 L1 host 资产 assets/l1-host/index.html / L1 host asset missing. Rebuild or reinstall the repository."
  LoaderMissing = "缺少 WebView2Loader.dll / WebView2 loader DLL missing beside win-layer1.exe. Rebuild the native project or restore the release folder."
  WebViewMissing = "缺少系统 WebView2 Runtime / Microsoft Edge WebView2 Runtime is not installed. Install it from https://developer.microsoft.com/microsoft-edge/webview2/ and re-run."
}

function Get-NewtypePaths {
  param([string]$RepoRoot = $script:NewtypeRepoRoot, [string]$DataRoot = (Join-Path $env:LOCALAPPDATA 'Newtype'))
  $repo = [System.IO.Path]::GetFullPath($RepoRoot)
  $release = Join-Path $repo 'native\win-layer1\target\release\win-layer1.exe'
  $debug = Join-Path $repo 'native\win-layer1\target\debug\win-layer1.exe'
  $daemon = $release
  if (-not (Test-Path -LiteralPath $release) -and (Test-Path -LiteralPath $debug)) { $daemon = $debug }
  $daemonDir = Split-Path -Parent $daemon
  [pscustomobject]@{
    RepoRoot = $repo
    ScriptsDir = (Join-Path $repo 'scripts')
    RuntimeDir = (Join-Path $repo 'runtime')
    RuntimeEntry = (Join-Path $repo 'runtime\dist\src\layer1-mcp-main.js')
    RuntimeAsset = (Join-Path $repo 'runtime\dist\src\layer1-mcp.js')
    DaemonExe = $daemon
    DaemonRelease = $release
    DaemonDebug = $debug
    HostIndex = (Join-Path $repo 'native\win-layer1\assets\l1-host\index.html')
    WebView2Loader = (Join-Path $daemonDir 'WebView2Loader.dll')
    WebView2ReleaseLoader = (Join-Path $repo 'native\win-layer1\target\release\WebView2Loader.dll')
    DataRoot = $DataRoot
    RunDir = (Join-Path $DataRoot 'run')
    DaemonPidFile = (Join-Path $DataRoot 'run\layer1.pid')
    RuntimePidFile = (Join-Path $DataRoot 'run\runtime.pid')
    ShutdownFile = (Join-Path $DataRoot 'run\shutdown.request')
    DaemonOutLog = (Join-Path $DataRoot 'run\layer1.out.log')
    DaemonErrLog = (Join-Path $DataRoot 'run\layer1.err.log')
    RuntimeOutLog = (Join-Path $DataRoot 'run\runtime.out.log')
    RuntimeErrLog = (Join-Path $DataRoot 'run\runtime.err.log')
  }
}

function Get-NewtypeNodeVersion {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $cmd) { return $null }
  try { return (& $cmd.Source -p 'process.versions.node' 2>$null).Trim() } catch { return $null }
}
function Test-NodeVersionAtLeast22 {
  param([string]$VersionText)
  if ([string]::IsNullOrWhiteSpace($VersionText)) { return $false }
  if ($VersionText -match '^v?(\d+)\.') { return ([int]$Matches[1] -ge 22) }
  return $false
}

function Get-WebView2RuntimeInfo {
  $keySuffix = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
  $keys = @(
    "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\$keySuffix",
    "HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\$keySuffix",
    "HKCU:\Software\Microsoft\EdgeUpdate\Clients\$keySuffix"
  )
  foreach ($key in $keys) {
    try {
      $props = Get-ItemProperty -Path $key -ErrorAction Stop
      if ($props.pv -and $props.pv -ne '0.0.0.0') { return [pscustomobject]@{ Available = $true; Version = [string]$props.pv; Source = $key } }
    } catch { }
  }
  return [pscustomobject]@{ Available = $false; Version = $null; Source = $null }
}

function Get-NewtypePreflight {
  param(
    [Parameter(Mandatory=$true)][string]$RepoRoot,
    [string]$NodeVersion = $null,
    [Nullable[bool]]$WebView2RuntimeAvailable = $null,
    [string]$DataRoot = (Join-Path $env:LOCALAPPDATA 'Newtype')
  )
  $paths = Get-NewtypePaths -RepoRoot $RepoRoot -DataRoot $DataRoot
  if ([string]::IsNullOrWhiteSpace($NodeVersion)) { $NodeVersion = Get-NewtypeNodeVersion }
  if ($null -eq $WebView2RuntimeAvailable) { $WebView2RuntimeAvailable = (Get-WebView2RuntimeInfo).Available }
  $checks = [ordered]@{}
  $messages = New-Object System.Collections.Generic.List[string]
  $checks.Node22Plus = (Test-NodeVersionAtLeast22 -VersionText $NodeVersion)
  if (-not $checks.Node22Plus) { $messages.Add($script:NewtypeMessages.NodeMissing + " (detected: $NodeVersion)") }
  $checks.RuntimeBuild = (Test-Path -LiteralPath $paths.RuntimeEntry -PathType Leaf)
  if (-not $checks.RuntimeBuild) { $messages.Add($script:NewtypeMessages.RuntimeMissing) }
  $checks.DaemonExe = (Test-Path -LiteralPath $paths.DaemonExe -PathType Leaf)
  if (-not $checks.DaemonExe) { $messages.Add($script:NewtypeMessages.DaemonMissing) }
  $checks.HostIndex = (Test-Path -LiteralPath $paths.HostIndex -PathType Leaf)
  if (-not $checks.HostIndex) { $messages.Add($script:NewtypeMessages.HostMissing) }
  $checks.WebView2Loader = (Test-Path -LiteralPath $paths.WebView2Loader -PathType Leaf)
  if (-not $checks.WebView2Loader) { $messages.Add($script:NewtypeMessages.LoaderMissing + " (expected: $($paths.WebView2Loader))") }
  $checks.WebView2Runtime = [bool]$WebView2RuntimeAvailable
  if (-not $checks.WebView2Runtime) { $messages.Add($script:NewtypeMessages.WebViewMissing) }
  $ok = $true; foreach ($value in $checks.Values) { if (-not $value) { $ok = $false } }
  [pscustomobject]@{
    Ok = $ok
    RepoRoot = $RepoRoot
    NodeVersion = $NodeVersion
    Checks = $checks
    Messages = @($messages | ForEach-Object { $_ })
    Paths = $paths
  }
}

function Get-NewtypeProcessState {
  param([string]$RepoRoot = $script:NewtypeRepoRoot)
  $paths = Get-NewtypePaths -RepoRoot $RepoRoot
  $daemonPath = [System.IO.Path]::GetFullPath($paths.DaemonExe)
  $runtimeEntry = [System.IO.Path]::GetFullPath($paths.RuntimeEntry)
  $daemons = @(); $runtimes = @()
  try { $procs = Get-CimInstance Win32_Process -ErrorAction Stop } catch { $procs = @() }
  foreach ($p in @($procs)) {
    if ($p.Name -ieq 'win-layer1.exe' -and $p.ExecutablePath -and ([System.IO.Path]::GetFullPath($p.ExecutablePath) -ieq $daemonPath)) { $daemons += [int]$p.ProcessId }
    if ($p.Name -ieq 'node.exe' -and $p.CommandLine -and $p.CommandLine.IndexOf($runtimeEntry, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { $runtimes += [int]$p.ProcessId }
  }
  [pscustomobject]@{ DaemonPids = @($daemons); RuntimePids = @($runtimes) }
}

function Set-NewtypeLayer1FocusProxyLaunchEnv {
  param([bool]$Enabled)
  $names = @('NEWTYPE_TSF_FOCUS_PROXY', 'NEWTYPE_TSF_FOCUS_PROXY_BARE')
  $saved = @{}
  foreach ($name in $names) {
    $saved[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
    [Environment]::SetEnvironmentVariable($name, $null, 'Process')
  }
  if ($Enabled) {
    foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, '1', 'Process') }
  }
  return $saved
}
function Restore-NewtypeLayer1FocusProxyLaunchEnv {
  param([hashtable]$Saved)
  foreach ($name in @('NEWTYPE_TSF_FOCUS_PROXY', 'NEWTYPE_TSF_FOCUS_PROXY_BARE')) {
    [Environment]::SetEnvironmentVariable($name, $Saved[$name], 'Process')
  }
}

function Test-NewtypeNamedPipe {
  param([string]$PipeName = 'newtype-layer1-v2', [int]$TimeoutMs = 250)
  $client = $null
  try {
    $client = New-Object System.IO.Pipes.NamedPipeClientStream('.', $PipeName, [System.IO.Pipes.PipeDirection]::InOut, [System.IO.Pipes.PipeOptions]::None)
    $client.Connect($TimeoutMs)
    return $true
  } catch { return $false } finally { if ($client) { $client.Dispose() } }
}

function Test-NewtypeSettingsHealth {
  param([int]$SettingsPort = 39271, [int]$TimeoutMs = 2000)
  try {
    $req = [System.Net.HttpWebRequest]::Create("http://127.0.0.1:$SettingsPort/settings")
    $req.Method = 'GET'; $req.Timeout = $TimeoutMs; $req.ReadWriteTimeout = $TimeoutMs; $req.Proxy = $null
    $resp = $req.GetResponse()
    try { $code = [int]$resp.StatusCode } finally { $resp.Close() }
    return ($code -eq 200)
  } catch { return $false }
}

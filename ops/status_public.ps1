$ErrorActionPreference = "SilentlyContinue"

$ProjectDir = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$PidFile = Join-Path (Join-Path $ProjectDir "ops") "runtime-pids.json"
$UrlFile = Join-Path (Join-Path $ProjectDir "ops") "public-url.txt"

function Test-Alive([int]$pid) {
  if (-not $pid) { return $false }
  try { $null = Get-Process -Id $pid -ErrorAction Stop; return $true } catch { return $false }
}

if (-not (Test-Path $PidFile)) {
  Write-Output "not-running"
  exit 0
}

$state = Get-Content -Raw -Encoding UTF8 $PidFile | ConvertFrom-Json
$nodeOk = Test-Alive $state.node_pid
$tunnelOk = Test-Alive $state.cloudflared_pid
$url = ""
if (Test-Path $UrlFile) { $url = Get-Content -Raw -Encoding UTF8 $UrlFile }

[PSCustomObject]@{
  node_pid = $state.node_pid
  cloudflared_pid = $state.cloudflared_pid
  node_running = $nodeOk
  cloudflared_running = $tunnelOk
  local_url = "http://localhost:3100"
  public_url = $url.Trim()
} | ConvertTo-Json -Depth 5

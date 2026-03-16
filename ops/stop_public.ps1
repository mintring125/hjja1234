$ErrorActionPreference = "SilentlyContinue"

$ProjectDir = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$PidFile = Join-Path (Join-Path $ProjectDir "ops") "runtime-pids.json"

function Stop-IfAlive([int]$pid) {
  if (-not $pid) { return }
  try { Stop-Process -Id $pid -Force -ErrorAction Stop } catch {}
}

if (Test-Path $PidFile) {
  try {
    $state = Get-Content -Raw -Encoding UTF8 $PidFile | ConvertFrom-Json
    Stop-IfAlive $state.cloudflared_pid
    Stop-IfAlive $state.node_pid
  } catch {}
  Remove-Item $PidFile -Force
}

Write-Output "stopped"

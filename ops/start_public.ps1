$ErrorActionPreference = "Stop"

$ProjectDir = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$StateDir = Join-Path $ProjectDir "ops"
$PidFile = Join-Path $StateDir "runtime-pids.json"
$OutLog = Join-Path $StateDir "cloudflared.out.log"
$ErrLog = Join-Path $StateDir "cloudflared.err.log"
$UrlFile = Join-Path $StateDir "public-url.txt"
$TunnelConfigPath = Join-Path $StateDir "cloudflared-config.yml"
$TunnelId = $env:CLOUDFLARE_TUNNEL_ID
$TunnelName = $env:CLOUDFLARE_TUNNEL_NAME
$TunnelHostname = $env:CLOUDFLARE_TUNNEL_HOSTNAME
$TunnelCredentialsFile = $env:CLOUDFLARE_TUNNEL_CREDENTIALS_FILE

function Get-CloudflaredPath {
  $candidates = @(
    "C:\Users\$env:USERNAME\AppData\Local\Microsoft\WinGet\Packages\Cloudflare.cloudflared_Microsoft.Winget.Source_8wekyb3d8bbwe\cloudflared.exe",
    "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\Cloudflare.cloudflared_Microsoft.Winget.Source_8wekyb3d8bbwe\cloudflared.exe"
  )
  foreach ($c in $candidates) {
    if (Test-Path $c) { return $c }
  }
  $found = Get-ChildItem -Path "$env:LOCALAPPDATA\Microsoft\WinGet\Packages" -Recurse -Filter "cloudflared.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found) { return $found.FullName }
  throw "cloudflared.exe를 찾을 수 없습니다."
}

function Test-Alive([int]$pid) {
  if (-not $pid) { return $false }
  try {
    $null = Get-Process -Id $pid -ErrorAction Stop
    return $true
  } catch {
    return $false
  }
}

function Use-NamedTunnel {
  return -not [string]::IsNullOrWhiteSpace($TunnelId) `
    -and -not [string]::IsNullOrWhiteSpace($TunnelHostname) `
    -and -not [string]::IsNullOrWhiteSpace($TunnelCredentialsFile)
}

function Write-TunnelConfig {
  $config = @"
tunnel: $TunnelId
credentials-file: $TunnelCredentialsFile

ingress:
  - hostname: $TunnelHostname
    service: http://localhost:3100
  - service: http_status:404
"@
  Set-Content -Path $TunnelConfigPath -Value $config -Encoding UTF8
}

if (Test-Path $PidFile) {
  try {
    $state = Get-Content -Raw -Encoding UTF8 $PidFile | ConvertFrom-Json
    if ((Test-Alive $state.node_pid) -and (Test-Alive $state.cloudflared_pid)) {
      Write-Output "already-running"
      exit 0
    }
  } catch {}
}

if (Test-Path $OutLog) { Remove-Item $OutLog -Force }
if (Test-Path $ErrLog) { Remove-Item $ErrLog -Force }

$env:PORT = "3100"
$env:ADMIN_PASSWORD = "202611"
$node = Start-Process -FilePath "node" -ArgumentList @("server.js") -WorkingDirectory $ProjectDir -WindowStyle Hidden -PassThru
Start-Sleep -Seconds 2

$cloudflaredPath = Get-CloudflaredPath

if (Use-NamedTunnel) {
  if (-not (Test-Path $TunnelCredentialsFile)) {
    throw "Named Tunnel credentials file not found: $TunnelCredentialsFile"
  }
  Write-TunnelConfig
  $tunnelArgs = @("tunnel", "--config", $TunnelConfigPath, "run")
  if (-not [string]::IsNullOrWhiteSpace($TunnelName)) {
    $tunnelArgs += $TunnelName
  } else {
    $tunnelArgs += $TunnelId
  }
  $publicUrl = "https://$TunnelHostname"
} else {
  $tunnelArgs = @("tunnel", "--url", "http://localhost:3100")
  $publicUrl = $null
}

$tunnel = Start-Process -FilePath $cloudflaredPath `
  -ArgumentList $tunnelArgs `
  -RedirectStandardOutput $OutLog `
  -RedirectStandardError $ErrLog `
  -WorkingDirectory $ProjectDir `
  -WindowStyle Hidden `
  -PassThru

if (-not $publicUrl) {
  for ($i = 0; $i -lt 80; $i++) {
    Start-Sleep -Milliseconds 500
    if (Test-Path $ErrLog) {
      $content = Get-Content -Raw -Encoding UTF8 $ErrLog
      $m = [regex]::Match($content, 'https://[a-z0-9-]+\.trycloudflare\.com')
      if ($m.Success) {
        $publicUrl = $m.Value
        break
      }
    }
  }
}

$state = [PSCustomObject]@{
  started_at = (Get-Date).ToString("s")
  node_pid = $node.Id
  cloudflared_pid = $tunnel.Id
  local_url = "http://localhost:3100"
  public_url = $publicUrl
}
$state | ConvertTo-Json | Set-Content -Encoding UTF8 $PidFile

if ($publicUrl) {
  Set-Content -Encoding UTF8 $UrlFile $publicUrl
  Write-Output "started $publicUrl"
} else {
  Write-Output "started-no-url"
}

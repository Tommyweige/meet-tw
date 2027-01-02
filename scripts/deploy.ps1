param(
  [switch]$WithBackend,
  [switch]$SkipBuild,
  [switch]$DryRun,
  [string]$HostAlias = "arm-a1"
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$FrontendDir = Join-Path $RepoRoot "frontend"
$DistDir = Join-Path $FrontendDir "dist"
$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) "trn-deploy"
New-Item -ItemType Directory -Force -Path $TempDir | Out-Null

Write-Host "==> TaiwanRoadNetwork deploy ($HostAlias)" -ForegroundColor Cyan

if (-not $SkipBuild) {
  Write-Host "==> Building frontend..."
  Push-Location $FrontendDir
  npm.cmd run build
  if ($LASTEXITCODE -ne 0) { Pop-Location; throw "Frontend build failed." }
  Pop-Location
}

$HasFrontendDist = Test-Path (Join-Path $DistDir "index.html")
if (-not $HasFrontendDist -and -not $DryRun) {
  throw "Missing $DistDir\index.html. Run without -SkipBuild first."
}

$TarPath = Join-Path $TempDir "dist.tar.gz"
if ($HasFrontendDist) {
  if (Test-Path $TarPath) { Remove-Item $TarPath -Force }
  tar -czf $TarPath -C $DistDir .
  if ($LASTEXITCODE -ne 0) { throw "Failed to archive frontend/dist." }
}

$BackendRelPaths = @()
$BackendTarPath = $null
if ($WithBackend) {
  $BackendAppDir = Join-Path $RepoRoot "backend\app"
  if (-not (Test-Path $BackendAppDir)) {
    throw "Missing backend app directory: $BackendAppDir"
  }
  $BackendAppDirFull = (Resolve-Path $BackendAppDir).Path.TrimEnd('\', '/')
  $BackendRelPaths = @(
    Get-ChildItem -Path $BackendAppDirFull -Recurse -File |
      Where-Object {
        $rel = $_.FullName.Substring($BackendAppDirFull.Length).TrimStart('\', '/')
        $segments = $rel -split '[\\/]'
        $name = $_.Name
        (-not ($segments -contains '__pycache__')) -and
          ($name -notlike '*.pyc') -and
          ($name -notlike '*.pyo') -and
          ($name -notlike '*.sqlite*') -and
          ($name -ne '.env') -and
          ($name -notlike '.env.*') -and
          ($name -notlike '*.log') -and
          ($name -notlike '*.db') -and
          ($name -notlike '*.pem') -and
          ($name -notlike '*.key')
      } |
      ForEach-Object {
        ($_.FullName.Substring($BackendAppDirFull.Length).TrimStart('\', '/')) -replace '\\', '/'
      } |
      Sort-Object
  )
  if ($BackendRelPaths.Count -eq 0) {
    throw "No runtime files discovered under $BackendAppDirFull."
  }

  $BackendStageDir = Join-Path $TempDir "backend_app_stage"
  $BackendTarPath = Join-Path $TempDir "backend_app.tar.gz"
  if (Test-Path $BackendStageDir) { Remove-Item $BackendStageDir -Recurse -Force }
  if (Test-Path $BackendTarPath) { Remove-Item $BackendTarPath -Force }
  New-Item -ItemType Directory -Force -Path $BackendStageDir | Out-Null
  try {
    foreach ($rel in $BackendRelPaths) {
      $src = Join-Path $BackendAppDirFull ($rel -replace '/', '\')
      $dst = Join-Path $BackendStageDir ($rel -replace '/', '\')
      $dstParent = Split-Path -Parent $dst
      if (-not (Test-Path $dstParent)) {
        New-Item -ItemType Directory -Force -Path $dstParent | Out-Null
      }
      Copy-Item -LiteralPath $src -Destination $dst -Force
    }
    tar -czf $BackendTarPath -C $BackendStageDir .
    if ($LASTEXITCODE -ne 0) { throw "Failed to archive backend/app." }
  } finally {
    if (Test-Path $BackendStageDir) { Remove-Item $BackendStageDir -Recurse -Force }
  }
}

if ($DryRun) {
  if ($HasFrontendDist) {
    Write-Host "DRY RUN: would upload $TarPath -> /srv/trn/www/"
  } else {
    Write-Host "DRY RUN: frontend/dist/index.html missing (skipping frontend archive; run without -SkipBuild before a real deploy)"
  }
  if ($WithBackend) {
    Write-Host "DRY RUN: would upload $BackendTarPath ($($BackendRelPaths.Count) files) -> /srv/trn/app/backend/app/"
    foreach ($rel in $BackendRelPaths) {
      Write-Host "DRY RUN: backend/app/$rel -> /srv/trn/app/backend/app/$rel"
    }
  }
  exit 0
}

$RemoteScript = @"
set -euo pipefail
trap 'sudo rm -rf /tmp/deploy_be /tmp/backend_app.tar.gz /tmp/deploy_www /tmp/dist.tar.gz /tmp/deploy.sh' EXIT
"@

$ScpArgs = @("-q", $TarPath)
if ($WithBackend) {
  $ScpArgs += $BackendTarPath
  $RemoteScript += @"

sudo rm -rf /tmp/deploy_be && mkdir -p /tmp/deploy_be
tar -xzf /tmp/backend_app.tar.gz -C /tmp/deploy_be
sudo chown -R trn:trn /tmp/deploy_be
sudo find /tmp/deploy_be -type d -exec chmod 755 {} +
sudo find /tmp/deploy_be -type f -exec chmod 644 {} +
sudo rsync -a --delete --exclude='__pycache__/' --exclude='*.[Pp][Yy][Cc]' --exclude='*.[Pp][Yy][Oo]' --exclude='*.[Ss][Qq][Ll][Ii][Tt][Ee]*' --exclude='.env' --exclude='.env.*' --exclude='*.log' --exclude='*.db' --exclude='*.pem' --exclude='*.key' /tmp/deploy_be/ /srv/trn/app/backend/app/
sudo rm -rf /tmp/deploy_be /tmp/backend_app.tar.gz
"@
}

$RemoteScript += @"

rm -rf /tmp/deploy_www && mkdir -p /tmp/deploy_www
tar -xzf /tmp/dist.tar.gz -C /tmp/deploy_www
sudo rsync -a --delete /tmp/deploy_www/ /srv/trn/www/
rm -rf /tmp/deploy_www /tmp/dist.tar.gz
"@

if ($WithBackend) {
  $RemoteScript += @"

sudo systemctl restart trn-backend trn-rooms
for i in `$(seq 1 25); do
  if curl -fsS http://127.0.0.1:8000/api/graph/status >/dev/null 2>&1 && curl -fsS http://127.0.0.1:8001/rooms/health >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
"@
}

$RemoteScript += @"

sudo systemctl is-active trn-backend trn-rooms caddy
curl -fsS https://meet.tommypan.com/ | grep -oE 'index-[A-Za-z0-9_-]+\.(js|css)'
echo DEPLOY_OK
"@

$ScriptPath = Join-Path $TempDir "deploy.sh"
[IO.File]::WriteAllText($ScriptPath, $RemoteScript.Replace("`r`n", "`n"), (New-Object System.Text.UTF8Encoding $false))
$ScpArgs += $ScriptPath
$ScpArgs += "${HostAlias}:/tmp/"

Write-Host "==> Uploading to $HostAlias..."
& scp @ScpArgs
if ($LASTEXITCODE -ne 0) { throw "scp failed." }

Write-Host "==> Applying on $HostAlias..."
ssh $HostAlias "bash /tmp/deploy.sh && rm -f /tmp/deploy.sh"
if ($LASTEXITCODE -ne 0) { throw "Remote deploy failed." }

Write-Host "==> Deploy complete!" -ForegroundColor Green

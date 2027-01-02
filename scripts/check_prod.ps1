param(
  [string]$HostAlias = "arm-a1",
  [string]$BaseUrl = "https://meet.tommypan.com"
)

$ErrorActionPreference = "Stop"
$Failed = $false
$TrimmedBase = $BaseUrl.TrimEnd('/')

Write-Host "==> TaiwanRoadNetwork prod preflight ($HostAlias / $TrimmedBase)" -ForegroundColor Cyan

$RemoteScript = @'
set -u
failed=0

echo "=== systemd ==="
for svc in trn-backend trn-rooms caddy; do
  state="$(systemctl is-active "$svc" 2>/dev/null || true)"
  echo "${svc}=${state:-unknown}"
  if [ "${state:-}" != "active" ]; then
    failed=1
  fi
done

echo "=== cache ==="
if [ -L /srv/trn/cache-current ] || [ -e /srv/trn/cache-current ]; then
  target="$(readlink -f /srv/trn/cache-current 2>/dev/null || true)"
  echo "cache-current=${target:-unreadable}"
else
  echo "cache-current=missing"
fi

echo "=== env ==="
metrics_status="unknown"
main_pid="$(systemctl show trn-backend -p MainPID --value 2>/dev/null || true)"
if [ -n "$main_pid" ] && [ "$main_pid" != "0" ] && sudo -n test -r "/proc/${main_pid}/environ" 2>/dev/null; then
  if sudo -n grep -qz '^TRN_METRICS_TOKEN=.*[^[:space:]]' "/proc/${main_pid}/environ" 2>/dev/null; then
    metrics_status="set"
  else
    rc=$?
    if [ "$rc" -eq 1 ]; then
      metrics_status="unset"
    else
      metrics_status="unknown"
    fi
  fi
fi
echo "TRN_METRICS_TOKEN=${metrics_status}"

exit "$failed"
'@

$RemoteScriptLf = $RemoteScript.Replace("`r`n", "`n")
$RemoteScriptLf | & ssh -o BatchMode=yes -o ConnectTimeout=10 $HostAlias "tr -d '\r' | bash -s"
if ($LASTEXITCODE -ne 0) {
  $Failed = $true
}

Write-Host "=== public ==="
foreach ($path in @("/api/graph/status", "/rooms/health")) {
  $url = "${TrimmedBase}${path}"
  try {
    $resp = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 15
    $body = ($resp.Content | Out-String).Trim()
    if ($body.Length -gt 240) { $body = $body.Substring(0, 240) + "..." }
    Write-Host "${path}=HTTP $($resp.StatusCode) $body"
  } catch {
    Write-Host "${path}=ERROR $($_.Exception.Message)" -ForegroundColor Red
    $Failed = $true
  }
}

if ($Failed) {
  exit 1
}
Write-Host "==> Preflight OK" -ForegroundColor Green

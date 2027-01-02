# 正式站 systemd 設定

這兩個檔是 `/etc/systemd/system/` 上 `trn-backend`、`trn-rooms` 的 repo 版本。改了之後要手動同步到伺服器：

```sh
sudo cp deploy/trn-rooms.service deploy/trn-backend.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl restart trn-rooms trn-backend
```

`trn-rooms` 用 `--ws-ping-interval 30 --ws-ping-timeout 150`：uvicorn 預設 20 秒收不到 pong 就以 1011 關閉連線；分頁忙著畫搜尋動畫、或手機網路短暫卡住時太容易被誤判（正式站曾因此斷線、重連後變成新成員）。斷線後前端會自動重連（見 `frontend/src/rooms/useRoom.ts`），房間服務會短暫保留座位 `RESUME_GRACE_S`（15 秒；未放點訪客 `UNPLACED_GRACE_S` 為 8 秒）。

`StateDirectory=trn-rooms` 與 `TRN_ROOMS_STATE`：重啟或部署時房間寫到 `/var/lib/trn-rooms/rooms.json`，啟動時讀回，房間不會因部署而消失。

## 部署前檢查與打包預覽

- 唯讀健康檢查（確認 `trn-backend` / `trn-rooms` / `caddy` 狀態、`/srv/trn/cache-current` 指向、`TRN_METRICS_TOKEN=set|unset` 及公開端點 `/api/graph/status`、`/rooms/health`，不輸出任何機密值）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/check_prod.ps1
```

- 部署前預覽後端打包清單（自動收錄 `backend/app/` 下所有執行檔，排除 `__pycache__`、`*.pyc`、`*.pyo`、`*.sqlite*`，不連線至正式站）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/deploy.ps1 -WithBackend -DryRun -SkipBuild
```

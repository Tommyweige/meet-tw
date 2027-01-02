# 無狀態結果快照 URL 格式、隱私與 Google ToS 邊界調查（#173）

> **研究日期**：2027-01-02  
> **關聯議題**：Map `#172`、Research `#173`（兄弟議題 `#174`：LINE 動態 OG 預覽）  
> **硬性前提**：不建帳號、不靠外部資料庫、維持 NT$0／月額外基礎設施成本  
> **分支說明**：本檔僅存於 throwaway 分支 `research/share-snapshot-url`，不合併至 `main`。

---

## 結論摘要（TL;DR）

1. **最推薦格式（v2.1 預設）**：**`#s=<base64url>`（URL fragment）＋ 自訂精簡二進位（台灣本島 bbox 量化座標＋bit-packed 模式／目標／分類）**，並僅在payload > 256 B 時才啟用原生 `CompressionStream('deflate-raw')`（標記 bit 切換，零外部依賴）。
   - **2～5 人常見約飯**（3 位小數 ≈ 111 m、含中文暱稱、帶 1 個 Google `place_id`）：僅 **99～139 字元**（匿名模式 **80～92 字元**），遠低於所有平台與 Threads 500 字元上限；開啟時用 `fragment` 裡的出發點重算，不漏座標給後端 log。
   - **20 人上限（短名）**：**339 字元**（匿名 **152 字元**），仍可放進 Threads 500 字上限與 LINE。
   - **20 人極端長名（每人 8～20 字唯一中文名）**：開啟 `deflate-raw` 後約 **743～839 字元**，遠低於 LINE／瀏覽器／Caddy／Cloudflare 上限，但會超過 Threads 500 字元貼文上限 → **降級策略**：自動提示「轉為匿名分享（移除名字）」壓回 ~152～185 字元，或提供可選的**本機 SQLite 短碼（`/s/<code>`，36 字元，設 30 天 TTL，且只存使用者輸入＋`place_id`）**。
2. **為什麼用 `#s=`（fragment）而不是 `?s=`（query）？**
   - 依 RFC 3986 §3.5，fragment **不會送到伺服器**，因此朋友座標**不會寫入 `deploy/Caddyfile` 的 30 天 JSON access log**（`/var/log/caddy/trn-access.log`，`roll_keep_for 720h`），也不會出現在 `Referer` 或 Cloudflare log。
   - **取捨**：LINE／Threads 的 OG 爬蟲看不到 `#s=`。若 `#174` 決定要做「依單一結果變動的動態 OG 卡片」，才需要改走 `?s=`（並同時在 Caddy 濾除 access log 的 query）或短碼 `/s/<code>`。
3. **Google Maps Platform ToS 合規紅線**：
   - **`place_id`（`places.id`）**：明確**豁免** §3.2.3(b) 快取限制，可永久存放／放進分享 URL（官方建議超過 12 個月免費重新驗證）。
   - **Google 來源的 `lat/lng`（`places.location`）**：僅允許暫存 **最多 30 個連續日曆日**，到期必須刪除 → **不應**永久編碼進無法回收的無狀態分享連結。
   - **Google 來源的 `displayName`、`formattedAddress`、`businessStatus`**：**無任何快取或再散布豁免** → **嚴禁**寫入本站無狀態 URL 或伺服器短碼表（與既有 [google_text_search.py](../../backend/app/places/google_text_search.py#L10-L13) 不變量一致）。
   - **OSM 來源店家（ODbL）**：不受 Google ToS 限制，可攜帶 `name`＋`lat/lng`（顯示頁面保留 OSM 顯名標示）。
4. **預設座標精度**：建議 **`3 位小數`（0.001° ≈ 台北 110.8 m × 100.9 m）**，在隱藏住家門牌／巷弄與維持汽機車路線誤差（數十秒內）之間取得最佳平衡；另提供「精確分享（4 位 ≈ 11 m）」或「更隱私／公開貼文（2 位 ≈ 1.1 km 或匿名）」。
5. **ADR 衝突提醒**：既有 [ADR 0004](../adr/0004-fair-shops-from-snapped-nodes.md#L11) 明確寫著「不另做會重開本站的網址」，若 v2.1 拍板採用分享快照 URL，需同步更新／取代 ADR 0004。

---

## 1. URL 長度與平台實務限制

| 平台／層級 | 明確上限／建議值 | 超限行為 | 一手來源 |
|---|---|---|---|
| **LINE Messaging API 文字訊息** | **5,000 字元**（UTF-16 code units） | API 回傳 `400 Bad Request`（`Length must be between 0 and 5000`） | [LINE Messaging API Reference](https://developers.line.biz/en/reference/messaging-api/#text-message) |
| **LINE Messaging API URI Action**（Flex／Template／Rich Menu 等） | **10,000 字元**（舊版曾為 1,000 字元，須 UTF-8 percent-encode） | 拒絕發送／按鈕失效 | [LINE Messaging API Reference - URI Action](https://developers.line.biz/en/reference/messaging-api/#uri-action) |
| **LINE 聊天室／記事本（一般使用者）** | 官方未公開固定 URL 硬上限；實務聊天訊息上限亦約 5,000 字元，記事本長文可分篇。**視覺顯示**會在極長網址折行／省略，若未被複製時截斷，點擊仍可完整跳轉；但建議保持在 **≤ 2,000 字元** 以避免手機選取／轉傳失誤。 | 視覺雜亂、轉傳易截斷 | [LINE Developers URL Scheme](https://developers.line.biz/en/docs/messaging-api/using-line-url-scheme/)（`https://line.me/R/share?text=...` 需 UTF-8 percent-encode） |
| **LINE 連結預覽卡片** | 僅讀靜態 HTML 的 `og:title`、`og:description`、`og:image`（**不執行 JS**，且無法讀取 `#fragment`）。卡片文字建議 `og:title` **< 60 字元**、`og:description` **約 100～110 字元**內，超長會以 `...` 截斷。 | 超出會省略文字；`#fragment` 不送伺服器故只會顯示全站預設 OG 圖 | [Open Graph Protocol](https://ogp.me/)、兄弟議題 `#174` |
| **Threads（Meta）貼文** | 整篇貼文硬上限 **500 字元**（emoji 按 UTF-8 bytes 計算；**不自動縮網址**，URL 按實際字元數全額計算；最多 5 個唯一連結）。（純文字貼文另有 10,000 字元 text attachment，但不適用於一般貼文預覽。） | 無法發文或 API 回報錯誤（`THREADS_API__LINK_LIMIT_EXCEEDED` 等） | [Meta Threads API Docs](https://developers.facebook.com/docs/threads/overview) |
| **Android Chrome / Chromium** | `url::kMaxURLChars = 2 * 1024 * 1024`（**2 MiB**），跨 IPC（Mojo）超過會被清空為無效 `GURL`。 | 靜默清空／載入失敗 | Chromium [`url/url_constants.h`](https://chromium.googlesource.com/chromium/src/+/main/url/url_constants.h) / [`url/mojom/url.mojom`](https://chromium.googlesource.com/chromium/src/+/main/url/mojom/url.mojom) |
| **iOS Safari / WebKit** | WebKit 官方**未公布固定硬上限**；社群實測普遍在 **~64,000～80,000 字元**（`#fragment` 僅前端解析時尤甚），但跨系統分享選單與 App 內嵌 WebView 可能更保守。 | 無法載入或拒絕開啟 | 無單一 WebKit 官方硬規範（故實務應以 RFC 9112 與 2,048 字元保守值為準） |
| **HTTP/1.1 規範（RFC 9112 §3）** | 建議所有收發端**至少支援 8,000 octets** request-line；超過須回 `414 URI Too Long`。 | `414 URI Too Long` | [RFC 9112 §3](https://www.rfc-editor.org/rfc/rfc9112.html#section-3) |
| **Cloudflare Proxy（若開啟橘雲）** | 單一 URL 上限 **16 KB**（request headers 總上限 128 KB）。 | `414 URI Too Long` / `413` | [Cloudflare Connection Limits](https://developers.cloudflare.com/fundamentals/reference/connection-limits/) |
| **Caddy（正式站反代）** | 全域 `servers.max_header_size` 預設 **16 KiB**（早期版本繼承 Go `net/http.DefaultMaxHeaderBytes = 1 MiB`）。本專案 [deploy/Caddyfile](../../deploy/Caddyfile) 目前未覆寫，採預設值。 | `431 Request Header Fields Too Large` | [Caddyfile Global Options](https://caddyserver.com/docs/caddyfile/options#max-header-size)、Go [`net/http`](https://pkg.go.dev/net/http#pkg-constants) |
| **Uvicorn / FastAPI（正式站後端）** | `backend/requirements.txt` 為 `uvicorn[standard]==0.54.0`（預設自動選用 C 版 `httptools`／`llhttp`，不暴露 Python 端上限參數）；若退回純 Python `h11`，`DEFAULT_MAX_INCOMPLETE_EVENT_SIZE = 16 * 1024`（**16 KiB**，request-line + headers 合計）。本專案 [deploy/trn-backend.service](../../deploy/trn-backend.service) 未覆寫。 | `h11` 拋 `RemoteProtocolError`／回 `400` | [`python-hyper/h11`](https://github.com/python-hyper/h11/blob/master/h11/_connection.py)、[Uvicorn Settings](https://www.uvicorn.org/settings/) |
| **通用安全經驗值** | 跨瀏覽器／代理／WebView／複製貼上建議上限 **≤ 2,048 字元**（若目標包含 Threads 則須 **≤ ~490 字元**以預留一句中文導言）。 | — | — |

> **關鍵架構事實**：本站由 [deploy/Caddyfile](../../deploy/Caddyfile#L36-L49) 的 `try_files {path} /index.html` 直接提供靜態 SPA，非 `/api/*` 或 `/rooms/*` 的請求**根本不會進到 FastAPI**。只有 **query string（`?s=`）** 會經由 HTTP request-line 觸及 Cloudflare／Caddy（16 KiB）並寫進 `/var/log/caddy/trn-access.log`；**fragment（`#s=`）** 依 [RFC 3986 §3.5](https://www.rfc-editor.org/rfc/rfc3986.html#section-3.5) 完全留在瀏覽器端。

---

## 2. Google Maps Platform ToS 合規邊界

對照 [Google Maps Platform Terms of Service §3.2.3](https://cloud.google.com/maps-platform/terms)、[Maps Service Specific Terms（Places API）](https://cloud.google.com/maps-platform/terms/maps-service-terms)、[Places API Policies](https://developers.google.com/maps/documentation/places/web-service/policies) 與 [Place IDs 文件](https://developers.google.com/maps/documentation/places/web-service/place-id)：

| 欄位／資料 | 資料來源 | 允許放進無狀態 URL？ | 允許存進伺服器短碼表（SQLite／`rooms.json`）？ | 規範依據與限制 |
|---|---|---|---|---|
| **朋友出發點座標／暱稱／汽機車模式／目標／店家分類** | 使用者自行輸入 | ✅ 允許（建議評估隱私降精度） | ✅ 允許（建議設 TTL，例如 12h～30d） | 非 Google Maps Content。 |
| **Google `place_id`**（`places.id`） | Google Places API | ✅ **允許（長期／分享豁免）** | ✅ **允許（長期）** | §3.2.3(b) 明確豁免；[Place IDs 文件](https://developers.google.com/maps/documentation/places/web-service/place-id)指出可無限期儲存，建議超過 **12 個月** 用免費 IDs-Only SKU 重新驗證。（本專案 [google_place_id.py](../../backend/app/places/google_place_id.py#L40-L41) 已採 `HIT_TTL_SECONDS = 365d`。） |
| **Google 店家經緯度**（`places.location`） | Google Places API | ⚠️ **高風險，不建議** | ⚠️ 僅限暫存 **≤ 30 個連續日曆日**，期滿必刪 | [Service Specific Terms](https://cloud.google.com/maps-platform/terms/maps-service-terms) 僅給予「30 天暫存快取」例外，**無永久散布例外**；無狀態 URL 貼在 LINE 記事本／聊天室無法保證 30 天後刪除。 |
| **Google 店名 `displayName`、`formattedAddress`、`businessStatus`** | Google Places API | ❌ **禁止** | ❌ **禁止** | §3.2.3(a)-(b) No Scraping / No Caching：無任何快取或再散布豁免。既有 [google_text_search.py](../../backend/app/places/google_text_search.py#L10-L13) 已明定絕不落地 SQLite。 |
| **Google Maps 導航／搜尋連結**（`https://www.google.com/maps/search/?api=1&query=...&query_place_id=...`） | Maps URLs 規範 | ✅ **允許（官方免金鑰導流格式）** | 不需要（由前端即時組出） | [Maps URLs Get Started](https://developers.google.com/maps/documentation/urls/get-started) 明確定義；有 `query_place_id` 時優先以 ID 定位，`query` 僅作 fallback。 |
| **OSM 店家 `name`、`lat`、`lon`** | OpenStreetMap（ODbL） | ✅ 允許（須標示來源） | ✅ 允許（須標示來源） | 非 Google Maps Content，依 ODbL 顯名標示即可（見 `#145` 研究）。 |

### 重要實作與計費提醒
- **`place_id` 沒有最大長度保證**：Google 官方明確提醒 `place_id` 雖常見為 27 字元（`ChIJ...` 開頭），但地址／路口／複合地點可能更長，**不可寫死截斷或固定字元數**（[Place IDs 文件](https://developers.google.com/maps/documentation/places/web-service/place-id)）。
- **開啟分享連結時如何顯示店名（避免超額計費）**：
  - 用 URL 中的朋友座標與分類**重算一次**，若回傳的 `shops` 內含有相同的 `google_place_id`，即可直接鎖定顯示該店，**零額外 API 呼叫**。
  - 若該店已跌出前 `TOP_SHOPS`（30 家）或 Google Pro 額度已滿，切勿偷偷用 `Place Details` 抓 `displayName` 當常態流程 — 因為 [Place Details (New)](https://developers.google.com/maps/documentation/places/web-service/place-details) 只要加上 `displayName` 就會升格為 **Pro SKU**（佔用每月 5,000 次免費額度，僅 `id`／`attributions`／`consumerAlert` 屬於 Essentials IDs Only）。
- **Attribution 顯名要求**：只要畫面顯示來自 Google Places API 的店家內容，必須在同一個視覺容器內清楚保留 Google 顯名標示，且與非 Google 資料（OSM）有視覺區隔（[Places API Policies](https://developers.google.com/maps/documentation/places/web-service/policies)）。

---

## 3. 編碼格式與隱私／精度實測比較

### 3.1 台灣本島座標精度與隱私曝露

依據專案內 [`frontend/src/map/taiwanMainIsland.json`](../../frontend/src/map/taiwanMainIsland.json) 實測邊界框：
- **經度（LNG）**：`119.98214°` ～ `122.00744°`（跨距 `2.02530°`）
- **緯度（LAT）**：`21.89657°` ～ `25.30003°`（跨距 `3.40346°`）

| 精度 | 網格解析度（台北 25.033°N） | 網格解析度（高雄 22.627°N） | 每位朋友 bbox 量化位元數 | 隱私曝露風險 | 路由準確度影響 |
|---|---|---|---|---|---|
| **4 位小數**（`0.0001°`） | **11.1 m × 10.1 m** | 11.1 m × 10.3 m | **31 bits**（16b lat + 15b lng） | **高**：可反推出確切住家大樓／巷口／店家門牌 | 幾乎零誤差 |
| **3 位小數**（`0.001°`） | **110.8 m × 100.9 m** | 110.7 m × 102.8 m | **23 bits**（12b lat + 11b lng） | **低～中**：模糊到街區（約 1.1 公頃），無法鎖定單一門牌 | 市區汽機車誤差通常 ≤ 10～25 秒 |
| **2 位小數**（`0.01°`） | **1,108 m × 1,009 m** | 1,107 m × 1,028 m | **17 bits**（9b lat + 8b lng） | **極低**：僅暴露生活圈／半個行政區 | 都會區可能差 2～5 分鐘並改變推薦店家 |

> **註**：`BIN` 格式把「台灣本島 bbox 相對整數」打包為 bit-stream（非 IEEE 754 float64），因此 **4 位／3 位／2 位** 每位朋友座標分別只需 **3.88 B／2.88 B／2.12 B**，且**無浮點誤差**。

### 3.2 編碼格式總字元數實測（含 29 字元前綴 `https://meet.tommypan.com/#s=`）

以下數字以 Python 實測（標準庫 `json`、`zlib.compressobj(9, wbits=-15)`、`base64.urlsafe_b64encode` 去 `=`；對照瀏覽器原生 `CompressionStream('deflate-raw')`，[MDN Baseline Widely available](https://developer.mozilla.org/en-US/docs/Web/API/CompressionStream)：iOS Safari 16.4+、Android Chrome 103+、Firefox 113+）。預設朋友姓名為常見 2 字中文名（如「小明」「小華」），`1_gid` 為 27 字元典型 Google `place_id`，`1_osm` 為「鼎泰豐信義店」＋座標：

| 人數 | 精度 | 店家 payload | 匿名省略名字 | `JSON+b64` | `JSON+deflate` | **`BIN+b64`** | **`BIN+deflate`** | 短碼 `/s/Ab3Cd9Ef` |
|---:|---:|---|:---:|---:|---:|---:|---:|---:|
| **2** | 4dp | 無（重算） | 否 | 140 | 124 | **64** | 64 | 36 |
| **2** | 3dp | `1_gid` | 否 | 183 | 167 | **99** | 99 | 36 |
| **2** | 3dp | `1_gid` | 是 | 159 | 147 | **80** | 83 | 36 |
| **2** | 4dp | `1_osm` | 否 | 199 | 173 | **95** | 99 | 36 |
| **2** | 4dp | `5_gids` | 否 | 349 | 280 | 252 | **216** | 36 |
| **5** | 4dp | 無（重算） | 否 | 260 | 195 | **108** | 111 | 36 |
| **5** | 3dp | 無（重算） | 是 | 188 | 132 | **55** | 59 | 36 |
| **5** | 3dp | `1_gid` | 否 | 293 | 229 | **139** | 141 | 36 |
| **5** | 3dp | `1_gid` | 是 | 233 | 179 | **92** | 96 | 36 |
| **5** | 2dp | `1_gid` | 否 | 280 | 216 | **133** | 135 | 36 |
| **5** | 4dp | `1_osm` | 否 | 319 | 241 | **139** | 145 | 36 |
| **5** | 4dp | `5_gids` | 否 | 469 | 353 | 296 | **263** | 36 |
| **20** | 3dp | 無（重算） | 否 | 800 | 439 | 301 | **297** | 36 |
| **20** | 3dp | `1_gid` | 否 | 845 | 492 | 339 | **335** | 36 |
| **20** | 3dp | `1_gid` | 是 | 605 | 305 | **152** | 159 | 36 |
| **20** | 4dp | `1_gid` | 否 | 903 | 528 | 365 | **363** | 36 |
| **20** | 4dp | `5_gids` | 否 | 1,067 | 640 | 516 | **477** | 36 |
| **20（壓力）** | 4dp | `1_gid`（每人 8～12 字**唯一**中文名） | 否 | 1,627 | 976 | 1,089 | **839** | 36 |
| **20（壓力）** | 4dp | `5_gids`（每人 8～12 字**唯一**中文名） | 否 | 1,791 | 1,099 | 1,240 | **963** | 36 |
| **20（極端）** | 4dp | `1_gid`（`NAME_MAX=20` 字含重複尾碼） | 否 | **2,236** | 885 | 1,699 | **743** | 36 |

*補充對照*：若誤用 naive `urlencode(JSON)`，僅 **5 人 4dp `1_gid`** 就會膨脹到 **424 字元**（同內容 `base64url(JSON)` 為 305 字元、`BIN+b64` 為 **139～145 字元**）。

### 3.3 關鍵洞察
1. **小 payload（2～5 人）開 `deflate-raw` 反而變大 2～6 字元**（Huffman 表開銷），因此 binary header 應留 1 個 `compressed` bit，**僅在壓縮後確實更短（通常 > 200～256 B）才啟用**。
2. **`BIN` 比 `JSON` 小一半以上**：5 人 `1_gid` 從 293 字元降到 **139 字元**；20 人 `1_gid` 從 845 字元降到 **339 字元**，直接決定能否塞進 **Threads 500 字元**（預留一句導言後約剩 490 字元）。
3. **匿名省略名字是最強的「隱私＋長度」雙贏開關**：20 人 `3dp + 1_gid` 從 **339 字元 → 152 字元**（省 55%），且轉傳公開貼文時不洩露朋友真實姓名。
4. **若不帶 5 家候選店，只帶 1 家已選店家（`place_id`）**，可再省 150～220 字元，也避免未來多店下架時的混亂；其餘候選店開啟時由後端重算即時排序即可。
5. **極端 20 人長名**：即使每人 20 字中文名，壓縮後 `BIN+deflate` 仍遠低於 **2,048 字元**，但請留意壓力測試中「重複尾碼」會高估 deflate 壓縮率；真實全隨機 20 字中文名（1,252 B）壓縮比有限，仍可能落到 1,100～1,500 字元。
6. **短碼（`/s/<code>`）唯一無可取代的價值**：只有兩個情境非它不可——(a) 20 人具名且要貼 Threads（< 500 字元）；(b) `#174` 要求動態 OG 卡片且不想把朋友座標放到 `?s=` query string（會進 server access log）。代價是新增伺服器儲存狀態（SQLite table＋清理排程＋rate limit）。

---

## 4. 結論與 v2.1 建議方案

### 4.1 情境對應建議

| 情境 | 建議格式 | 預估 URL 長度 | 座標精度／隱私 | Google ToS 處理 |
|---|---|---:|---|---|
| **2～5 人常見約飯**（LINE 群／私訊） | `#s=` **`BIN+base64url`**（未壓縮，`compressed=0`） | **99～139 字元**（匿名 80～92） | 預設 **3dp（≈111 m）**；提供「匿名／不附名字」切換 | 僅放 `google_place_id`（豁免）；OSM 店才附 `name`＋`lat/lng` |
| **20 人上限（一般短名）** | `#s=` **`BIN`（`raw>200B` 時自動啟用 `deflate-raw`）`+base64url`** | **335～339 字元**（匿名 152） | 預設 **3dp（≈111 m）**；建議預設勾選「匿名分享」 | 同上 |
| **20 人極端長名（或貼 Threads > 480 字元）** | **降級階層 1**：自動提示「轉為匿名＋僅保留所選店家 `place_id`」壓回 **~152 字元**。<br>**降級階層 2**（若仍須具名＋動態 OG 預覽）：切換為可選的**本機 SQLite 短碼** `https://meet.tommypan.com/s/<code>`（8 字元 Base62，設 **30 天 TTL**＋per-IP rate limit） | 階層 1：**~152 字元**<br>階層 2：**36 字元** | 短碼端仍預設 **3dp** | 短碼表**只存使用者輸入＋`google_place_id`**，嚴禁存 Google `displayName`／`location` |
| **公開貼文（Threads）** | `#s=` 匿名 `BIN`（預設可選 **2dp ≈ 1.1 km**）＋單一 `place_id` | **87～152 字元**（剩 340+ 字元可寫貼文） | **建議預設匿名＋提醒公開座標風險** | 同上 |

### 4.2 最小 v2.1 Payload Schema 草案（`v=1`）

```text
Byte 0:   [version:3 (001)][precision:2 (0=2dp,1=3dp,2=4dp)][objective:1][compressed:1][anon:1]
Byte 1:   [shopKind:2 (0=none,1=google_place_id,2=osm_shop,3=reserved)][reserved:1][categoriesMask:5]
          (若 compressed=1，Byte 2 起為 raw DEFLATE payload；否則直接為下方欄位)
Byte 2:   friendCount (1..20)
Bytes..:  modesBitfield (ceil(friendCount / 8) bytes; 0=car, 1=scooter)
Bytes..:  packedCoords (bit-stream, Taiwan main island bbox origin):
            2dp: 9b lat + 8b lng = 17b/friend
            3dp: 12b lat + 11b lng = 23b/friend
            4dp: 16b lat + 15b lng = 31b/friend
Bytes..:  if anon==0: friendCount × (uint8 byteLen + UTF-8 name, 截斷至 NAME_MAX=20)
Bytes..:  if shopKind==1: varint/uint16 byteLen + ASCII google_place_id (不限 27 字元!)
          if shopKind==2: uint8 byteLen + UTF-8 OSM shop name + packed (lat, lng)
```

> **安全性／健壯性**：解碼端必須驗證 `version === 1`、`1 <= friendCount <= 20`、解壓上限（防 zip bomb，例如上限 **4 KiB**）、所有座標位於台灣本島邊界內、`google_place_id` 僅允許合法字元且不超過合理長度（如 512 字元）。

### 4.3 需與兄弟議題 `#174` 對齊的唯一決策點
- 若 **不需要** 每則連結客製化動態 OG 圖 → **100% 純無狀態 `#s=`（零後端狀態、零 access log 座標曝露）** 最簡潔、最隱私、最省成本。
- 若 `#174` 決定 **需要** 在 LINE 顯示動態 OG 卡片（例如「這家火鍋最公平：最遠 18 分」）：請**不要**直接把朋友座標塞進 `?s=`（會留在 Caddy 30 天 JSON access log 且無端暴露位置），應改評估短碼 `/s/<code>`（僅存匿名統計＋`place_id`＋30 天 TTL，或在 Caddy 對分享路徑濾除 query string log）。

---

## 參考來源（一手文件）

- Google Maps Platform Terms of Service (§3.2.3 No Scraping / No Caching): <https://cloud.google.com/maps-platform/terms>
- Google Maps Platform Service Specific Terms (Places API 30-day lat/lng & Place ID): <https://cloud.google.com/maps-platform/terms/maps-service-terms>
- Places API Policies (caching & attribution): <https://developers.google.com/maps/documentation/places/web-service/policies>
- Places API Place IDs (exempt from caching, 12-month refresh, no max length): <https://developers.google.com/maps/documentation/places/web-service/place-id>
- Places API (New) Place Details SKUs (`displayName` → Pro vs IDs Only): <https://developers.google.com/maps/documentation/places/web-service/place-details>
- Google Maps URLs (`query` & `query_place_id`, no API key): <https://developers.google.com/maps/documentation/urls/get-started>
- LINE Messaging API Reference (Text 5,000 / URI Action 10,000): <https://developers.line.biz/en/reference/messaging-api/>
- LINE URL Scheme (`https://line.me/R/share?text=`): <https://developers.line.biz/en/docs/messaging-api/using-line-url-scheme/>
- Meta Threads API Documentation (500-char limit, link limit): <https://developers.facebook.com/docs/threads/overview>
- RFC 3986 §3.5 (URI Fragment not sent to server): <https://www.rfc-editor.org/rfc/rfc3986.html#section-3.5>
- RFC 9112 §3 (HTTP/1.1 Request-Line 8,000 octets recommended): <https://www.rfc-editor.org/rfc/rfc9112.html#section-3>
- Chromium `url::kMaxURLChars` (2 MiB): <https://chromium.googlesource.com/chromium/src/+/main/url/url_constants.h>
- Cloudflare Connection Limits (16 KB URL limit): <https://developers.cloudflare.com/fundamentals/reference/connection-limits/>
- Caddyfile Global Options (`max_header_size` default `16KiB`): <https://caddyserver.com/docs/caddyfile/options#max-header-size>
- `python-hyper/h11` (`DEFAULT_MAX_INCOMPLETE_EVENT_SIZE = 16384`): <https://github.com/python-hyper/h11/blob/master/h11/_connection.py>
- MDN `CompressionStream` (`deflate-raw`, Baseline Widely available): <https://developer.mozilla.org/en-US/docs/Web/API/CompressionStream>
- Repo 檔案：[deploy/Caddyfile](../../deploy/Caddyfile)、[deploy/trn-backend.service](../../deploy/trn-backend.service)、[backend/requirements.txt](../../backend/requirements.txt)、[backend/app/places/google_text_search.py](../../backend/app/places/google_text_search.py)、[backend/app/places/google_place_id.py](../../backend/app/places/google_place_id.py)、[backend/app/room_protocol.py](../../backend/app/room_protocol.py)、[docs/adr/0004-fair-shops-from-snapped-nodes.md](../adr/0004-fair-shops-from-snapped-nodes.md)

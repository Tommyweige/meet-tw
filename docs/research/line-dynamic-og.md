# 零成本 LINE 動態 OG 預覽（標題／摘要／圖卡）方案調查（#174）

> **研究日期**：2027-01-02  
> **關聯議題**：Map `#172`（v2.1 分享與回流路線圖）、Research `#174`、姊妹票 `#173`（結果快照 URL 編碼與 ToS）  
> **硬性前提**：每月額外成本上限 **NT$0／月**  
> **分支說明**：本檔僅存於 throwaway 分支 `research/line-dynamic-og`，不合併至 `main`。

---

## 結論摘要（TL;DR）

1. **v2.1 建議直接採「方案 A」：Caddy `path_regexp` → FastAPI 注入動態 `<meta property="og:*">`＋沿用既有靜態 1200×630 JPG**。
   - **成本 NT$0／月**、**0 新增套件**、**0 字型檔**、**0 額外部署管線**、單次請求 CPU < 1 ms、RAM 幾乎為 0。
   - 既有 `frontend/public/og-image.jpg` 已是 **1200×630 JPEG（152,263 bytes ≈ 149 KB）**，完全符合 LINE 預覽規格，無須重做圖檔。
2. **「方案 B」（Pillow 動態渲染 1200×630 圖卡）技術上在 ARM A1 完全可行且 NT$0／月，但建議延後到 v2.2**：
   - 需新增 `Pillow` 與中文字型（`NotoSansTC-Bold.otf` 約 **5.6–5.8 MB**），加上防 DoS（HMAC／ID 驗真、磁碟 LRU 快取、threadpool／併發上限）與視覺排版測試；宜待 v2.1 以既有 `share_copy` 指標確認真實分享量後再投資。
   - **不要選 CairoSVG**（Linux Fontconfig 相容性繁瑣且有歷史 SSRF／DoS CVE）。
3. **「方案 C」（Cloudflare Worker 免費層 `HTMLRewriter`）不建議用於本架構**：
   - 雖然免費層有 **100,000 req/day** 與 **10 ms CPU／次**，但多出一套 JS/TS 部署管線，無法直接讀取 `trn-rooms` 狀態，且若誤套用至全站 `/*` 會浪費額度。
4. **給姊妹票 `#173` 的關鍵架構限制**：瀏覽器與爬蟲**不會把 URL `#hash` fragment 送往 HTTP 伺服器**（RFC 3986 §3.5、RFC 9110 §4.1）；若要支援 LINE 動態 OG，快照識別碼／內容**必須放在 Path（如 `/s/<id>`）或 Query String**，不能只放 `#...`。
5. **隱私紅線**：LINE 爬蟲會未登入抓取並長期快取於外部伺服器。`/r/<code>`（僅 4 位數代碼 `0000`–`9999`）**絕不可**揭露房間是否存在、是否設密碼、人數、成員名稱或任何座標；`/s/<id>` **絕不可**寫入住家座標／門牌／個人出發點。

---

## 一、LINE 與社群爬蟲行為（一手規範查證）

### 1.1 User-Agent 與兩個容易混淆的爬蟲

| 用途 | User-Agent 字串 | 說明與來源 |
| --- | --- | --- |
| **LINE 聊天室連結預覽（OGP）** | `facebookexternalhit/1.1;line-poker/1.0` | 使用者在聊天室貼上網址時觸發；沿用 `facebookexternalhit` 前綴，尾端標記 `line-poker/1.0`（[Udger](https://udger.com/resources/ua-list/bot-detail?bot=LINE+Poker)／社群實測紀錄） |
| **LINE 搜尋索引爬蟲** | `Mozilla/5.0 (compatible; Linespider/1.1; +https://lin.ee/4dwXkTH)`（或含 Chrome/Safari 版號） | 用於 LINE 搜尋功能索引，遵守 `robots.txt`；**並非**聊天室即時預覽爬蟲（[LINE Help / Linespider](https://help2.line.me/line/ios/)、`https://lin.ee/4dwXkTH`） |
| **Meta（FB／Messenger／IG）** | `facebookexternalhit/1.1` | Meta 官方文件定義之分享預覽爬蟲（[Meta Webmaster Crawler Docs](https://developers.facebook.com/docs/sharing/webmasters/crawler/)） |

> **WAF／Cloudflare 放行提醒**：若開啟 Cloudflare 代理與 Bot Fight Mode，過嚴規則可能將 `facebookexternalhit/1.1;line-poker/1.0` 誤擋為 403，導致聊天室完全沒有預覽圖。設定 WAF 時應確保放行此 User-Agent（不影響一般資安規則）。

### 1.2 LINE 讀取的 OGP 標籤與回退機制

依 [LINE Developers FAQ](https://developers.line.biz/en/faq/) 官方說明：

- LINE 聊天室網址預覽**只使用 3 個 OGP 標籤**：
  1. `og:title`（缺失時回退至 `<title>`）
  2. `og:description`（缺失時回退至 `<meta name="description">` 或內文擷取）
  3. `og:image`
- 其餘標籤（`og:type`、`og:url`、`og:site_name`、`og:image:width`、`og:image:height`）雖不被 LINE 單獨當成顯示欄位，但依 [Open Graph protocol](https://ogp.me/) 與 [Meta Sharing Best Practices](https://developers.facebook.com/docs/sharing/best-practices/) 仍應保留，尤其明確標註 `og:image:width` / `og:image:height` 可避免支援該規範的爬蟲（如 Meta）在**首次分享**時因非同步抓圖尚未完成而出現空白縮圖。
- 同時維持既有 `twitter:card` = `summary_large_image`、`twitter:title`、`twitter:description`、`twitter:image` 以相容 X／Discord 等平台。

### 1.3 逾時、壓縮編碼與快取／清除機制

| 項目 | 查證結果 | 對本專案的影響 |
| --- | --- | --- |
| **爬取逾時** | LINE 官方**未公開**確切秒數 SLA；實務與 Meta 爬蟲相同，通常在**數秒內**放棄 | HTML 回應目標 `< 200 ms`，預覽圖 `< 500 ms`（避開冷啟動即時算圖） |
| **HTTP 壓縮編碼** | [Meta Crawler 文件](https://developers.facebook.com/docs/sharing/best-practices/) 明定僅接受 `gzip` / `deflate`；`Range` 請求可能只讀 HTML 前段 | `deploy/Caddyfile` 已設定 `encode zstd gzip`，會依 `Accept-Encoding` 自動協商 `gzip`；`<meta property="og:*">` 應保持在 `<head>` 最前方 |
| **LINE 快取時間** | **官方未公開 TTL**，實務上依**完整 URL 字串**長期快取（數日至數週不等） | 動態內容必須有穩定且唯一的 URL；若內容可變（例如房間狀態）不應期望 LINE 自動重抓 |
| **LINE 手動清快取** | 過去官方工具 **LINE Page Poker（`poker.line.naver.jp`）已停用**，目前無公開即時清快取入口 | 開發測試／緊急換圖只能靠 **URL 變更**（如 `?v=2` 或新檔名／雜湊）強制重抓；不可變快照 `/s/<id>` 天生沒有舊快取問題 |
| **Meta 快取** | 最長約 **30 天**，可用 [Meta Sharing Debugger](https://developers.facebook.com/tools/debug/) 按 Scrape Again 重抓 | 若改版靜態 `og-image.jpg`，建議換檔名或加 `?v=2` |

### 1.4 `og:image` 格式、尺寸與檔案大小

| 項目 | 官方建議／實務上限 | `meet-tw` 現況（`frontend/public/og-image.jpg`） |
| --- | --- | --- |
| **尺寸／比例** | 推薦 **1200×630 px（1.91:1）**；大圖卡最低 **600×315**，絕對下限 **200×200**（[Meta Best Practices](https://developers.facebook.com/docs/sharing/best-practices/)） | **1200×630 px**（符合） |
| **格式** | **JPEG / PNG 最穩**（全版本 LINE iOS/Android/Desktop 通吃）；**避免 WebP**（部分舊版手機 App 相容性不穩） | **JPEG**（符合） |
| **檔案大小** | Meta 上限 **8 MB**；考量 LINE 爬蟲逾時，實務建議 **< 1 MB（最佳 100–300 KB）** | **152,263 bytes ≈ 149 KB**（極佳） |
| **URL 格式** | 必須是公開可存取的 **HTTPS 絕對網址**（不可導向登入頁） | `https://meet.tommypan.com/og-image.jpg`（符合） |
| **安全區（Safe Zone）** | LINE 預覽卡片有圓角且在不同裝置可能輕微裁切，重點文字需置中留邊 | 若未來做動態圖卡需留 ≥ 60 px 邊距 |
| **快取標頭** | `deploy/Caddyfile:41-42` 已設 `Cache-Control: public, max-age=86400` | 若換成內容雜湊檔名可拉長至 `immutable` |

### 1.5 URL Path vs Query String vs `#hash` Fragment

| URL 形式 | HTTP 伺服器收得到嗎？ | LINE 快取鍵行為 | 優缺點 |
| --- | --- | --- | --- |
| **Path**（`/s/<id>`、`/r/<code>`） | **是**（RFC 9110 §4.1 `partial-URI`） | 每個 Path 獨立快取鍵 | 聊天室視覺乾淨、Caddy `path_regexp` 易比對、與既有 `frontend/src/rooms/roomLink.ts` `/r/<code>` 一致 |
| **Query String**（`/?s=<id>`、`?v=2`） | **是**（RFC 9110 §4.1） | 含參數的完整 URL 視為獨立快取鍵 | 適合做強制清快取（`?v=2`），但分享連結外觀較雜亂；長 payload 時亦需注意 LINE/各平台 URL 長度上限 |
| **Fragment**（`/#...`） | **否**（[RFC 3986 §3.5](https://www.rfc-editor.org/rfc/rfc3986#section-3.5)、[RFC 9110 §4.1](https://www.rfc-editor.org/rfc/rfc9110#section-4.1)） | 伺服器根本看不到 `#` 後內容，只能讀到 `/` 的靜態 OG | **無法實作任何後端／Edge 動態 OG**（若 `#173` 想做純 `#hash` 無狀態編碼，必須放棄 LINE 動態預覽或改用 Path/Query） |

---

## 二、既有架構盤點（本 repo 實況）

- `frontend/index.html`：目前 `og:*` 與 `twitter:*` 全站靜態；`Noto Sans TC` 經由 Google Fonts 載入，repo 內未內嵌中文字型檔。
- `deploy/Caddyfile`：
  - `/api/*` → `reverse_proxy 127.0.0.1:8000`（`trn-backend`）
  - `/rooms/*` → `reverse_proxy 127.0.0.1:8001`（`trn-rooms`）
  - 其餘靜態檔走 `/srv/trn/www` + `try_files {path} /index.html` + `precompressed br gzip`
  - **注意細節**：`deploy/Caddyfile:43-44` 的 `@html path / /index.html` 僅對 `/` 與 `/index.html` 設 `Cache-Control: no-cache`；若新增 FastAPI 動態 HTML 路由 `/r/*`、`/s/*`，必須由回應端明確輸出 `Cache-Control`。
- `backend/app/rooms.py` & `frontend/src/rooms/roomLink.ts`：
  - 房間連結已採用 Path 形式 **`/r/<code>`**，代碼為 4 位數字（`0000`–`9999`，上限 `MAX_ROOMS = 500`、TTL 12 小時）。
  - 支援密碼保護與 `gps_only` 位置模式（私密性高）。
- `backend/requirements.txt`：目前**未安裝** `Pillow` 或 `CairoSVG`（僅 FastAPI、geopandas、networkx、numba、numpy、opencc、pandas、pyarrow、pyproj、pyrosm、shapely、uvicorn 等）。
- `backend/app/ratelimit.py`：已有執行緒安全且限制記憶體鍵數上限的 `SlidingWindowLimiter` 可直接重用。
- **硬體規格**（Oracle Cloud `VM.Standard.A1.Flex`，依 [OCI Always Free 文件](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm)）：標準 Always Free 基線為 **2 OCPUs / 12 GB RAM**（升級 PAYG 帳戶額度為 **4 OCPUs / 24 GB RAM**），磁碟空間最多 200 GB Block Storage。

---

## 三、三個 NT$0／月方案比較

| 比較維度 | 方案 A：Caddy → FastAPI 注入 OG Meta（沿用靜態圖） | 方案 B：FastAPI + Pillow（vs CairoSVG）動態 1200×630 圖卡 | 方案 C：Cloudflare Worker 免費層 `HTMLRewriter` |
| --- | --- | --- | --- |
| **月費** | **NT$0** | **NT$0** | **NT$0**（超額硬上限斷線；付費從 US$5/月起） |
| **預覽效果** | 動態 `og:title` / `og:description` / `og:url`＋既有 1200×630 品牌圖 | 完整動態標題／摘要＋動態圖卡（可畫人數、車程、地標／示意） | 同方案 A（僅改寫 HTML meta，不產圖） |
| **新增相依／檔案** | **無**（Python 內建 `html.escape`） | `Pillow` + `NotoSansTC-Bold.otf`（**5.6–5.8 MB**） | 新 JS/TS 專案＋Wrangler 部署流程 |
| **RAM 增量（ARM A1）** | **~0 MB** | **~30–60 MB**（含 FastAPI 字型快取與 LRU） | 128 MB/isolate（CF 端） |
| **CPU 耗用（單次）** | **< 0.5 ms**（字串替換） | Pillow JPEG：**~8–20 ms**（含繪製＋編碼）；PNG：**~17–36 ms**；**快取命中 < 1 ms** | < 1–2 ms（免費上限 **10 ms CPU/次**） |
| **對主站路網計算影響** | 可忽略 | 若未限流或誤寫在 `async def`，可能阻塞事件迴圈並搶占 CPU | 與原站分離，但無法直讀 `trn-rooms` |
| **維運與部署複雜度** | **最低**（沿用既有 `deploy.ps1` + Caddy） | 中（字型更新、排版、磁碟快取清理、限流） | 高（雙倉庫／雙部署，需與 Python 解碼邏輯同步） |
| **風險** | 若 FastAPI 暫停，可設定 fallback 靜態 `index.html`（或獨立掛在輕量路由） | 快取擊穿 DoS（需 HMAC/ID 驗真）；CairoSVG 另有 SSRF/CVE 風險 | 100k req/天硬上限（Error 1027）＋誤設 `/*` 路由易爆額度 |

### 3.1 方案 A 細節：Caddy `path_regexp` → FastAPI

在 [Caddyfile `path_regexp` 規範](https://caddyserver.com/docs/caddyfile/matchers#path-regexp) 下，只需要新增具名 matcher 把 `/r/<code>` 與未來 `/s/<id>` 轉給 FastAPI（`127.0.0.1:8000`）：

```caddyfile
@og_pages path_regexp ^/(r/[0-9]{4}|s/[A-Za-z0-9_-]{1,64})/?$
handle @og_pages {
    reverse_proxy 127.0.0.1:8000 {
        header_up -CF-Connecting-IP
        header_up X-Forwarded-For {remote_host}
    }
}
```

> **細節備註**：
> - Caddy 官方建議：若同時有多條 regex matcher，視情況放在 `route { ... }` 中確保比對順序；以上單條 `handle @og_pages` 與既有 `handle /api/*`、`handle /rooms/*` 互不重疊。
> - **是否只針對爬蟲 UA 轉發？** 建議對 `/r/<code>` 與 `/s/<id>` **所有請求都轉發**（不依 UA 分流）：HTML 僅 ~2 KB、單次 < 0.5 ms，好處是沒有 UA 誤判風險、使用者開瀏覽器分頁 `<title>` 也會同步顯示房間代碼／結果摘要，且符合避免 cloaking 的良好慣例。
> - FastAPI 啟動時一次讀取建置好的 `/srv/trn/www/index.html`（或透過環境變數 `TRN_WWW_INDEX` 指定路徑；注意部署更新前端時需重讀 mtime 或 reload），避免每次硬碟 I/O。
> - **部署邊界**：若 `trn-backend` 短暫重啟，`/r/*` 可能短暫 502；對前端 SPA 而言可於 Caddy 用 `handle_errors` 回退靜態 `/index.html`（維持既有 `try_files` 體驗）。

### 3.2 方案 B 細節：Pillow vs CairoSVG 與 ARM A1 資源量化

1. **中文字型體積（`Noto Sans TC`，SIL OFL 1.1 可合法自架）**：
   - `NotoSansTC-Bold.otf`（靜態單字重）：約 **5.6–5.8 MB**（5.57 MiB）
   - `NotoSansTC-Bold.ttf`（靜態單字重）：約 **7.1 MB**
   - `NotoSansTC-VariableFont_wght.ttf`（全字重可變字型）：約 **10–11.5 MB**
   - **`fonttools` / `pyftsubset` 子集化限制**：若只保留 UI 固定字元可縮到 30–600 KB，但台灣路名／店家名涵蓋上萬漢字，動態預覽卡必須使用**完整字集**（否則容易出現缺字方框 `□`），因此實務上應直接內建單一靜態 `NotoSansTC-Bold.otf`（~5.7 MB）。
2. **為何選 Pillow、不選 CairoSVG？**
   - **CairoSVG** 依賴系統 `libcairo`、`fontconfig`（Linux 常見 `fc-match` 字型匹配失敗或回退錯字重），且曾發生 **SSRF／DoS 漏洞（[CVE-2023-27586](https://nvd.nist.gov/vuln/detail/CVE-2023-27586)，2.7.0 修補）** 與 `--unsafe` XML/XXE 風險（[CairoSVG docs](https://cairosvg.org/documentation/)）。
   - **Pillow** 直接用 `ImageDraw` + `ImageFont.truetype` 繪製幾何與文字，沒有 XML 解析器與外部網址抓取風險。水平繁中排版使用 FreeType 基本引擎即可正常運作（[Pillow ImageFont docs](https://pillow.readthedocs.io/en/stable/reference/ImageFont.html)）。
3. **ARM A1 效能與快取估算**：
   - 務必以 `@lru_cache` 快取 `ImageFont.truetype()`（避開每次 2–5 ms 的檔案與 FreeType 解析開銷）。
   - 1200×630 RGB 未壓縮畫布約 **2.3 MB**（`1200 × 630 × 3` bytes）。
   - **輸出格式選 JPEG（quality 82–88）優於 PNG**：不僅編碼更快，檔案通常僅 **60–150 KB**（對 LINE 爬蟲最友善）。
   - **快取容量估算**：磁碟快取上限設 **2,000 張 × 120 KB ≈ 240 MB**，記憶體 LRU **128 張 × 120 KB ≈ 15 MB**，對 A1 的 200 GB Block Storage 與 12–24 GB RAM 毫無壓力。
   - **非同步防護**：Pillow 編碼屬於同步 CPU 工作，FastAPI 應宣告為一般 `def`（自動進 threadpool）或使用 `run_in_threadpool` 並加 `Semaphore(1)`，避免卡死 uvicorn event loop 影響 `/api/*` 查詢。

### 3.3 方案 C 細節：Cloudflare Worker 免費層評估

依 [Cloudflare Workers Limits](https://developers.cloudflare.com/workers/platform/limits/) 與 [HTMLRewriter Docs](https://developers.cloudflare.com/workers/runtime-apis/html-rewriter/)：

- **免費層硬限制**：
  - **100,000 req/day**（全帳號所有 Worker 共用，UTC 00:00 重置；超過即回傳錯誤／Error 1027 硬性擋下）。
  - **10 ms CPU time／次**（`HTMLRewriter` 採 Rust 串流實作，替換 3 個 `<meta>` 通常 < 1–2 ms；但若在 Worker 內做複雜解壓縮或大量 regex，易觸發 `Error 1102`）。
  - **128 MB RAM／isolate**。
- **與既有架構配合的利弊**：
  - 優點：可在邊緣就近改寫 HTML，搭配 CF Cache API 擋下重複爬蟲流量。
  - 缺點：需額外維護 JS/TS 程式碼與 Wrangler 部署、無法直連 `trn-rooms` 記憶體狀態、若綁定 Route 設太寬（`/*`）會把靜態資源與 API 全算進每日 10 萬次額度；付費版從 **US$5／月** 起跳，超出零成本上限。
  - 此外，目前 repo 並未把 CF 設為唯一入口（`deploy/Caddyfile` 預設剝除 `CF-Connecting-IP`，`ratelimit.py` 需設 `TRN_TRUST_CF=1` 才信任）。

---

## 四、安全性與隱私要求（必做清單）

### 4.1 防 XSS／HTML 屬性注入

- 所有寫入 `<title>` 與 `<meta property="og:*" content="...">` 的動態字串，一律使用 Python 標準庫 **`html.escape(s, quote=True)`**（[Python docs](https://docs.python.org/3/library/html.html)），會將 `&`、`<`、`>`、`"`、`'` 全部轉義為 HTML 實體。
- 採用**明確佔位符替換**（非把使用者輸入當成 `re.sub` replacement template），並先移除控制字元（`\r`、`\n`、`\x00`），且強制截斷長度（建議 `og:title` ≤ 60 字、`og:description` ≤ 120 字）。
- 若日後導入方案 B 產圖，**禁止**將使用者文字拼成 SVG/HTML 交給無頭瀏覽器或 CairoSVG 渲染。

### 4.2 防 DoS／濫用（尤其針對動態圖卡）

- **禁止開放自由文字參數**（如 `/og.jpg?title=...&desc=...`）：除了容易被拿來偽造釣魚品牌圖卡，攻擊者可無限變換字串擊穿快取耗盡 CPU 與磁碟。
- **僅接受已驗證 ID 或 HMAC 簽章**：圖卡端點僅能接受「存在的快照 ID」、「符合 `^[0-9]{4}$` 的固定模板房間代碼」，或以伺服器密鑰計算並透過 `hmac.compare_digest` 驗證的截斷 HMAC 簽章。
- **限流與併發保護**：重用既有 `backend/app/ratelimit.py` 的 `SlidingWindowLimiter`，但採 **cache-first**（快取命中直接回傳，不扣算圖額度），避免誤傷 LINE 共用出口 IP；對 cache-miss 算圖加全域併發上限（`Semaphore(1)` 或 `2`）與超額回退靜態 `og-image.jpg`。
- **磁碟快取上限**：必須設總檔數／容量上限與 LRU 清除，防止磁碟塞爆。

### 4.3 隱私紅線（對齊「免登入、不留定位紀錄」承諾）

`frontend/index.html:37` 已向使用者承諾「免登入、不留定位紀錄」。考量 LINE 爬蟲以未登入身分存取且會**長期保存快取於 LINE 伺服器**：

| 路徑 | 嚴禁寫入公開 OG 的資訊 | 允許顯示的公開摘要 |
| --- | --- | --- |
| **`/r/<code>`**（房間，4 位數代碼） | 房間是否開啟／存在（防 0000–9999 枚舉）、是否設密碼、`gps_only` 狀態、成員數量、成員名稱、任何座標或地名 | 僅依格式合法的代碼產生的固定邀請文案，例如：`og:title = "約哪見｜加入房間 1234"`、`og:description = "點開連結一起在地圖上放點，沿真實道路找出大家的折衷集合點。"` |
| **`/s/<id>`**（未來結果快照，見 `#173`） | 任何朋友的精確住家座標（lat/lng）、完整門牌地址、個人出發點名稱／座標、密碼或 token | 僅寫彙整／粗粒度資訊，例如：人數（`5 人`）、運具（`開車`/`騎車`）、集合區域或選定店家名、摘要車程（`平均 18 分・最遠 24 分`） |

> 即使在 `#173` 設計分享快照時，也應確保 `og:image`（未來方案 B）同樣不畫出個人住家座標的真實街道底圖或地址文字。

---

## 五、v2.1 推薦實作路線（最小可交付組合）

### 階段一（v2.1，立刻值得做）：方案 A

- **組成**：
  1. `deploy/Caddyfile` 新增 `@og_pages` 將 `/r/<code>`（與未來 `/s/<id>`）`reverse_proxy` 至 `127.0.0.1:8000`（附 `handle_errors` 回退靜態 `/index.html`）。
  2. `backend/app/main.py`（或獨立小模組）讀取建置後的 `index.html`，僅針對 `<title>`、`og:title`、`og:description`、`og:url` 與對應 `twitter:*` 以 `html.escape(..., quote=True)` 注入動態內容，明確輸出 `Cache-Control: no-cache`（不可變 `/s/<id>` 可設 `public, max-age=3600`）。
  3. 沿用既有 **`frontend/public/og-image.jpg`（1200×630 JPEG，149 KB）**。
  4. 補上單元測試：XSS 轉義測試、`/r/<code>` 無枚舉／不洩漏隱私測試、非法代碼 fallback 測試。
- **實際零成本帳單**：
  - 雲端／API 費用：**NT$0／月**
  - 新增 Python 套件：**0**
  - 新增字型／靜態資產：**0 MB**
  - 伺服器負擔：`< 0.5 ms` CPU／次、`~0` RAM 增量

### 階段二（v2.2，視數據決定）：方案 B（Pillow 動態圖卡）

- **觸發條件**：v2.1 上線後，透過既有 `share_copy` 事件（`frontend/src/api/metrics.ts`）確認 LINE 分享與回流有明顯量體，值得進一步提升群組點擊率（CTR）。
- **建議技術選型**：**Pillow + 單檔 `NotoSansTC-Bold.otf`（~5.7 MB）+ JPEG 輸出 + 磁碟 LRU 快取（上限 ~250 MB）+ HMAC／快照 ID 驗真 + `def` threadpool + `Semaphore(1)`**（不使用 CairoSVG）。

### 不推薦：方案 C（Cloudflare Worker）

- 目前單一主機架構下無明顯收益，卻引入額外部署維運與 100k req/day 硬上限風險；僅在未來單機被大量爬蟲打滿時再重新評估。

---

## 主要參考來源

1. [LINE Developers FAQ — Open Graph Protocol (OGP) tags used for URL previews](https://developers.line.biz/en/faq/)
2. [LINE Help — About Linespider (official search crawler)](https://help2.line.me/line/ios/)（`Linespider/1.1; +https://lin.ee/4dwXkTH`）
3. [Open Graph protocol specification](https://ogp.me/)
4. [Meta for Developers — Sharing Webmaster Crawler Guide](https://developers.facebook.com/docs/sharing/webmasters/crawler/)
5. [Meta for Developers — Sharing Best Practices (Images in Link Shares)](https://developers.facebook.com/docs/sharing/best-practices/)
6. [Meta Sharing Debugger](https://developers.facebook.com/tools/debug/)
7. [RFC 3986 §3.5 — URI Generic Syntax: Fragment](https://www.rfc-editor.org/rfc/rfc3986#section-3.5)
8. [RFC 9110 §4.1 — HTTP Semantics: URI References](https://www.rfc-editor.org/rfc/rfc9110#section-4.1)
9. [Caddyfile Matchers — `path_regexp`](https://caddyserver.com/docs/caddyfile/matchers#path-regexp)
10. [Caddyfile Directives — `encode`](https://caddyserver.com/docs/caddyfile/directives/encode)
11. [Cloudflare Workers — Platform Limits](https://developers.cloudflare.com/workers/platform/limits/)
12. [Cloudflare Workers — HTMLRewriter](https://developers.cloudflare.com/workers/runtime-apis/html-rewriter/)
13. [Oracle Cloud Infrastructure — Always Free Resources](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm)
14. [Python Standard Library — `html.escape`](https://docs.python.org/3/library/html.html)
15. [Pillow Documentation — `ImageFont`](https://pillow.readthedocs.io/en/stable/reference/ImageFont.html)
16. [CairoSVG Documentation](https://cairosvg.org/documentation/) & [NVD CVE-2023-27586](https://nvd.nist.gov/vuln/detail/CVE-2023-27586)
17. 本專案原始碼：`frontend/index.html`、`frontend/public/og-image.jpg`、`frontend/src/rooms/roomLink.ts`、`deploy/Caddyfile`、`deploy/trn-backend.service`、`deploy/trn-rooms.service`、`backend/requirements.txt`、`backend/app/rooms.py`、`backend/app/ratelimit.py`、`docs/adr/0003-self-hosted-map-rooms.md`。

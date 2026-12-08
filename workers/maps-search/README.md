# bitemap-maps-search

BiteMap 的 Google 搜尋代理（Cloudflare Worker）。前端永遠不直接拿 API key，
key 只存在這個 Worker 的 secret 裡。

## 它做了什麼

- `POST /search`：Places API (New) `places:searchText`，回結構化店名／地址／座標。
  `pageSize` 固定 5（超過 5 會跳 Pro 計費）。
- `POST /resolve`：Maps Experience agent tools `resolveMapsUrls`（免計費）把
  Google Maps 分享短網址轉成 place ID，再用 Places API 拿詳細資料。
  這取代了原本不穩的 allorigins / corsproxy.io 公用 proxy 展開。

## 為什麼不用 Maps MCP / agent-tools 的 search_places

`search_places` 回的是 AI 摘要＋place ID＋座標＋地圖連結，`PlaceView` 沒有
`displayName` / `formattedAddress`。餐廳卡片要的是結構化店名與地址，
從摘要裡猜名字不可靠，所以結構化搜尋走 Places API (New)。
MCP 留給開發時的 coding agent 用，不進 App 執行時。

## 計費（2026-12 查證，部署前請再看一次官方 pricing page）

- Places Text Search：每月 5,000 次免費，超過 $32／每 1,000 次。
  （只回 ID 的呼叫免費；我們要店名／地址所以走 Pro 計價。個人用量幾百次／月
  還在免費額度內。）
- Place Details（`/resolve` 第二步）：每月 10,000 次免費，超過 $5／每 1,000 次。
- `resolveMapsUrls` 本身免計費。

## 設定步驟

1. Google Cloud Console：開一個專案，啟用帳單。
2. API Library 啟用兩個 API：**Places API (New)**、**Maps Experience agent tools API**。
3. Credentials 建一個 API key，設 API 限制（只勾上面兩個 API），再設 budget alert。
4. 部署 Worker 並放 secret（在 `workers/maps-search/` 執行）：
   ```sh
   npx wrangler secret put MAPS_API_KEY
   npx wrangler secret put FIREBASE_API_KEY
   npx wrangler deploy
   ```
   `FIREBASE_API_KEY` 用跟 `workers/gemini-ocr` 同一個 Web API key。
5. Rate limit（可選，先做也行）：照 `wrangler.toml` 註解建立 limiter，
   把 `namespace_id` 換成真的；不換的話 Worker 照常運作，只差沒有 rate limit。
6. 前端 `.env` 加 `VITE_MAPS_SEARCH_API_URL=https://bitemap-maps-search.<你的 subdomain>.workers.dev`，
   重新 build 部署 GitHub Pages。
7. 驗收：搜一個 OSM 查不到的小店有結果；把 Worker 停掉時 OSM 備援正常；
   `npm run build` + `npm run lint` 通過。

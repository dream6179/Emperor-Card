# 皇帝牌｜E-Card 心理博弈對決

免下載、開網址即玩！皇帝、平民、奴隸的極限心理戰 1v1 網頁卡牌對決遊戲。

## 功能特色

- **純原生輕量前端**：HTML5 / CSS3 / Vanilla JS，支援 PWA 離線快取與主畫面安裝，桌面端鎖定 `100dvh` 單一視窗無捲動條、手機直式螢幕自適應防溢出。
- **單人心理戰 AI (`ai.js`)**：模擬 `0.8s ~ 2.2s` 思考延遲，第 1 回合壓低直接出王牌機率，隨剩餘手牌減少逐步提高王牌權重。
- **雙人即時連線 (`worker.js` + `wrangler.toml`)**：基於 Cloudflare Workers + `ECardRoom` Durable Object，**零資料庫**（無 D1 / KV），支援 WebSocket Hibernation 狀態恢復與 `ctx.storage.setAlarm()` 15 秒超時自動出牌；手牌與蓋牌完全由伺服器驗證，防 F12 偷看封包。
- **Web Audio API 音訊引擎 (`audio.js`)**：使用 `fetch` + `decodeAudioData` + `AudioBufferSourceNode` 搭配獨立 `bgmGainNode` 播放外部背景音樂（`assets/bgm_lobby.mp3` 與 `assets/bgm_battle.mp3`），具備 0.6 秒平滑淡入淡出、第 10～12 局決勝局 `1.06×` 動態加速，以及音檔載入失敗自動降級為程式合成低音脈動；並完整保留所有純程式合成 SFX 音效（`select`、`lock`、`tick`、`flip`、`draw`、`swap`、`win_normal`、`win_slave`、`lose`）。
- **兩段式防誤觸出牌 & 3D 翻牌動畫**：第一下點擊浮起 `16px` 並顯示「確認蓋牌」，再次點擊或按確認即鎖定；雙方鎖定後同步觸發 `rotateY(180deg)` 3D 翻牌。

## 檔案結構

```text
.
├── index.html          # 遊戲主頁（Home / Battle / Result 三視圖與彈窗）
├── styles.css          # 深石板藍灰「冷冽心理審訊室」設計系統
├── app.js              # 主控制器（單人對決、雙人同步、倒數、動畫）
├── ai.js               # 單人心理戰 AI 決策模組
├── audio.js            # Web Audio API 合成音效與懸疑 BGM
├── cards.js            # 雙重辨識幾何 SVG 徽章與 3D 卡牌建構
├── network.js          # WebSocket 連線客戶端
├── worker.js           # Cloudflare Worker 與 ECardRoom Durable Object
├── wrangler.toml       # Cloudflare Workers / DO 部署設定
├── manifest.json       # PWA Web App Manifest
├── sw.js               # PWA Service Worker（Cache-First，排除 WebSocket）
├── gen-assets.html     # 一鍵渲染並匯出 icon-192 / icon-512 / og-cover 的工具頁
├── icon-192.png        # PWA 192×192 圖標
├── icon-512.png        # PWA 512×512 圖標（支援 maskable）
└── og-cover.png        # 1200×630 社群分享預覽封面圖
```

## 部署指南

### 1. 部署後端（Cloudflare Workers + Durable Objects）

```bash
npx wrangler deploy
```

部署完成後會取得一個 Worker 網址（例如 `https://emperor-card-worker.<your-subdomain>.workers.dev`）。

### 2. 部署前端（Cloudflare Pages）

1. 將此 Repository 連結至 Cloudflare Pages（無需建置指令，輸出目錄設為 `.`）。
2. 若前端與 Worker 不同網域，請在 `index.html` 的 `<meta name="ecard-server-url" content="https://emperor-card-worker.<your-subdomain>.workers.dev" />` 填入 Worker 網址（玩家亦可在遊戲內「系統設定 → 連線伺服器設定」手動覆寫）。

## 本地預覽

```bash
python3 -m http.server 8080
```

開啟瀏覽器前往 `http://localhost:8080` 即可體驗單人 AI 對決、PWA 清單與音效系統；若需同時測試雙人連線，請使用 `npx wrangler dev` 啟動本地 Durable Object 伺服器。
# ClassChat

課堂用通訊軟體，取代上課時的 LINE 社群：學員不用在公用電腦登入自己的 LINE，打開講師給的網址、輸入名字就能加入課程群組；課程內容最後由 LLM 依固定框架整理成 HTML。

講師在自己的 Windows 電腦執行 ClassChat，學員經 Cloudflare Tunnel 連進來，不需要另外租伺服器。講師操作請看 [docs/使用說明.md](docs/使用說明.md)，已知限制見本頁最後。

## 功能

| 功能 | 說明 |
|------|------|
| 課程群組 | 只有本機講師介面能建立；每個群組有獨立網址 `https://<你的網域>/<代碼>` 與 QR Code |
| 加入群組 | 學員只填名字，加上入群密碼（講師建立時設定，沒設就直接進入）；不用註冊 |
| 聊天 | 文字、講師提示詞（附「複製提示詞」按鈕）、公告、回覆、收回、已讀數；操作仿 LINE |
| 傳檔 | 圖片、影片、任意檔案，8 MB 分段上傳（避開 Cloudflare 100 MB 上限），單檔上限 2 GB |
| HTML 直接開 | 聊天或資料夾裡的 .html／.svg 可「開啟網頁」在新分頁執行，也能下載 |
| 課程資料夾 | 每個群組自己的資料夾，只有該群組學員能看；講師用「選擇檔案／資料夾（不複製）」或貼路徑對應本機原檔，不另存一份 |
| P2P 下載 | 1 MB 分片、每片 SHA-256 驗證，同一個區網內的學員互相分享，伺服器同時從檔尾補片 |
| 課程整理 | 依 `server/summary/framework.js` 的 9 段固定框架，LLM 只寫摘要與分類，提示詞原文、檔案、連結、完整紀錄由程式產生；輸出到 `exports/` |
| 手機 | 學員可用手機瀏覽器聊天、傳圖、看資料夾 |
| 安裝成 App | 課程網址與講師介面都能安裝成獨立視窗（PWA，沒有網址列、分頁、書籤列），每個課程各自一個 App；學員第一次打開網址時在加入頁或聊天室提示列按「安裝」；邀請網址與 QR Code 帶 LINE 外開參數（`?openExternalBrowser=1`），在 LINE 裡點開時請 LINE 改用手機瀏覽器；伺服器或 Tunnel 關閉時顯示離線說明頁 |

## 系統需求

- Windows 10／11
- Node.js 22.13 以上（使用內建 `node:sqlite`；開發時用 24.13.0）
- cloudflared、一個已登入的 named tunnel，以及一個由 Cloudflare 代管 DNS 的網域
- 托盤模式需要 Python 3.12（裝在預設位置 `%LOCALAPPDATA%\Programs\Python\Python312`）
- 課程整理需要 OpenAI 相容的 Chat Completions 端點（本機 llama.cpp、vLLM、Ollama 或雲端服務皆可），在講師介面「設定」填入

## 安裝

1. 下載或 clone 這個 repo。
2. 把 `tunnel.example.json` 複製成 `tunnel.local.json`，填入：

   ```json
   {
     "tunnelName": "你的 Tunnel 名稱",
     "host": "class.你的網域.com"
   }
   ```

3. 雙擊 `tunnel-setup.bat`（只要一次），再雙擊 `start.bat`。第一次啟動會自動執行 `npm ci`。
4. 要用托盤模式時，雙擊 `tray\relink_launcher.bat` 一次。

`tunnel.local.json`、`llm.local.json`（API Key）、`公網網址.txt` 只存在本機，已列入 `.gitignore`。

## 啟動與關閉

| 檔案 | 作用 |
|------|------|
| `tunnel-setup.bat` | 第一次使用執行一次：依 `tunnel.local.json` 在 cloudflared 設定檔加入 `<網域> → http://127.0.0.1:28491`（先備份）、建立 DNS、寫入 `公網網址.txt` |
| `tray\relink_launcher.bat` | 托盤模式第一次執行一次（Python 更新後再執行）：複製 Python 3.12 的 `pythonw.exe` 為 `tray\pythonw_classchat.exe`，沒有 pystray、Pillow 才安裝 |
| `start.bat` | 有 `tray\pythonw_classchat.exe` 時啟動托盤圖示（見下表）；沒有時用主控台：第一次自動 `npm ci`，背景啟動 ClassChat，cloudflared 沒在跑就啟動它，用 Chrome 或 Edge 的 App 視窗開啟講師介面（沒有網址列，兩者都沒裝時改用預設瀏覽器） |
| `stop.bat` | 結束托盤圖示，再關閉佔用 28490／28491 的 node 行程；cloudflared 可能被其他網站共用，不會被關掉 |

托盤模式（`tray/classchat_tray.py`，pystray）：啟動時呼叫 `scripts/start.ps1 -FromTray`（同樣的 Node 版本檢查、`npm ci`、Tunnel），成功後開講師介面；ClassChat 已在執行時沿用，不重複啟動；再執行一次 `start.bat` 只會打開講師介面。

| 托盤 | 作用 |
|------|------|
| 圖示右下角的點 | 綠：執行中；橘：啟動中；灰：已停止（會跳通知）；紅：啟動失敗（通知顯示 `[錯誤]` 訊息） |
| 滑鼠停在圖示上 | ClassChat 狀態與學員網址 |
| 選單 | 開啟講師介面（點兩下圖示也可以）、伺服器與 Tunnel 狀態、重新啟動 ClassChat、開啟記錄檔資料夾、結束 ClassChat（先確認；只關 ClassChat，不關 cloudflared） |

執行紀錄在 `logs/`（server.log、server.err.log、cloudflared.log；托盤是 tray.log、tray.err.log）。

## 架構

```
講師瀏覽器 ──► 127.0.0.1:28490  講師端（只接受本機，拒絕帶 Tunnel 標頭的請求）
                                 │
學員瀏覽器 ──► Cloudflare ──► cloudflared ──► 127.0.0.1:28491  學員端（Bearer token）
                                 │
                       同一個 Node 行程、同一個 SQLite（data/classchat.db）
```

| 目錄 | 內容 |
|------|------|
| `server/` | Express 4、ws、zod；`auth.js` 權限、`hub.js` WebSocket、`files.js` 上傳下載與沙箱、`routes.js` API、`pwa.js` 安裝用的 manifest、`summary/` 課程整理 |
| `public/` | 原生 JS 前端（無建置步驟），`js/swarm.js` 是 P2P 下載，`sw.js` 只在連不上伺服器時顯示 `offline.html` |
| `public/img/` | ComfyUI 生成的圖示與插圖 |
| `scripts/` | start／stop／tunnel-setup／open-admin 的 PowerShell 本體（UTF-8 BOM），`.bat` 只負責呼叫 |
| `tray/` | 托盤程式（Python 3.12、pystray、Pillow）；`launcher.py` 先把輸出導到 `logs/tray.err.log` 再執行 |

### 權限與隔離

- 講師端只綁 127.0.0.1，另檢查 Host、Origin、`sec-fetch-site` 與 Cloudflare 標頭；經 Tunnel 打講師 API 一律 404。
- 學員端每個請求驗證 token，token 只存雜湊；「登出這台裝置」會撤銷 token。
- 上傳的 HTML 只經 `/v/` 以 CSP sandbox（不含 allow-same-origin）開啟，無法讀取 ClassChat 的登入資料。
- 講師對應的本機原檔不會被刪除，學員看不到本機路徑。
- LLM API Key 只存在 `llm.local.json`（已列入 `.gitignore`），範本是 `llm.example.json`。

## 開發

```powershell
npm ci
npm start
```

## 已知限制

下列項目只在一台電腦上驗證過，或是設計上的取捨：

| 項目 | 說明 |
|------|------|
| 跨裝置 P2P 未實測 | 只在同一台電腦的兩個分頁之間測過。教室 Wi-Fi 開啟用戶端隔離或擋 mDNS 時，下載會全部走伺服器（一樣會完成，只是不會變快） |
| P2P 只在同一個區網有效 | 沒有設定 STUN／TURN；用行動網路的學員直接從伺服器下載 |
| 手機只用桌面瀏覽器模擬過 | 沒有在 iOS Safari、Android Chrome 實機操作；長按選單、虛擬鍵盤、休眠後重連可能有問題 |
| 安裝成 App 沒有實際安裝 | 只確認 manifest 正確、瀏覽器判定可安裝；手機主畫面安裝沒有實測 |
| LINE 外開參數沒有在實機 LINE 驗證 | LINE 不支援的入口仍會開在內建瀏覽器，要學員從選單改用預設瀏覽器 |
| iPhone 主畫面 App 要重新加入 | iOS 的主畫面 App 與 Safari 分開保存資料，成員列表會多一個同名的人 |
| 托盤選單只用測試腳本模擬過 | 右鍵選單、通知、重新啟動與結束沒有實際點過；托盤有問題時可用 `stop.bat`，或刪掉 `tray\pythonw_classchat.exe` 改回主控台模式 |
| 檔案網址不需登入 | 檔案以隨機 ID 當網址，拿到網址的人在伺服器開著時不用登入就能下載 |
| 課程代碼只有 4 碼 | 沒設加入密碼的群組，猜到代碼就能加入；需要管制時請設加入密碼。移出學員不等於封鎖 |
| 學員一定要經過網際網路 | 學員端只透過 Tunnel 開放，教室斷網時無法聊天 |
| P2P 下載把整個檔案放在記憶體 | 手機下載數百 MB 影片時分頁可能被系統關掉 |
| 上傳的 HTML 讀不到相對路徑資源 | 只有單一檔案、資源內嵌或用外部網址的 HTML 能完整顯示 |
| 課程整理品質 | 只用測試群組的少量對話驗證過，沒有用一整堂課的長度跑過 |
| 多人同時上傳 | 速度取決於講師電腦的網路頻寬，30 人同時上傳沒有實測 |

## 授權

MIT。製作者：黃政文

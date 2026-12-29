# BASE-033：ungoogled-chromium 無法連結 Google Drive

> T1。不改 storage schema、manifest 權限或 context 間協定；承接
> [ISSUE-257](../../feature/ISSUE-257_dia-compat/SA_spec.md) 的 web auth 模式。

## 背景與問題

ungoogled-chromium 在編譯期做 domain substitution，把原始碼中的 `chromiumapp.org` 改寫成
`ch40m1umapp.qjz9zk`。`chrome.identity.getRedirectURL()` 因此回傳
`https://<id>.ch40m1umapp.qjz9zk/`。這個網域不存在，無法在 Google Cloud 註冊，連結時
Google 一律回 `redirect_uri_mismatch`。

上游修正 [ungoogled-chromium#4016](https://github.com/ungoogled-software/ungoogled-chromium/pull/4016)
尚未合併，且維護者對放寬 Google 網域持保留態度，不能當成時程依據。

## 方案

瀏覽器仍會攔截「它自己那個改寫後的網址」，壞掉的只有 Google 不接受這個網址。
所以在中間加一站可註冊的網址，其餘沿用 `launchWebAuthFlow`：

```
launchWebAuthFlow
  → accounts.google.com（redirect_uri = 官網 /oauth/callback）
  → 官網靜態中繼頁（#access_token=…）
  → location.replace(https://<商店版 id>.ch40m1umapp.qjz9zk/#…)
  → 瀏覽器在發出請求前攔截，回傳給擴充功能 → 既有 parseRedirect 驗證 state
```

- 只在 `getRedirectURL()` 真的被改寫時啟用，看實際網址而非品牌。Chrome、Dia、Edge、一般
  Chromium 路徑不變；上游合併後，使用者更新瀏覽器即自動回到原生路徑。
- 靜默續期（`interactive:false`）加 `abortOnLoadForNonInteractive:false` 與 15 秒上限。
  實測不加也能成功（導向在 load 完成前就開始），加上是為了不依賴這個時序。

### 排除的方案

| 方案 | 排除原因 |
|---|---|
| 彈窗 + `externally_connectable`（原始提案） | 沒有隱形的靜默續期：implicit token 約 1 小時到期，之後每小時要重登或閃一個視窗。另需新增 manifest 對外介面、`onMessageExternal`、pending state 與視窗生命週期管理 |
| Authorization code + PKCE | Google 的 Web client 換 token 需要 `client_secret`，必須有後端，牴觸本專案零後端的隱私承諾 |
| 等上游合併 | 時程不可控 |

## 安全分析

中繼頁會在 URL fragment 看到 access token（scope：`drive.appdata`、`userinfo.email`）。
使用者若開啟「同步 API 金鑰」，appData 內還有第三方金鑰與 Telegram session，須以高敏感看待。

| 威脅 | 處置 |
|---|---|
| 官網其他頁的腳本（GA、CDN）被入侵後，同源讀取中繼頁網址 | `web/_headers` 以 CSP `sandbox allow-scripts` 讓該頁成為 opaque origin。實測：無此標頭時 popup 與 iframe 都讀得到 token，有則為 `SecurityError` |
| 中繼頁被注入腳本 | `default-src 'none'`，script 只允許單一 hash；`no-transform` 阻止 Cloudflare 注入 |
| Open redirect、把 token 導給別的擴充功能 | 目標寫死為商店版 id，URL 參數無法影響 |
| CSRF、token 替換 | 沿用擴充功能端的 `state` 與 redirect origin 驗證；中繼頁不做信任判斷 |
| token 進 server log 或歷史紀錄 | fragment 不會送到伺服器；query 中的 token 一律忽略；以 `location.replace` 離開；`no-store`、`no-referrer` |

**殘餘風險**

- 隔離依賴回應標頭。若 `_headers` 沒生效，同源隔離就不存在，因此部署後必須檢查（見驗收條件）。
- 官網若被持久入侵（例如被註冊 service worker），標頭隔離可能被繞過。要消除須改用獨立子網域
  與獨立專案；官網目前沒有 service worker，評估為可接受。
- Google 文件不建議新開發使用 implicit flow。這是 ISSUE-257 既有的選擇，本案未改變。

## 影響面

- `modules/sync/`：`oauthConfig.js`（`OAUTH_RELAY`）、`webAuthFlow.js`（`resolveRedirect`）、`driveAuth.js`（注入）
- `web/`：新增 `oauth/callback.html`、`_headers`；隱私權頁與 14 語 `privacy_s2_1_li4` 加註中繼頁
- 文件：`PRIVACY_POLICY.md`、`GEMINI.md`、wiki、`google-drive-sync-setup.md`
- manifest、storage、Makefile：無變更
- 未封裝載入且 id 與商店版不同的開發版，在 ungoogled-chromium 上會直接失敗（刻意限制，同既有 id 約束）

## Test Impact

- `webAuthFlow.test.mjs`：路徑選擇、拒絕其他 id、拒絕落在中繼頁 origin 的結果、靜默參數、原生路徑不變
- `oauthRelayPage.test.mjs`（新）：CSP hash 同步、隔離標頭、固定目標、欄位白名單
- 真機（ungoogled-chromium 與 Chrome for Testing 159.0.8154.112，Linux，模擬 Google 端點）：
  互動登入、靜默續期、session 失效、取消、關窗、同源攻擊

## 驗收條件

- [x] ungoogled-chromium 上互動登入與靜默續期成功（模擬 Google 端點）
- [x] 一般 Chromium 仍送出 `chromiumapp.org`，流程不變
- [x] 同源頁面無法讀取中繼頁網址
- [ ] Google Cloud 的 Web client 已新增 `https://sidebar-for-tabs-bookmarks.taislife.work/oauth/callback`
- [ ] 部署後 `curl -sI <callback>` 的 CSP 含 `sandbox allow-scripts`
- [ ] 以真實 Google 帳號在 ungoogled-chromium 完成連結，並於一小時後確認自動續期

**上線順序**：合併並部署官網 → 檢查標頭 → 新增 redirect URI → 發布擴充功能。
標頭未確認前不要新增 redirect URI。

# Gemini CLI 設定檔

# 專案類型：這是一個 Chrome 擴充功能
project_type: chrome_extension

# 技術棧：專案使用的主要技術
tech_stack:
  framework: Chrome Manifest V3
  frontend:
    - Vanilla JavaScript (ES6+)
    - HTML5
    - CSS3
  chrome_apis:
    - chrome.sidePanel
    - chrome.tabs
    - chrome.tabGroups
    - chrome.bookmarks
    - chrome.i18n
    - chrome.storage
    - chrome.readingList
    - chrome.alarms
    - chrome.scripting
  js_libraries:
    - Sortable.js
  build_tools:
    - make
    - tools/telegram-bundle (可重現 esbuild+polyfill recipe，重建 GramJS bundle 供 TG2 offscreen 載入；產物 1.3M，不入 main)
    - tools/perf-benchmark.mjs (BASE-032 可重現 JSDOM + SortableJS 熱路徑基準測試套件，支援 --json-out 與 --compare 前後加速稽核；不入發布 zip)

# 關鍵檔案說明：各主要檔案的職責
key_files:
  - file_path: sidepanel.js
    description: "[總指揮] 應用程式進入點與總協調者。負責初始化各模組、串連瀏覽器事件監聽（特別是同步書籤與分頁關聯狀態的生命週期事件）。BASE-032：首屏獨立 storage 讀取（sectionOrder/workspaces/tags/readingListSummary）合併為單一 Promise.all 並行批次；updateTabList 接 tabUpdateScheduler 同幀／飛行中尾隨合併與 includeOtherWindows 範圍感知（本視窗事件跳過跨視窗 IPC 與重繪），tabs.onActivated 同步呼叫 applyActiveTabFast 零延遲切換並以 tabActivationSeq 防飛行中舊快照閃回，refreshBookmarks 與單一防抖管線 syncAndRefreshBookmarks 具備每輪獨立 try/catch、移除冗餘 innerHTML 清空、僅在 URL 導航或實際解除關聯分頁時觸發，且即時書籤快取採背景非阻塞寫入不擋畫面重繪。"
  - file_path: modules/uiManager.js
    description: "[UI Facade] UI 模組的入口點。作為 Facade 模式，重新匯出 `modules/ui/` 下的所有子模組功能，保持對外接口一致。"
  - file_path: modules/ui/elements.js
    description: "[UI] DOM 元素集中管理。負責匯出所有主要 UI 容器與控制元件的 DOM 引用。"
  - file_path: modules/ui/settingManager.js
    description: "[UI] 主題套用。Phase 12(批D) 精簡為 ~52 行：export applyTheme + initThemeSwitcher（載入時套用 theme/customTheme/背景；齒輪鈕改 chrome.runtime.openOptionsPage 開設定頁）。原 818 行的設定 dialog 已移除，內容遷至 options.js。"
  - file_path: options.html
    description: "[UI] 獨立設定頁（options_ui + open_in_tab）。Phase 12(批D) 新增；左側導覽 + 內容區，載入 sidepanel.css(共用元件樣式) + options.css(頁面版面) + options.js。"
  - file_path: options.js
    description: "[UI] 設定頁控制器。Phase 12(批D) 新增；左 nav 區塊，重用 customThemeManager/backgroundImageManager/rssManager/aiManager。控制項只 setStorage（不 dispatch CustomEvent，跨 context 靠 settingsBridge）。BASE-022 P2 加 routing 區（規則 CRUD/Sortable 排序/全域與 AI 開關）；BASE-024 P3 於 features 區尾端加 Auto-Archive 開關（預設關）＋閒置閾值六檔 select。Phase 13(批E) 加入「備份與同步」(Backup & Sync) 區塊 renderSync（BASE-016 N2 起共 9 區塊：外觀/語言/功能/同步/AI/RSS/快訊/快捷鍵/關於；renderNewswire=四源卡片 enable+key 遮罩欄+申請引導、金十分段多選、P0/P1/靜音規則編輯，只寫 newswireConfig/newswireKeys 到 storage.local，狀態經 newswire:status 廣播即時顯示；BASE-019 起五張源卡可收折——buildCollapsibleCard 建「標題 toggle(名稱+狀態徽章,aria-expanded/aria-controls)+body」預設收合、不持久化，tg 卡 repaint 保留展開態）：Google Drive 連線/中斷(driveAuth.connect/disconnect)、同步狀態、立即同步、每個 workspace 的同步 opt-in、可從 Drive 還原的清單、隱私說明 + Privacy Policy 連結。先同步渲染骨架再 async hydrate（isConnected 不主動觸發互動式 OAuth）。"
  - file_path: modules/ui/settingsBridge.js
    description: "[UI] 設定傳播橋。Phase 12(批D) 新增；純函式 resolveSettingChangeActions 把 storage.onChanged 變更映射成 action（套主題/背景/reload/dispatch 既有可視性事件/refreshState 刷新 state 快取），sidepanel 端 initSettingsBridge 套用，使 options page 的變更即時反映且不需 reload。Phase 13(批E) 加入 driveSyncStatus 分支：local 區的 driveSyncStatus 變更映射成 dispatch driveSyncStatusChanged 事件，供 driveSyncBadge 即時更新徽章。另有 aiProviderAuthError 分支（雲端 AI 401/403 訊號 → dispatch aiProviderAuthErrorChanged，供 toast.js 顯示節流提示）；BASE-032 新增 readingListSortOrder 分支（僅處理 local pref_readingListSortOrder 實際值變更、忽略舊版 storage.sync legacy key，派發 readingListSortOrderChanged）。"
  - file_path: modules/ui/customThemeManager.js
    description: "[UI] 自訂主題管理。負責顏色選擇器面板 UI、使用者自訂配色儲存與載入、以及 JSON 匯出匯入功能。"
  - file_path: modules/ui/backgroundImageManager.js
    description: "[UI] 背景圖片管理。負責背景圖片面板 UI、圖片儲存與載入，以及套用 CSS 背景變數。"
  - file_path: modules/utils/imageUtils.js
    description: "[工具] 圖片處理工具。提供圖片壓縮、WebP 轉換、縮放與 URL 抓取功能。"
  - file_path: modules/utils/textUtils.js
    description: "[工具] 文字工具函式庫。提供安全處理 HTML 的工具函式，如 `escapeHtml` 以防止 XSS 攻擊。"
  - file_path: modules/utils/domUtils.js
    description: "[工具] 共用 DOM 調合與高亮節點池工具。提供既有 reconcileDOM，以及 BASE-032 全域統一收斂之雙端零拆裝就地調合器 reconcileChildrenFast（先移除死節點再雙端游標對齊＋連續區段 DocumentFragment 批次插入，供分頁／他窗／書籤／閱讀清單／封存／Spotlight 共用）與無上限零 innerHTML 增量伸縮高亮節點池 createHighlightPool / renderPooledHighlight。"
  - file_path: modules/utils/colorUtils.js
    description: "[工具] 顏色工具函式庫。提供 HSL/HEX 轉換、WCAG 對比度計算以及衍生色演算法。"
  - file_path: modules/utils/urlSafety.js
    description: "[工具] RSS feed URL SSRF 驗證（PR #193）。validateFeedUrl 純函式：僅允許 http/https；黑名單擋 localhost／私網 IPv4（127/8、10/8、192.168/16、172.16/12、169.254/16、100.64/10 CGNAT、0.0.0.0）與 IPv6 保留段（^:: 前綴涵蓋 ::、::1、::ffff:v4、v4-compatible ::/96；fc00::/7、fe80）；IPv6 判斷只對含冒號的 literal 套用，避免誤擋 fc2.com 類網域。decimal/hex/octal IP 編碼靠 new URL() 正規化後被攔。兩個 fetch 入口（rssManager 直抓、offscreen fetchAndParseRssFeed）都先驗來源 URL，redirect 跟隨後再驗 response.url（擋 302 轉私網後讀取回應）。已知限制：字串比對無法防 DNS rebinding（見檔頭註解）。零 chrome/DOM 依賴可跑 unit test。"
  - file_path: modules/utils/sectionOrder.js
    description: "[工具] 側邊欄區塊排序純函式（BASE-015）。DEFAULT_SECTION_ORDER 常數與 mergeSectionOrder(stored, actual)：以 storage 偏好為序、過濾本機不存在的 id（容忍他裝置/未來區塊）、缺漏者依 canonical 序附尾；讀取端不回寫。零 chrome/DOM 依賴可跑 unit test。"
  - file_path: modules/ui/sectionOrderUI.js
    description: "[UI] 側邊欄區塊排序套用（BASE-015）。applySectionOrder 讀 storage.sync.sectionOrder，以 DEFAULT_SECTION_ORDER 為 canonical 基準 merge 後，依 data-section-id 對 #content-container 的 .panel-section wrapper 做 appendChild 重排（保留節點身分與監聽器）；initSectionOrder 另訂閱 settingsBridge 派發的 sectionOrderChanged 即時重排。排序 UI 本身在 options.js renderAppearance（Sortable 拖曳清單，只寫 storage）。"
  - file_path: modules/newswire/normalizer.js
    description: "[快訊] 純函式 normalizer（BASE-016/018）。各源 raw payload → 統一 NewsEvent：parseTree/parseFj/parseAlpaca/parseJin10/parseTgMessage＋共用 sanitizeEvent（strip HTML regex、NFKC、title 500 上限、URL 走 new URL() 驗證僅 http/https、symbols 大寫裁 20、缺 id 以 djb2 雜湊補）。金十特有：parseBeijingTime（UTC+8→epoch）、important===1→srcImportant、action!==1 忽略；Alpaca 只取 T==='n'；FJ 只取 type==='news'。TG（BASE-018）：parseTgMessage（GramJS {message,channel}→NewsEvent，date 秒×1000、t.me/<username>/<id> url、媒體無 caption→[媒體]、channelTitle 附加供徽章）。NEWSWIRE_SOURCES 含 tg。零 chrome/DOM 依賴可跑 unit test。"
  - file_path: modules/newswire/tgAdapter.js
    description: "[快訊] Telegram adapter（BASE-018 TG1/TG2b）。**在 offscreen document 執行**（GramJS 客戶端狀態機;SW 端見 tgProxyAdapter）。經 DI 注入（createClient/NewMessage 可 fake 測）;實作同一 Adapter 介面＋狀態詞彙。connect→await createClient（async,dynamic import bundle）→client.connect()→逐頻道 getEntity→addEventHandler(NewMessage{chats})→新訊息以 {message,channel} 交 onRaw。await 窗口(dynamic import)內 disconnect 會 recheck stopped 拆掉剛建的 client 收手（避免 orphan/false connected）。classifyTgError 純函式（FLOOD_WAIT 遵守秒數／fatal 分 reason:session 失效→needs-login、api_id 問題→needs-key,終止不迴圈／其餘退避）;eventChatId 對應頻道 meta。**BASE-023**:teardownClient 統一拆除捨棄的 client（destroy 優先——teleproto autoReconnect 預設開,只 disconnect 的殘骸可能自行重撥與新 client 同 auth key 併發）;disconnect() 回傳拆除 promise,重建端（tgOffscreenController）await 它串行化新舊連線。"
  - file_path: modules/newswire/tgClient.js
    description: "[快訊] GramJS 客戶端工廠（BASE-018 TG2b）。**只在 offscreen 執行**（DOM context 支援 dynamic import;MV3 SW 不支援）。createTgClient/getNewMessage 動態 import lib/telegram.bundle.js（只在建 client 時,module 快取只載一次;import() reject 時清 _modPromise 讓重連可重試）。底層 teleproto（MIT,tools/telegram-bundle）。"
  - file_path: modules/newswire/tgProxyAdapter.js
    description: "[快訊] SW 端 Telegram proxy（BASE-018 TG2b）。GramJS 在 offscreen,此 proxy 實作同一 Adapter 介面但不持有 GramJS:connect→ensureOffscreenDocument+post tg:connect{cfg};disconnect→post tg:disconnect;isAlive=lastStatus==='connected';setRemoteStatus 收 offscreen 回報狀態透傳 setStatus。ensureOffscreen 期間 disconnect 收手不 post。"
  - file_path: modules/newswire/tgOffscreenController.js
    description: "[快訊] offscreen 端 tg 控制（BASE-018 TG2b）。從 offscreen.js 抽出以可單元測。管理 tgAdapter 生命週期、generation guard（dynamic import 窗口內 disconnect 不留 orphan——與 tgAdapter 內部 stopped guard 不同層）、tg:ping 回 {alive,hasAdapter,status}。DI:post/loadAdapter/loadClient（生產動態 import tgAdapter/tgClient）。offscreen.js 一次性載入後純 delegate。**BASE-022:resolveChannel 集中於此——offscreen 是唯一被允許用 session 連線的地方**。MTProto 對同一 auth key 的併發連線會直接作廢 session(AUTH_KEY_DUPLICATED);原設計讓 options 自建短命 client 做頻道解析,與此處常駐收訊連線併發,使用者連續加幾個頻道就被踢掉 session。兩條路徑都保證同時只有一條連線:常駐連線活著→借用 adapter.resolveChannel;未啟用(無常駐連線)→臨時建 client、finally 必 disconnect。unit 以 clientBuilt===0 鎖住「借用時不另建連線」。任何需要 session 的新操作都必須走此處,勿在 options/sidepanel 自建 client。**BASE-023:重建不重疊**——connect 於 adapter 已存在時,經 teardownDone 鏈 await 舊 client 拆除完成（await 後 recheck generation）才建新連線;resolveChannel 遇 adapter 暫為 null（重建拆除窗口/剛 disconnect）也先等鏈清空再判斷,不誤建與垂死連線併發的臨時 client。spec: docs/specs/fix/BASE-022_tg-session-duplicate/、docs/specs/fix/BASE-023_tg-session-roaming/。"
  - file_path: modules/newswire/tgLoginController.js
    description: "[快訊] Telegram 登入控制（BASE-018 TG2c）。在 **options 頁**(DOM context)執行——client.start 需互動 prompt(驗證碼/2FA),GramJS dynamic import(只登入時載)。login(client.start{phoneNumber,phoneCode,password}→session.save+getMe)/logout(client.logOut 遠端撤銷)/resolveChannel(getEntity 防仿冒確認)。DI loadGramJS 可 fake 測。安全:phone/驗證碼/2FA 一律 caller(UI)透過 callback 提供,不代跑;session≈完整帳號存取權,由 caller 存 storage＋風險告示。UI 在 options.js renderTgCard。"
  - file_path: modules/offscreenManager.js
    description: "[基礎] 共用 offscreen document 生命週期（BASE-018 TG2b）。Chrome 限單一 offscreen document,RSS(DOM_PARSER)與 tg(GramJS 常駐 WS)共用同一個 → ensureOffscreenDocument 集中單例 guard(try/finally 確保建立失敗歸零可重試);hasOffscreenDocument 供 watchdog 探活。原 rssManager 內一份抽出共用。"
  - file_path: modules/newswire/dedupe.js
    description: "[快訊] L1 去重純函式（BASE-016）。createDedupeSet：in-memory Map 依插入序 FIFO 淘汰（cap 1000），種子來自 ring buffer 既有事件 id，使 SW 重啟與 Tree history replay 不重複入列。"
  - file_path: modules/newswire/rules.js
    description: "[快訊] 規則引擎純函式（BASE-016）。classify(event, rules)：mute 命中→丟棄；srcImportant（金十 important===1 類來源旗標）或 P0 詞→0；P1 詞→1；其餘 2。比對 NFKC+lowercase；DEFAULT_RULES 沿上游規格書 §6（簡繁並列）。"
  - file_path: modules/newswire/eventBuffer.js
    description: "[快訊] 事件 ring buffer（BASE-016）。新→舊 cap 300，storage.local newswireEvents 以 2s debounce 批次寫入；createEventBuffer 全 DI（仿 syncEngine），unit test 注入 fake storage/timer。"
  - file_path: modules/newswire/adapters.js
    description: "[快訊] 來源 adapter 工廠（BASE-016，四源齊備）。共用 createWsAdapter harness：每源獨立重連狀態機（computeBackoffMs 指數退避＋抖動上限 60s、連續 10 次失敗→degraded 仍續試）、ctx.fail()=憑證類錯誤終止重試等設定變更重建。Tree 免 key（選填 `login <key>` 去延遲）；FJ key 走 query string；Alpaca auth→subscribe news:['*']、error 406=連線數超限顯示 degraded、auth 錯誤→needs-key 終止；金十三步 connect→auth(secret-key)→subscribe(category/language，buildJin10SubscribeParams)。missingCreds 純函式供 feedManager 判定 needs-key。協定紀律：不送各源未定義訊息。"
  - file_path: modules/newswire/feedManager.js
    description: "[快訊] SW 編排核心（BASE-016）。單例持有各源連線；管線 raw→normalizer→dedupe→rules→eventBuffer→runtime 廣播（newswire:events/status）；newswire:getState/markSeen 訊息分派；config/keys（storage.local）變更→重建連線；keepalive 20s interval＋newswireWatchdog alarm（30s）喚醒重建；首次啟動 seed defaultNewswireConfig（來源全關＝零網路行為）。N3 加 exportLocalNewswireState/importMergedNewswireState 橋接（供 background Drive 同步鏈，import 內建 per-key canonical no-op guard）。N4 加 P0 系統通知（notifyP0：importance===0 且 prefs.notificationsEnabled 時 chrome.notifications.create，id 內嵌 event.id）＋handleNewswireNotificationClick（從 ring buffer 反查 url 開原文，耐 SW 回收）。TG2b：tg 改用 tgProxyAdapter（GramJS 移出 SW graph、在 offscreen）;watchdog 改 async,對 tg 以 tg:ping 探活;shouldReconnectTg 純函式據 **hasAdapter** 判定（無 adapter=offscreen 被 RSS 重建 adapter-less／tgConnect 失敗→重連;有 adapter 退避中 retrying/degraded→不干預,交 adapter 自癒,避免每 30s 砍退避重來加重 FLOOD_WAIT）;handleTgOffscreenMessage 收 offscreen 的 tg:raw(→管線,等 initPromise 避免 race buffer.init 丟事件)/tg:status(→proxy setRemoteStatus)。**BASE-023**:handleNewswireConfigChange 以 tgConfigIdentity 純函式（enabled/channels/keys.tg,刻意排除 updatedAt）判斷 tg 內容未變則保留既有連線——newswireConfig/newswireKeys 是粗粒度 key,改 rules/prefs/其他源 key 不再無謂拆掉 offscreen 常駐 MTProto 連線重撥（每次重撥都是同 auth key 短暫雙連線窗口）。"
  - file_path: modules/newswire/notify.js
    description: "[快訊] P0 通知內容純函式（BASE-016 N4）。isTaipeiNightSession（UTC+8 無 DST，以 epoch 算 minutes-of-day 判斷 20:20–22:35 夜盤數據帶，零 Date/Intl 依賴）；buildP0Notification（⚡/⚡夜盤 前綴＋大寫來源標籤 title＋標題 message，夜盤判斷 key 於 event.tsSource）。chrome.notifications.create 的副作用留 feedManager。"
  - file_path: modules/newswire/newswireSyncLogic.js
    description: "[快訊] 純函式 Drive 同步邏輯（BASE-016 N3，比 rssSyncLogic 簡單：固定 4 源、無 tombstone）。per-group LWW（sources.{id}/rules/prefs 各以 updatedAt 取新，pickNewer 相等時 order-independent tiebreak）；mergeNewswireState 依 prefs.syncKeys 決定 keys 去留（關→localKeys 不動、remoteKeys=undefined 使 payload scrub 遠端 keys）；buildNewswirePayload 組 newswire-sync.json；canonicalizeNewswire（object key 排序、陣列保序）供 no-op guard。keys 整包 LWW（非 per-source，ponytail ceiling 註記）。**BASE-023:keys.tg.session 為 device-local 永不漫遊**——stripTgSession 使 LWW 跑在去 session 形上（遠端 legacy session 永不落地本機、payload 一律無 session 並 scrub 遠端殘留）;本機持有 session 期間整組 keys.tg 原樣保留（session 與生成它的 apiId/apiHash 成對,不接受遠端換組——PR #219 review）;兩台裝置同用一個 session 會被 MTProto 以 AUTH_KEY_DUPLICATED 作廢,apiId/apiHash 照常漫遊給無 session 的裝置。"
  - file_path: modules/ui/newswireRenderer.js
    description: "[UI] sidepanel 快訊區塊 renderer（BASE-016 N1，BASE-017 強化）。初始經 newswire:getState 回填、即時事件收 SW 廣播 prepend（上限 300 列）；P0/P1 以 --danger/--info 左緣高亮；標題一律 textContent（不可信內容），並設 dataset.title/source 供 searchManager 過濾；點擊開原文前再驗 URL scheme；未讀徽章、暫停/繼續（pending 佇列補齊）、收合、newswireVisible 顯隱走 settingsBridge。BASE-017：快速清除鈕（發 newswire:clear、收 newswire:cleared 廣播清空）、固定高度內部捲動後未讀判定改 list.scrollTop（取代 sentinel IntersectionObserver）。BASE-032：microtask 突發批次合併為單一 DocumentFragment 插入與單次 sectionContentRerendered 派發、rowPool 列節點回收池、rowsById O(1) 已讀索引、零 ICU 整數台北時間格式化，並移除手動 scrollTop/scrollHeight 強制 reflow 補償，改交由瀏覽器原生 scroll anchoring 在未達上限與 300 列上限下穩定錨定捲動位置。"
  - file_path: modules/ui/searchUI.js
    description: "[UI] 搜尋介面。負責搜尋結果計數顯示與無結果提示的 UI 更新。"
  - file_path: modules/ui/tabRenderer.js
    description: "[UI] 分頁渲染。負責分頁與分頁群組的 DOM 結構生成與事件綁定。BASE-030 新增常駐音訊／靜音按鈕（.tab-audio-btn，依 dataset.audioState 簽章增量更新）與收合群組發聲徽章（.group-audio-indicator）。BASE-032 升級為原型 cloneNode(true) 模板、keyed 節點快取與 _state 欄位簽章跳過、共用 domUtils.reconcileChildrenFast 雙端就地調合（消除載入中點擊吞沒與鍵盤焦點遺失）、Favicon 載入完成即時重試＋30 秒退避重試（上限 3 次）＋window online 離線恢復、收合群組音訊徽章無條件同步及 applyActiveTabFast 同步快速路徑切換。"
  - file_path: modules/ui/otherWindowRenderer.js
    description: "[UI] 其他視窗分頁與群組渲染。負責顯示非當前視窗之一般瀏覽器視窗、釘選搜尋視窗標記與整併入口、收合發聲徽章及自訂視窗重新命名。BASE-032 改採原型 cloneNode(true) 模板、共用 domUtils.reconcileChildrenFast keyed 增量調合、單一容器事件委派、Favicon 載入完成＋30 秒退避（上限 3 次）＋window online 恢復與收合音訊徽章即時同步，保留背景更新時的展開狀態與鍵盤焦點。"
  - file_path: modules/ui/bookmarkRenderer.js
    description: "[UI] 書籤渲染。負責書籤列表、資料夾結構以及連結分頁面板的渲染邏輯。BASE-032 建立 keyed 節點池（cloneNode 模板＋render signature 跳過＋單調 getBookmarkRenderGeneration 世代計數）、共用 domUtils.reconcileChildrenFast 與無上限 domUtils.renderPooledHighlight 零 innerHTML 高亮節點池、非 http(s) URL hostname 快取回退、收合資料夾延遲子樹渲染與頂層陳舊快取修剪。"
  - file_path: modules/modalManager.js
    description: "[互動] 提供客製化的 `showPrompt` 和 `showConfirm` 函式，用以取代原生對話框，提升使用者體驗。BASE-022 P2 新增 showGroupPickerDialog：既有群組單選 + 新群組名稱/色票二擇一（互斥自動清除），供路由規則建立流程使用。BASE-024 P3 新增 showSnoozeDialog：四固定時段按鈕（label＋Intl 解算時刻），供稍後再看流程。"
  - file_path: modules/apiManager.js
    description: "[通訊] Chrome API 的封裝層。統一管理所有對 `chrome.*` API 的呼叫（包含書籤搜尋），方便維護與測試。ISSUE-257 起：分頁群組 wrapper 為 best-effort（失敗回 null、Dia 的 No window 或非 Chrome 連續失敗記 tabGroupsUnsupported 旗標、旗標存在時 addTabToNewGroup 短路）、能力旗標 API（isTabGroupingAvailable / isSidePanelUnavailable / resetCapabilityFlagsIfBrowserChanged，跨 context 以 storage.onChanged 失效快取）、readingList wrapper 在 API 缺席時退化為空。"
  - file_path: modules/stateManager.js
    description: "[狀態] UI 狀態管理員。集中管理如『書籤資料夾是否展開』等非同步 UI 狀態，以及『書籤-分頁』的持久化關聯狀態。BASE-032 建立同步 O(1) 雙向關聯索引（bookmarkId <-> Set<tabId/bookmarkId>）與正規化 URL -> Set<bookmarkId> 索引，無實際變更時短路 chrome.storage 寫入並回傳布林值；記憶體 bookmarkCache 預先附加不可列舉之 _lowerTitle/_lowerUrl/_domain（維持持久化 schema 不變），並支援 persistInBackground 非阻塞快取寫入。"
  - file_path: modules/dragDropManager.js
    description: "[功能] 拖曳排序模組。封裝 SortableJS 的所有邏輯，處理分頁與書籤的拖曳事件，並在拖曳分頁成為書籤時建立關聯。BASE-032 改為以 Map<HTMLElement, Sortable> 冪等重用存活容器實例、透過可變 callbacksRef 維持最新回呼、自動銷毀已脫離 DOM 之容器實例，並依 prefers-reduced-motion: reduce 即時同步 Sortable animation: 0 / 150。"
  - file_path: modules/searchManager.js
    description: "[功能] 搜尋過濾模組。多關鍵字(AND)+tag: 語法解析,過濾+<mark>反白+URL網域比對,覆蓋 tabs/其他視窗/bookmarks/readingList/newswire/archive 全區塊(BASE-025 補齊後兩者)。收合區塊有命中→search-reveal 疊加 class 蓋 display(不碰收合狀態機,清除搜尋自動復原)。監聽 sectionContentRerendered 於查詢作用中輕量重濾動態區塊。BASE-030 整合搜尋期間新開分頁豁免隱藏（notifyTabCreatedDuringSearch / getSearchExemptTabIds）。BASE-032 新增閒置空查詢 O(1) 短路、WeakMap 列中繼資料與父／祖父容器快取（跨他窗搬移群組自動重解 resolvedWindowId）、讀寫分離兩階段批次更新、共用無上限 domUtils.renderPooledHighlight 零 innerHTML 反白節點池、反向標籤索引加速 tag: 書籤過濾與 90ms 輸入合併。"
  - file_path: modules/searchHistoryStore.js
    description: "[功能] 跨介面搜尋關鍵字歷史儲存層（BASE-030，createSearchHistoryStore DI）。以 chrome.storage.local.searchHistory（LRU 上限 8 筆）搭配 storage.onChanged 即時同步 Sidepanel 與 Spotlight；無痕視窗阻擋新關鍵字寫入（允許使用者手動刪除／清除既有歷史），Spotlight 切換 spotlightOriginWindowId 時經 setSearchHistoryIncognito 動態更新（解析期間 fail-closed）。"
  - file_path: modules/ui/searchHistoryUI.js
    description: "[UI] 共用最近搜尋關鍵字膠囊列元件（BASE-030）。掛載於 Sidepanel #search-history-bar 與 Spotlight #spotlight-history-bar，支援點擊快速重搜、單筆移除、全部清除，並以 mousedown preventDefault 防失焦吞點擊。"
  - file_path: modules/utils/tabAudioUtils.js
    description: "[工具][純函式] 分頁音訊狀態判定（BASE-030）。getTabAudioState(muted > playing > silent) 與 hasPlayingAudio 群組／視窗聚合判斷，零 DOM/chrome 依賴。"
  - file_path: modules/utils/searchHistory.js
    description: "[工具][純函式] 搜尋歷史防半截字驗證（isRecordableQuery：英數 >=2 或含 CJK >=1）、LRU 去重（commitQueryToHistory / removeQueryFromHistory）與搜尋期間新分頁豁免狀態機（createSearchExemptionTracker）。零 DOM/chrome 依賴。"
  - file_path: modules/window/pinnedWindowLogic.js
    description: "[視窗][純函式] 釘選搜尋視窗與視窗整併決策核心（BASE-031）。selectPinWorkingSetTabs（排除原生 pinned 分頁、自動納入 Split View 夥伴、驗證原視窗剩餘分頁 >=1）、resolveMergeTarget（原視窗優先 → 唯一他窗直併 → 多窗挑選 → 末窗就地轉正，嚴格隔離 incognito 邊界）、sanitizePinnedGroupTitle、formatWindowPickerLabel。零 DOM/chrome 依賴。"
  - file_path: modules/window/pinnedWindowStore.js
    description: "[視窗] 釘選搜尋視窗儲存層（BASE-031，createPinnedWindowStore DI）。於 chrome.storage.session.pinnedSearchWindows 以串行化 read-modify-write（mutatePinnedWindows）維護 windowId -> {query, originWindowId, createdAt}（耐 SW 休眠重啟、瀏覽器重啟自動歸零防回收 windowId 碰撞），搭配 storage.onChanged 即時同步多視窗 Sidepanel 與背景 SW。"
  - file_path: modules/window/pinnedWindowService.js
    description: "[SW] 跨視窗拆窗與合併原子協調服務（BASE-031，僅 background 執行）。處理 pinnedWindow:extract（windows.create({tabId}) + tabs.move 零重載拆窗）、pinnedWindow:merge（驗證 incognito 邊界 → 先無損搬移分頁、成功後才清除 Workspace 綁定與釘選標記 → 預設自動收攏為同名 Tab Group → 廣播 pinnedWindow:merged 予存活目標視窗顯示 Undo Toast，避免來源視窗關閉時 renderer 終止中斷後續分組）、pinnedWindow:undoMerge（還原釘選標記或原 Workspace 綁定）。"
  - file_path: modules/ui/pinnedWindowBar.js
    description: "[UI] 釘選搜尋視窗介面控制器（BASE-031）。管理搜尋狀態列 #pin-search-window-btn、釘選視窗頂部橫幅 #pinned-window-bar（一鍵合併回原視窗、下拉選擇不分組或指定視窗、解除釘選標記）、Other Windows 整窗收入與單頁跨窗搬移動線，以及接收 pinnedWindow:merged 顯示 10 秒可復原 Toast。"
  - file_path: modules/readingListManager.js
    description: "[功能] 閱讀清單業務邏輯。管理閱讀清單 CRUD 操作、自動分組開啟的分頁（BASE-022：開分頁前先 await claimUrls 註冊 routing 豁免，防與路由引擎競速）、刪除時標記 hash 防止 RSS 重複加入、清除所有已讀功能。"
  - file_path: modules/routing/routingLogic.js
    description: "[功能][純函式] Tab Routing Rules 決策核心（BASE-022 P1）。無 chrome/Date.now，時間由參數傳入：matchRule（清單順序首中即用）、normalizeHost（www 去前綴）、isStartupRestored（瀏覽器還原分頁排除啟發式：啟動窗 10s 內自帶 URL 且無 opener）、claim 生命週期（addClaims/consumeClaim count+TTL 30s/pruneClaims）、sortRules。常數 MAX_RULES=50。"
  - file_path: modules/routing/rulesStore.js
    description: "[功能] 路由規則儲存層。chrome.storage.local 單 key routingRules {schemaVersion,rules[],tombstones}（≤50 條、刪除記 tombstone）；CRUD + reorder（重寫 order 並 bump updatedAt）+ sanitizeRuleInput 信任邊界共用；claimUrls：UI context 開分頁前送 routing:claim 給 background 並 await ack（fail-open，claim 失敗不得擋開分頁）。P4 增 exportRoutingState/importMergedRoutingState 作 Drive 同步橋接（rulesStore 對 Drive 無知，由 background routingSyncOnce 驅動，同 rssManager 分工）。"
  - file_path: modules/ui/routingRuleUI.js
    description: "[UI] 路由規則建立流程（BASE-022 P2）。promptCreateRuleForTab：右鍵選單「一律將此網站分到群組…」→ showGroupPickerDialog → addRule（網域規則）→ 立即套用一次（沿用引擎豁免：已分組/pinned 不動）→ toast + claimUndo（復原＝刪規則＋退群）。分頁右鍵選單本體在 contextMenuManager（http/https 分頁才顯示此項）。P3 增 initAiRoutingToast：監聽 SW 廣播 routing:aiGrouped（過濾本視窗）→ 可復原 toast → undo 送 routing:aiUndo；sidepanel 未開時靜默（SA D3）。"
  - file_path: modules/lifecycle/lifecycleLogic.js
    description: "[功能][純函式] 分頁生命週期決策核心（BASE-024 P1）。selectArchiveCandidates：閒置歸檔豁免鏈（pinned/群組內/active/audible/非http/lastAccessed 缺值保守不歸檔[Chrome 122+ fallback]/視窗唯一分頁——以「本輪歸檔後餘量」計算，兩候選同窗必留一）＋最舊優先＋單輪 cap 10；resolveSnoozeSlots：四固定時段（1h後/今晚20:00 已過跳明日/明天09:00/下週一09:00 週一當天跳下週）；isWakeExpired。常數 ARCHIVE_MAX_ITEMS=500。無 chrome/Date.now，時間入參。"
  - file_path: modules/lifecycle/archiveStore.js
    description: "[功能] 封存/snooze 儲存層（BASE-024）。storage.local 兩 key：archivedTabs（newest-first、FIFO 500）/snoozedTabs；CRUD 全走 setStorageStrict——FR-1.04/4.02 的「先寫後關」依賴寫入失敗可觀測（reject 時呼叫端不得關分頁）。SW 與 sidepanel 共用。"
  - file_path: modules/lifecycle/lifecycleEngine.js
    description: "[Service Worker] 生命週期引擎（僅 background 載入，BASE-024 P1）。lifecycleHeartbeat 常駐 30min alarm（ensure 僅於不存在時建立——重建會重置週期，SW 頻繁喚醒會無限延後）：sweep 過期 snooze（兜底 FR-4.04）＋掃描歸檔（開關關閉只停掃描）；歸檔「批次寫入成功→逐一關閉→關閉失敗補償移除」、喚醒「先開分頁→後刪記錄」——雙向維持 URL 任一時刻至少存在一處；lifecycleWake_<id> one-shot 喚醒＋snooze:<tabId> 通知（點擊聚焦，通知分派鏈以 prefix 認領）；廣播 {type:'lifecycle:archived'} 供 sidepanel toast。全 SW 端操作經單一 serialize 鏈（PR #220 review：archiveStore 為無鎖 RMW）。P2 起為兩 key 的**唯一寫者**：sidepanel 寫入一律走 lifecycle:removeArchived/clearArchived/wakeNow/cancelSnooze 訊息進同一鏈（cancelSnooze＝轉封存，add 先於 remove）。閾值寬容讀取任何正數＝E2E 天然縫隙。onAlarm 分支在 background.js dispatcher（fall-through 事故防範）。"
  - file_path: modules/ui/contextMenuManager.js
    description: "[UI] 分頁右鍵選單（與書籤用 bookmarkContextMenu 分離）。手工組 .custom-context-menu，項目依序：Copy URL、加入閱讀清單（chrome:// 過濾、已存在 disabled）、「一律將此網站分到群組…」（BASE-022，http/https 限定→routingRuleUI）、「稍後再看…」（BASE-024 P3，http/https 限定→archiveRenderer.promptSnoozeTab）。E2E 以 i18n label 尋找項目（勿依賴順序/數量）。"
  - file_path: modules/ui/archiveRenderer.js
    description: "[UI] 封存區 renderer（BASE-024 P2）。#archive-section：snooze 項置頂（時鐘 badge=formatWakeTime，點擊=提前喚醒、刪除鈕=取消轉封存）＋封存項（相對時間，點擊=還原開分頁、hover 刪除）；header 數字 badge（>99→99+）、清空需 confirm、收合存 sync archiveCollapsed；三條件全空（封存空∧snooze空∧開關關）整塊隱藏（SA D1）。**只讀 store**——所有寫入送 lifecycle:* 訊息給 SW 單一寫者；storage.onChanged（local 兩 key + sync 開關）debounce refresh；lifecycle:archived 廣播→整輪復原 toast（claimUndo）。P3 增 promptSnoozeTab（右鍵入口流程）：showSnoozeDialog 四時段 → lifecycle:snooze 訊息、**ack ok 才關分頁**（fail-CLOSED——與 routing claim 的 fail-open 相反，資料遺失防線要求）。BASE-032 改採 keyed DOM 節點池（cloneNode 模板＋簽章增量修補＋陳舊 ID 回收），保留焦點並維持 sectionContentRerendered 契約。"
  - file_path: modules/utils/timeUtils.js
    description: "[工具][純函式] 時間格式化（BASE-024 P2，repo 首個共用時間 util）。formatRelativeTime（分/時/天級，i18n 帶參 key timeMinutesAgo 等）、formatWakeTime（今天→HH:mm、明天→wakeTomorrow($1)、其餘→Intl 短星期+時刻）；now 與 getMessage 皆入參可單元測試。"
  - file_path: modules/routing/routingRulesSyncLogic.js
    description: "[功能][純函式] 路由規則跨裝置合併邏輯（BASE-022 P4，比照 rssSyncLogic 契約：無 chrome/Date.now、時間由 now 傳入、對固定 now 交換律+冪等）。單檔 routing-rules-sync.json：per-rule updatedAt-LWW（平手 JSON 字串序決定性 tiebreak）、tombstone deletedAt≥updatedAt 隱藏（較新編輯復活）+ union + GC 60d、合併後依 (order, createdAt) 重排；buildRoutingRulesPayload（頂層 updatedAt/deviceId 為簿記）、canonicalizeRoutingRules/routingStatesEqual（no-op write guard，比 identity 子集）、isRoutingSchemaTooNew（較新 schema 跳過該輪、拒絕降級回寫）。已知天花板：雙裝置同時 reorder 收斂 per-rule 近似解。"
  - file_path: modules/routing/routingEngine.js
    description: "[Service Worker] 路由引擎（僅 background 載入，BASE-022 P1）。tabs.onCreated/onUpdated 偵測分頁首次 http 導航（免 webNavigation 權限），依規則入群/建群；豁免鏈：claim（onCreated 以 pendingUrl 綁定，redirect-proof）→ 無 candidate 不路由（僅路由引擎在場時出生的分頁）→ 全域開關 → 啟動還原排除 → 已分組/pinned。暫態集中單一 chrome.storage.session key routingSessionState，單一寫者 + promise chain 序列化（SW 終止喚醒一致、瀏覽器重啟歸零）；規則與開關快取以 storage.onChanged 失效。每分頁最多判定一次、手動拖出永不搬回。P3 增 AI Auto Routing 分支（opt-in aiAutoRoutingEnabled）：規則未命中時 decideAiRouting 決策 join（存活 AI 群組直接入、並更新 lastNav 維持連續性語意）/create（回溯納入前一分頁，需 live re-check）/none；建組以網域為暫名＋隨機色，AI 命名走 fire-and-forget scheduleAiNaming（不阻塞 mutate chain、寫入前 re-check 暫名防覆寫手動改名、AI 不可用保留網域名）；廣播 routing:aiGrouped 給 sidepanel toast；routing:aiUndo 以 groupId 查詢現任成員整組解散（join 進來的也算）＋記 30min 冷卻；tabGroups/windows onRemoved 清 aiGroups 映射。"
  - file_path: modules/rssManager.js
    description: "[功能] RSS 訂閱管理。訂閱清單存 chrome.storage.local（自 sync 遷入，rssMigratedFromSync 旗標；updatedAt 為跨裝置合併鍵）、chrome.alarms 排程抓取、hash 去重、自動加入閱讀清單、手動立即抓取。hash/lastFetched 寫入改序列化 read-union-write（hashWriteChain / persistLastFetched，修陳舊快照全表覆寫的去重失效 bug）；storage.onChanged 刷新跨 context in-memory 快取；removeSubscription 寫 rssTombstones；exportLocalRssState/importMergedRssState 為 Drive 同步橋接（rssManager 對 Drive 無知，由 background 驅動）。SW context 的 fetch+parse 委派改用共用 modules/offscreenManager.js 的 ensureOffscreenDocument（與 tg 共用單一 offscreen document,TG2b）。fetchRssFeed 進入點先經 modules/utils/urlSafety.js 驗證 feed URL,redirect 跟隨後再驗 response.url（PR #193）。"
  - file_path: modules/rss/rssSyncLogic.js
    description: "[功能][純函式] RSS 狀態跨裝置合併邏輯（set-union / id-merge，非 workspace 的 rev 模型）。mergeRssState（hashes union+cap、subs 依 id 合併 updatedAt-LWW + lastFetched-max、tombstone deletedAt≥updatedAt 排除 + union + GC 180d）對固定 now 交換律+冪等（no-op write guard 收斂前提）；mergeHashesForWrite、capHashes、nextTimestamp(Lamport-lite)、canonicalizeRssState/rssStateEqual。MAX_STORED_HASHES=5000。"
  - file_path: modules/ui/readingListRenderer.js
    description: "[UI] 閱讀清單渲染。負責閱讀清單項目的 DOM 生成、事件處理（點擊/刪除/切換已讀）、展開收合、鍵盤導航、新項目標籤、排序功能 (日期/標題)。BASE-032 改採 URL keyed DOM 節點池、cloneNode 模板、共用 domUtils.reconcileChildrenFast、首次渲染先 await 排序偏好（避免初始順序閃動，後續暖渲染走記憶體快取並經 settingsBridge readingListSortOrderChanged 即時同步）與焦點連續性保護。"
  - file_path: modules/icons.js
    description: "[UI] Icon 系統(M3)。以 Material Symbols Outlined(viewBox 0 -960 960 960, fill=currentColor)集中管理；ICONS map(~40 icon)+ renderIcon/renderIconEl/hasIcon helper;既有 *_ICON_SVG 常數沿用同名匯出(改以 Material Symbols 重繪)。全 UI emoji 圖示改用此系統(inline SVG via innerHTML)。"
  - file_path: modules/aiManager.js
    description: "[AI] AI 功能總 façade + 供應商路由。builtin 走 Chrome 內建 LanguageModel (Prompt API) 與 Summarizer API，雲端走 modules/ai/providers/；提供 tab grouping、頁面摘要 (summarizePageStreaming)、AI 群組自動命名 (generateGroupName)、AI tab cleanup 建議 (generateCleanupSuggestions)、reading-list 摘要 (summarizeText)、自然語言搜尋 reranker (runPrompt)、網頁導讀 (generatePageDigest)、輸入字元預算 (getInputCharBudget)。"
  - file_path: modules/ai/providerSettings.js
    description: "[AI] AI 供應商設定儲存層。單一 key aiProviderSettings 存 chrome.storage.local（API key 屬敏感資料不進 sync）；activeProvider + 各家 {apiKey, model, baseUrl}，切換供應商保留各家設定，無儲存值即為 builtin 預設。"
  - file_path: modules/ai/providers/
    description: "[AI] 雲端供應商 client（gemini / anthropic / openaiCompat / ollama + index registry + httpUtils）。統一介面 buildChatRequest/parseChatResponse/parseStreamLine（純函式）、chat、chatStream（原生串流：SSE 或 NDJSON，經 httpUtils readStreamLines/consumeStreamText）、testConnection；anthropic 帶 dangerous-direct-browser-access header 且不送 temperature；ollama 網路錯誤回報 code:'network' 供 UI 顯示 OLLAMA_ORIGINS 提示。"
  - file_path: modules/ai/jsonExtract.js
    description: "[AI] 模型輸出 JSON 抽取純函式 (extractJsonArray/extractJsonObject)。容忍 markdown code fence 與前後綴散文；集中原 aiManager/nlSearch 重複的 inline regex。"
  - file_path: modules/ui/pageReaderUI.js
    description: "[UI] 網頁導讀 (Page Reader)。一鍵擷取當前分頁文字（依供應商預算截斷）→ aiManager.generatePageDigest → modal 顯示 TL;DR + 重點清單；toggle pageReaderVisible（sync）控制按鈕可見性。"
  - file_path: modules/ui/aiGrouperUI.js
    description: "[UI] 智慧整理介面。負責處理未分類分頁的讀取、呼叫 AI、執行群組化，以及 Undo 復原流程（Toast 顯示/隱藏已抽至 modules/ui/toast.js 共用）。"
  - file_path: modules/ui/toast.js
    description: "[UI] 共用 Toast（自 aiGrouperUI 抽出）。showToast/hideToast 操作 sidepanel.html 的 #toast-* DOM；另提供 initAiProviderErrorToast：監聽 aiProviderAuthErrorChanged 顯示雲端 AI 授權失敗提示（60 秒 cooldown 防洗版）。BASE-022 P2：undo 按鈕改為 claimUndo 單一擁有者模式（最後聲明者贏，hide/無 undo toast 時清除）——修多功能共用 #toast-undo-btn 時舊 undo 狀態誤觸他功能 handler 的干擾（aiGrouperUI 已遷移）。"
  - file_path: modules/ui/aiCleanupUI.js
    description: "[UI] AI Tab Cleanup 介面。Phase 4b 新增；在 Smart Group 旁顯示 🧹 按鈕，inline section 展示 AI 建議的可關閉分頁清單（預設不勾選 + 全選控制；降低雲端模型下 prompt-injection 誤關分頁的影響面）。Phase 12(批B) 每列加 tab group badge（彩色圓點 + 群組名，未分組不顯示），用 resolveTabGroupBadge 判定。"
  - file_path: modules/ui/hoverSummarizeManager.js
    description: "[功能] Hover Summarize 核心邏輯。管理 2 秒 debounce、AbortController 取消、chrome.scripting 文字擷取、aiManager.summarizePageStreaming 摘要（builtin 與雲端皆原生串流）、記憶體快取；hover 時暫時移除分頁列原生 title（透過 hoverTooltip.suppressAnchorTitle），避免瀏覽器內建 tooltip 疊住摘要。BASE-032 新增 document/window 被動捲動與範圍感知內層捲動（僅在捲動容器包含當前 hover 列時觸發，忽略無關之 #newswire-list 內層捲動）即時取消計時器與隱藏氣泡、同列子節點 mouseover/mouseout 去重及 api.getTab 封裝呼叫。"
  - file_path: modules/ui/hoverTooltip.js
    description: "[UI] Hover Summarize 的 Tooltip UI 元件。提供 show/hide/updateStreamChunk 與 suppressAnchorTitle/restoreAnchorTitle（暫存並移除 anchor 的原生 title 屬性，還原時復原）API，含 shimmer 載入動畫與 glassmorphism 樣式。BASE-032 改為零 innerHTML 子節點參照快取、先讀座標後批次寫入 DOM 單趟定位，並支援 hideImmediately / isHoverTooltipActive 供捲動守門。"
  - file_path: spotlight.html
    description: "[UI] Spotlight 搜尋彈窗頁面。以置中彈窗形式呈現，由 Cmd+Shift+K 快捷鍵（commandOpenSearch）開啟；連結 sidepanel.css（共用元件樣式）+ spotlight.js（ESM 入口）。無獨立 CSS 檔案。"
  - file_path: spotlight.js
    description: "[UI] Spotlight 頁面的 ESM 入口。初始化 spotlightController，串連搜尋 UI 與資料層；prod build 由 esbuild bundle + minify。"
  - file_path: modules/spotlight/spotlightController.js
    description: "[功能] Spotlight 搜尋控制器。管理置中搜尋彈窗的生命週期（開啟/關閉）、輸入處理、結果渲染，以及透過 panelBridge 與 sidepanel context 溝通。BASE-032 升級為 O(1) 方向鍵選取切換（含跨平台 Ctrl+N/P——TYPE_APP_POPUP 視窗無瀏覽器保留快捷鍵衝突——與 PageUp/Down）、rAF 合併 scrollIntoView、共用 domUtils.reconcileChildrenFast 與 keyed 列節點池重用（零圖示閃爍、零 innerHTML、動態 subtitle 重掛載）。"
  - file_path: modules/commandPalette/searchContext.js
    description: "[功能] Spotlight 來源視窗上下文與會話快取失效協調器。儲存 Spotlight 啟動時的「來源 normal 視窗 id」（setOriginWindowId / getOriginWindowId）；BASE-032 新增分域單調版本計數（tabs/bookmarks/readingList/workspaces/actions/tags）與 Chrome 事件選擇性失效監聽（ensureSpotlightSessionListeners，含 tabs.onReplaced）。"
  - file_path: modules/commandPalette/panelBridge.js
    description: "[通訊] Spotlight → sidepanel 橋接器（非 runtime messaging）。requestPanelAction 將 UI 類動作以 chrome.storage.session 旗標 pendingPanelAction 寫入並 sidePanel.open(來源視窗)，交由 sidepanel.js 的 consumePendingPanelAction 在正確 context 執行；openUrlInOrigin / resolveTargetWindowId 負責在來源 normal 視窗開分頁。ISSUE-162 WP3:旗標帶定址 windowId + ts,純函式 classifyPendingAction(execute/ignore/expired)守門——非目標視窗的 panel 不消費(防錯窗執行/雙重執行),TTL 15s 過期丟棄,sidePanel.open 失敗主動清旗標。"
  - file_path: modules/commandPalette/dataProvider.js
    description: "[功能] Command Palette / Spotlight 資料源。Phase 5 新增；聚合多個 source 的搜尋結果與分組顯示邏輯供獨立 Spotlight 彈窗（Cmd+Shift+K）使用。BASE-032 新增工作階段記憶體候選語料庫（預計算 _lowerSearchText）、前綴增量收斂與單調 corpusBuildEpoch 查詢快取失效，在消除逐字輸入重複 Chrome IPC 的同時 100% 維持 BASE 比對與命中位置排序語意。"
  - file_path: modules/commandPalette/actions.js
    description: "[功能] Command Palette 動作集合。Phase 5 新增；包含 new tab / smart group / AI cleanup / workspace 管理等可執行動作。"
  - file_path: modules/commandPalette/nlSearch.js
    description: "[AI] 自然語言搜尋。Phase 8b 新增；使用 Chrome Prompt API 作 reranker（非 filter），透過 preFilterByQuery 用 indexOf scoring 降低候選後再送 LLM。"
  - file_path: modules/workspace/workspaceManager.js
    description: "[功能] Workspace 業務邏輯。Phase 6 新增、Phase 9 重構儲存架構；分離 metadata (chrome.storage.sync, 8KB/key 限制) 與 tabSnapshot (chrome.storage.local)，含 legacy windowNames 一次性遷移與 onChanged 跨裝置同步。Phase 12(批C) 快照捕捉 tab group(groupKey/title/color)、切換時 best-effort 重建 group（純函式 buildSnapshotFromTabs / clusterCreatedTabsByGroup）。Drive sync (批E) 新增 isWorkspaceBound(查 windowWorkspaceMap 是否綁定) 與 applyRemoteWorkspace(把 Drive 拉回的 workspace 寫入本地，不開分頁、不 bumpRev、rev/updatedAt 直接取自 remote)。M3 重構:icon 改存 Material Symbols icon-id(PRESET_ICONS),resolveWorkspaceIcon 相容舊版 emoji(icon-id→SVG/舊 emoji→跳脫文字),isValidWorkspaceIcon 守衛接受 icon-id 或 <=4 emoji。Arc 切換改版:switchWorkspace 改為非破壞性 focus-or-open(聚焦既有綁定視窗或開新視窗還原快照,不再 hibernate 原視窗、Untitled 救援路徑移除);新增 findLiveWindowForWorkspace 與重啟重綁定純函式 normalizeUrlForMatch/scoreSnapshotSimilarity/matchWindowsToWorkspaces(greedy 1:1);snapshotIntoWorkspace 加入內容相等跳過(省 sync 配額/防多餘 Drive push)與空快照防護(防視窗拆解途中清空)。BASE-022:switchWorkspace 還原前先 claimUrls 整批快照 URL(routing 豁免,防還原分頁被路由引擎搶分組)。Storage schema v2(ISSUE-162 WP1):per-id keys(sync wsMeta_<id> 身分/local wsSnap_<id> {tabs,rev,updatedAt}),rev 移入 local 使快照路徑零 sync 寫入;writeSnapRecord read→merge→write(各 context 只覆寫自己擁有的欄位,雙 mirror 不互踩);windowWorkspaceMap 一律走 mutateWindowMap(delta 合併,嚴禁全表 persist——debounced reload 換掉 module map 後全表寫會清空綁定);migrateLegacyToV2 一次打通 Phase6/v1→v2(成功後刪 legacy sync key 防混版互寫,local 備份保留);matchWindowsToWorkspaces 增 margin 0.15 防破壞性誤綁;applyRemoteWorkspace 增 keepLocalSnapshot(live-bound 保留本地 tabs、採納遠端 rev);setActiveWorkspace 單一綁定不變式 + touch 參數。spec: docs/specs/fix/ISSUE-162_workspace-persistence/。"
  - file_path: modules/workspace/workspaceLifecycle.js
    description: "[Service Worker] Workspace 生命週期(背景常駐,僅 background 載入)。三職責:(1) 對所有已綁定視窗作 tab/tabGroup 事件驅動的去抖(2s)持續快照——不再依賴 sidepanel 開啟;(2) windows.onRemoved 清除該視窗綁定(防 id 回收造成 stale 綁定復活);(3) runtime.onStartup 後(2.5s settle + 8s 重試一次)以「視窗分頁 URL ↔ 工作區快照」相似度(門檻 0.6)自動重綁 session restore 視窗,解決重啟後變『無工作區』。每個 async 進入點先 initWorkspaces() 刷新 SW 端 in-memory mirror(跨 context 寫入防 stale)。"
  - file_path: modules/workspace/workspaceUI.js
    description: "[UI] Workspace 切換器與管理介面。M3 重構後:工作區列為單一 #workspace-switch-btn(名稱置中、無 emoji)→開管理 dialog;rename/delete/cloud 用 Material Symbols。Arc 切換改版:performSwitch 非破壞性(focus-or-open)、移除確認對話框與 unbound auto-save;auto-snapshot/window cleanup/prune 全部移至 workspaceLifecycle.js(background);initWorkspaceUI 接受 onWorkspacesChanged callback,workspace storage 變更時供 sidepanel 連動刷新 Other Windows 標題(顯示工作區名稱)。BASE-021 新增 handleOverwrite(以目前視窗覆蓋既有工作區):按鈕只在該工作區未綁定本視窗時顯示,**先 setActiveWorkspace 再 snapshotIntoWorkspace**(順序不可換——未綁定的空窗期會讓 Drive pull 的 keepLocalSnapshot 失效而回捲覆蓋成果);寫入前先以 buildSnapshotFromTabs 預算快照,因 snapshotIntoWorkspace 對「空快照擋下/內容相同跳過/實際寫入」都回傳同一個 ws 無法分辨,預算同時供確認框顯示 N→M 分頁數並攔截全 chrome:// 視窗的靜默無效。spec: docs/specs/feature/BASE-021_workspace-overwrite/。"
  - file_path: modules/sync/syncProvider.js
    description: "[同步] SyncProvider 介面定義（版本化 KV：isConnected/list/read/write/remove，read/write 帶 server version 樂觀鎖）。Phase 13(批E) 新增；提供 NoopSyncProvider（同步關閉時的 inert 預設，全部安全 no-op，保留 local-only 行為）與 createFakeSyncProvider（純 Map 記憶體模擬 + __failNext 故障注入，供單元/整合測試在 Node 跑、無 chrome/fetch/OAuth 依賴）。"
  - file_path: modules/sync/driveAuth.js
    description: "[同步] Google Drive auth facade（ISSUE-257 WP2 改制）。連結當下依 userAgentData 品牌決定並持久化 driveAuthMode：chrome（Google Chrome 的 chrome.identity.getAuthToken，瀏覽器帳號層快取 token）| web（其他 Chromium 品牌如 Dia，走 webAuthFlow 的 launchWebAuthFlow implicit grant）。Chrome 絕不落入 web 模式；web 模式 isConnected = 本機有授權記錄（即使過期），續期由 getToken(false) 節流靜默處理、失敗交給引擎寫 needs-auth；401 依模式 flush 後重試一次。createDriveAuth 可注入（單元測試），對外函式名不變（getToken/isConnected/connect/disconnect/authedFetch + getAuthMode/getAccountEmail）。"
  - file_path: modules/sync/webAuthFlow.js
    description: "[同步][純函式+DI] launchWebAuthFlow implicit grant（ISSUE-257 WP2）。buildAuthUrl / parseRedirect（只認 fragment、驗證 state 與 redirect origin、expires_in 邊界與上限）純函式；createWebAuthFlow 注入 identity/storage/now/fetch：connectInteractive（prompt=consent，取 userinfo email）、getValidToken（過期才靜默續期，prompt=none + login_hint，single-flight、每 5 分鐘最多一次、寫回前重讀防 disconnect 競態）、clearAccessToken（401 後）、disconnect（POST body revoke）。resolveRedirect（BASE-033）：瀏覽器的 getRedirectURL 若被 domain substitution 改寫（ungoogled-chromium 系），redirect_uri 改用官網中繼頁、靜默流程加 abortOnLoadForNonInteractive:false；看實際網址而非品牌，上游修好即自動回到原生路徑。token 絕不進 log / error。"
  - file_path: modules/sync/oauthConfig.js
    description: "[同步] Web application OAuth client id（與 manifest oauth2.client_id 同專案；redirect URI 註冊商店版 id 的 chromiumapp.org 與官網 /oauth/callback）、userinfo.email scope、OAUTH_RELAY 中繼設定（BASE-033；中繼頁為 web/oauth/callback.html，安全標頭在 web/_headers）。email scope 只在 Web 授權 URL 要求、不進 manifest，避免既有 Chrome 使用者授權快取失效。"
  - file_path: modules/utils/browserCapabilities.js
    description: "[工具][純函式] 瀏覽器品牌偵測與每裝置能力旗標（ISSUE-257）。parseBrowserInfo 以 navigator.userAgentData.brands 判斷是否為 Google Chrome（UA 字串與 Chrome 相同不可用；brands 缺席保守視為 Chrome）；classifyTabGroupFailure 只認 Dia 的 \"No window\" 或非 Chrome 連續 ≥2 次非暫時性失敗（isTransientTabGroupError 排除 No tab with id / cannot be edited）；decideActionClick（noop/open/close/options）；createCapabilityStore 以注入 KV 存 tabGroupsUnsupported / sidePanelUnavailable（含 brand / majorVersion / reason），品牌或主版本變更時自動重置。"
  - file_path: modules/sidePanelEntry.js
    description: "[SW][DI] 非 Chrome 品牌的側欄入口（ISSUE-257 WP0）。建構時同步註冊 sidePanel.onOpened/onClosed；init 關閉 openPanelOnActionClick；action.onClicked 以記憶體鏡像同步決策並在 user gesture 內呼叫 sidePanel.open，等 onOpened 3 秒確認；open 被拒（非 gesture 類）或未確認 → 記 sidePanelUnavailable（含 reason）並開 options 說明；同視窗 pending 中的再次點擊忽略；close 失敗重設狀態。Chrome 完全 no-op。"
  - file_path: modules/prefs/prefsStore.js
    description: "[設定] 偏好設定 per-key 本機 store（ISSUE-257 WP3）：19 個偏好各一筆 storage.local pref_<name> = { v, t }（值與 Lamport 時戳同筆，避免多 context 整包覆寫）。defaults 永不落地（缺席 = 無主張）；一次性自 storage.sync 做種（只對實際存在的 key、t=0、寫前重讀不覆蓋本機、不刪 legacy key、sync 讀取失敗不阻斷）；setPref 同值不寫；exportState 只含既有記錄；importMerged 只寫差異並沿用遠端 t。getPrefsLike / setPrefsFromObject 為舊 getStorage('sync', …) 呼叫點的 drop-in。"
  - file_path: modules/prefs/prefsSyncLogic.js
    description: "[設定][純函式] 偏好設定 Drive 合併核心：per-key LWW（t 大者勝、同 t 以穩定字串字典序決勝、缺席 = 無主張），未知 key 原樣通過（向前相容）、filterToAllowlist 只在套用本機時過濾；交換律 + 冪等；isPrefsSchemaTooNew。"
  - file_path: modules/prefs/prefsSync.js
    description: "[設定] runPrefsSync 一個同步週期（讀 settings-sync.json → 合併 → 只寫差異，≤2 週期收斂；遠端 schema 較新只讀不寫）。background.js 的 prefsSyncOnce 以 single-flight 包裝；fake provider 端到端測試。"
  - file_path: modules/utils/lamportClock.js
    description: "[工具][純函式] nextTimestamp(known, now) Lamport-lite 單調時戳，RSS / prefs / reading list 同步共用（自 rssSyncLogic 抽出，該處 re-export）。"
  - file_path: modules/readingList/readingListSyncLogic.js
    description: "[閱讀清單][純函式] 閱讀清單 Drive 合併核心（ISSUE-257 WP4）：url 鍵 LWW（updatedAt 大者勝、同 t hasBeenRead:true 優先）、tombstone（先 GC 再排除以保冪等、deletedAt ≥ updatedAt 排除、較晚編輯復活）、diffReadingList 的 remove 只收 tombstone 命中的 url、tombstoneTimestamp = max(now, prev+1)；now 非有限數字即丟錯。"
  - file_path: modules/readingList/readingListSyncStore.js
    description: "[閱讀清單][SW][DI] 閱讀清單同步側車：app 控制的 Lamport updatedAt（readingListSyncMeta）與 tombstones（readingListTombstones），SW 頂層同步註冊 onEntryAdded/Updated/Removed；echo 守衛（含 5 秒 TTL）讓引擎自身的寫入不被當成使用者編輯；側車寫入經單一 promise chain 串行化；applyMerged 末端重讀側車，只採用未失敗且不比本機新的 stamp（同步期間的使用者編輯 / 刪除不被覆寫）；未見過的既有項目以 updatedAt 0 做種。"
  - file_path: modules/readingList/readingListSync.js
    description: "[閱讀清單] runReadingListSync 一個同步週期（讀 reading-list-sync.json → 合併 → diff 套用 chrome.readingList → 只寫差異）；background.js 的 readingListSyncOnce 以 single-flight 包裝。"
  - file_path: modules/sync/syncLogic.js
    description: "[同步] 純函式同步決策核心。Phase 13(批E) 新增；無 chrome/fetch/Date/Math.random/模組狀態，時間一律由 now 參數傳入，可在 Node 全量單元測試。含 decideSync(3-way：須兩端皆超過 baseRev 才算 conflict，避免乾淨 fast-forward 被誤判)、resolveConflict(rev-LWW + deviceId 字典序 tiebreak，loser 永不丟棄→保留為 conflicted copy ws_<id>.conflict-<loserDeviceId>.json)、decidePull、reconcile(union 三方對賬)、coalesceQueue(每 workspace 收斂單一 op，delete 為終態)、tombstonesToGC(grace window 過期墓碑)、isSchemaTooNew(遠端 schema 較新時不回寫降級)。"
  - file_path: modules/sync/googleDriveProvider.js
    description: "[同步] Drive v3 appDataFolder 的 SyncProvider 實作。Phase 13(批E) 新增；用注入式 authedFetch/isConnected（預設取自 driveAuth，測試可換 mock fetch），對 app-private、使用者不可見、解除安裝即自動清除的 appDataFolder 做 list/read(alt=media + version metadata)/write(multipart 建檔 / media PATCH 更新)/remove(404 視為冪等已刪)；name→fileId 快取；只負責建請求/解析/非 ok 拋錯，backoff/quota 分類交給引擎，絕不記錄 token 或完整檔案 body。"
  - file_path: modules/sync/syncEngine.js
    description: "[同步] 同步引擎（編排核心）。Phase 13(批E) 新增；以 DI 驅動 syncLogic 純函式對 SyncProvider 做 push/pull/衝突物化/tombstone GC。所有外部效果（provider I/O、本地 workspace 狀態、佇列、now、deviceId）一律經 deps 注入，引擎本身不碰 chrome/fetch/Date/crypto → 整合測試可直接對 FakeSyncProvider 端到端跑。disk-first 佇列冪等；remote 權威來源採 provider.list() + 逐檔讀（index 僅 advisory 優化）；所有衝突/排序決策用 payload 的 app-controlled rev、非 Drive server version。"
  - file_path: modules/ui/driveSyncBadge.js
    description: "[UI] sidepanel 同步狀態徽章。Phase 13(批E) 新增；非侵入式指示器置於 workspace 切換器旁，唯讀（連線/opt-in 控制在 options Sync 區塊）。純函式 resolveBadgeView 把 SyncStatus 映射成 view-model（needs-auth/無狀態→隱藏，不在 sidepanel 嘮叨）；初始一次性讀 chrome.storage.local.driveSyncStatus 繪製，之後反應 settingsBridge 派發的 driveSyncStatusChanged DOM 事件；只用 textContent、不 innerHTML。"
  - file_path: modules/bookmark/tagManager.js
    description: "[功能] 書籤多標籤管理。Phase 7 新增；用 chrome.storage.local 自建 tag index 突破 Chrome 內建單層資料夾限制。"
  - file_path: modules/bookmark/dedupe.js
    description: "[功能] 重複書籤偵測與批次清理。Phase 7 新增；以 normalized URL 分組，UI 允許每組保留任一份。"
  - file_path: modules/bookmark/deadLinkChecker.js
    description: "[功能] 死連結掃描。Phase 7 新增；用 HEAD 請求批次掃描 http(s) 書籤，含 navigator.onLine 預檢、預設未勾選、suspicious-ratio 警告三重防誤刪。"
  - file_path: modules/bookmark/bookmarkUtils.js
    description: "[工具] 書籤共用工具。Phase 7 新增；URL normalize、host 抽取等純函式，方便單元測試。Phase 12 加入 filterBookmarksUnderFolder（依 parentId DFS 取資料夾子樹書籤，供局部掃描）。"
  - file_path: modules/bookmark/bookmarkToolsUI.js
    description: "[UI] Bookmark Tools modal。Phase 7 新增；整合 Tags / Duplicates / Dead Links 三個 tab。Phase 12(批A) 加入範圍列（scope bar）+ pickFolder，可限定資料夾子樹做重複/死連結掃描。批B 死連結結果每列顯示完整資料夾路徑（pathById 查 .bm-tools__dup-path）。"
  - file_path: modules/bookmark/tagPicker.js
    description: "[UI/工具] 共用標籤勾選元件。Phase 12 新增；createTagPicker 回傳 {element, getSelectedTagIds} 只負責呈現與回傳選取（寫入由呼叫端決定），純函式 diffTagSelection 算 add/remove 差集。右鍵 popover 與編輯對話框共用。"
  - file_path: modules/ui/bookmarkContextMenu.js
    description: "[UI] 書籤/資料夾右鍵選單。Phase 12 新增；與分頁用 contextMenuManager 分離。書籤列→複製 URL/管理標籤(就地 tag popover，勾選即時寫入)；資料夾列→整理此資料夾(找重複/查死連結，帶 scopeFolderId)。document click 採 outside-only 關閉，nested modal 不誤關。"
  - file_path: modules/readingList/summaryStore.js
    description: "[功能] Reading List 摘要本機儲存。Phase 8a 新增；存於 chrome.storage.local，含 pruneOrphans 守衛防止空陣列誤刪全部。"
  - file_path: modules/readingList/summaryRecorder.js
    description: "[功能] Reading List 摘要錄製器。Phase 8a 新增；當使用者把開啟中分頁加入 Reading List 時，自動透過 Summarizer API 摘要並存檔，離線時可預覽。"
  - file_path: modules/utils/searchUtils.js
    description: "[工具][純函式] 搜尋與高亮區間工具。Phase 1.2 提取自 searchManager；避免測試時連帶 import elements.js 觸發 DOM 存取。BASE-032 新增 LRU 快取之 compileSearchQueryPlan（預編譯單趟交替正則）、LRU extractDomain，以及單一與多 RegExp 路徑一致合併相鄰／重疊命中區間之 findHighlightIntervals。"
  - file_path: modules/utils/pageContentExtractor.js
    description: "[工具] 頁面內容擷取。Phase 8 新增；給 reading list 摘要、hover 摘要與網頁導讀使用，透過 chrome.scripting 抓取頁面文字；支援 maxLen 參數（預設 1500，雲端供應商由 aiManager.getInputCharBudget 放寬）。"
  - file_path: modules/keyboardManager.js
    description: "[功能] 鍵盤快捷鍵管理。Phase 9 新增；管理 sidepanel 內 keyboard shortcuts（受限於 chrome.commands API 4-command 上限，sidepanel-only 快捷鍵走自管路線）。"
  - file_path: modules/ui/tab/tabListeners.js
    description: "[UI] 分頁事件監聽。Phase 3 重構自 tabRenderer.js；負責 click / drag / contextmenu 等事件綁定。BASE-032 配合 keyed _state/_refs 快取直接切換群組收合與音訊徽章，並區分鍵盤／滑鼠與背景焦點還原避免捲動跳動。"
  - file_path: modules/ui/tab/splitViewRenderer.js
    description: "[UI] Split View 分頁渲染。Phase 3 重構自 tabRenderer.js；專門處理 split-view 分頁顯示。BASE-032 接共用 domUtils.reconcileChildrenFast 就地重用 .tab-split-group 容器與子分頁節點。"
  - file_path: modules/ui/tab/tabUpdateScheduler.js
    description: "[UI][DI] 分頁更新合併排程器（BASE-032，createTabUpdateScheduler）。合併同幀與飛行中尾隨的 updateTabList 請求並單調升級 includeOtherWindows，可見時走 rAF + 24ms 保險計時、背景隱藏或無 rAF 環境自動退回 setTimeout(0) 防凍結。"
  - file_path: jest.config.js
    description: "[Test] Jest 設定（Phase 1.2 補單元測試骨架）。設定 jsdom 環境、transform 使用 esbuild-jest。"
  - file_path: jest.esbuild-transform.cjs
    description: "[Test] Jest 自訂 transform。Phase 1.2 新增；用 esbuild 將 ESM .js 編譯為 CJS，避免引入 babel-jest 依賴。"
  - file_path: background.js
    description: "[Service Worker] MV3 背景腳本。處理快捷鍵指令、sidePanel 行為、AI 群組自動命名、RSS 鬧鐘。頂層同步呼叫 initWorkspaceLifecycle()(workspace 持續快照/綁定清理/重啟重綁,見 modules/workspace/workspaceLifecycle.js)。Drive sync (批E) 新增：用真實 deps 建立 syncEngine（GoogleDriveProvider + workspaceManager + chrome.storage.local 佇列/baseRev/restorable/status），觸發點 = onChanged(去抖 push)/alarms(driveSyncPull 週期、driveSyncFlush 一次性)/onStartup/onMessage(driveSyncNow|Connect|Disconnect|Restore|SetWorkspaceSync)；engineWriteEcho Map（workspaceId→引擎剛寫入的 rev 或字串 'deleted'）防 pull→push→pull 迴圈，並讓使用者刪除已同步工作區時觸發 enqueueDelete 寫入 tombstone（engine-initiated 刪除帶 'deleted' echo 則略過，不重複 tombstone）；離線(navigator.onLine===false)設 offline 狀態並略過；無 OAuth token 時 isConnected()=false → runSyncOnce/flush 在寫任何狀態前先 early-return（不寫 driveSyncStatus，避免從未連線的安裝產生狀態抖動），引擎全程 inert。RSS Drive 同步（BASE-014）另走輕量路徑：rssSyncOnce()（single-flight rssSyncChain，read rss-sync.json→mergeRssState→no-op write guard→寫 local+Drive）piggyback 於 runSyncOnce 尾端、由 rssSyncFlush 一次性 alarm（dispatcher 明確分支，否則被 handleRssAlarm 吞掉）與 handleRssStorageChange 觸發；與 workspace 的 engineWriteEcho 零干擾。"
  # NOTE: manifest.json permissions — BASE-016 N4 新增 notifications（P0 快訊系統通知）。
  - file_path: manifest.json
    description: "擴充功能的設定檔。定義名稱、版本、權限、圖示和快捷鍵等。Phase 13(批E) 為 Drive sync 加入 identity 權限 + oauth2 區塊（client_id 目前為 placeholder，scopes 僅 drive.appdata 私有資料夾）；未填真實 client_id 前同步層維持 inert。"

# 主要語言：與 Gemini CLI 互動時偏好的自然語言
language: zh-TW

# 建置說明：如何建置此專案
build_instructions: |
  本專案使用 `make` 進行建置與打包。
  - 執行 `make` 或 `make package` 將會產生一個 `arc-sidebar-v<版本號>.zip` 檔案。
  - **需求**: 需要安裝 `jq` (一個命令列 JSON 處理工具) 才能自動讀取版本號。

# 預覽/執行說明：如何在開發環境中執行或預覽此專案
preview_instructions: |
  要在 Chrome 中測試此擴充功能：
  1. 前往 `chrome://extensions`。
  2. 開啟「開發人員模式」。
  3. 點擊「載入未封裝的項目」。
  4. 選擇此專案的根目錄。

# 部署說明：如何部署此專案
deploy_instructions: |
  1. 執行 `make package` 來產生一個 `.zip` 格式的打包檔案。
  2. 前往 Chrome 開發人員資訊主頁上傳該檔案並發布。

# 標籤：幫助 Gemini 更了解專案的關鍵字
tags:
  - chrome-extension
  - javascript
  - vanilla-js
  - manifest-v3
  - sidebar

# 歡迎訊息：當 Gemini CLI 在此專案啟動時顯示的訊息
welcome_message: |
  你好！這是一個 Arc 風格的 Chrome 側邊欄擴充功能，提供垂直分頁與書籤管理。
  你可以使用 `make` 指令來打包專案，或直接在 Chrome 中載入未封裝的專案目錄進行測試。
  需要幫忙嗎？

# Commit 指南：撰寫 Commit Message 的風格指南
commit_guidelines: |
  請遵循 Conventional Commits 規範。
  Commit message 的第一行 (subject) 必須使用英文。
  Commit message 的內文 (body) 應使用繁體中文，詳細說明改動的背景、原因和實現細節。

# Release Note 規範：撰寫 release note 時應遵循的風格
release_note_guidelines: |
  當需要撰寫 release note 時，請遵循 `.github/release.yml` 中定義的結構與風格。
  主要包含以下區塊：
  - **✨ 新功能 (New Features)**
  - **🚀 改善與錯誤修復 (Improvements & Bug Fixes)**
  語言應以繁體中文為主。
  產出的 `RELEASE_NOTE.md` 檔案僅為臨時預覽用途，應被加入 `.gitignore` 中，不進入版控。

# PR Review 指南
pr_review_guidelines: |
  請遵循 `.agent/rules/RULE_006_PR_REVIEW_GUIDELINES.md` 規範。
  - 使用 `gh` CLI 進行 Review。
  - 語言使用繁體中文 (zh-TW)。
  - 必須在結尾附上 `created by antigravity agent` 簽名。

# 開發準則
- 在做任何改動時，需要留意是否可能影響其他的檔案。並且時刻留意此次的改動項目，必要時在 GEMINI.md 上調整專案 key_files 的描述及調整。

# Context Engineering
- 在一個開發 session 結束時，應將當次所有變動內容進行摘要，並儲存至 `.agent/notes/NOTE_YYYYMMDD.md` 檔案中，以作為未來開發的脈絡參考。（`.agent/notes/` 已 gitignore，僅本地脈絡用、不入版控；正式設計文件請放 `docs/specs/`。）
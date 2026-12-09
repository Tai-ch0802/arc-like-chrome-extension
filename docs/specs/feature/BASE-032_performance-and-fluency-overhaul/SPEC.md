# BASE-032 — 全域熱路徑效能大改與互動流暢度最佳化（Performance & Fluency Overhaul）

> T1 輕量 SPEC（分級說明：零新增 `manifest.json` 權限、零跨 context 通訊協定新增、零 `chrome.storage` 持久化資料格式／Schema 變更；屬前端渲染管線、記憶體索引、工作階段快取與非重排 CSS 過渡最佳化，所有對外互動契約與行為細節均明確記錄於本文件並隨 PR 一併審查）。

## 背景與問題

隨著使用者長期累積大量工作階段（200+ 開啟分頁、12+ 分頁群組、多視窗、1,200+ 巢狀書籤、閱讀清單、封存項目與即時快訊流），側邊欄（Sidepanel）與 `Cmd+Shift+K` Spotlight 搜尋彈窗在高頻事件下出現明顯的延遲與互動掉幀，經量化剖析定位出五大核心瓶頸：

1. **分頁與跨視窗全量銷毀重建風暴（Tab & Window Re-render Storm）**：
   - `sidepanel.js` 的 `updateTabList()` 每次呼叫皆並行發出 5 次 Chrome IPC（`getTabGroupsInCurrentWindow`、`getTabsInCurrentWindow`、`getCurrentWindow`、`getAllWindowsWithTabs`、`getAllTabGroups`），且缺乏同幀事件合併（coalescing）。
   - `tabs.onActivated` 需等待完整 IPC 回合才更新 `.active` 樣式；本視窗局部事件（`onUpdated`、`onActivated`、`onMoved`、`onCreated`、`onRemoved`、`tabGroups.*`）亦無差別重查並重繪 `Other Windows` 區塊。
   - `tabs.onUpdated` 在分頁載入期間的每一次 `loading`／`title`／`favIconUrl`／`audible` 跳動都會無條件觸發 `debouncedRefreshBookmarks()`，導致整棵書籤樹頻繁重繪。
   - `tabRenderer.js` 與 `otherWindowRenderer.js` 每次更新均清空容器重建全部 DOM 節點、SVG 與事件監聽器，不僅耗費大量 GC 與 Layout 成本，更會在背景分頁載入完成時吃掉使用者點擊（`mousedown` → DOM 替換 → `click` 遺失）並導致鍵盤焦點跳回 `document.body`。
   - `dragDropManager.js` 於每次分頁或書籤刷新時皆 `destroy()` 並重新 `new Sortable(...)` 所有拖曳容器。
2. **書籤／閱讀清單／封存區無差別重繪與 `stateManager` O(N) 線性掃描**：
   - `stateManager.js` 的 `linkedTabs` 反查（`tabId -> bookmarkId`、URL 關聯查詢）採 O(N) 物件／陣列掃描，且無關聯分頁關閉時 `removeLinkedTabByTabId` 未能 O(1) 短路返回變更布林值。
   - `bookmarkRenderer.js`、`readingListRenderer.js`、`archiveRenderer.js` 每次刷新均清空或重建所有列與圖示，造成捲動位置抖動與重複 DOM 配置。
3. **空搜尋無效全掃描與逐鍵重複解析 URL／RegExp／`innerHTML`（Sidepanel Search Thrashing）**：
   - `updateTabList()` 與 `refreshBookmarks()` 結尾皆呼叫 `search.handleSearch()`；即使搜尋框為空且先前並無啟用篩選，仍會遍歷 DOM 清理樣式。
   - 使用者輸入關鍵字時，每一鍵皆對 1,500+ 列重複執行 `querySelector`、`toLowerCase()`、`new URL(url)` 解析、逐列逐詞重新編譯 `RegExp` 與高頻 `innerHTML` 反白解析（單輪搜尋多達 24,000+ 次 `innerHTML` 寫入），且讀寫交錯引發強制同步排版（Forced Synchronous Layout）。
4. **Spotlight 逐鍵重複跨程序拉取候選集與全清單重繪（Spotlight IPC & Navigation Lag）**：
   - `dataProvider.js` 於每次按鍵皆重新透過 Chrome API 拉取分頁、閱讀清單與工作區並重複正規化字串；`spotlightController.js` 按 `ArrowUp`/`ArrowDown` 切換選取列時遍歷整份清單重設樣式而非 O(1) 切換前後兩列。
5. **CSS 重排過渡動畫、快訊突發逐筆插列／300 列上限捲動跳位與捲動 Hover 殘影（CSS & High-Frequency UI Jank）**：
   - `sidepanel.css`／`options.css` 存在 `transition: all`、`max-height`、`filter` 等觸發 Layout/Reflow 的過渡屬性與常駐 `.tab-item { will-change: transform }` 圖層膨脹，且捲動容器缺乏一致的 `overscroll-behavior: contain` 與 `contain: layout style`。
   - `newswireRenderer.js` 面對批次快訊湧入時逐筆插入 DOM、逐筆強制同步讀取 `scrollHeight` 並手動改寫 `scrollTop`（未達上限時重複疊加瀏覽器 scroll anchoring、已達 300 列上限時則覆寫原生補償造成內容跳位）。
   - 快速捲動側邊欄主捲動容器（`document`/`window`）時，`hoverSummarizeManager.js`／`hoverTooltip.js` 未即時取消待發計時器與隱藏殘留 Tooltip。

## 方案

### Track 1 — 分頁渲染管線、IPC 合併與 SortableJS 冪等生命週期（`tab-pipeline`）
- **同幀合併與範圍感知同步（`sidepanel.js`、`modules/ui/tab/tabUpdateScheduler.js`）**：
  - `updateTabList()` 透過 `createTabUpdateScheduler` 合併同幀與飛行中尾隨請求（可見時 `requestAnimationFrame` + 24ms 保險計時，背景隱藏或無 rAF 環境自動退回 `setTimeout(0)` 防凍結），並支援 `includeOtherWindows` 單調升級（`false | true -> true`）。
  - `tabs.onActivated` 立即同步呼叫 `ui.applyActiveTabFast(tabId)`（快速路徑透過快取指標與 `tabElementsCache` Map 直接切換 `.active` 與 `aria-selected`，僅於快取尚未建立時退回掃描／`querySelector`），並搭配單調序號 `tabActivationSeq` 防止飛行中舊 IPC 快照在渲染時將 `.active` 閃回舊分頁；本視窗局部事件將單次 IPC 由 5 個降至 2 個（跳過跨視窗查詢與 `otherWindowRenderer` 重繪）。
  - 收斂書籤連動刷新：`tabs.onUpdated` 僅於 `changeInfo.url` 出現時、`tabs.onRemoved` 僅於 `state.removeLinkedTabByTabId(tabId)` 實際解除關聯（回傳 `true`）時才觸發 `debouncedRefreshBookmarks()`；移除 `refreshBookmarks()` 中多餘的 `bookmarkListContainer.innerHTML = ''`，為 `refreshBookmarks` 與 `syncAndRefreshBookmarks` 的 `do ... while` 合併迴圈加上每輪獨立 `try/catch`（防單次錯誤中斷排隊刷新），並於即時書籤事件採 `buildBookmarkCache({ persistInBackground: true })` 先更新記憶體索引立即重繪、背景非阻塞寫入 storage。
  - 啟動首屏並行讀取：將獨立之 `initSectionOrder`、`initWorkspaces`、`tagManager.initTags`、`initReadingListSummary`、`readingListSummaryStore.initSummaries` 合併於單一 `Promise.all` 並行批次完成後再首次繪製，消除多輪序列 storage IPC 並確保首次渲染即具備完整書籤標籤圓點與閱讀清單摘要。
- **共用 Keyed 增量 DOM 調合（`modules/utils/domUtils.js`、`tabRenderer.js`、`splitViewRenderer.js`、`tabListeners.js`、`otherWindowRenderer.js`）**：
  - 於 `modules/utils/domUtils.js` 統一實作共用 `reconcileChildrenFast`（先移除死節點、再雙端游標對齊並以 `DocumentFragment` 批次插入連續新增區段，存活節點永不脫離 DOM），供全專案 7 個清單渲染器共用（移除重複的個別 reconciler）。
  - 導入原型 `cloneNode(true)` 冷啟動模板與 `_state` 欄位簽章跳過，徹底消除載入期間點擊吞沒與鍵盤 `document.activeElement` 焦點遺失；`tabRenderer.js` 與 `otherWindowRenderer.js` 實作 Favicon 智慧恢復（載入期失敗於 `complete` 即時重試、任何狀態失敗後 30 秒時間退避重試、render 路徑最多 3 次上限防永久 404 迴圈，以及 `window` `'online'` 網路恢復即時重試並重設重試次數，避免離線期間累積的失敗讓圖示永久停在 fallback）。
- **冪等 O(1) SortableJS 管理與動態無障礙同步（`dragDropManager.js`）**：
  - 以 `Map<HTMLElement, Sortable>` 追蹤並重用存活容器實例、透過可變 `callbacksRef` 保持最新處理器，僅對新掛載容器初始化並自動銷毀 `!el.isConnected` 之脫離容器；同時讀取並監聽 `matchMedia('(prefers-reduced-motion: reduce)')` 即時同步 `animation: 0 / 150`。

### Track 2 — `stateManager` O(1) 雙向索引與書籤／清單 Keyed 調合（`bookmark-state`）
- **O(1) 記憶體索引與無效寫入短路（`modules/stateManager.js`）**：
  - 維護 `bookmarkId <-> Set<tabId/bookmarkId>` 雙向索引、`normalizedUrl -> Set<bookmarkId>` 索引與 `bookmarkByIdMap`，使關聯查詢與資料夾展開判斷皆降為 O(1)。
  - `addLinkedTab`、`removeLinkedTabByTabId`、`removeLinksByBookmarkId` 在無實際變動時 O(1) 短路返回 `false`，避免無謂 `chrome.storage` 寫入。
  - `bookmarkCache` 建置／載入時於記憶體附加不可列舉（`enumerable: false`）之 `_lowerTitle`、`_lowerUrl`、`_domain`，持久化 `chrome.storage.local` schema 100% 不變。
  - 書籤事件先在記憶體重建快取並立即重繪，`chrome.storage.local` 寫入改在背景進行（`persistInBackground`）；快取重建失敗只記 log，不阻擋重繪自行讀取書籤樹（與 BASE 兩者各自獨立的行為一致）。
- **書籤樹、閱讀清單與封存區 Keyed 節點重用（`bookmarkRenderer.js`、`readingListRenderer.js`、`archiveRenderer.js`）**：
  - `bookmarkRenderer.js` 建立 `node.id` 節點池、`cloneNode(true)` 模板、渲染簽章跳過、共用 `domUtils.reconcileChildrenFast` 與無上限 `domUtils.renderPooledHighlight`（零 `innerHTML` 之增量伸縮 `Text`/`<mark>` 節點池）、非 `http(s)` URL 快取 `new URL(url).hostname` 網域回退（如 `chrome://settings` 顯示 `settings`）、資料夾 `title = node.title` 契約維持、收合資料夾延遲子樹渲染與頂層陳舊 ID 回收。
  - `readingListRenderer.js`（以 `url` 為鍵，首次渲染先 `await` 排序偏好避免初始順序閃動，後續暖渲染走記憶體快取並經 `settingsBridge` 派發 `readingListSortOrderChanged` 同步，忽略舊版 `storage.sync` legacy key）與 `archiveRenderer.js`（以 `id` 為鍵）全面改用共用 `reconcileChildrenFast` 並保留焦點與 `sectionContentRerendered` 事件。

### Track 3 — 側邊欄搜尋引擎快取與 Spotlight 工作階段索引（`search-spotlight`）
- **閒置空查詢短路、讀寫分離與 `WeakMap` 列快取（`modules/searchManager.js`、`modules/utils/searchUtils.js`）**：
  - 搜尋框為空且無作用中過濾／高亮狀態時以 O(1) 短路返回，消除背景分頁與書籤事件觸發的無效全 DOM 掃描；動態區塊重篩選 `refilterDynamicSections` 亦同步標記 `hasActiveDomFilter = true` 確保快速打字後立即清空能完整還原。
  - 以 `WeakMap<Element, CachedRowMeta>` 快取每列小寫標題、網域、子節點參照及跨視窗父／祖父容器參照（群組容器跨「其他視窗」搬移時自動失效重解 `resolvedWindowId`）；採「純讀取比對 → 批次寫入 DOM」兩階段分離，並共用 `domUtils.renderPooledHighlight` 原地更新 `.nodeValue`（無 4 個 `<mark>` 上限，`findHighlightIntervals` 單一與多 RegExp 路徑一致合併相鄰命中區間）。
  - 以 `tagManager` 反向標籤集合加速 `tag:` 書籤過濾，搭配 `getBookmarkRenderGeneration()` 防止搜尋中書籤刷新略過篩選；快速連續輸入採 90ms 可取消合併，程式化 `await handleSearch()` 維持同步確定性。
- **Spotlight 工作階段候選集快取、100% BASE 排序語意與 O(1) 鍵盤導覽（`dataProvider.js`、`searchContext.js`、`spotlightController.js`）**：
  - Spotlight 開啟期間快取預計算 `_lowerSearchText` 之候選語料，搭配 Chrome 事件分域單調版本失效（含 `chrome.tabs.onReplaced`）、單調建置世代 `corpusBuildEpoch`（確保 TTL 重建同步使查詢 memo 失效）與前綴增量收斂（進行中的語料建置僅在同版本時共用：事件使版本遞增後的查詢一律重新讀取，不沿用事件前的 IPC 快照），同時**100% 維持 BASE 既有比對與排序契約**（空查詢維持 `chrome.tabs.query` 自然順序、單字與多字查詢維持整段子字串命中位置排序與穩定 tie-break、`tag:` 查詢維持書籤順序）。
  - `spotlightController.js` 改為 O(1) 切換前後 active 列、rAF 合併捲動、共用 `reconcileChildrenFast` 與 keyed 列節點池重用（零圖示閃爍、動態 subtitle 重掛載、維持無 subtitle 動作列乾淨 DOM 契約），並支援**跨平台 `Ctrl+N/P`**（Spotlight 以 `chrome.windows.create({ type: 'popup' })` 建立 `TYPE_APP_POPUP` 視窗，Chromium `IsReservedCommandOrKey` 不保留瀏覽器快捷鍵）與 `PageUp/Down` 快速捲頁。

### Track 4 — 非重排 CSS 過渡、快訊原生捲動錨定與範圍感知 Hover 抑制（`css-ux-fluency`）
- **CSS Containment、非重排過渡與全域 Reduced Motion（`sidepanel.css`、`options.css`）**：
  - 全面移除 `transition: all` 及 `max-height`/`filter`/`box-shadow` 等觸發 Layout/Reflow 的過渡，僅保留純合成器屬性（`opacity`、`transform`）與不觸發 Layout/Reflow 的僅重繪屬性（`background-color`、`color`、`border-color`），動畫基準 `--arc-anim-duration-fast` 維持 `120ms`（`cubic-bezier(0.2, 0, 0, 1)`）；移除常駐 `.tab-item` `will-change` 圖層膨脹。
  - 為拖曳容器與變動高度清單列採用安全 `contain: layout style`（移除與不同密度列高不符之 `contain-intrinsic-size: auto 34px` / `content-visibility: auto`，避免捲軸跳動）；捲動容器補齊 `overscroll-behavior: contain`，並於 `@media (prefers-reduced-motion: reduce)` 首段恢復全域 `*, *::before, *::after` `0.01ms !important` 規則（壓制 SortableJS 行內過渡樣式）；同一區塊以 `transform: none !important` 停用 hover 位移與縮放回饋時，排除 SortableJS 觸控 fallback 鏡像（`.sortable-chosen:not(.sortable-fallback)`），因為鏡像靠行內 `transform` 跟隨手指，被覆寫會在拖曳中凍結。
- **快訊突發批次插列與原生 Scroll Anchoring（`modules/ui/newswireRenderer.js`）**：
  - 以 microtask 合併同週期突發事件流為單一 `DocumentFragment` 插入與單次 `sectionContentRerendered` 派發，搭配 `rowPool` 列回收池、`rowsById` O(1) 已讀索引與零 ICU 整數台北時間格式化；移除 `prependEvents` 中手動讀取 `scrollHeight` 與覆寫 `scrollTop` 之邏輯，完全交由瀏覽器原生 `overflow-anchor: auto` 處理，確保未達上限（如 60 列）與到達 300 列上限（底部同步修剪）時可視列皆穩定錨定於 `±1px` 內且零強制同步 reflow。
- **範圍感知捲動 Hover 取消與單趟定位（`hoverSummarizeManager.js`、`hoverTooltip.js`）**：
  - 側邊欄主捲動發生於 `document`/`window`（`#content-container` 並非捲動容器，內層 `#newswire-list` 等才具獨立捲軸）：`hoverSummarizeManager` 於 `document`/`window` 捲動或「內層捲動 `Element` 包含目前 hover 列（`event.target.contains(currentHoveredItem)`）」時才取消計時器、中止串流並隱藏氣泡，避免無關的 `#newswire-list` 捲動／進稿誤關分頁摘要；同列子節點移動快速去重，氣泡定位嚴格先讀幾何座標再批次寫入樣式。

### Track 5 — 可重現熱路徑基準測試套件（`bench-profiler`）
- 新增 `tools/perf-benchmark.mjs`（`node:perf_hooks` + `jsdom` + 真實 `SortableJS`，Warmup=3、Iterations=9，不入發布 zip），涵蓋五大高負載場景（W1–W5），支援 `--json-out` 與 `--compare` 前後量化稽核。

## 刻意調整之細部行為與技術取捨（Explicit Behavioral Details）

為消除高頻事件重繪與無效 DOM 工作，本 PR 包含以下經明確設計之細部行為調整（其餘未列項目皆維持 BASE 契約）：

1. **去抖動時長收斂至 `120ms`**：搜尋期間動態區塊重篩選（`sectionContentRerendered`）與跨視窗分頁同步（`Other Windows` 事件防抖）由 `250ms` 收斂為 `120ms`，縮短視覺同步延遲。
2. **純載入狀態與跨視窗切換跳過無效重繪**：`tabs.onUpdated` 若僅有 `status: 'loading'` 變化（無 URL、標題、Favicon、音訊、釘選或群組變動）則跳過側邊欄重繪；其他視窗觸發 `tabs.onActivated` 時僅更新記憶體快取而不重建 `Other Windows` DOM。
3. **`Other Windows` 視窗與群組展開／收合狀態跨重繪保留**：受惠於 keyed 容器重用，背景更新其他視窗分頁時不再將使用者已展開或收合的視窗／群組重置。
4. **閒置空查詢短路**：當搜尋框為空且無作用中 DOM 過濾／高亮時，背景分頁或書籤刷新呼叫的 `search.handleSearch()` 直接 O(1) 返回（不派發冗餘 `searchResultUpdated`、亦不再閃現 `"Searching..."` 載入字樣）。
5. **全域 `[hidden]` 防禦與 `#reading-list` 高度上限解除**：新增 `[hidden] { display: none !important; }` 確保自訂 `display: flex/grid` 元件套用 HTML `hidden` 屬性時必定隱藏；移除 `#reading-list` 原 `max-height: 2000px` 硬上限，一併修復閱讀清單項目較多時遭截斷的問題。
6. **封存項目鍵盤與焦點連續性**：焦點位於 `.archive-item` 時除 `Enter` 外亦支援按 `Space` 鍵觸發還原／喚醒，並在清單增量更新時維持焦點落點；微互動補充輕量 `:active { transform: scale(0.98) }`（於 `prefers-reduced-motion: reduce` 下完全停用），Spotlight 彈窗額外支援跨平台 `Ctrl+N/P` 與 `PageUp/PageDown` 鍵盤導覽。
7. **動畫時長與緩動曲線基準調整**：`--arc-anim-duration-normal` 由 `250ms` 改為 `220ms`、`--arc-anim-duration-slow` 由 `400ms` 改為 `360ms`；`--arc-anim-easing-out` 由 `cubic-bezier(0.16, 1, 0.3, 1)` 改為 `cubic-bezier(0.2, 0, 0, 1)`，並新增同值的 `--arc-anim-easing-snappy` 作為 `--arc-easing-standard`；設定頁 `--settings-transition` 由 `all 0.15s ease` 改為只過渡 `background-color`／`color`／`border-color`／`opacity`／`transform`，時長 `120ms`（`--arc-motion-short`）。中長動畫因此略快、收尾較俐落；`--arc-anim-duration-fast`（`120ms`）不變。

## 量化效能基準實測結果（Before `main @ 82fe3c2` vs After `perf/fluency-and-speed-overhaul`）

測試環境：Apple M3 (`darwin-arm64`), Node `v25.9.0`, Warmup = 3, Iterations = 9（於同一硬體無背景干擾下，對 `origin/main @ 82fe3c2` 乾淨 detached worktree 與完成全部審查修復後之本分支連續執行兩輪背靠背 `node tools/perf-benchmark.mjs --compare` 實測）：

| 工作負載 (Workload) | Before `main` 中位數 (Run 1 / Run 2, ms) | After PR 中位數 (Run 1 / Run 2, ms) | 吞吐量加速 (Run 1 / Run 2) | 倍率 (Run 1 / Run 2) | 延遲降幅 | DOM 節點配置 (`createElement`/`cloneNode`) | `innerHTML` 寫入次數 |
|---|---:|---:|---:|---:|---:|---:|---:|
| **W1 — 分頁與群組連續重繪風暴**（200 分頁/12 群組 × 30 ticks + 5 他窗/80 分頁 + SortableJS） | `899.27 / 835.28` | `76.40 / 64.85` | **`+1,077.1% / +1,188.0%`** | **`11.77x / 12.88x`** | `-91.5% ~ -92.2%` | `16,477 → 330` (`-98.0%`) | `18,177 → 373` (`-98.0%`) |
| **W2 — 1,200 節點書籤樹重繪與關聯查詢**（15 資料夾 × 10 次重繪 + SortableJS + 5,000 次查詢） | `1,036.48 / 993.80` | `183.00 / 184.96` | **`+466.4% / +437.3%`** | **`5.66x / 5.37x`** | `-81.4% ~ -82.3%` | `10,043 → 1,607` (`-84.0%`) | `13,471 → 1,611` (`-88.0%`) |
| **W3 — 側邊欄即時漸進搜尋與閒置短路**（全滿載 DOM 下 50 次強制逐字 `await handleSearch()` + 30 次空查詢） | `5,268.57 / 5,210.88` | `1,758.78 / 1,755.80` | **`+199.6% / +196.8%`** | **`3.00x / 2.97x`** | `-66.3% ~ -66.6%` | `8,058 → 8` (`-99.9%`) | `32,335 → 37` (`-99.9%`) |
| **W4 — Spotlight 命令面板連續輸入檢索**（100% BASE 排序語意，1,200 書籤 + 150 分頁 + 工作區 + 動作 × 40 次查詢） | `23.30 / 24.48` | `2.06 / 2.04` | **`+1,031.1% / +1,097.8%`** | **`11.31x / 11.98x`** | `-91.2% ~ -91.7%` | `0 → 0` | `0 → 0` |
| **W5 — 高頻快訊串流與清單更新**（200 筆快訊突發插列 + 100 筆閱讀清單 & 100 筆封存 × 6 次更新） | `324.95 / 344.55` | `57.66 / 50.50` | **`+463.6% / +582.3%`** | **`5.64x / 6.82x`** | `-82.3% ~ -85.3%` | `10,016 → 250` (`-97.5%`) | `11,520 → 434` (`-96.2%`) |
| **五項工作負載總牆鐘耗時 (Total Wall-Clock Time)** | `7,552.57 / 7,409.00` | `2,077.89 / 2,058.15` | **`+263.5% / +260.0%`** | **`3.63x / 3.60x`** | **`-72.2% ~ -72.5%`** | — | — |
| **整體加權幾何平均吞吐量 (Weighted Geomean, ops/sec)** | `70.2 / 70.5 ops/s` | `465.0 / 493.3 ops/s` | **`+562.2% / +599.9%`** | **`6.62x / 7.00x`** | **`-84.9% ~ -85.7%`** | **`44,594 → 2,195` (`-95.1%`)** | **`75,503 → 2,455` (`-96.7%`)** |

> 量測口徑說明：
> 1. 整體加權幾何平均吞吐量穩定達 **`6.62x ~ 7.00x`（`+562.2% ~ +599.9%`）**，五項總牆鐘耗時穩定達 **`3.60x ~ 3.63x`（`+260.0% ~ +263.5%`）**；W1、W2、W4、W5 單項倍率達 `5.37x ~ 12.88x`，W3 在未經 UI 層 90ms 輸入合併、強制對全部 50 次逐鍵同步渲染完整過濾書籤樹與無上限 `<mark>` 反白的嚴苛條件下穩定落在 **`2.97x ~ 3.00x`（`+196.8% ~ +199.6%`）**。
> 2. 表中「DOM 節點配置」統計 `document.createElement`／`createElementNS`／`Node.cloneNode` 呼叫次數，「`innerHTML` 寫入次數」（工具輸出欄位名 `DOM Mut`）統計 `Element.innerHTML` setter 觸發之 HTML parser 次數；就地 `classList`、`dataset`、`Text.nodeValue` 更新與節點指標搬移不計入該兩欄。

## 影響面

- **新增檔案**：
  - `tools/perf-benchmark.mjs`（開發期效能基準量測工具，不進套件 zip）
  - `docs/specs/feature/BASE-032_performance-and-fluency-overhaul/SPEC.md`
  - `modules/ui/tab/tabUpdateScheduler.js`
  - `usecase_tests/puppeteer_tests/newswire_scroll_anchoring.test.js`（無 `happy_path_` 前綴，納入 CI `test:full` 真實 Chrome 版面回歸測試）
  - `usecase_tests/unit_tests/tabPipelinePerf.test.mjs`
  - `usecase_tests/unit_tests/bookmarkStatePerf.test.mjs`
  - `usecase_tests/unit_tests/searchSpotlightPerf.test.mjs`
  - `usecase_tests/unit_tests/uiFluencyPerf.test.mjs`
  - `usecase_tests/unit_tests/pr270ReviewFixes.test.mjs`
  - `usecase_tests/unit_tests/pr270Round3SearchLists.test.mjs`
  - `usecase_tests/unit_tests/spotlightInflightCorpus.test.mjs`
- **修改檔案**：
  - 共用 DOM 工具：`modules/utils/domUtils.js`（集中 `reconcileChildrenFast`、`createHighlightPool`、`renderPooledHighlight`）
  - 分頁與拖曳管線：`sidepanel.js`、`modules/ui/tabRenderer.js`、`modules/ui/tab/tabListeners.js`、`modules/ui/tab/splitViewRenderer.js`、`modules/ui/otherWindowRenderer.js`、`modules/dragDropManager.js`
  - 狀態、設定橋與清單渲染：`modules/stateManager.js`、`modules/ui/settingsBridge.js`、`modules/ui/bookmarkRenderer.js`、`modules/ui/readingListRenderer.js`、`modules/ui/archiveRenderer.js`
  - 搜尋與 Spotlight：`modules/searchManager.js`、`modules/utils/searchUtils.js`、`modules/commandPalette/dataProvider.js`、`modules/commandPalette/searchContext.js`、`modules/spotlight/spotlightController.js`
  - 樣式與高頻互動：`sidepanel.css`、`options.css`、`modules/ui/newswireRenderer.js`、`modules/ui/hoverSummarizeManager.js`、`modules/ui/hoverTooltip.js`
  - 既有測試同步：`usecase_tests/unit_tests/settingsBridge.test.mjs`
  - 架構索引：`GEMINI.md`（同步更新 `key_files` 與 `build_tools`）
- **相容性與打包**：
  - `modules/ui/tab/tabUpdateScheduler.js` 與 `modules/utils/domUtils.js` 位於 `modules/` 下，由 `Makefile` `DEV_SRC_FILES` 遞迴納入開發包（190 files）、發布版由 `esbuild` 自動 bundle（52 files）；`tools/perf-benchmark.mjs` 不進入擴充功能 zip。
  - `chrome.storage`、`manifest.json` 與 `_locales/` 零破壞性變更。

## Test Impact

- **新增真實 Chrome Puppeteer E2E 回歸測試（`usecase_tests/puppeteer_tests/newswire_scroll_anchoring.test.js`，5 項版面與互動測試）**：
  - 快訊列表達 300 列上限捲動至 `scrollTop = 600` 後，連續送入 `+1` 與 `+3` 則即時事件，可視追蹤列位置維持 `±1px` 內不跳動（未修前 `cc2ac8b` 實測偏移 `24px -> 70px -> 208px` FAIL，修復後穩定維持 `24px -> 24px -> 24px` PASS）。
  - 快訊列表未達上限（60 列）捲動後連續送入 `+1` 與 `+3` 則即時事件，可視追蹤列位置同樣維持 `±1px` 內（防止退回 BASE 向上跳列舊況）。
  - 開啟 `prefers-reduced-motion: reduce` 時，即使模擬 SortableJS 寫入行內 `style="transition: transform 150ms"`，`.tab-group-header`、`.bookmark-item`、`.tab-item` 之 computed `transition-duration` 皆被全域規則壓制至 `<= 0.001s`。
  - 開啟 `prefers-reduced-motion: reduce` 時，SortableJS 觸控 fallback 鏡像（`.sortable-chosen.sortable-fallback`）的行內 `transform` 不被覆寫，一般 `.sortable-chosen` 列仍為 `none`（未修前鏡像在真實 Chrome 觸控拖曳中凍結）。
  - 游標懸停於 `.tab-item` 顯示 Hover 摘要氣泡時，捲動 `#newswire-list` 或插入新快訊不會誤關摘要氣泡；捲動 `window`/`document` 則立即關閉氣泡。
- **新增單元測試（7 個測試套件，涵蓋演算法不變式與三輪 PR #270 審查行為回歸）**：
  - `tabPipelinePerf.test.mjs`、`bookmarkStatePerf.test.mjs`、`searchSpotlightPerf.test.mjs`、`uiFluencyPerf.test.mjs`、`pr270ReviewFixes.test.mjs`、`pr270Round3SearchLists.test.mjs`、`spotlightInflightCorpus.test.mjs`（移除所有牆鐘耗時門檻與測試專用匯出鉤子，全數改為確定性行為斷言）。

## 驗收條件

- [x] **量化效能顯著提升（整體加權幾何平均吞吐量 ≥ 3.0x）**：`tools/perf-benchmark.mjs` 連續兩輪背靠背對照 `origin/main @ 82fe3c2` 實測加權幾何平均吞吐量達 **`6.62x ~ 7.00x`（`+562.2% ~ +599.9%`）**、五項總牆鐘耗時縮減 **`-72.2% ~ -72.5%`（`3.60x ~ 3.63x`）**、DOM 節點建立減少 **`-95.1%`**（`44,594 → 2,195`）、`innerHTML` 寫入減少 **`-96.7%`**（`75,503 → 2,455`）。
- [x] **DOM 節點、焦點與真實瀏覽器捲動錨定穩定性**：背景分頁更新、書籤刷新、閱讀清單與封存更新皆透過共用 `domUtils.reconcileChildrenFast` 就地重用未變更之 `HTMLElement`（刪除首列不拆裝其餘存活列）；快訊列表於未達上限與 300 列上限下經真實 Chrome Puppeteer 驗證捲動位置穩定錨定（`±1px`），且無關內層捲動不誤關分頁 Hover 摘要。
- [x] **搜尋、Spotlight 與無障礙零退化**：側邊欄多關鍵字／`tag:`／非 `http(s)` 網域行／無上限相鄰合併 `<mark>`／跨他窗搬移群組搜尋、Spotlight 工作階段快取下之 **100% BASE 比對與排序語意**／跨平台 `Ctrl+N/P`／`tabs.onReplaced` 失效，以及全域 `prefers-reduced-motion: reduce`（含 Sortable `animation: 0`）皆經驗證符合契約。
- [x] **品質門檻全數通過**：`lint-check.sh` 零嚴重問題、`npm run test:unit`（**78/78 suites, 1,101/1,101 tests**，合併 `main` #272 後 CI 亦同步執行）全數通過、完整 Puppeteer E2E（`npm test`：**58/58 suites、176/176 tests**，另有 2 個本來就 `describe.skip` 的效能 suite；含 `newswire_scroll_anchoring.test.js` 5/5）全數通過、`make && make release` 雙打包驗證乾淨無遺漏。

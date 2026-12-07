# BASE-032 — 全域熱路徑效能大改與互動流暢度最佳化（Performance & Fluency Overhaul）

> T1 輕量 SPEC（分級理由：零新增 `manifest.json` 權限、零跨 context 通訊協定新增、零 `chrome.storage` 持久化資料格式／Schema 變更；屬前端渲染管線、記憶體索引、搜尋引擎與 CSS 合成層效能強化，與實作同步並隨 PR 一併審查）。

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
5. **CSS 非合成層過渡動畫、快訊突發逐筆插列與捲動 Hover 殘影（CSS & High-Frequency UI Jank）**：
   - `sidepanel.css`／`options.css` 存在 `transition: all`、`max-height`、`filter` 等觸發 Layout/Paint 的過渡屬性與常駐 `.tab-item { will-change: transform }` 圖層膨脹，且捲動容器缺乏一致的 `overscroll-behavior: contain` 與 `contain: layout style`。
   - `newswireRenderer.js` 面對批次快訊湧入時逐筆插入 DOM 並重複讀取 `scrollHeight`（即使 `scrollTop === 0` 在頂端時亦強制 reflow）。
   - 快速捲動 `#content-container` 時，`hoverSummarizeManager.js`／`hoverTooltip.js` 未即時取消待發計時器與隱藏殘留 Tooltip。

## 方案

### Track 1 — 分頁渲染管線、IPC 合併與 SortableJS 冪等生命週期（`tab-pipeline`）
- **同幀合併與範圍感知同步（`sidepanel.js`、`modules/ui/tab/tabUpdateScheduler.js`）**：
  - `updateTabList()` 透過 `createTabUpdateScheduler` 合併同幀與飛行中尾隨請求（可見時 `requestAnimationFrame` + 24ms 保險計時，背景隱藏或無 rAF 環境自動退回 `setTimeout(0)` 防凍結），並支援 `includeOtherWindows` 單調升級（`false | true -> true`）。
  - `tabs.onActivated` 立即以同步 O(1) `ui.applyActiveTabFast(tabId)` 切換 `.active` 與 `aria-selected`，實現零延遲視覺回饋；本視窗局部事件將單次 IPC 由 5 個降至 2 個（跳過跨視窗查詢與 `otherWindowRenderer` 重繪）。
  - 收斂書籤連動刷新：`tabs.onUpdated` 僅於 `changeInfo.url` 出現時、`tabs.onRemoved` 僅於 `state.removeLinkedTabByTabId(tabId)` 實際解除關聯（回傳 `true`）時才觸發 `debouncedRefreshBookmarks()`；移除 `refreshBookmarks()` 中多餘的 `bookmarkListContainer.innerHTML = ''` 並加上飛行中合併。
  - 啟動首屏並行讀取：將獨立之 `initSectionOrder`、`initWorkspaces`、`tagManager.initTags`、`initReadingListSummary`、`readingListSummaryStore.initSummaries` 合併於單一 `Promise.all` 並行批次完成後再首次繪製，消除多輪序列 storage IPC 並確保首次渲染即具備完整書籤標籤圓點與閱讀清單摘要。
- **Keyed 增量 DOM 調合（`tabRenderer.js`、`splitViewRenderer.js`、`reconcileChildren.js`、`tabListeners.js`、`otherWindowRenderer.js`）**：
  - 導入原型 `cloneNode(true)` 冷啟動模板、`_state` 欄位簽章跳過與雙端零額外配置 `reconcileChildrenFast`（先清死節點再雙端游標對齊，存活節點永不脫離 DOM），徹底消除載入期間點擊吞沒與鍵盤 `document.activeElement` 焦點遺失；`otherWindowRenderer.js` 同步改採 keyed 調合與單一容器事件委派，保留背景更新時的展開狀態。
- **冪等 O(1) SortableJS 管理（`dragDropManager.js`）**：
  - 以 `Map<HTMLElement, Sortable>` 追蹤並重用存活容器實例、透過可變 `callbacksRef` 保持最新處理器，僅對新掛載容器初始化並自動銷毀 `!el.isConnected` 之脫離容器。

### Track 2 — `stateManager` O(1) 雙向索引與書籤／清單 Keyed 調合（`bookmark-state`）
- **O(1) 記憶體索引與無效寫入短路（`modules/stateManager.js`）**：
  - 維護 `bookmarkId <-> Set<tabId/bookmarkId>` 雙向索引、`normalizedUrl -> Set<bookmarkId>` 索引與 `bookmarkByIdMap`，使關聯查詢與資料夾展開判斷皆降為 O(1)。
  - `addLinkedTab`、`removeLinkedTabByTabId`、`removeLinksByBookmarkId` 在無實際變動時 O(1) 短路返回 `false`，避免無謂 `chrome.storage` 寫入。
  - `bookmarkCache` 建置／載入時於記憶體附加不可列舉（`enumerable: false`）之 `_lowerTitle`、`_lowerUrl`、`_domain`，持久化 `chrome.storage.local` schema 100% 不變。
- **書籤樹、閱讀清單與封存區 Keyed 節點重用（`bookmarkRenderer.js`、`readingListRenderer.js`、`archiveRenderer.js`）**：
  - `bookmarkRenderer.js` 建立 `node.id` 節點池、`cloneNode(true)` 模板、渲染簽章跳過、死節點優先與連續區段 `DocumentFragment` 批次掛載之 `reconcileChildren`、零 `innerHTML` 之增量伸縮 `Text`/`<mark>` 反白節點池、收合資料夾延遲子樹渲染與頂層陳舊 ID 回收。
  - `readingListRenderer.js`（以 `url` 為鍵，快取排序偏好省去暖渲染 storage IPC）與 `archiveRenderer.js`（以 `id` 為鍵）全面改為 keyed 增量調合並保留焦點與 `sectionContentRerendered` 事件。

### Track 3 — 側邊欄搜尋引擎快取與 Spotlight 工作階段索引（`search-spotlight`）
- **閒置空查詢短路、讀寫分離與 `WeakMap` 列快取（`modules/searchManager.js`）**：
  - 搜尋框為空且無作用中過濾／高亮狀態時以 O(1) 短路返回，消除背景分頁與書籤事件觸發的無效全 DOM 掃描。
  - 以 `WeakMap<Element, CachedRowMeta>` 快取每列小寫標題、網域與子節點參照（隨原始屬性變更自動失效）；採「純讀取比對 → 批次寫入 DOM」兩階段分離，並以增量伸縮 `Text`/`<mark>` 節點池原地更新 `.nodeValue`（零 `innerHTML` 寫入）。
  - 以 `tagManager` 反向標籤集合加速 `tag:` 書籤過濾，並在匹配節點集與高亮鍵未變時略過重複樹重繪；快速連續輸入採 90ms 可取消合併，程式化 `await handleSearch()` 維持同步確定性。
- **預編譯查詢計畫與多訊號相關性評分（`modules/utils/searchUtils.js`）**：
  - 建立有界 LRU 快取之 `compileSearchQueryPlan`（128 筆，含單趟最長優先交替 `combinedRegex`）與 `extractDomain`（4,096 筆）、`findHighlightIntervals`、100% XSS 安全 `highlightText`，以及支援分支定界剪枝之多訊號評分 `scoreSearchMatch`／`scoreNormalizedCandidate`。
- **Spotlight 工作階段候選集快取與 O(1) 鍵盤導覽（`dataProvider.js`、`searchContext.js`、`spotlightController.js`）**：
  - Spotlight 開啟期間快取預正規化候選語料，搭配 Chrome 事件分域單調版本失效、單詞前綴增量收斂、分支定界 Top-8 排序與查詢記憶化；`spotlightController.js` 改為 O(1) 切換前後 active 列、rAF 合併捲動、keyed 列節點池重用（零圖示閃爍，清空 subtitle 再重用時自動重新掛載 `.cmd-palette-subtitle`）並支援 **macOS 專屬 `Ctrl+N/P`**（避免與 Windows/Linux 瀏覽器開新視窗保留快捷鍵衝突）、`PageUp/Down` 與 `Cmd/Alt+1..9` 快速跳轉。

### Track 4 — CSS 合成層最佳化、快訊批次插列與捲動 Hover 抑制（`css-ux-fluency`）
- **CSS Containment 與合成層過渡（`sidepanel.css`、`options.css`）**：
  - 全面移除 `transition: all` 及 `max-height`/`filter`/`box-shadow` 等重排重繪過渡，統一收斂為合成器友善屬性（`background-color`、`color`、`border-color`、`opacity`、`transform`，`140ms cubic-bezier(0.2, 0, 0, 1)`），移除常駐 `.tab-item` `will-change` 圖層膨脹；為拖曳容器改用安全 `contain: layout style`（避免裁切拖曳殘影），非拖曳列啟用 `content-visibility: auto; contain-intrinsic-size: auto 34px`，主捲動容器補齊 `overscroll-behavior: contain` 與完整 `prefers-reduced-motion: reduce` 規則。
- **快訊突發批次插列與零多餘 Reflow（`modules/ui/newswireRenderer.js`）**：
  - 以 microtask 合併同週期突發事件流為單一 `DocumentFragment` 插入與單次 `sectionContentRerendered` 派發，搭配 `rowPool` 列回收池、`rowsById` O(1) 已讀索引、零 ICU 整數台北時間格式化，且在頂部（`scrollTop <= 4px`）完全跳過 `scrollHeight` 讀取。
- **捲動感知 Hover 取消與單趟定位（`hoverSummarizeManager.js`、`hoverTooltip.js`）**：
  - 監聽 `#content-container` 與 `window` 被動 `scroll` 事件即時取消計時器、中止串流並隱藏殘留氣泡；同列子節點移動快速去重，氣泡定位嚴格先讀幾何座標再批次寫入樣式。

### Track 5 — 可重現熱路徑基準測試套件（`bench-profiler`）
- 新增 `tools/perf-benchmark.mjs`（`node:perf_hooks` + `jsdom` + 真實 `SortableJS`，Warmup=3、Iterations=9，不入發布 zip），涵蓋五大高負載場景（W1–W5），支援 `--json-out` 與 `--compare` 前後量化稽核。

### PR #270 審查強化修復（Review Hardening）
- **🔴 #1 搜尋作用中書籤刷新跳過過濾問題**：`bookmarkRenderer.js` 新增單調遞增 `getBookmarkRenderGeneration()`，`searchManager.js` 之 `renderFilteredBookmarkTree` 僅在渲染世代與 `lastFilteredRenderGen` 相符時才允許略過重繪；`sidepanel.js` 將 `chrome.bookmarks.*` 四項事件收斂為單一防抖管線 `debouncedSyncAndRefreshBookmarks`（先 `buildBookmarkCache()` 再 `refreshBookmarks()`），消除快取與搜尋重跑之 250ms 競態。
- **🔴 #2 書籤／分頁 `.matched-domain` 節點池殘留舊子節點**：隱藏網域徽章時一併 `replaceChildren()` 清空子節點並重置 `mountedCount = 0`，且 `bookmarkRenderer` 與 `searchManager` 的高亮節點池皆強制驗證 `prevM > 0 && containerEl.firstChild === pool.texts[0] && containerEl.childNodes.length === prevM * 2 + 1` 才走增量路徑。
- **🟡 #3 列回收／狀態切換覆寫 `className` 導致隱藏快取失步**：`toggleRowHiddenFast` 改以 O(1) `item.classList.contains('hidden') !== shouldHide` 直接比對 DOMTokenList，`archiveRenderer.js` 與 `newswireRenderer.js` 改用 `classList` 維護修飾類別，並讓 `refilterDynamicSections` 同步涵蓋閱讀清單。
- **🟡 #4 `readingListSortOrder` 單次讀取與初始非同步競態**：`readingListRenderer.js` 加入單調 `sortOrderVersion` 防止使用者切換排序遭延遲回傳覆蓋，並單次訂閱 `chrome.storage.onChanged` 即時同步 `#reading-list-sort` 與列表排序。
- **🟡 #5 Spotlight 節點池列 `subtitle` 卸載後重掛載**：`spotlightController.js` 重用已呼叫 `subtitleEl.remove()` 之池化列且新項目具非空 subtitle 時，自動將 `rec.subtitleEl` 重新附加回 `rec.metaEl` 並維持 `[titleEl, subtitleEl]` 順序。
- **🟡 #6 `Ctrl+N/P` 嚴格限定 macOS 平台**：新增並匯出 `isMacPlatform(nav)`，僅在 macOS 且未按 Shift/Meta/Alt 時攔截 `Ctrl+N/P`，避免在 Windows/Linux 觸發瀏覽器保留快捷鍵。
- **🟡 #7 分頁載入期間 Favicon 暫時失敗之有界單次重試**：`tabRenderer.js` 與 `otherWindowRenderer.js` 於 `status: 'loading'` 發生 `onerror` 後，在分頁進入 `status: 'complete'` 時以 `removeAttribute('src')` + 重設 `src` 執行有界單次重試（永久 404 不無限重試，URL 或 `favIconUrl` 變更時重置狀態）。
- **🟡 #8 收合視窗與群組喇叭徽章同步**：`otherWindowRenderer.js` 與 `tabRenderer.js` 寫入 `data-has-playing` 並於每次更新及 `searchManager.js` 搜尋展開／清空收合時，無條件依實際收合狀態同步 `.group-audio-indicator` 顯隱。

## 量化效能基準實測結果（Before `main @ c96a0e4` vs After `perf/fluency-and-speed-overhaul`）

測試環境：Apple M3 (`darwin-arm64`), Node `v25.9.0`, Warmup = 3, Iterations = 9（於同一硬體與熱狀態下對 `main @ c96a0e4` 乾淨 worktree 與本分支連續背靠背執行 `tools/perf-benchmark.mjs --compare` 實測）：

| 工作負載 (Workload) | Before 中位數 (ms) | After 中位數 (ms) | 吞吐量加速 (%) | 倍率 | 延遲降幅 (%) | DOM 節點建立 (Before → After) | DOM 變更數 (Before → After) |
|---|---:|---:|---:|---:|---:|---:|---:|
| **W1 — 分頁與群組連續重繪風暴**（200 分頁/12 群組 × 30 ticks + 5 他窗/80 分頁 + SortableJS） | `1,089.30` | `88.28` | **`+1,134.0%`** | **`12.34x`** | `-91.9%` | `16,477 → 330` (`-98.0%`) | `18,177 → 373` (`-98.0%`) |
| **W2 — 1,200 節點書籤樹重繪與關聯查詢**（15 資料夾 × 10 次重繪 + SortableJS + 5,000 次查詢） | `1,166.40` | `238.95` | **`+388.1%`** | **`4.88x`** | `-79.5%` | `10,043 → 1,607` (`-84.0%`) | `13,471 → 1,611` (`-88.0%`) |
| **W3 — 側邊欄即時漸進搜尋與閒置短路**（全滿載 DOM 下 50 次逐鍵搜尋 + 30 次空查詢 `handleSearch()`） | `6,384.62` | `1,904.37` | **`+235.3%`** | **`3.35x`** | `-70.2%` | `8,058 → 8` (`-99.9%`) | `32,335 → 37` (`-99.9%`) |
| **W4 — Spotlight 命令面板連續輸入檢索**（1,200 書籤 + 150 分頁 + 工作區 + 動作 × 40 次查詢 + 20 次方向鍵） | `36.21` | `3.66` | **`+889.2%`** | **`9.89x`** | `-89.9%` | `0 → 0` | `0 → 0` |
| **W5 — 高頻快訊串流與清單更新**（200 筆快訊突發插列 + 100 筆閱讀清單 & 100 筆封存 × 6 次更新） | `429.31` | `66.83` | **`+542.4%`** | **`6.42x`** | `-84.4%` | `10,016 → 250` (`-97.5%`) | `11,520 → 434` (`-96.2%`) |
| **整體加權幾何平均吞吐量 (Weighted Geomean, ops/sec)** | `55.0 ops/s` | `364.8 ops/s` | **`+563.1%`** | **`6.63x`** | **`-84.9%`** | **`44,594 → 2,195` (`-95.1%`)** | **`75,503 → 2,455` (`-96.7%`)** |
| **五項工作負載總牆鐘耗時 (Total Wall-Clock Time)** | `9,105.84 ms` | `2,302.09 ms` | **`+295.6%`** | **`3.96x`** | **`-74.7%`** | — | — |

> 註：W1–W5 五項個別工作負載、五項總牆鐘耗時（`+295.6%` / `3.96x`）與整體加權幾何平均吞吐量（`+563.1%` / `6.63x`）**全數突破 `+200%` (`3.0x`) 驗收門檻**。W3 即使強制對每一單字元鍵入同步 `await handleSearch()` 壓測極限 DOM 樹裁剪（未經 UI 層 90ms 輸入合併跳過中間字），仍將 DOM 節點建立由 `8,058` 降至 `8`（`-99.9%`）、DOM 變更數由 `32,335` 降至 `37`（`-99.9%`）。

## 影響面

- **新增檔案**：
  - `tools/perf-benchmark.mjs`（開發期效能基準量測工具，不進套件 zip）
  - `docs/specs/feature/BASE-032_performance-and-fluency-overhaul/SPEC.md`
  - `modules/ui/tab/reconcileChildren.js`
  - `modules/ui/tab/tabUpdateScheduler.js`
  - `usecase_tests/unit_tests/tabPipelinePerf.test.mjs`
  - `usecase_tests/unit_tests/bookmarkStatePerf.test.mjs`
  - `usecase_tests/unit_tests/searchSpotlightPerf.test.mjs`
  - `usecase_tests/unit_tests/uiFluencyPerf.test.mjs`
  - `usecase_tests/unit_tests/pr270ReviewFixes.test.mjs`
- **修改檔案**：
  - 分頁與拖曳管線：`sidepanel.js`、`modules/ui/tabRenderer.js`、`modules/ui/tab/tabListeners.js`、`modules/ui/tab/splitViewRenderer.js`、`modules/ui/otherWindowRenderer.js`、`modules/dragDropManager.js`
  - 狀態與清單渲染：`modules/stateManager.js`、`modules/ui/bookmarkRenderer.js`、`modules/ui/readingListRenderer.js`、`modules/ui/archiveRenderer.js`
  - 搜尋與 Spotlight：`modules/searchManager.js`、`modules/utils/searchUtils.js`、`modules/commandPalette/dataProvider.js`、`modules/commandPalette/searchContext.js`、`modules/spotlight/spotlightController.js`
  - 樣式與高頻互動：`sidepanel.css`、`options.css`、`modules/ui/newswireRenderer.js`、`modules/ui/hoverSummarizeManager.js`、`modules/ui/hoverTooltip.js`
  - 架構索引：`GEMINI.md`（同步更新 `key_files` 與 `build_tools`）
- **相容性與打包**：
  - 新增之 `modules/ui/tab/{reconcileChildren,tabUpdateScheduler}.js` 位於 `modules/` 下，由 `Makefile` `DEV_SRC_FILES` 遞迴納入開發包、發布版由 `esbuild sidepanel.js --bundle` 自動打包；`tools/perf-benchmark.mjs` 不進入擴充功能 zip。
  - `chrome.storage`、`manifest.json` 與 `_locales/` 零破壞性變更。

## Test Impact

- **新增單元測試（5 個測試套件、64 項效能、不變式與 PR #270 審查回歸測試）**：
  - `usecase_tests/unit_tests/tabPipelinePerf.test.mjs`（Keyed DOM 節點身分保留、焦點保留、點擊不吞沒、載入完成有界單次 Favicon 重試、Sortable 實例重用、事件合併與單調範圍升級）
  - `usecase_tests/unit_tests/bookmarkStatePerf.test.mjs`（`stateManager` O(1) 雙向索引一致性、無效寫入短路、書籤／閱讀清單／封存 DOM 節點重用與陳舊節點清理、`.matched-domain` `o -> xyz -> com` 節點池不殘留、`readingListSortOrder` `storage.onChanged` 即時同步與初始讀取防覆蓋競態）
  - `usecase_tests/unit_tests/searchSpotlightPerf.test.mjs`（空查詢短路、反白 XSS 安全、`WeakMap` 快取自動失效、搜尋中書籤刷新世代防略過、回收列 `classList` 隱藏同步、搜尋清空收合喇叭徽章還原、Spotlight 工作階段索引與事件失效、O(1) 方向鍵選取）
  - `usecase_tests/unit_tests/uiFluencyPerf.test.mjs`（快訊突發批次插列與 300 筆上限、單次事件派發、搜尋期間 `rowPool` 回收列隱藏同步、零 reflow 捲動補償、捲動即時取消 Hover Tooltip）
  - `usecase_tests/unit_tests/pr270ReviewFixes.test.mjs`（Spotlight 池化列 `subtitle` 卸載重掛載、`isMacPlatform` 與 macOS 專屬 `Ctrl+N/P` 平台守門、`tabRenderer`/`otherWindowRenderer` 有界 Favicon 完成態重試、跨搜尋展開收合之視窗與群組音訊徽章同步）
- **回歸與打包驗證指令**：
  - `./.agent/skills/code-review/scripts/lint-check.sh ./modules ./sidepanel.js`
  - `node tools/perf-benchmark.mjs --compare /tmp/arc-sidebar-baseline-bench.json --json-out /tmp/arc-sidebar-after-bench.json`
  - `npm run test:unit`
  - `npm run test:ci`
  - `make && make release`

## 驗收條件

- [x] **量化效能提升 ≥ +200%（吞吐量 ≥ 3.0x／幾何平均執行耗時 ≤ 33%）**：`tools/perf-benchmark.mjs` 背靠背實測整體加權幾何平均吞吐量提升 **`+563.1%`（`6.63x`，幾何平均延遲降低 `-84.9%` = 原耗時之 `15.1%`）**、五項總牆鐘耗時縮減 **`-74.7%`（`+295.6%` / `3.96x`）**，且 W1–W5 五項個別工作負載全數超越 `+200%` (`3.35x`–`12.34x`)；DOM 節點建立減少 **`-95.1%`**（`44,594 → 2,195`），DOM 變更數減少 **`-96.7%`**（`75,503 → 2,455`）。
- [x] **DOM 節點與焦點穩定性**：背景分頁更新、書籤刷新、閱讀清單與封存更新均就地重用未變更之 `HTMLElement`，不吞沒點擊、不遺失鍵盤焦點、不重置捲動位置。
- [x] **搜尋與 Spotlight 零退化**：多關鍵字、`tag:` 篩選、收合區塊 `search-reveal`、搜尋期間新分頁豁免、`searchResultUpdated` 事件 payload、Spotlight 跨來源搜尋與鍵盤導航行為 100% 符合既有契約。
- [x] **品質門檻全數通過**：`lint-check.sh` 零嚴重問題、`npm run test:unit`（75/75 suites, 1,074/1,074 tests）全數通過、Puppeteer `happy_path_*` E2E（34/34 本機可執行套件及 PR #270 審查修復後 11/11 目標 E2E 套件共 29 項案例）全數通過、`make && make release` 雙打包驗證乾淨無遺漏；審查強化後背靠背 `tools/perf-benchmark.mjs` 複測加權幾何平均吞吐量仍達 **`+509.0%`（`6.09x`，`67.7 → 412.0 ops/sec`）** 且 W1–W5 全數維持 **`> +200%`（`3.29x`–`10.80x`）**。

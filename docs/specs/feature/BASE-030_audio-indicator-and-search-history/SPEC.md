# BASE-030 — 分頁音訊／靜音指示器、跨介面搜尋關鍵字歷史與搜尋新分頁豁免

> T1 輕量 SPEC（分級理由：零新增 `manifest.json` 權限、不涉及同步引擎或破壞性資料遷移；`searchHistory` 為本機 `chrome.storage.local` 獨立選用陣列，缺值即空陣列）。隨 PR 一起審。

## 背景與問題

來自 Chrome Web Store 使用者真實回饋的三項高頻搜尋與分頁識別痛點（其中跨視窗釘選與整併獨立為後續 T2 `BASE-031`，本案先行交付基礎體驗強化）：

1. **發聲分頁無法定位與快速靜音**：側邊欄隱藏了傳統水平分頁列後，當背景某個分頁自動播放影音時，使用者無法從側邊欄分辨是哪個分頁在發出聲音，更無法在不離開當前頁面的情況下一鍵靜音（尤其當發聲分頁藏在收合群組或其他視窗中）。
2. **重複搜尋關鍵字缺乏歷史紀錄**：使用者經常反覆搜尋固定專案詞、網域或 `tag:` 標籤，在側邊欄與 `Cmd+Shift+K` Spotlight 每次都得重新輸入。直接監聽 `input` 存檔會把逐字輸入過程的半截字串（如 `g`、`gi`、`git`）寫入歷史造成污染。
3. **篩選狀態下延伸開啟的新分頁瞬間被隱藏**：在側邊欄輸入關鍵字篩出工作集後，使用者從結果頁中鍵點擊連結或按快捷鍵開新分頁時，`tabs.onCreated` 觸發 `updateTabList() -> handleSearch()`，因新分頁標題／URL 不含原關鍵字而立即被加上 `.hidden` 消失，迫使使用者清空搜尋而失去剛篩好的分頁視圖。

## 方案

### 1. 分頁音訊與靜音指示器（Audio & Mute Indicator）
- **純函式判準（`modules/utils/tabAudioUtils.js`）**：
  - `getTabAudioState(tab)`：依 `mutedInfo.muted === true` → `'muted'`、`audible === true` → `'playing'`、其餘 → `'silent'`（靜音優先於發聲，確保使用者靜音後音訊流暫停仍能看見靜音狀態並點擊解除）。
  - `hasPlayingAudio(tabs)`：判斷集合內是否有任一 `'playing'` 分頁，供收合容器提示使用。
- **UI 與增量更新**：
  - 於 `tabRenderer.js`（目前視窗）與 `otherWindowRenderer.js`（其他視窗）的分頁列 `titleWrapper` 右側、`.tab-actions` 外側掛載常駐按鈕 `.tab-audio-btn`（`data-action="toggle-mute"`）。
  - `'silent'` 時加 `.hidden`（`display: none`，零寬度佔用）；`'playing'` 顯示 `volume_up`（`--accent-color`）；`'muted'` 顯示 `volume_off`（次要色）。
  - `updateTabElement` 以 `dataset.audioState` 簽章比對，狀態未變時不重寫 `innerHTML`，防止高頻 `tabs.onUpdated` 吞沒滑鼠點擊。
  - 點擊 `.tab-audio-btn` 呼叫 `api.updateTab(tab.id, { muted: !currentlyMuted })` 並 `stopPropagation()`，不切換活動分頁。
  - 收合中的 `.tab-group-header` 與 `.window-folder` 若內部有 `hasPlayingAudio === true`，顯示靜態 `.group-audio-indicator`（`volume_up` 14px）。
- **鍵盤導航修正（`keyboardManager.js`）**：`getFocusableButtons` 過濾掉 `.hidden` 元素，確保無聲分頁按 `ArrowRight` 不會停在隱藏按鈕上，有聲／靜音分頁則可順暢聚焦切換。

### 2. 跨介面共用搜尋關鍵字歷史（Sidepanel + Spotlight）
- **純函式核心（`modules/utils/searchHistory.js`）**：
  - `isRecordableQuery(raw)`：trim 後長度 ≥ 2，或含中日韓字元（CJK）長度 ≥ 1；排除空白與單一英數字元。
  - `commitQueryToHistory(list, raw, max = 8)`：不分大小寫去重、保留最新輸入大小寫並置頂（LRU），上限 8 筆、單筆長度裁切 100 字元。
  - `removeQueryFromHistory(list, target)`：不分大小寫移除指定詞。
- **儲存與隱私守門（`modules/searchHistoryStore.js`）**：
  - 存於 `chrome.storage.local.searchHistory`，訂閱 `storage.onChanged` 使 Sidepanel 與 Spotlight 即時同步。
  - **無痕保護**：偵測 `inIncognitoContext` 或視窗 `incognito === true` 時阻擋新關鍵字寫入（`recordSearchQuery` no-op），但仍允許使用者主動刪除單筆或清除全部既有歷史。因 Spotlight 彈窗跨視窗重用不重載（`ISSUE-162 A2`），`spotlight.js` 於 `chrome.storage.session.onChanged` 監聽 `spotlightOriginWindowId` 變更並呼叫 `setSearchHistoryIncognito` 即時更新（非同步查詢期間採 fail-closed 預設阻擋寫入）。
- **防半截字 Commit 時機**：
  - Sidepanel：`#search-box` 按 `Enter`／`ArrowDown`，或搜尋非空時點擊／Enter 觸發 `#content-container` 內任一結果列。
  - Spotlight：`executeActive()` 執行結果動作前 `await recordSearchQuery(inputEl.value)`（確保在 `window.close()` 前寫入完成）。
- **共用膠囊列 UI（`modules/ui/searchHistoryUI.js`）**：
  - Sidepanel 聚焦於空白 `#search-box` 時展開 `#search-history-bar`；Spotlight 於空白 `#spotlight-input` 下方顯示 `#spotlight-history-bar`。
  - 膠囊支援點擊帶入搜尋、`×` 單筆刪除與「清除」全部；容器於 `mousedown` 呼叫 `preventDefault()` 防止輸入框失焦導致點擊失效。

### 3. 搜尋期間新開分頁豁免隱藏（Search New-Tab Exemption）
- 於 `searchManager.js` 維護 `activeExemptQuery` 與 `exemptTabIds: Set<number>`（搭配 `modules/utils/searchUtils.js` 純函式或模組匯出輔助驗證）。
- 當 `#search-box` 非空且處於關鍵字篩選模式（`filterPanelSections === true`）時，`sidepanel.js` 的 `chrome.tabs.onCreated` **僅針對所屬目前視窗**（`tab.windowId === resolvedMyWindowId`）呼叫 `search.notifyTabCreatedDuringSearch(tab.id)` 將新分頁加入 `exemptTabIds`（避免其他視窗開啟無關分頁時污染 `Other Windows` 篩選結果）；`tabs.onRemoved` 同步移除。
- `filterTabItem` 對位於 `exemptTabIds` 的分頁回傳 `matches: true`（保持可見且不加假反白）。
- 當使用者**清空搜尋框**或**變更搜尋框文字**（`trimmed !== activeExemptQuery`）時，立即清空 `exemptTabIds`，回歸正常關鍵字過濾。
- 匯出 `getSearchExemptTabIds()` 供後續 `BASE-031`「釘選搜尋結果為新視窗」一併納入當前搜尋工作集。

## 影響面

- 新增：`modules/utils/tabAudioUtils.js`、`modules/utils/searchHistory.js`、`modules/searchHistoryStore.js`、`modules/ui/searchHistoryUI.js`
- 修改：`modules/icons.js`、`modules/ui/tabRenderer.js`、`modules/ui/tab/tabListeners.js`、`modules/ui/otherWindowRenderer.js`、`modules/keyboardManager.js`、`modules/searchManager.js`、`modules/uiManager.js`、`sidepanel.html`、`sidepanel.js`、`sidepanel.css`、`spotlight.html`、`spotlight.js`、`modules/spotlight/spotlightController.js`
- 多語系：`_locales/*/messages.json`（14 語系新增靜音／解除靜音／發聲提示／最近搜尋／清除歷史字串）
- 文件與打包：`GEMINI.md`（更新 `key_files`）；`Makefile` 已整包複製 `modules/` 且 prod 由 esbuild 自入口 bundle，仍以 `make && make release` 實測驗證。

## Test Impact

- 新增單元測試：
  - `usecase_tests/unit_tests/tabAudioUtils.test.mjs`（三態優先序、群組/視窗發聲聚合）
  - `usecase_tests/unit_tests/searchHistory.test.mjs`（CJK 單字允許、單一英數拒絕、大小寫去重 LRU、上限裁切、單筆移除）
- 新增 E2E 測試：
  - `usecase_tests/puppeteer_tests/happy_path_audio_and_search_history.test.js`：
    1. 分頁 `muted` 切換與 `.tab-audio-btn` 顯示／點擊解除靜音（不搶當前 active tab）
    2. Sidepanel 搜尋關鍵字 Commit → 清空聚焦顯示歷史膠囊 → 點擊膠囊快速重搜 → 同步出現於 `spotlight.html` 並可點擊過濾／單筆刪除
    3. 搜尋關鍵字篩選中開新分頁（URL/標題不含關鍵字）保持豁免可見 → 修改關鍵字或清空搜尋後解除豁免
- 驗證指令：`npm run test:unit`、`npx jest usecase_tests/puppeteer_tests/happy_path_audio_and_search_history.test.js`、`npm run test:ci`、`make && make release`。

## 驗收條件

- [x] 發聲中分頁常駐顯示喇叭圖示（`volume_up`），已靜音分頁常駐顯示靜音圖示（`volume_off`），無聲未靜音分頁隱藏按鈕不佔寬度。
- [x] 點擊分頁喇叭／靜音按鈕可直接切換靜音狀態，且不會切換當前瀏覽器聚焦分頁（含目前視窗與其他視窗分頁）。
- [x] 收合中的分頁群組與其他視窗內部有未靜音發聲分頁時，標題列顯示發聲提示圖示。
- [x] 逐字輸入搜尋詞不會把半截字寫入歷史；按 `Enter`／`ArrowDown`／點擊結果（含 Spotlight 執行結果）才會寫入歷史。
- [x] 聚焦空白搜尋框時顯示最近搜尋膠囊列，Sidepanel 與 Spotlight 雙向共用同一份歷史紀錄，支援點擊重搜、單筆刪除與全部清除；無痕視窗不寫入歷史。
- [x] 側邊欄關鍵字篩選期間新開啟的分頁豁免隱藏（保持可見），直到清空搜尋或變更搜尋關鍵字後解除豁免。
- [x] 14 語系齊備，單元測試、CI happy-path E2E 與 `make && make release` 全數通過。

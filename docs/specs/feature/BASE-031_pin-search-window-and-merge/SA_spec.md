# SA — Pin Search Results to Window & Seamless Window Merge（釘選搜尋結果為新視窗與雙向視窗整合）

| Attribute | Details |
| :--- | :--- |
| **Version** | v1.1 |
| **Status** | Approved（使用者授權直接推進 Phase B；含 PR #266 review 修訂） |
| **Author** | Antigravity |
| **Reviewers** | Tai |
| **Created** | 2026-11-30 |
| **PRD** | `PRD_spec.md` v1.1 |

## 1. Overview

### 1.1 Scope

- **新增 `modules/window/`**：
  - `pinnedWindowLogic.js`：純函式決策核心（抽取工作集計算、Split View 夥伴擴展、合併目標視窗自動路由、視窗選單標籤格式化）。
  - `pinnedWindowStore.js`：`chrome.storage.session.pinnedSearchWindows` read-modify-write 儲存層（`createPinnedWindowStore` DI）＋`storage.onChanged` 跨 context 即時鏡像同步。
  - `pinnedWindowService.js`：**Service Worker 端原子視窗操作協調器**（處理跨視窗拆窗、合併、自動建同名群組、Workspace 解綁保護與 Undo 復原）。
- **新增 UI 模組**：
  - `modules/ui/pinnedWindowBar.js`：釘選視窗頂部狀態橫幅（`#pinned-window-bar`）與合併回原視窗／更多選單／解除釘選互動，及接收合併廣播顯示 10 秒 Undo Toast。
- **修改既有模組**：
  - `modules/icons.js`：新增 `push_pin`、`call_merge` M3 圖示。
  - `modules/apiManager.js`：新增 `createWindow`、`moveTabs` 封裝。
  - `modules/searchManager.js`：於 `searchResultUpdated` 事件附帶目前視窗可抽取之 `pinCandidateTabIds`。
  - `modules/ui/searchUI.js`、`sidepanel.html`、`sidepanel.js`、`sidepanel.css`：搜尋狀態列新增 `#pin-search-window-btn`；頂部新增 `#pinned-window-bar`。
  - `modules/ui/otherWindowRenderer.js`：釘選視窗 `push_pin` 徽章、`{query} (N)` 標題與每個 `.window-folder` 的「收入此視窗」按鈕（`.window-merge-btn`），並為其他視窗分頁綁定右鍵選單。
  - `modules/ui/contextMenuManager.js`：新增「移至目前視窗」（跨視窗分頁）與「移至其他視窗…」（本視窗分頁）。
  - `modules/modalManager.js`：新增 `showWindowPickerDialog(windows, title)` 目標視窗選擇器。
  - `modules/workspace/workspaceLifecycle.js`：`rebindOnce()` 排除 `pinnedSearchWindows` 防止休眠工作區誤綁；`windows.onRemoved` 清理過期釘選紀錄。
  - `background.js`：頂層初始化 `initPinnedWindowService()`。
  - `_locales/*` ×14 語系、`GEMINI.md` `key_files`。
- **不動**：`manifest.json`（零新權限）、`Makefile`（無新頂層入口 HTML/JS）。

### 1.2 Architecture & Process Survival Design

> **關鍵架構決策（為什麼 `merge` 必須由 Service Worker 執行）**：
> 當使用者身處「釘選視窗 W2」點擊頂部橫幅「合併回原視窗 W1」時，一旦 `chrome.tabs.move` 把 W2 最後一個分頁移出，瀏覽器會**立即銷毀視窗 W2 並終止 W2 的 `sidepanel.html` JS 執行緒**。若後續的 `addTabToNewGroup`（建立同名分頁群組）與 Undo Toast 派發寫在 W2 的 sidepanel 內，將因 context 終止而中斷失效。
> 因此，跨視窗搬移＋建群組統一交由常駐之 `background.js`（`pinnedWindowService`）原子執行，完成後廣播 `pinnedWindow:merged` 予存活中的目標視窗 W1 Side Panel 顯示可復原 Toast。

```mermaid
sequenceDiagram
    participant P2 as "釘選視窗 W2 (sidepanel)"
    participant SW as "background.js (pinnedWindowService)"
    participant Chrome as "chrome.tabs / windows / tabGroups"
    participant Store as "pinnedWindowStore (storage.session)"
    participant P1 as "目標視窗 W1 (sidepanel)"

    P2->>SW: sendMessage({ action: 'pinnedWindow:merge', sourceWindowId: W2, targetWindowId: W1, createGroup: true })
    SW->>Store: readPinnedWindowsFromStorage() -> 取得 { query: 'react' }
    SW->>Chrome: tabs.move(w2TabIds, { windowId: W1, index: -1 })
    Note over P2,Chrome: W2 分頁歸零自動關閉，SW 不受影響繼續執行並清除 W2 釘選／Workspace 綁定
    SW->>Store: removePinnedWindow(W2)
    SW->>Chrome: addTabToNewGroup(nonPinnedIds, 'react', 'cyan', W1)
    SW->>Chrome: windows.update(W1, { focused: true })
    SW-->>P1: sendMessage({ type: 'pinnedWindow:merged', targetWindowId: W1, movedTabIds, createdGroupId, label: 'react', previousPinnedEntry, previousWorkspaceId })
    P1->>P1: showToast + claimUndo (10s 內可一鍵拆回獨立釘選視窗)
```

## 2. Requirement Traceability Matrix

| PRD 需求 | 落點模組 / 函式 | 驗證方式 |
| :--- | :--- | :--- |
| **FR-1.01** 工作集 ≥1 且原視窗有剩餘分頁才顯示釘選鈕 | `pinnedWindowLogic.selectPinWorkingSetTabs` + `searchManager` + `searchUI` | UT + E2E |
| **FR-1.02** 預設排除原生 `tab.pinned` 分頁 | `pinnedWindowLogic.selectPinWorkingSetTabs` | UT + E2E ⭐ |
| **FR-1.03** Split View 夥伴分頁一併納入搬移 | `pinnedWindowLogic.selectPinWorkingSetTabs` | UT |
| **FR-1.04** 無損建窗 (`windows.create({tabId})` + `tabs.move`)、記搜尋歷史、清原搜尋框、Toast | `pinnedWindowService.handleExtract` + `sidepanel.js` | E2E ⭐ |
| **FR-2.01** 釘選視窗頂部顯示 `#pinned-window-bar` 橫幅 | `pinnedWindowBar.js` + `sidepanel.html` | E2E ⭐ |
| **FR-2.02** 合併目標視窗智慧路由（原視窗優先 → 唯一他窗直併 → 多窗選單 → 末窗轉正） | `pinnedWindowLogic.resolveMergeTarget` + `pinnedWindowBar.js` | UT (全分支窮舉) + E2E |
| **FR-2.03** 合併預設自動建立 `{query}` 同名 Tab Group（Dia 自動降級） | `pinnedWindowService.handleMerge` + `api.addTabToNewGroup` | E2E ⭐ |
| **FR-2.04** `[▾]` 提供「合併但不分組」與「合併至指定視窗…」 | `pinnedWindowBar.js` + `modalManager.showWindowPickerDialog` | E2E |
| **FR-2.05** `[×]` 解除釘選標記保留為一般視窗 | `pinnedWindowStore.removePinnedWindow` + `pinnedWindowBar.js` | E2E |
| **FR-3.01** `Other Windows` 釘選視窗顯示 `push_pin` 徽章與 `{query} (N)` | `otherWindowRenderer.js` | E2E ⭐ |
| **FR-3.02** `Other Windows` 每列提供「收入此視窗」按鈕（一般視窗先解綁 Workspace） | `otherWindowRenderer.js` + `pinnedWindowService.handleMerge` | E2E ⭐ |
| **FR-3.03** 分頁右鍵選單「移至目前視窗／移至其他視窗…」 | `contextMenuManager.js` + `otherWindowRenderer.js` | E2E |
| **FR-4.01** 拆窗與合併皆提供 10 秒 Undo Toast (`claimUndo`) | `pinnedWindowBar.js` + `pinnedWindowService.handleUndoMerge` | E2E ⭐ |
| **FR-4.02** `workspaceLifecycle.rebindOnce()` 跳過 `pinnedSearchWindows` | `workspaceLifecycle.js` | UT / E2E |
| **FR-4.03** `windows.onRemoved` 與啟動時自動清理過期釘選紀錄 | `workspaceLifecycle.js` + `pinnedWindowService.js` | UT + E2E |
| **FR-4.04** 14 國語系完整翻譯 | `_locales/*/messages.json` | 建置與 JSON 驗證 |

## 3. Component Design (Module Impact Map)

### 3.1 新增模組（NEW）

| 檔案路徑 | 職責與公開介面 | 執行 Context |
| :--- | :--- | :--- |
| `modules/window/pinnedWindowLogic.js` | 純函式：`selectPinWorkingSetTabs(tabs, visibleTabIds)`、`resolveMergeTarget(pinnedEntry, currentWindowId, openNormalWindows, sourceIncognito)`、`sanitizePinnedGroupTitle(query)`、`formatWindowPickerLabel(win, idx, meta)` | 共用（Node UT 可直測） |
| `modules/window/pinnedWindowStore.js` | `pinnedSearchWindows`（`storage.session`）read-modify-write：`createPinnedWindowStore`、`initPinnedWindows`、`getPinnedWindow`、`isPinnedWindow`、`readPinnedWindowsFromStorage`、`setPinnedWindow`、`removePinnedWindow`、`prunePinnedWindows`、`subscribePinnedWindows` | Sidepanel / SW |
| `modules/window/pinnedWindowService.js` | SW 訊息與生命週期服務：`initPinnedWindowService()`；處理 `pinnedWindow:extract`、`pinnedWindow:merge`、`pinnedWindow:undoMerge`；監聽 `windows.onRemoved` 清理釘選狀態；完成合併時廣播 `pinnedWindow:merged` | Background SW |
| `modules/ui/pinnedWindowBar.js` | Sidepanel 端控制器：`initPinnedWindowUI({ clearSearch })`——渲染 `#pinned-window-bar`、處理 `#pin-search-window-btn` 點擊、處理橫幅主按鈕／下拉選單／解除按鈕、監聽 `pinnedWindow:merged` 顯示本視窗 Undo Toast | Sidepanel |

### 3.2 修改模組（MODIFY）

| 檔案路徑 | 變更說明 |
| :--- | :--- |
| `modules/icons.js` | 新增 `'push_pin'`、`'call_merge'` SVG 路徑 |
| `modules/apiManager.js` | 新增 `createWindow(createData)`、`moveTabs(tabIds, moveProperties)` 封裝 |
| `modules/searchManager.js` | `filterTabsAndGroups` 回傳 `{ visibleCount, visibleTabIds }`；`handleSearch` 呼叫 `selectPinWorkingSetTabs` 計算 `pinCandidateTabIds` 並隨 `searchResultUpdated` 派發 |
| `modules/ui/elements.js` | 匯出 `pinSearchWindowBtn`、`pinnedWindowBar` |
| `modules/ui/searchUI.js` | `updateSearchResultCount(tabCount, bookmarkCount, pinCandidateTabIds)` 控制 `#pin-search-window-btn` 顯隱與計數文案 |
| `modules/ui/otherWindowRenderer.js` | 釘選視窗標題與 `push_pin` 徽章、`.window-merge-btn` 整窗收入按鈕、分頁列綁定 `bindContextMenu` |
| `modules/ui/contextMenuManager.js` | 新增跨視窗分頁搬移選單項（「移至目前視窗」／「移至其他視窗…」） |
| `modules/modalManager.js` | 新增 `showWindowPickerDialog(candidates, { title })` |
| `modules/workspace/workspaceLifecycle.js` | `rebindOnce()` 讀取 `readPinnedWindowsFromStorage()` 並過濾釘選視窗 |
| `background.js` | 頂層呼叫 `initPinnedWindowService()` |
| `sidepanel.html` / `sidepanel.css` / `sidepanel.js` | `#pinned-window-bar` 與 `#search-status-row > #pin-search-window-btn` DOM／樣式／初始化 |

## 4. Data & Message Protocol Design

### 4.1 Storage Schema Diff

```js
// NEW — chrome.storage.session（隨瀏覽器重啟自動清空，耐 MV3 SW 休眠喚醒）
pinnedSearchWindows: {
  // key = String(windowId)
  "1042": {
    query: "react",          // 觸發釘選時之搜尋字串（去頭尾空白，上限 100 字）
    originWindowId: 1001,    // 拆出前之來源視窗 ID
    createdAt: 1764478000000 // 建立時戳 (epoch ms)
  }
}
```
- **配額與清理**：單筆約 90 Bytes，存於 `chrome.storage.session` 於瀏覽器重啟時自動歸零（徹底杜絕回收 `windowId` 碰撞），執行期隨 `chrome.windows.onRemoved` 即時刪除並於 `initPinnedWindows` 對照存活視窗 `prunePinnedWindows`。無須 migration。

### 4.2 Runtime Message Protocol (`sidepanel` ↔ `background`)

| Message `action` / `type` | 方向 | Payload | Response / 行為 |
| :--- | :--- | :--- | :--- |
| `pinnedWindow:extract` | Sidepanel → SW | `{ originWindowId: number, tabIds: number[], query: string }` | `{ ok: true, newWindowId: number, movedTabIds: number[] }`（建立視窗、搬移分頁、寫入 `pinnedSearchWindows`） |
| `pinnedWindow:merge` | Sidepanel → SW | `{ sourceWindowId: number, targetWindowId: number, createGroup: boolean, groupTitle?: string }` | `{ ok: true, movedTabIds: number[], createdGroupId: number\|null, previousPinnedEntry, previousWorkspaceId }`（驗證存活與 `incognito` 一致 → `tabs.move` → 清來源綁定／釘選標記 → 建群組），並廣播 `pinnedWindow:merged` |
| `pinnedWindow:undoMerge` | Sidepanel → SW | `{ originWindowId: number, tabIds: number[], createdGroupId?: number\|null, previousPinnedEntry?: object\|null, previousWorkspaceId?: string\|null }` | `{ ok: true, restoredWindowId: number }`（退群組 → 無損拆回獨立視窗 → 還原 `pinnedSearchWindows` 紀錄或原 Workspace 綁定） |
| `pinnedWindow:merged` | SW → Sidepanels (廣播) | `{ targetWindowId: number, movedTabIds: number[], createdGroupId: number\|null, label: string, previousPinnedEntry: object\|null, previousWorkspaceId: string\|null }` | `myWindowId === targetWindowId` 的 Sidepanel 顯示 10 秒 Undo Toast |

## 5. Test Impact Analysis

### 5.1 既有測試相容性評估
- **`happy_path_search.test.js` / `happy_path_spotlight_search.test.js` / `happy_path_search_archive_newswire.test.js`**：
  - 保留 `#search-result-count` 原始 `id`、文字格式與 `.hidden` 切換邏輯（外層包 `.search-status-row` flex 容器），既有選擇器 100% 相容。
- **`other_windows` 相關行為**：
  - `.window-folder`、`.window-title`、`.window-edit-btn` 結構與類別完全保留；新增 `.window-merge-btn` 與釘選徽章 `.window-pin-badge`。

### 5.2 新增測試計畫
- **單元測試 `usecase_tests/unit_tests/pinnedWindowLogic.test.mjs`**：
  - `selectPinWorkingSetTabs`：排除原生 `pinned` 分頁、展開 Split View 夥伴分頁、全視窗皆命中時 `canExtract === false`、空命中時 `canExtract === false`。
  - `resolveMergeTarget`：原視窗存活直併、原視窗關閉剩 1 窗直併、原視窗關閉剩 ≥2 窗回傳 `pick`、跨 `incognito` 視窗隔離、剩 0 窗回傳 `none`。
- **端對端測試 `usecase_tests/puppeteer_tests/happy_path_pin_search_window.test.js`**：
  1. 搜尋命中分頁（含驗證原生 `pinned` 分頁被排除）→ 點擊 `#pin-search-window-btn` → 驗證新視窗建立、分頁 `tabId` 無損搬移、`pinnedSearchWindows` 寫入、原視窗搜尋清空。
  2. 在主視窗 `Other Windows` 驗證釘選視窗顯示徽章與 `{query} (N)`；在新視窗新增延伸分頁後，觸發合併回原視窗 → 驗證所有分頁（含延伸分頁）無損回到原視窗且自動收攏進名為 `{query}` 的 Tab Group，釘選視窗關閉。
  3. 點擊目標視窗 Toast 的「復原」按鈕 → 驗證分頁退群並重新拆回獨立釘選視窗；以及從 `Other Windows` 點擊 `.window-merge-btn` 一鍵拉回。

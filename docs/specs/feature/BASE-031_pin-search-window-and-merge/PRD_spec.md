# PRD: Pin Search Results to Window & Seamless Window Merge — 釘選搜尋結果為新視窗與雙向視窗整合

| Attribute | Details |
| :--- | :--- |
| **Version** | v1.1 |
| **Status** | Approved |
| **Author** | Antigravity |
| **Reviewers** | Tai |
| **Created** | 2026-11-30 |
| **Last Updated** | 2026-11-30 |
| **Origin** | Chrome Web Store 使用者評論回饋第 3 項延伸設計；前置基礎案 `BASE-030`（音訊指示器、共用搜尋歷史、搜尋新分頁豁免） |

## 1. Introduction

### 1.1 Problem Statement

當使用者在側邊欄累積數十個分頁並以關鍵字篩選出某個任務相關的數個分頁時，代表使用者正在進行**「聚焦特定主題的階段性研究」**。雖然 `BASE-030` 已讓單次搜尋期間新開的分頁暫時豁免隱藏，但一旦使用者在研究過程中還想再搜尋別的詞、整理群組、或暫時切換去處理其他任務，原視窗的「臨時搜尋視圖」就會消失，所有剛才篩出來與延伸開出的分頁又重新混入幾十個分頁的大海中。

反之，若使用者手動把分頁拖成新視窗，傳統瀏覽器缺乏「任務完成後輕鬆把這扇臨時視窗收合回原視窗（且不散落）」的動線，導致視窗越開越多、管理成本更高。

### 1.2 Goals & Objectives

- **目標 1（一鍵無損抽離）**：在關鍵字搜尋結果列提供「釘選為視窗」入口，一鍵將目前視窗的可見搜尋工作集分頁**無損搬移（零重載、不斷線）**至獨立新視窗，讓延伸瀏覽完全不受關鍵字篩選束縛。
- **目標 2（雙向無縫回歸）**：不論使用者身處「釘選視窗內」或「主視窗／其他視窗內」，都能一鍵將釘選視窗（含期間新開的延伸分頁）整合回目標視窗。
- **目標 3（回歸不散落）**：整合回目標視窗時，**預設自動收攏為以「搜尋關鍵字」命名的 Tab Group**（同時保留「合併但不分組」與「合併至指定視窗…」彈性選項），避免延伸分頁混入分頁海。
- **目標 4（零誤傷與可逆性）**：與既有 Workspaces、Linked Tabs、Tab Routing Rules、Split View 及 Dia 瀏覽器能力降級完全相容，並提供 10 秒 Undo Toast 安全網。

### 1.3 Success Metrics (KPIs)

本專案無遙測，以質性訊號與驗收條件衡量：第 4 節 Acceptance Criteria 全數通過，且多視窗抽離／合併／復原 Puppeteer E2E 納入 CI `happy_path_*` 穩定綠燈。

## 2. User Stories

| ID | As a (Role) | I want to (Action) | So that (Benefit) | Priority |
| :--- | :--- | :--- | :--- | :--- |
| US-01 | 分頁眾多的研究者 | 將搜尋篩選出的分頁一鍵「釘選為新視窗」 | 在乾淨獨立視窗內自由點開延伸網頁，不被搜尋篩選限制也不混入主視窗 | High |
| US-02 | 完成階段研究的釘選視窗使用者 | 點擊釘選視窗頂部橫幅「合併回原視窗」，自動收攏成同名分頁群組 | 連同延伸開啟的新分頁一起整齊歸隊回主視窗，不會散落遺失脈絡 | High |
| US-03 | 習慣留在主視窗總覽的使用者 | 直接從側邊欄 `Other Windows` 點擊「收入此視窗」按鈕 | 不用切換視窗就能把外面的釘選視窗（或一般視窗）整包拉回目前視窗 | High |
| US-04 | 擁有多個工作區視窗的使用者 | 合併時若原視窗已關閉（或想改併入另一視窗），能選擇目標視窗或選擇不分組合併 | 多視窗工作流下動線永遠不斷裂 | Medium |
| US-05 | 誤觸按鈕的使用者 | 在釘選拆窗或合併視窗後透過 10 秒 Toast 點擊「復原」 | 操作可逆、零心理負擔 | Medium |

## 3. Functional Requirements

> 使用 EARS syntax。「搜尋工作集」定義為：目前視窗中符合當前關鍵字過濾條件之分頁，聯集 `BASE-030` 當前搜尋豁免之新開分頁（`exemptTabIds`），並排除 Chrome 原生固定分頁（`tab.pinned === true`）。

### 3.1 釘選搜尋結果為新視窗（Extract / Pin Flow）

- **FR-1.01 (State)**: 當 `#search-box` 處於有效關鍵字篩選模式（非 `tag:` 純書籤查詢）、目前視窗「搜尋工作集」分頁數 `N >= 1`，且目前視窗總分頁數 `> N`（即搬移後原視窗至少仍保留 1 個分頁）時，搜尋結果狀態列必須顯示「釘選為視窗 (N)」動作按鈕。
- **FR-1.02 (Unwanted)**: Chrome 原生固定分頁（`tab.pinned === true`）預設**不得**納入抽取範圍，避免將使用者固定於主視窗的常駐工具頁（信箱、日曆）抽離。
- **FR-1.03 (Complex)**: 若搜尋工作集內任一分頁屬於 Chrome Split View（`splitViewId > 0`），系統必須將同視窗相同 `splitViewId` 的夥伴分頁一併納入搬移集合，避免單邊搬移破壞雙欄配對。
- **FR-1.04 (Event)**: 當使用者點擊「釘選為視窗」時，系統必須：
  1. 將當前關鍵字寫入共用搜尋歷史（`recordSearchQuery`）。
  2. 以工作集第一個分頁呼叫 `chrome.windows.create({ tabId, focused: true })` 建立新視窗（不產生多餘空白 New Tab、不重新載入網頁），再將其餘分頁依原索引順序以 `chrome.tabs.move` 搬入新視窗。
  3. 於 `chrome.storage.session.pinnedSearchWindows` 記錄 `{ [newWindowId]: { query, originWindowId, createdAt } }`（session-scoped：耐 MV3 SW 休眠重啟，並於瀏覽器重啟時自動歸零，避免回收再利用的 `windowId` 與舊紀錄碰撞）。
  4. Best-effort 嘗試開啟新視窗之 Side Panel（失敗靜默降級，不阻斷搬移）。
  5. 自動清空原視窗 `#search-box` 恢復完整列表，並於原視窗顯示 10 秒可復原 Toast（「已將『{query}』的 N 個分頁釘選為新視窗」＋「復原」）。

### 3.2 釘選視窗內狀態橫幅與回歸動線（In-Window Merge Flow）

- **FR-2.01 (State)**: 當某視窗 ID 存在於 `pinnedSearchWindows` 時，該視窗的 Side Panel 頂部（`#workspace-row` 下方）必須顯示「釘選視窗狀態橫幅」，呈現釘選關鍵字 `{query}`、主按鈕「合併回原視窗」、更多選項鈕 `[▾]` 與解除標記鈕 `[×]`。
- **FR-2.02 (Event)**: 當使用者點擊主按鈕「合併回原視窗」時：
  - 若 `originWindowId` 仍存在且為一般視窗（`type === 'normal'`），系統必須將本釘選視窗內所有分頁無損搬移至 `originWindowId` 尾端並聚焦 `originWindowId`。
  - 若 `originWindowId` 已關閉且目前僅有 **1 個** 其他一般視窗，系統必須直接將分頁合併至該視窗並聚焦。
  - 若 `originWindowId` 已關閉且目前有 **≥ 2 個** 其他一般視窗，系統必須彈出目標視窗選擇選單供使用者指定合併對象。
  - 若目前場上已**無任何其他一般視窗**，系統必須移除本視窗之 `pinnedSearchWindows` 標記轉為一般視窗，並以 Toast 提示使用者。
- **FR-2.03 (State — 預設合併為同名群組)**: 執行釘選視窗整併（不論經由 FR-2.02 或 FR-3.02）且瀏覽器支援分頁群組（`isTabGroupingAvailable() === true`）時，系統**預設必須**將本次搬入目標視窗的非 pinned 分頁自動收攏為一個以 `{query}` 命名的新 Tab Group。
- **FR-2.04 (Optional)**: 點擊橫幅 `[▾]` 選單必須提供：
  - (a)「合併回原視窗（不建立群組）」（跳過 FR-2.03 自動分組，純搬移分頁）
  - (b)「合併至指定視窗…」（列出所有其他開啟中的一般視窗：顯示 Workspace 名稱／自訂視窗名／分頁數，選中後預設依 FR-2.03 收攏為群組）
- **FR-2.05 (Event)**: 點擊橫幅 `[×]`（「保留為一般視窗」）時，系統必須僅刪除 `pinnedSearchWindows[windowId]` 紀錄並隱藏橫幅，不移動任何分頁。

### 3.3 `Other Windows` 跨視窗整合與單頁搬移動線（Cross-Window Flow）

- **FR-3.01 (State)**: 在 `Other Windows` 區塊渲染時，若某視窗存在於 `pinnedSearchWindows`，其 `.window-folder` 列必須顯示釘選圖示徽章（`push_pin`）與標題 `{query} ({tabCount})`（若使用者另透過鉛筆自訂視窗名稱，自訂名稱優先顯示但保留釘選徽章）。
- **FR-3.02 (Event)**: 在 `Other Windows` 每個 `.window-folder` 列必須提供「收入此視窗（Merge into current window）」動作按鈕：
  - 若來源視窗屬 `pinnedSearchWindows`，搬入目前視窗後依 FR-2.03 預設建立 `{query}` 同名分頁群組。
  - 若來源視窗屬一般視窗（非釘選視窗），搬入目前視窗尾端（不強制建新群組；若來源視窗已綁定 Workspace，須先解除綁定以保護其最後有效快照）。
- **FR-3.03 (Event)**: 分頁右鍵選單（`contextMenuManager`）於開啟中一般視窗數 `>= 2` 時，必須提供「移至其他視窗…」選項，支援將單一分頁無損搬移至指定視窗。

### 3.4 Undo 復原與生命週期防呆（Safety & Compatibility）

- **FR-4.01 (Event)**: 釘選拆窗（FR-1.04）與整窗合併（FR-2.02 / FR-3.02）完成後，聚焦視窗之 Side Panel 必須顯示 10 秒 Undo Toast（`claimUndo`）：
  - 拆窗之「復原」：將新視窗分頁搬回原視窗並清除釘選紀錄。
  - 合併之「復原」：將剛搬入的那批分頁（若建了群組則先退群）重新拆回獨立視窗，並還原 `pinnedSearchWindows` 紀錄（或還原被合併一般視窗原有的 Workspace 綁定）。
- **FR-4.02 (Unwanted — Workspace 自動重綁防護)**: 背景 `workspaceLifecycle.js` 的 `rebindOnce()` 在掃描未綁定視窗時，**不得**將存在於 `pinnedSearchWindows` 的視窗自動綁定至任何休眠 Workspace。
- **FR-4.03 (Event)**: `chrome.windows.onRemoved` 觸發或擴充功能啟動時，必須自動清理 `pinnedSearchWindows` 中已不存在的過期 `windowId`。
- **FR-4.04**: 所有新增 UI 文案同步寫入 `_locales` 14 國語系。

## 4. Acceptance Criteria

### AC for FR-1.01 ~ FR-1.04（無損釘選搜尋結果為新視窗）
```gherkin
Given 目前視窗有 5 個一般分頁（其中 2 個匹配關鍵字 "react"、3 個不匹配）與 1 個標題含 "react" 的原生 pinned 分頁
When 使用者在側邊欄輸入 "react"
Then 搜尋狀態列顯示「釘選為視窗 (2)」按鈕（排除原生 pinned 分頁）

When 使用者點擊「釘選為視窗 (2)」
Then 系統建立 1 個新瀏覽器視窗，內含恰好該 2 個一般分頁（tabId 維持不變、無多餘空白 New Tab）
  And 原生 pinned 分頁仍留在原視窗
  And "react" 被記錄至 searchHistory
  And pinnedSearchWindows 記錄新視窗之 { query: "react", originWindowId }
  And 原視窗搜尋框自動清空並顯示 3 個一般分頁 + 1 個 pinned 分頁與可復原 Toast
```

### AC for FR-2.01 ~ FR-2.03（釘選視窗一鍵合併回原視窗並自動建群組）
```gherkin
Given 釘選視窗（query = "react"）內原有 2 個分頁，且使用者又在該視窗新開了 1 個不含 "react" 的延伸分頁（共 3 個分頁）
  And 原視窗仍然開啟、瀏覽器支援 tabGroups
When 使用者在釘選視窗頂部橫幅點擊「合併回原視窗」
Then 3 個分頁全部無損搬回原視窗（tabId 不變）
  And 該 3 個分頁在原視窗自動收攏為標題為 "react" 的新 Tab Group
  And 釘選視窗自動關閉，pinnedSearchWindows 內對應紀錄被清除
```

### AC for FR-2.02（原視窗已關閉時的智慧降級路由）
```gherkin
Given 釘選視窗的原視窗已被關閉，且場上僅剩另 1 個一般視窗 W2
When 使用者在釘選視窗點擊「合併回原視窗」
Then 分頁直接無損合併至 W2 並聚焦 W2

Given 釘選視窗的原視窗已被關閉，且場上另有 2 個一般視窗 W2 與 W3
When 使用者在釘選視窗點擊「合併回原視窗」
Then 系統彈出目標視窗選擇選單列出 W2 與 W3，使用者選定後合併至該視窗
```

### AC for FR-3.01 / FR-3.02（從 Other Windows 一鍵收入目前視窗）
```gherkin
Given 使用者位於主視窗，且場上存在釘選視窗「react」（含 4 個分頁）
Then 主視窗側邊欄 Other Windows 顯示帶釘選圖示徽章的「react (4)」列與「收入此視窗」按鈕

When 使用者點擊該列的「收入此視窗」按鈕
Then 4 個分頁無損搬入主視窗並自動建立名為 "react" 的 Tab Group，釘選視窗關閉
```

### AC for FR-4.01（Undo 復原）
```gherkin
Given 使用者剛將釘選視窗「react」的 3 個分頁合併回主視窗並自動建立了群組
When 使用者在 10 秒內點擊主視窗 Toast 的「復原」
Then 該 3 個分頁解除該新建群組並重新拆回獨立釘選視窗「react」
```

### AC for FR-4.02（Workspace 防誤綁）
```gherkin
Given 存在一個休眠中的 Workspace「前端研究」，其快照 URL 與釘選視窗「react」100% 相同
When 釘選視窗建立並觸發 windows.onCreated 4 秒後的 rebindOnce()
Then 釘選視窗不會被綁定至「前端研究」Workspace，「前端研究」的快照保持原狀不被覆寫
```

## 5. User Experience (UI/UX)

```mermaid
flowchart LR
    S1["搜尋 'react' 命中 2 頁"] --> S2["點擊『📌 釘選為視窗 (2)』"]
    S2 --> S3["新視窗專注研究 + 自由開延伸頁"]
    S3 -->|"釘選視窗頂部橫幅"| S4["點擊『↙ 合併回原視窗』"]
    S3 -->|"主視窗 Other Windows"| S5["點擊『↙ 收入此視窗』"]
    S4 --> S6["無損歸隊至目標視窗 + 自動收攏為 'react' 群組 + 10s 復原 Toast"]
    S5 --> S6
```

## 6. Non-Functional Requirements

- **零網頁重載與群組重整語意（Zero-Reload Tab Move & Group Semantics）**：全程使用 `chrome.windows.create({ tabId })` 與 `chrome.tabs.move`，確保網頁內表單狀態、影片播放進度、WebSocket 連線與 `linkedTabs` 書籤關聯 `tabId` 100% 保持不斷線。依 Chrome API 行為，跨視窗搬移分頁時會脫離原視窗既有 Tab Group（在新視窗呈現為乾淨工作集），並於合併回目標視窗時依 FR-2.03 統一收攏至以搜尋關鍵字命名的新 Tab Group。
- **Permissions**：不新增任何 `manifest.json` 權限。
- **Browser Compatibility（Dia 相容）**：當 `isTabGroupingAvailable() === false` 時，FR-2.03 自動降級為純搬移分頁（不嘗試建立群組），且橫幅 `[▾]` 隱藏分組相關子項。
- **Workspace Snapshot & Merge Safety**：整併來源視窗時，先驗證來源與目標視窗皆存活且 `incognito` 屬性一致，於 `chrome.tabs.move` 成功完成後立即解除來源視窗之 Workspace 綁定與釘選標記（避免搬移失敗時提前遺失狀態，且遠早於 2 秒去抖快照計時器；`windows.onRemoved` 亦同步取消計時器）。

## 7. Out of Scope

- **`pinnedSearchWindows` 跨工作階段或跨裝置持久化**：瀏覽器 `windowId` 為單次執行期暫態整數（重啟會回收重編），故存於 `chrome.storage.session`，不跨重啟或跨裝置同步。
- **跨視窗拖放（SortableJS 跨 `.window-folder` 拖曳）**：`Other Windows` 目前設計為收合式清單，本案以明確按鈕與右鍵選單提供確定性跨視窗搬移，不改動 SortableJS 容器拓撲以免引入拖放迴歸。
- **無痕視窗與一般視窗互併**：Chrome API 原生禁止跨 `incognito` 邊界 `tabs.move`，UI 與 SW 皆嚴格過濾／攔截僅允許相同 `incognito` 屬性之視窗互併。

---

## Revision History

| Version | Date | Author | Changes |
|---------|------|--------|---------|
| v1.0 | 2026-11-30 | Antigravity | Initial draft（依使用者確認之 5 項設計決策定稿，待 Gate 1 Review） |
| v1.1 | 2026-11-30 | Antigravity | PR #266 review 修訂：`pinnedSearchWindows` 改存 `chrome.storage.session`、合併成功後再清來源 metadata 並支援 Undo 還原 Workspace 綁定、補充跨視窗脫離原群組並以搜尋詞重組之語意說明 |

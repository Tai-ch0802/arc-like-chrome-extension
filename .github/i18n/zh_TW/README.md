# Arc 風格 Chrome 側邊欄 · 你的 Chrome 知識工作台

[English](/.github/i18n/en/README.md) | [繁體中文](/.github/i18n/zh_TW/README.md) | [简体中文](/.github/i18n/zh_CN/README.md) | [日本語](/.github/i18n/ja/README.md) | [한국어](/.github/i18n/ko/README.md) | [Deutsch](/.github/i18n/de/README.md) | [Español](/.github/i18n/es/README.md) | [Français](/.github/i18n/fr/README.md) | [हिन्दी](/.github/i18n/hi/README.md) | [Bahasa Indonesia](/.github/i18n/id/README.md) | [Português (Brasil)](/.github/i18n/pt_BR/README.md) | [Русский](/.github/i18n/ru/README.md) | [ไทย](/.github/i18n/th/README.md) | [Tiếng Việt](/.github/i18n/vi/README.md)


🌐 **官方網站**: [https://sidebar-for-tabs-bookmarks.taislife.work/](https://sidebar-for-tabs-bookmarks.taislife.work/)

---

[![Version](https://img.shields.io/chrome-web-store/v/beoonblekmppafnjppedgpgfngghebji?style=flat-square&logo=google-chrome&logoColor=white)](https://chromewebstore.google.com/detail/beoonblekmppafnjppedgpgfngghebji)
[![Rating](https://img.shields.io/chrome-web-store/rating/beoonblekmppafnjppedgpgfngghebji?style=flat-square)](https://chromewebstore.google.com/detail/beoonblekmppafnjppedgpgfngghebji)
[![Users](https://img.shields.io/chrome-web-store/users/beoonblekmppafnjppedgpgfngghebji?style=flat-square)](https://chromewebstore.google.com/detail/beoonblekmppafnjppedgpgfngghebji)
[![Build Status](https://github.com/Tai-ch0802/arc-like-chrome-extension/actions/workflows/ci.yml/badge.svg)](https://github.com/Tai-ch0802/arc-like-chrome-extension/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/Tai-ch0802/arc-like-chrome-extension?style=flat-square)](../../LICENSE)

超越 Chrome 原生垂直分頁的 Arc 風格側邊欄：統一管理分頁、書籤與閱讀清單，**預設本機的 AI**（自動命名群組、分頁清理建議、滑鼠停留摘要、網頁導讀、自然語言搜尋 — 內建 Gemini Nano，也可自帶 API key 接 Gemini API / Claude / OpenAI 相容 / Ollama），**工作區**（一鍵 hibernate 與 restore 分頁集合，metadata 跨裝置同步），**⌘K 命令面板**，以及 **書籤工具**（多標籤、重複偵測、失效連結清理）—— 預設在裝置上運算，無需 API key。 支援 Dia 與其他 Chromium 系瀏覽器——連結 Google Drive 即可在 Chrome 與 Dia 之間同步工作區、偏好設定與閱讀清單。

## 🚀 新版本 v1.14.0 更新！
[![示範影片](http://img.youtube.com/vi/aRSQ1atlyCw/0.jpg)](https://www.youtube.com/watch?v=aRSQ1atlyCw)

### 🤖 知識工作台 2026 (新)
- **AI 自動命名群組**：建立空白分頁群組時，Gemini Nano 自動產生 Emoji + 簡短標題。
- **AI 分頁清理建議**：🧹 按鈕讓 AI 告訴你哪些分頁可以安全關閉，附簡短理由。
- **AI 滑鼠停留摘要**：滑鼠停留分頁 2 秒，顯示頁面一句話摘要。
- **AI 閱讀清單摘要記憶**：加入閱讀清單時 AI 摘要一次並存本地，之後即可離線預覽。
- **Ask AI 自然語言搜尋** (⌘K)：用一句話搜尋 tabs / bookmarks / reading list（如「上週看的 React 文章」）。
- **工作區**：把分頁綁成具名工作區；每個工作區有自己的視窗——切換時聚焦或重新開啟、完全不動目前分頁，瀏覽器重啟後視窗自動綁回原工作區。工作區、偏好設定與閱讀清單可透過你自己的 Google Drive 在 Chrome 與 Dia 之間同步。
- **支援 Dia 與 Chromium 系瀏覽器**：可在 Dia 與其他 Chromium 系瀏覽器使用；連結 Google Drive 即可在 Chrome 與 Dia 之間同步工作區、偏好設定與閱讀清單。
- **命令面板** (⌘K / Ctrl+K)：Linear / Raycast 風格的統一搜尋 + 動作入口。
- **書籤工具**：🛠️ 面板含多標籤、重複偵測、失效連結清理。
- **預設本機，雲端可選**：AI 開箱即跑在 Chrome 內建 Gemini Nano，資料不離開你的裝置；也可自帶 API key（Gemini API / Claude / OpenAI 相容 / Ollama）換用更強的模型。

### ⚡️ 功能特點
- **自訂背景圖片**：支援透過上傳圖片或 URL 設定側邊欄背景，並可調整透明與模糊度。
- **全新設定面板 UI**：採用手風琴式收合設計，讓設定項目分類更清晰，介面更清爽。
- **自訂主題顏色**：自由調整背景、強調色與文字顏色，打造個人專屬風格。
- **垂直分頁**：完整顯示分頁標題，不再被縮減成細小的圖示。
- **分頁群組**：完美整合 Chrome 原生分頁群組，同步顯示名稱與顏色。
- **書籤整合**：在統一的面板中管理所有的分頁與書籤。
- **關連分頁 (Linked Tabs)**：開啟書籤時自動建立關連，避免開啟重複的分頁。
- **跨視窗管理**：直接在側邊欄管理所有 Chrome 視窗的分頁，並支援全域搜尋。
- **動態渲染技術**：即使擁有數千個書籤也能維持流暢的操作體驗。
- **無障礙快捷鍵**：支援 `F2` 快速重新命名與 `Delete` 鍵快速刪除項目。


## 🤝 參與貢獻

我們歡迎社群的參與！無論是修復 Bug、改進文件，還是提出新功能建議，您的幫助都彌足珍貴。

我們採用 **規格驅動開發 (SDD)** 流程且對 **AI 極為友善**。請查看我們的貢獻指南以開始：

👉 **[閱讀我們的貢獻指南](./CONTRIBUTING.md)**

關於開發流程的實際範例，請參考 [Issue #30](https://github.com/Tai-ch0802/arc-like-chrome-extension/issues/30)。

---

## 🔥 關鍵功能

### 🔗 獨家創新：關聯分頁 (Linked Tabs)
這是我們最強大的功能！當您從側邊欄開啟書籤時，我們會自動建立一個 **「連結」**。
- **避免分頁混亂**：點擊書籤旁的連結圖標，即可查看所有從該書籤開啟的分頁，幫助您避免重複開啟並節省系統資源。
- **雙向同步**：當分頁關閉時，書籤狀態會自動更新；當書籤被刪除時，關聯分頁也會得到智慧處理。
- **視覺回饋**：書籤旁會出現精緻的連結圖標，讓您一眼看出哪些書籤目前正處於開啟狀態。

### ⚡️ 智慧渲染
擁有數千個書籤？沒問題！
- **動態渲染**：從虛擬滾動 (Virtual Scrolling) 切換到高效的動態渲染機制，確保流暢效能與更好的相容性。
- **流暢體驗**：在龐大的書籤庫中輕鬆導覽，毫無延遲。
- **增量更新**：分頁、其他視窗、書籤、閱讀清單、封存與快訊只更新真正變動的列，不再整份重建；分頁和書籤再多也一樣跟手，在「其他視窗」展開的視窗也不會因背景更新而被收合。

### 🪟 跨視窗管理
- **視窗概覽**：直接在側邊欄查看所有開啟的 Chrome 視窗中的分頁，不限於當前視窗。
- **全域搜尋**：搜尋結果包含所有視窗的分頁，讓您在整個作業階段中即時導覽。
- **釘選搜尋視窗與一鍵整併**：將篩選出的分頁以零重載方式抽離為獨立視窗（保留原生固定分頁與分割畫面配對），忙完後可從頂部橫幅或「其他視窗」一鍵合併回來，自動收攏成以搜尋詞命名的分頁群組並支援 10 秒復原。

### 🔍 專業級搜尋
不僅是搜尋，而是瞬間找到。
- **多關鍵字過濾**：支援空格分隔的關鍵字（例如「google docs 工作」）進行精確定位。
- **網域搜尋**：輸入網域（如 `github.com`）即可立即過濾來自特定來源的分頁與書籤。
- **智慧高亮**：即時高亮匹配的關鍵字，保持視覺焦點清晰。
- **共用搜尋關鍵字歷史**：點擊空白搜尋框即展開最近搜尋膠囊，側邊欄與 `Cmd/Ctrl+Shift+K` Spotlight 即時同步共用（不記錄半截字、無痕視窗不寫入）。
- **搜尋期間新分頁保留**：關鍵字篩選期間於目前視窗新開的延伸分頁會自動保持可見，直到清空或修改搜尋詞。

### 🗂️ 統一工作區
- **垂直分頁**：查看完整頁面標題，不再被壓縮。
- **原生群組支援**：與 Chrome 分頁群組完美整合。
- **自訂視窗命名**：為您的視窗指定自訂名稱（例如「工作」、「個人」），讓情境更清晰。
- **拖放操作**：直覺的管理方式——在分頁、群組與書籤資料夾之間輕鬆移動項目。
- **拖曳儲存**：將分頁拖入書籤區域即可立即儲存；將書籤拖入分頁區域即可開啟。
- **分頁音訊與一鍵靜音**：播放影音或已靜音的分頁旁常駐顯示喇叭／靜音按鈕（收合中的群組與視窗亦顯示發聲提示），不用切換分頁即可直接切換靜音。

### 🎨 優質設計
- **專注模式**：精緻的深色主題，經過仔細調整的對比度，減輕眼部負擔。
- **自動展開**：在拖曳項目時懸停於資料夾上，會自動展開路徑。
- **智慧懸停**：功能按鈕僅在需要時出現，保持介面簡潔且無干擾。

### 📚 閱讀清單與 RSS
您的個人文章策展中心，就在側邊欄裡。
- **Chrome 閱讀清單整合**：與 Chrome 原生的閱讀清單同步，無縫「稍後再讀」功能。
- **RSS 訂閱**：訂閱任何 RSS 訂閱源，新文章自動加入您的閱讀清單。
- **智慧去重**：基於Hash的過濾機制，確保不會重複加入項目。
- **排序選項**：依日期（新至舊／舊至新）或標題排序。
- **手動抓取**：使用「立即抓取」按鈕立刻拉取最新文章。
- **批次清除**：一鍵移除所有已讀項目。

## ⌨️ 完整鍵盤導覽
- **原生體驗**：使用 `向上`/`向下` 鍵在分頁與書籤之間流暢切換。
- **微互動**：使用 `向左`/`向右` 鍵進行巡覽並觸發內部按鈕（如關閉、加入群組）。
- **搜尋整合**：在列表頂部按 `上` 即可聚焦搜尋框；在搜尋框按 `下` 即可跳轉至結果。
- **聚焦秘訣**：側邊欄開啟後，只需按下任何方向鍵即可自動取得焦點並開始導覽。

### ⌨️ 生產力快捷鍵
- **Cmd/Ctrl + I**：切換側邊欄
- **Opt/Alt + T**：在當前分頁旁建立新分頁

---

## 🆚 為什麼選擇這個擴充功能？

| 功能 | 本擴充功能 | 原生 Chrome | 傳統側邊欄 |
| :--- | :---: | :---: | :---: |
| **垂直分頁** | ✅ 完整標題 | ❌ 壓縮 | ✅ |
| **分頁群組** | ✅ 原生同步 | ✅ | ⚠️ 部分 |
| **書籤整合** | ✅ 統一面板 | ❌ 獨立管理員 | ❌ 獨立 |
| **關聯分頁** | ✅ 同步狀態 | ❌ | ❌ |
| **閱讀清單與 RSS** | ✅ 內建 | ⚠️ 基本 | ❌ |
| **跨視窗搜尋** | ✅ | ❌ | ⚠️ 因人而異 |
| **效能** | ⚡️ 動態渲染 | N/A | 🐢 虛擬滾動 |

---

## 🚀 安裝與開發

### 選項 1：從 Chrome 線上應用程式商店安裝（推薦）

您可以直接從官方商店安裝擴充功能以接收自動更新：

[**點擊此處從 Chrome 線上應用程式商店安裝**](https://chromewebstore.google.com/detail/beoonblekmppafnjppedgpgfngghebji?utm_source=item-share-cb)

### 選項 2：從原始碼手動安裝（供開發者使用）

**1. 前置需求**

在開始之前，請確保您的系統中已安裝 [Node.js](https://nodejs.org/)（包含 npm）。

**2. 設定步驟**

1.  將本專案複製或下載到您的本地電腦。
    ```bash
    git clone https://github.com/Tai-ch0802/arc-like-chrome-extension.git
    ```
2.  導覽至專案目錄並安裝必要的開發相依項目：
    ```bash
    cd arc-like-chrome-extension
    npm install
    ```
3.  開啟 Chrome 瀏覽器並導覽至 `chrome://extensions`。
4.  開啟右上角的「開發人員模式」。
5.  點擊「載入未封裝項目」並選擇專案的根目錄。

---

## 🛠️ 建置指令

本專案使用 `Makefile` 來自動化建置流程。

*   **開發模式**：`make` 或 `make package`

    此指令會建立一個未壓縮的開發版本。所有原始碼保持原樣，便於在 Chrome 開發者工具中進行偵錯。封裝後的檔案將為 `arc-sidebar-v<版本號>-dev.zip`。

*   **生產模式**：`make release`

    此指令會執行生產環境的建置流程，包含以下步驟：
    1.  使用 `esbuild` 將所有 JavaScript 模組打包並壓縮成單一檔案。
    2.  壓縮 CSS 檔案。
    3.  將輸出結果封裝成適合上傳至 Chrome 線上應用程式商店的 `.zip` 檔案。

---

## 🧪 測試

為了確保專案功能的品質與穩定性，我們採用使用案例測試 (Use Case Testing) 方式來驗證每一次改動。

### 使用案例測試

*   **目的**：每個使用案例測試都清楚定義了特定功能的預期行為與操作流程。它們以描述性文字呈現，詳細說明測試步驟、前提條件、預期結果與驗證方法。
*   **位置**：所有使用案例測試檔案皆存放在專案根目錄的 `usecase_tests/` 資料夾中。
*   **執行與驗證**：目前這些測試主要由手動執行。開發者需要根據測試檔案中的步驟，在執行的 Chrome 擴充功能中模擬使用者操作，並觀察結果是否符合預期。

### 自動化測試

針對未來的自動化測試，我們選擇 **Puppeteer** 作為我們的端對端 (E2E) 測試框架。這容許我們撰寫腳本來模擬瀏覽器中的各種使用者操作並驗證功能。

---

## 🔒 隱私與常見問題

我們非常重視您的隱私。本擴充功能完全在本機執行，不會收集或傳輸您的個人資料。

更多詳細資訊，請參見我們的 [隱私權政策](../../PRIVACY_POLICY.md)。

---

## 👥 貢獻者

特別感謝所有幫助打造更佳專案的貢獻者：

<a href="https://github.com/Tai-ch0802/arc-like-chrome-extension/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=Tai-ch0802/arc-like-chrome-extension" />
</a>

## 📜 授權條款

本專案採用 MIT 授權條款 - 詳見 [LICENSE](../../LICENSE) 檔案。

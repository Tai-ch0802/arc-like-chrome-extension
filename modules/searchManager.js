import * as ui from './uiManager.js';
import * as state from './stateManager.js';
import * as api from './apiManager.js';
import { getTabCache, getTabElementsCache, getGroupHeaderElementsCache } from './ui/tabRenderer.js';
import { getOtherTabCache, getOtherTabElementsCache, getOtherGroupHeaderElementsCache, getOtherWindowFolderElementsCache } from './ui/otherWindowRenderer.js';
import { highlightText, escapeRegExp } from './utils/textUtils.js';
import { debounce } from './utils/functionUtils.js';
import { matchesAnyKeyword, extractDomain, parseSearchQuery, bookmarkMatchesTags, searchScope } from './utils/searchUtils.js';
import { createSearchExemptionTracker } from './utils/searchHistory.js';
import { selectPinWorkingSetTabs } from './window/pinnedWindowLogic.js';
import * as tagManager from './bookmark/tagManager.js';

// BASE-030: 新開啟的分頁於當前關鍵字搜尋期間豁免隱藏，直到清空搜尋或關鍵字變動。
const exemptionTracker = createSearchExemptionTracker();

export function notifyTabCreatedDuringSearch(tabId) {
    const rawQuery = ui.searchBox ? ui.searchBox.value : '';
    return exemptionTracker.onTabCreated(tabId, rawQuery);
}

export function notifyTabRemoved(tabId) {
    exemptionTracker.onTabRemoved(tabId);
}

export function getSearchExemptTabIds() {
    return exemptionTracker.getExemptTabIds();
}

// 主搜尋處理函式
async function handleSearch() {
    const rawQuery = ui.searchBox.value.trim();
    exemptionTracker.syncQuery(rawQuery);

    // 解析查詢：分離一般關鍵字與 tag: 篩選
    const { keywords, tags } = parseSearchQuery(rawQuery);
    const { filterPanelSections } = searchScope({ keywords, tags });

    // 只用 keywords 編譯高亮正則（tag 不需要高亮）
    let regexes = [];
    if (keywords.length > 0) {
        regexes = keywords.map(keyword => new RegExp(`(${escapeRegExp(keyword)})`, 'gi'));
    }

    let tabCount = 0;
    let otherWindowsTabCount = 0;
    let readingListCount = 0;
    let newswireCount = 0;
    let archiveCount = 0;
    let pinCandidateTabIds = [];
    if (filterPanelSections) {
        // 一般/關鍵字查詢:照舊過濾分頁、其他視窗、閱讀清單、快訊、封存
        tabCount = filterTabsAndGroups(keywords);
        otherWindowsTabCount = filterOtherWindowsTabs(keywords);
        readingListCount = filterReadingList(keywords, regexes);
        newswireCount = filterNewswire(keywords, regexes);
        archiveCount = filterArchive(keywords, regexes);
        if (keywords.length > 0) {
            const { tabIdsToExtract, canExtract } = selectPinWorkingSetTabs(
                Array.from(getTabCache().values()),
                lastVisibleCurrentTabIds
            );
            if (canExtract) {
                pinCandidateTabIds = tabIdsToExtract;
            }
        }
    } else {
        // tag: 查詢:標籤只屬書籤,其餘區塊整批隱藏
        hideNonBookmarkSections();
    }

    const bookmarkCount = await filterBookmarks(keywords, regexes, tags);

    // 高亮匹配文字
    if (keywords.length > 0) {
        highlightMatches(regexes);
    } else {
        clearHighlights();
    }

    // 快取靜態區塊計數:動態區塊(archive/newswire)重繪後的輕量 refilter
    // 只重算那兩區,其餘沿用本輪結果(review PR #223)。
    lastStaticCounts = { tabCount, otherWindowsTabCount, readingListCount, bookmarkCount, pinCandidateTabIds };

    const event = new CustomEvent('searchResultUpdated', {
        detail: {
            tabCount: tabCount + otherWindowsTabCount + readingListCount + newswireCount + archiveCount,
            bookmarkCount,
            pinCandidateTabIds,
        }
    });
    document.dispatchEvent(event);
}

// 靜態區塊(不會在搜尋中自行重繪者)的最近一輪計數,供輕量 refilter 沿用。
let lastStaticCounts = { tabCount: 0, otherWindowsTabCount: 0, readingListCount: 0, bookmarkCount: 0, pinCandidateTabIds: [] };
/** @type {Set<number>} 可見本視窗分頁 ID 快取，供 selectPinWorkingSetTabs 計算釘選工作集 */
let lastVisibleCurrentTabIds = new Set();

/**
 * 動態區塊輕量 refilter(BASE-025;review PR #223 效能建議):
 * archive/newswire 在搜尋作用中重繪(快訊即時 prepend、封存 storage 刷新)時,
 * 只重跑這兩區的過濾——完整 handleSearch 會連帶把整棵書籤樹砍掉重繪,
 * 與這兩區的重繪毫無關係。計數沿用 lastStaticCounts 重發 searchResultUpdated。
 */
function refilterDynamicSections() {
    const { keywords, tags } = parseSearchQuery(ui.searchBox.value.trim());
    const { filterPanelSections } = searchScope({ keywords, tags });

    let newswireCount = 0;
    let archiveCount = 0;
    if (filterPanelSections) {
        const regexes = keywords.map(keyword => new RegExp(`(${escapeRegExp(keyword)})`, 'gi'));
        newswireCount = filterNewswire(keywords, regexes);
        archiveCount = filterArchive(keywords, regexes);
    } else {
        // tag: 查詢作用中:重繪出的新列一樣整批隱藏
        hideDynamicSections();
    }

    const { tabCount, otherWindowsTabCount, readingListCount, bookmarkCount, pinCandidateTabIds } = lastStaticCounts;
    document.dispatchEvent(new CustomEvent('searchResultUpdated', {
        detail: {
            tabCount: tabCount + otherWindowsTabCount + readingListCount + newswireCount + archiveCount,
            bookmarkCount,
            pinCandidateTabIds,
        }
    }));
}

/**
 * 隱藏動態區塊全部項目並清掉 search-reveal(review PR #223 邊界情境:
 * 關鍵字命中收合區→search-reveal 撐開後,追加 tag: 切到隱藏分支,
 * 若不清 reveal 會殘留「展開但全空」直到下一輪關鍵字查詢)。
 */
function hideDynamicSections() {
    for (const listId of ['newswire-list', 'archive-list']) {
        const list = document.getElementById(listId);
        if (!list) continue;
        list.querySelectorAll(listId === 'newswire-list' ? '.newswire-item' : '.archive-item')
            .forEach(i => i.classList.add('hidden'));
        list.classList.remove('search-reveal');
    }
}

// --- Shared per-item highlight helpers (BASE-025) ---
// The tab path keeps its own _refs-based variant; list-style sections
// (readingList / archive / newswire) share these.

/** Highlight a title element in place, remembering the original text. */
function highlightTitleEl(titleEl, regexes) {
    if (!titleEl || regexes.length === 0) return;
    const originalTitle = titleEl.dataset.originalText || titleEl.textContent;
    const highlighted = highlightText(originalTitle, regexes, 'title');
    if (highlighted !== originalTitle) {
        titleEl.innerHTML = highlighted; // highlightText escapes EVERY segment
        if (!titleEl.dataset.originalText) titleEl.dataset.originalText = originalTitle;
    }
}

/** Restore a highlighted title element to its original text. */
function clearTitleEl(titleEl) {
    if (titleEl && titleEl.dataset.originalText) {
        titleEl.textContent = titleEl.dataset.originalText;
        delete titleEl.dataset.originalText;
    }
}

/** Show (or remove) the highlighted matched-domain line under an item. */
function setMatchedDomainEl(item, parentEl, domain, regexes) {
    const existing = item.querySelector('.matched-domain');
    if (existing) existing.remove();
    if (!domain || !parentEl) return;
    const domainElement = document.createElement('div');
    domainElement.className = 'matched-domain';
    domainElement.innerHTML = highlightText(domain, regexes, 'url') + '...';
    parentEl.appendChild(domainElement);
}

/**
 * 過濾封存區項目(BASE-025):比對標題與網域、反白標題、URL 命中時附
 * matched-domain;搜尋命中時以 search-reveal 蓋過收合(不動收合狀態機)。
 * snooze 與封存項同列表一起過濾。
 * @returns {number} 有搜尋時的可見項目數
 */
function filterArchive(keywords, regexes = []) {
    const container = document.getElementById('archive-list');
    if (!container) return 0;
    const items = container.querySelectorAll('.archive-item');
    if (items.length === 0) return 0;

    let visibleCount = 0;
    items.forEach(item => {
        const title = item.dataset.title || '';
        const domain = extractDomain(item.dataset.url || '');
        const titleMatches = matchesAnyKeyword(title, keywords);
        const urlMatches = matchesAnyKeyword(domain, keywords);
        const matches = keywords.length === 0 || titleMatches || urlMatches;
        item.classList.toggle('hidden', !matches);

        const titleEl = item.querySelector('.archive-item-title');
        if (matches && keywords.length > 0) {
            visibleCount++;
            highlightTitleEl(titleEl, regexes);
            setMatchedDomainEl(
                item,
                (urlMatches && !titleMatches) ? item.querySelector('.archive-item-content') : null,
                domain,
                regexes
            );
        } else if (keywords.length === 0) {
            clearTitleEl(titleEl);
            setMatchedDomainEl(item, null, '', regexes);
        }
    });

    container.classList.toggle('search-reveal', keywords.length > 0 && visibleCount > 0);
    return visibleCount;
}

// --- Shared Filter Helpers ---

/**
 * 過濾單一 tab item 並設置匹配狀態
 * @param {HTMLElement} item - Tab DOM 元素
 * @param {Object} tab - Tab 資料 (from cache)
 * @param {string[]} keywords - 搜尋關鍵字
 * @returns {{matches: boolean, groupId: number|undefined}} 匹配結果
 */
function filterTabItem(item, tab, keywords) {
    let title, url, groupId, tabId;
    if (tab) {
        title = tab.title;
        url = tab.url;
        groupId = tab.groupId;
        tabId = tab.id;
    } else {
        // Fallback to DOM if not in cache
        const titleElement = item._refs ? item._refs.title : item.querySelector('.tab-title');
        title = titleElement ? titleElement.textContent : '';
        url = item.dataset.url || '';
        // ISSUE-263: rows of a synthetic (browser-hidden) group carry the id separately.
        const groupIdAttr = item.dataset.groupId || item.dataset.syntheticGroupId;
        if (groupIdAttr) {
            groupId = parseInt(groupIdAttr);
        }
        if (item.dataset.tabId) {
            tabId = parseInt(item.dataset.tabId, 10);
        }
    }

    const domain = extractDomain(url);
    const titleMatches = matchesAnyKeyword(title, keywords);
    const urlMatches = matchesAnyKeyword(domain, keywords);
    const isExempt = keywords.length > 0 && typeof tabId === 'number' && exemptionTracker.isExempt(tabId);
    const matches = titleMatches || urlMatches || isExempt;

    item.classList.toggle('hidden', !matches);

    // 標記是否為 URL 匹配，稍後用於顯示 domain
    if (urlMatches && !titleMatches) {
        item.dataset.urlMatch = 'true';
        item.dataset.matchedDomain = domain;
    } else {
        delete item.dataset.urlMatch;
        delete item.dataset.matchedDomain;
    }

    return { matches, groupId };
}

/**
 * 更新群組 header 的可見性與展開/收合狀態
 * @param {HTMLElement} header - Group header 元素
 * @param {HTMLElement} content - Group content 元素
 * @param {number} visibleTabsCount - 可見 tab 數量
 * @param {string[]} keywords - 搜尋關鍵字
 */
function updateGroupVisibility(header, content, visibleTabsCount, keywords) {
    const titleElement = header.querySelector('.tab-group-title');
    const title = titleElement ? titleElement.textContent : '';
    const groupTitleMatches = matchesAnyKeyword(title, keywords);
    const hasVisibleChildren = visibleTabsCount > 0;

    header.classList.toggle('hidden', !hasVisibleChildren && !groupTitleMatches);

    const arrow = header.querySelector('.tab-group-arrow');
    if ((hasVisibleChildren || groupTitleMatches) && keywords.length > 0) {
        // 搜尋時展開群組（需使用 inline style 以覆蓋 tabRenderer 設定的 style.display）
        content.style.display = 'block';
        if (arrow) arrow.classList.remove('is-collapsed');
        header.setAttribute('aria-expanded', 'true');
    } else if (keywords.length === 0) {
        // 無搜尋時恢復原狀態
        const isCollapsed = header.dataset.collapsed === 'true';
        content.style.display = isCollapsed ? 'none' : 'block';
        if (arrow) arrow.classList.toggle('is-collapsed', isCollapsed);
        header.setAttribute('aria-expanded', (!isCollapsed).toString());
    }
}

// 過濾分頁和群組，回傳可見分頁數量
function filterTabsAndGroups(keywords) {
    const tabElements = getTabElementsCache();
    const groupHeaderElements = getGroupHeaderElementsCache();
    const tabsCache = getTabCache();
    const groupVisibility = new Map();
    const visibleIds = new Set();

    let visibleCount = 0;

    for (const [tabId, item] of tabElements) {
        const tab = tabsCache.get(tabId);
        const { matches, groupId } = filterTabItem(item, tab, keywords);

        if (matches) {
            visibleCount++;
            visibleIds.add(tabId);
            if (groupId > 0) {
                groupVisibility.set(groupId, (groupVisibility.get(groupId) || 0) + 1);
            }
        }
    }

    lastVisibleCurrentTabIds = visibleIds;

    for (const [groupId, header] of groupHeaderElements) {
        const content = header.nextElementSibling;
        const visibleTabsCount = groupVisibility.get(groupId) || 0;
        updateGroupVisibility(header, content, visibleTabsCount, keywords);
    }

    return visibleCount;
}

// 過濾其他視窗的分頁（使用共用 filter helpers，優化版本使用快取迭代）
function filterOtherWindowsTabs(keywords) {
    const list = document.getElementById('other-windows-list');
    if (!list) return 0;

    const otherTabsCache = getOtherTabCache();
    const otherTabElements = getOtherTabElementsCache();

    // 追蹤可見性計數：ID -> 可見分頁數量
    const visibleWindowCounts = new Map();
    const visibleGroupCounts = new Map();
    let totalVisibleTabs = 0;

    // 1. 使用快取高效過濾分頁（避免巢狀 DOM 查詢）
    for (const [tabId, item] of otherTabElements) {
        const tab = otherTabsCache.get(tabId);
        // 即使 cache miss，filterTabItem 內有 fallback 邏輯從 DOM 讀取資料
        const { matches } = filterTabItem(item, tab, keywords);

        if (matches) {
            totalVisibleTabs++;
            // 從 DOM dataset 取得 windowId，確保與 DOM 結構同步
            const itemWindowId = item.closest('.folder-content')?.previousElementSibling?.dataset?.windowId;
            if (itemWindowId) {
                const wId = parseInt(itemWindowId, 10);
                if (!isNaN(wId)) {
                    visibleWindowCounts.set(wId, (visibleWindowCounts.get(wId) || 0) + 1);
                }
            }
            // 從 DOM dataset 取得 groupId（ISSUE-263：合成群組的列掛在 syntheticGroupId）
            const groupIdStr = item.dataset.groupId || item.dataset.syntheticGroupId;
            if (groupIdStr) {
                const gId = parseInt(groupIdStr, 10);
                if (!isNaN(gId) && gId > 0) {
                    visibleGroupCounts.set(gId, (visibleGroupCounts.get(gId) || 0) + 1);
                }
            }
        }
    }

    // 2. 更新分頁群組 Header（使用 Cache 避免 DOM 查詢）
    const groupHeaders = getOtherGroupHeaderElementsCache();
    for (const [groupId, header] of groupHeaders) {
        const content = header.nextElementSibling;
        if (!content || !content.classList.contains('tab-group-content')) continue;

        const visibleTabsCount = visibleGroupCounts.get(groupId) || 0;
        updateGroupVisibility(header, content, visibleTabsCount, keywords);
    }

    // 3. 更新視窗資料夾（使用 Cache 避免 DOM 查詢）
    const windowFolders = getOtherWindowFolderElementsCache();
    for (const [windowId, folder] of windowFolders) {
        const content = folder.nextElementSibling;
        if (!content || !content.classList.contains('folder-content')) continue;

        const windowCount = visibleWindowCounts.get(windowId) || 0;

        const visible = windowCount > 0 || keywords.length === 0;
        folder.classList.toggle('hidden', !visible);
        content.classList.toggle('hidden', !visible);

        // 展開/收合：必須用 inline style —— otherWindowRenderer 以
        // style.display 控制這個節點(初始 'none'、點擊 toggle),class 機制
        // 蓋不過 inline style:搜尋命中時 chevron/aria 顯示展開、內容卻仍
        // 隱藏;清除搜尋時又反過來(ISSUE-162 C3,同 group 分支的既有做法)。
        const icon = folder.querySelector('.window-icon');
        if (windowCount > 0 && keywords.length > 0) {
            // 有搜尋結果時：展開並顯示
            content.style.display = 'block';
            if (icon) icon.classList.remove('is-collapsed');
            folder.setAttribute('aria-expanded', 'true');
        } else if (keywords.length === 0) {
            // 清除搜尋時：收合
            content.style.display = 'none';
            if (icon) icon.classList.add('is-collapsed');
            folder.setAttribute('aria-expanded', 'false');
        }
    }

    return totalVisibleTabs;
}

/**
 * 過濾閱讀清單項目，回傳可見項目數量
 * @param {string[]} keywords - 搜尋關鍵字
 * @param {RegExp[]} regexes - 預編譯的正則表達式（用於高亮）
 * @returns {number} 可見閱讀清單項目數量
 */
function filterReadingList(keywords, regexes = []) {
    const container = document.getElementById('reading-list');
    if (!container) return 0;

    const items = container.querySelectorAll('.reading-list-item');
    if (items.length === 0) return 0;

    let visibleCount = 0;

    items.forEach(item => {
        const title = item.dataset.title || '';
        const url = item.dataset.url || '';
        const domain = extractDomain(url);

        const titleMatches = matchesAnyKeyword(title, keywords);
        const urlMatches = matchesAnyKeyword(domain, keywords);
        const matches = keywords.length === 0 || titleMatches || urlMatches;

        item.classList.toggle('hidden', !matches);

        if (matches && keywords.length > 0) {
            visibleCount++;

            // 高亮標題
            const titleEl = item.querySelector('.reading-list-title');
            if (titleEl && regexes.length > 0) {
                const originalTitle = titleEl.dataset.originalText || titleEl.textContent;
                const highlightedTitle = highlightText(originalTitle, regexes, 'title');
                if (highlightedTitle !== originalTitle) {
                    titleEl.innerHTML = highlightedTitle;
                    if (!titleEl.dataset.originalText) {
                        titleEl.dataset.originalText = originalTitle;
                    }
                }
            }

            // 如果是 URL 匹配（非標題匹配），顯示高亮的 domain
            if (urlMatches && !titleMatches && domain) {
                // 先移除舊的 domain 顯示（如果有）
                const existingDomain = item.querySelector('.matched-domain');
                if (existingDomain) {
                    existingDomain.remove();
                }

                // 建立 domain 顯示元素
                const domainElement = document.createElement('div');
                domainElement.className = 'matched-domain';
                const highlightedDomain = highlightText(domain, regexes, 'url');
                domainElement.innerHTML = highlightedDomain + '...';

                // 附加到 content wrapper
                const contentWrapper = item.querySelector('.reading-list-content');
                if (contentWrapper) {
                    contentWrapper.appendChild(domainElement);
                }
            } else {
                // 標題匹配時，移除可能存在的 domain 顯示
                const existingDomain = item.querySelector('.matched-domain');
                if (existingDomain) {
                    existingDomain.remove();
                }
            }
        } else if (keywords.length === 0) {
            // 清除高亮（無搜尋時）
            const titleEl = item.querySelector('.reading-list-title');
            if (titleEl && titleEl.dataset.originalText) {
                titleEl.textContent = titleEl.dataset.originalText;
                delete titleEl.dataset.originalText;
            }

            // 移除 domain 顯示
            const existingDomain = item.querySelector('.matched-domain');
            if (existingDomain) {
                existingDomain.remove();
            }
        }
    });

    // 處理閱讀清單區塊的展開/收合
    const section = document.getElementById('reading-list-section');
    const toggleBtn = document.getElementById('reading-list-toggle');

    if (section) {
        if (keywords.length > 0 && visibleCount > 0) {
            // 有搜尋結果時展開
            container.classList.remove('collapsed');
            if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'true');
        } else if (keywords.length === 0) {
            // 清除搜尋時，恢復使用者偏好的收合狀態
            // 不做任何事，讓使用者的原有設定維持
        }
    }

    return visibleCount;
}

/**
 * 過濾快訊項目(BASE-017;BASE-025 升級)。比對標題、來源標籤與網域;
 * 反白標題——BASE-017 原基於安全紀律不做 innerHTML 反白,BASE-025 查證
 * highlightText 對「每一段」(匹配與非匹配)皆先 escapeHtml 才組 <mark>,
 * 不可信內容走此路徑安全(閱讀清單標題同屬外部內容、行之有年),故解除。
 * @param {string[]} keywords
 * @param {RegExp[]} regexes
 * @returns {number} 有搜尋時的可見項目數
 */
function filterNewswire(keywords, regexes = []) {
    const container = document.getElementById('newswire-list');
    if (!container) return 0;

    const items = container.querySelectorAll('.newswire-item');
    if (items.length === 0) return 0;

    let visibleCount = 0;
    items.forEach(item => {
        const title = item.dataset.title || '';
        const source = item.dataset.source || '';
        const domain = extractDomain(item.dataset.url || '');
        const titleMatches = matchesAnyKeyword(title, keywords);
        const matches = keywords.length === 0
            || titleMatches
            || matchesAnyKeyword(source, keywords)
            || matchesAnyKeyword(domain, keywords);
        item.classList.toggle('hidden', !matches);

        const titleEl = item.querySelector('.newswire-item__title');
        if (matches && keywords.length > 0) {
            visibleCount++;
            highlightTitleEl(titleEl, regexes);
        } else if (keywords.length === 0) {
            clearTitleEl(titleEl);
        }
    });

    container.classList.toggle('search-reveal', keywords.length > 0 && visibleCount > 0);
    return visibleCount;
}

/**
 * tag: 查詢時呼叫:把分頁/群組/其他視窗/閱讀清單整批隱藏,只留書籤過濾。
 * 不需自行還原——切回關鍵字/空白查詢時,filterTabsAndGroups / filterOtherWindowsTabs /
 * filterReadingList 會以 toggle 重新評估可見性(空 keyword=全顯示)。
 */
function hideNonBookmarkSections() {
    // 目前視窗:分頁 + 群組 header
    for (const item of getTabElementsCache().values()) {
        item.classList.add('hidden');
    }
    for (const [, header] of getGroupHeaderElementsCache()) {
        header.classList.add('hidden');
    }
    // 其他視窗:分頁 + 群組 header + 視窗資料夾
    for (const item of getOtherTabElementsCache().values()) {
        item.classList.add('hidden');
    }
    for (const [, header] of getOtherGroupHeaderElementsCache()) {
        header.classList.add('hidden');
    }
    for (const [, folder] of getOtherWindowFolderElementsCache()) {
        folder.classList.add('hidden');
        const content = folder.nextElementSibling;
        if (content && content.classList.contains('folder-content')) {
            content.classList.add('hidden');
        }
    }
    // 閱讀清單項目
    const rl = document.getElementById('reading-list');
    if (rl) {
        rl.querySelectorAll('.reading-list-item').forEach(i => i.classList.add('hidden'));
    }
    // 快訊+封存(BASE-025;BASE-024 上線時封存漏接):整批隱藏並清 search-reveal
    hideDynamicSections();
}

// Search state to track if we are currently showing filtered results
let isFiltering = false;

// Search generation counter to prevent stale async results from overwriting newer ones.
// Race condition: filterBookmarks(["test"]) awaits getBookmarkTree(), during which the user
// clears search → filterBookmarks([]) fires refreshBookmarksRequired → full tree re-renders.
// Without this guard, the stale filterBookmarks(["test"]) resolves and overwrites the full tree.
let bookmarkSearchGeneration = 0;

// 過濾書籤，回傳可見書籤數量 (使用 Cache 進行搜尋)
async function filterBookmarks(keywords, regexes = [], tags = []) {
    // Increment generation for every call; capture it to detect staleness after await
    const thisGeneration = ++bookmarkSearchGeneration;

    // 如果沒有關鍵字也沒有 tag，直接返回（不重新渲染）
    // 書籤已經在 refreshBookmarks 中渲染好了
    // 只有在 keywords 與 tags 都為空時才重置視圖；
    // 純 tag: 查詢（keywords 為空、tags 非空）需繼續往下走 tag 過濾。
    if (keywords.length === 0 && tags.length === 0) {
        if (isFiltering) {
            // 從過濾狀態變為無過濾狀態（使用者清除了搜尋）
            isFiltering = false;
            // 請求完整重新渲染以恢復書籤樹的原始狀態
            document.dispatchEvent(new CustomEvent('refreshBookmarksRequired'));
        }
        // 無論是否剛剛重置，如果是空字串，我們都不進行過濾渲染，直接回傳 0
        // (如果是剛重置，refreshBookmarks 會處理重新渲染)
        // (如果是初始化，預設就是完整視圖)
        return 0;
    }

    // 標記目前正在進行過濾
    isFiltering = true;

    // 從 cache 中搜尋匹配的書籤
    const cache = state.getBookmarkCache();
    if (!cache || cache.length === 0) {
        return 0;
    }

    // 找出所有匹配的書籤項目（只搜尋書籤，不搜尋資料夾名稱）
    const matchingItems = cache.filter(item => {
        if (item.type !== 'bookmark') return false;
        const titleMatches = matchesAnyKeyword(item.title, keywords);
        const urlMatches = matchesAnyKeyword(extractDomain(item.url), keywords);
        // 記錄匹配類型
        item._titleMatches = titleMatches;
        item._urlMatches = urlMatches;
        // 關鍵字與 tag 採 AND 邏輯：
        // - 無 keywords 時 kwOk 對所有書籤為 true（純 tag: 查詢列出全部該標籤書籤）
        // - 無 tags 時 tagOk 對所有書籤為 true（一般關鍵字查詢不受 tag 影響）
        const kwOk = keywords.length === 0 ? true : (titleMatches || urlMatches);
        const tagOk = tags.length === 0 ? true : bookmarkMatchesTags(
            tagManager.getTagsForBookmark(item.id).map(t => t.name), tags
        );
        return kwOk && tagOk;
    });

    if (matchingItems.length === 0) {
        // 清空書籤列表，顯示無結果
        if (thisGeneration === bookmarkSearchGeneration) {
            ui.bookmarkListContainer.innerHTML = '';
        }
        return 0;
    }

    // 收集所有需要顯示的節點 ID（匹配項目 + 所有祖先資料夾）
    const visibleIds = new Set();
    const cacheMap = new Map(cache.map(item => [item.id, item]));

    for (const item of matchingItems) {
        visibleIds.add(item.id);
        // 遞迴向上收集所有祖先
        let parentId = item.parentId;
        while (parentId && cacheMap.has(parentId)) {
            visibleIds.add(parentId);
            const parent = cacheMap.get(parentId);
            parentId = parent.parentId;
        }
    }

    // 從快取或 Chrome API 取得完整書籤樹，然後過濾
    let tree = state.getBookmarkTreeFromCache();
    if (!tree) {
        tree = await api.getBookmarkTree();
    }

    // After await: check if a newer search has been initiated. If so, discard this stale result.
    if (thisGeneration !== bookmarkSearchGeneration) {
        return 0;
    }

    if (!tree[0] || !tree[0].children) return 0;

    // 過濾樹：只保留 visibleIds 中的節點
    const filteredTree = filterTreeByIds(tree[0].children, visibleIds);

    // 重新渲染過濾後的書籤樹（強制展開所有資料夾），並傳入 regexes 用於高亮
    ui.bookmarkListContainer.innerHTML = '';
    ui.renderBookmarks(filteredTree, ui.bookmarkListContainer, '1', () => {
        document.dispatchEvent(new CustomEvent('refreshBookmarksRequired'));
    }, { forceExpandAll: true, highlightRegexes: regexes });

    return matchingItems.length;
}

// 根據 ID 集合過濾樹狀結構
function filterTreeByIds(nodes, visibleIds) {
    const result = [];
    for (const node of nodes) {
        if (!visibleIds.has(node.id)) continue;

        if (node.children) {
            // 資料夾：遞迴過濾子節點
            const filteredChildren = filterTreeByIds(node.children, visibleIds);
            result.push({
                ...node,
                children: filteredChildren
            });
        } else {
            // 書籤項目
            result.push({ ...node });
        }
    }
    return result;
}



// 高亮匹配的文字
function highlightMatches(regexes) {

    // 高亮分頁標題（包含其他視窗）
    // Optimization: Iterate over cached elements instead of querySelectorAll
    const tabElements = getTabElementsCache();
    const otherTabElements = getOtherTabElementsCache();

    const highlightTabItem = (item) => {
        // Skip hidden items
        if (item.classList.contains('hidden')) return;

        const titleElement = item._refs ? item._refs.title : item.querySelector('.tab-title');
        const isUrlMatch = item.dataset.urlMatch === 'true';
        const matchedDomain = item.dataset.matchedDomain;

        if (titleElement) {
            // Check if we already have original text stored (to avoid double escaping or loss of original)
            // If it's already highlighted, we should start from original text
            const originalTitle = titleElement.dataset.originalText || titleElement.textContent;

            const highlightedTitle = highlightText(originalTitle, regexes, 'title');

            // 只在有高亮時才更新 DOM
            if (highlightedTitle !== originalTitle) {
                titleElement.innerHTML = highlightedTitle;
                if (!titleElement.dataset.originalText) {
                    titleElement.dataset.originalText = originalTitle;
                }
            }

            // 如果是 URL 匹配，顯示 domain
            if (isUrlMatch && matchedDomain) {
                // 移除舊的 domain 顯示（如果有）
                const existingDomain = item.querySelector('.matched-domain');
                if (existingDomain) {
                    existingDomain.remove();
                }

                // 建立 domain 顯示元素
                const domainElement = document.createElement('div');
                domainElement.className = 'matched-domain';
                const highlightedDomain = highlightText(matchedDomain, regexes, 'url');
                domainElement.innerHTML = highlightedDomain + '...';

                // 附加到 titleWrapper
                const titleWrapper = item._refs ? item._refs.titleWrapper : item.querySelector('.tab-content-wrapper');
                if (titleWrapper) {
                    titleWrapper.appendChild(domainElement);
                }
            }
        }
    };

    for (const item of tabElements.values()) {
        highlightTabItem(item);
    }

    for (const item of otherTabElements.values()) {
        highlightTabItem(item);
    }

    // 書籤高亮部分已移除，改為在 renderBookmarks 中處理
}

// 清除所有高亮
function clearHighlights() {
    // 清除分頁高亮（包含其他視窗）
    // Optimization: Use caches to clear highlights
    const tabElements = getTabElementsCache();
    const otherTabElements = getOtherTabElementsCache();

    const clearTabItem = (item) => {
        const titleElement = item._refs ? item._refs.title : item.querySelector('.tab-title');
        if (titleElement && titleElement.dataset.originalText) {
            titleElement.textContent = titleElement.dataset.originalText;
            delete titleElement.dataset.originalText;
        }

        const domainElement = item.querySelector('.matched-domain');
        if (domainElement) {
            domainElement.remove();
        }
    };

    for (const item of tabElements.values()) {
        clearTabItem(item);
    }

    for (const item of otherTabElements.values()) {
        clearTabItem(item);
    }

    // 書籤高亮清除部分已移除，因為搜尋結束後會重新渲染書籤列表
}


// 使用 debounce 包裝的搜尋函式
const debouncedSearch = debounce(() => {
    handleSearch();
}, 300);

function initialize() {
    ui.searchBox.addEventListener('input', () => {
        exemptionTracker.syncQuery(ui.searchBox.value);
        if (ui.searchBox.value.trim().length > 0) {
            ui.setSearchLoading(true);
        }
        debouncedSearch();
    });

    // Re-run an active search after a warm-start cache rebuild produces fresh data.
    document.addEventListener('bookmarkCacheReady', () => {
        if (ui.searchBox.value.trim().length > 0) {
            handleSearch();
        }
    });

    // BASE-025: archive/newswire re-render DURING an active search (live
    // newswire events prepend unfiltered rows; archive refreshes on storage
    // change) — re-apply the filter so fresh rows respect the query.
    // Scoped to the two dynamic sections (review PR #223): a full
    // handleSearch would also tear down and re-render the bookmark tree,
    // which has nothing to do with these re-renders. Debounce collapses
    // newswire bursts.
    const debouncedRefilter = debounce(() => {
        if (ui.searchBox.value.trim().length > 0) {
            refilterDynamicSections();
        }
    }, 250);
    document.addEventListener('sectionContentRerendered', debouncedRefilter);
}

export { initialize, handleSearch, filterTabsAndGroups, filterBookmarks };

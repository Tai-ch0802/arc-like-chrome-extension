import * as api from './modules/apiManager.js';
import * as ui from './modules/uiManager.js';
import * as search from './modules/searchManager.js';
import * as dragDrop from './modules/dragDropManager.js';
import * as modal from './modules/modalManager.js';
import * as state from './modules/stateManager.js';
import * as keyboard from './modules/keyboardManager.js';
import * as readingListManager from './modules/readingListManager.js';
import * as readingListRenderer from './modules/ui/readingListRenderer.js';
import * as rssManager from './modules/rssManager.js';
import * as hoverSummarize from './modules/ui/hoverSummarizeManager.js';
import * as workspaceManager from './modules/workspace/workspaceManager.js';
import { initWorkspaceUI } from './modules/workspace/workspaceUI.js';
import * as tagManager from './modules/bookmark/tagManager.js';
import { openBookmarkToolsDialog } from './modules/bookmark/bookmarkToolsUI.js';
import * as readingListSummaryStore from './modules/readingList/summaryStore.js';
import { initSummaryRecorder } from './modules/readingList/summaryRecorder.js';
import { SEARCH_NO_RESULTS_ICON_SVG, renderIcon } from './modules/icons.js';
import { debounce } from './modules/utils/functionUtils.js';
import { initSettingsBridge } from './modules/ui/settingsBridge.js';
import { initAiProviderErrorToast, initRssSyncOnboarding, initNewswireSyncOnboarding } from './modules/ui/toast.js';
import { initAiRoutingToast } from './modules/ui/routingRuleUI.js';
import { initArchiveSection } from './modules/ui/archiveRenderer.js';
import { initDriveSyncBadge } from './modules/ui/driveSyncBadge.js';
import { initSearchHistory, recordSearchQuery } from './modules/searchHistoryStore.js';
import { initPinnedWindows } from './modules/window/pinnedWindowStore.js';
import { createTabUpdateScheduler } from './modules/ui/tab/tabUpdateScheduler.js';

// --- Spotlight 轉送動作處理 ---

// 側邊欄完成初始化(按鈕等事件已綁定)前不消費轉送動作,避免點到尚未接線的按鈕。
let panelReady = false;

// Spotlight(獨立視窗)轉送來的 UI 類動作:在側邊欄正確情境執行。
const PANEL_ACTION_HANDLERS = {
    'smart-group': () => document.getElementById('ai-group-btn')?.click(),
    'ai-cleanup': () => document.getElementById('ai-cleanup-btn')?.click(),
    'page-reader': () => document.getElementById('page-reader-btn')?.click(),
    'bookmark-tools': () => document.getElementById('bookmark-tools-btn')?.click(),
    'manage-workspaces': () => document.getElementById('workspace-switch-btn')?.click(),
    'refresh-bookmarks': () => document.dispatchEvent(new CustomEvent('refreshBookmarksRequired')),
    'ask-ai-search': async () => {
        const { openAskAiDialog } = await import('./modules/commandPalette/nlSearch.js');
        await openAskAiDialog();
    },
    'create-workspace': async () => {
        const { createWorkspaceFromCurrent } = await import('./modules/workspace/workspaceUI.js');
        await createWorkspaceFromCurrent();
    },
    'switch-workspace': async (extra) => {
        const { requestSwitchTo } = await import('./modules/workspace/workspaceUI.js');
        if (extra && extra.workspaceId) await requestSwitchTo(extra.workspaceId);
    },
};

// 本 panel 所屬視窗 id 與無痕屬性快取:消費轉送動作、搜尋豁免過濾與單視窗局部刷新守門用。
let resolvedMyWindowId = null;
let resolvedMyWindowIncognito = false;
let hasRenderedOtherWindowsOnce = false;
let myWindowIdPromise = null;
let tabActivationSeq = 0;
let lastFastActivatedTabId = null;
let lastFastActivatedWindowId = null;
function getMyWindowId() {
    if (!myWindowIdPromise) {
        myWindowIdPromise = api.getCurrentWindow()
            .then(w => {
                if (w && typeof w.id === 'number') {
                    resolvedMyWindowId = w.id;
                    resolvedMyWindowIncognito = Boolean(w.incognito);
                    return resolvedMyWindowId;
                }
                return null;
            })
            .catch(() => null);
    }
    return myWindowIdPromise;
}

async function consumePendingPanelAction() {
    // 初始化尚未完成時不消費:旗標保留,待 initialize 末端設定 panelReady 後再讀取,
    // 避免在按鈕事件接線前觸發動作而被吞掉(亦不漏動作)。
    if (!panelReady) return;
    let pending;
    try {
        ({ pendingPanelAction: pending } = await chrome.storage.session.get('pendingPanelAction'));
    } catch { return; }
    if (!pending || !pending.id) return;

    // 定址 + TTL 守門(ISSUE-162 A1/A3):動作寄給特定視窗;非目標 panel
    // 一律不碰(也不清旗標——目標 panel 可能還在初始化);過期動作清掉,
    // 防 sidePanel.open 失敗後旗標殘留、之後突發執行。
    const { classifyPendingAction } = await import('./modules/commandPalette/panelBridge.js');
    const verdict = classifyPendingAction(pending, await getMyWindowId(), Date.now());
    if (verdict === 'ignore') return;
    try { await chrome.storage.session.remove('pendingPanelAction'); } catch { /* ignore */ }
    if (verdict === 'expired') {
        console.warn('[panel-action] dropped expired action:', pending.id);
        return;
    }
    const fn = PANEL_ACTION_HANDLERS[pending.id];
    if (!fn) { console.warn('[panel-action] unknown id:', pending.id); return; }
    try { await fn(pending); }
    catch (err) { console.warn('[panel-action] failed:', err && err.message ? err.message : err); }
}

chrome.storage.session.onChanged.addListener((changes) => {
    if (changes.pendingPanelAction && changes.pendingPanelAction.newValue) {
        consumePendingPanelAction();
    }
});

// --- 主要協調器 ---

async function handleAddToGroupClick(tabId) {
    const result = await modal.showCreateGroupDialog();
    if (result && result.title) {
        let tabsToGroup = [tabId];
        try {
            const targetTab = await api.getTab(tabId);
            if (targetTab && targetTab.splitViewId && targetTab.splitViewId > 0) {
                const allTabs = await api.getTabsInCurrentWindow();
                const peerTabs = allTabs.filter(t => t.splitViewId === targetTab.splitViewId);
                tabsToGroup = peerTabs.map(t => t.id);
            }
        } catch (err) {
            console.error('Error identifying split view tabs:', err);
            const confirm = await modal.showConfirm({
                title: api.getMessage('splitViewDetectionError'),
                confirmButtonText: api.getMessage('yesButton'),
            });
            if (!confirm) {
                return; // User cancelled
            }
            tabsToGroup = [tabId];
        }

        await api.addTabToNewGroup(tabsToGroup, result.title, result.color);
        // The onUpdated and onCreated events from the Chrome API will automatically trigger updateTabList
    }
}

async function performTabListUpdate({ includeOtherWindows = true } = {}) {
    try {
        const activationSeqAtStart = tabActivationSeq;
        const fetchOtherWindows = includeOtherWindows
            || !hasRenderedOtherWindowsOnce
            || resolvedMyWindowId === null;

        const reapplyFastActivationIfStale = () => {
            if (
                tabActivationSeq !== activationSeqAtStart
                && lastFastActivatedTabId !== null
                && (lastFastActivatedWindowId === null || lastFastActivatedWindowId === resolvedMyWindowId)
            ) {
                ui.applyActiveTabFast(lastFastActivatedTabId);
            }
        };

        if (fetchOtherWindows) {
            if (resolvedMyWindowId === null) {
                const [groups, tabs, currentWindow, allWindows, allGroups] = await Promise.all([
                    api.getTabGroupsInCurrentWindow(),
                    api.getTabsInCurrentWindow(),
                    api.getCurrentWindow(),
                    api.getAllWindowsWithTabs(),
                    api.getAllTabGroups()
                ]);
                resolvedMyWindowId = currentWindow.id;
                resolvedMyWindowIncognito = Boolean(currentWindow.incognito);
                hasRenderedOtherWindowsOnce = true;
                ui.renderTabsAndGroups(tabs, groups, { onAddToGroupClick: handleAddToGroupClick });
                reapplyFastActivationIfStale();
                ui.renderOtherWindowsSection(allWindows, resolvedMyWindowId, allGroups, {
                    currentWindowIncognito: resolvedMyWindowIncognito,
                });
            } else {
                const [groups, tabs, allWindows, allGroups] = await Promise.all([
                    api.getTabGroupsInCurrentWindow(),
                    api.getTabsInCurrentWindow(),
                    api.getAllWindowsWithTabs(),
                    api.getAllTabGroups()
                ]);
                hasRenderedOtherWindowsOnce = true;
                ui.renderTabsAndGroups(tabs, groups, { onAddToGroupClick: handleAddToGroupClick });
                reapplyFastActivationIfStale();
                ui.renderOtherWindowsSection(allWindows, resolvedMyWindowId, allGroups, {
                    currentWindowIncognito: resolvedMyWindowIncognito,
                });
            }
        } else {
            const [groups, tabs] = await Promise.all([
                api.getTabGroupsInCurrentWindow(),
                api.getTabsInCurrentWindow(),
            ]);
            ui.renderTabsAndGroups(tabs, groups, { onAddToGroupClick: handleAddToGroupClick });
            reapplyFastActivationIfStale();
        }

        // 觸發搜尋以套用當前的過濾狀態
        search.handleSearch();
        dragDrop.initializeTabSortable(updateTabList);
    } catch (err) {
        console.error('[sidepanel] updateTabList failed:', err);
    }
}

const tabUpdateScheduler = createTabUpdateScheduler(performTabListUpdate);

function updateTabList(options) {
    return tabUpdateScheduler.schedule(options);
}

let bookmarkRefreshInFlight = null;
let bookmarkRefreshQueued = false;
let bookmarkCacheSyncInFlight = null;
let bookmarkCacheSyncQueued = false;

async function performBookmarkRefresh() {
    const tree = await state.fetchBookmarkTree();
    if (!tree || !tree[0] || !tree[0].children) {
        throw new Error('Bookmark tree unavailable');
    }
    // Note: bookmarkRenderer reconciles container children in place (reconcileChildrenFast +
    // keyed node cache), so clearing innerHTML here is avoided to keep live DOM nodes,
    // scroll position, focus, and Sortable container bindings intact.
    ui.renderBookmarks(tree[0].children, ui.bookmarkListContainer, '1', refreshBookmarks);
    // 觸發搜尋以套用當前的過濾狀態
    await search.handleSearch();
    dragDrop.initializeBookmarkSortable(refreshBookmarks, updateTabList);
}

function refreshBookmarks() {
    if (bookmarkRefreshInFlight) {
        bookmarkRefreshQueued = true;
        return bookmarkRefreshInFlight;
    }
    bookmarkRefreshInFlight = (async () => {
        try {
            do {
                bookmarkRefreshQueued = false;
                try {
                    await performBookmarkRefresh();
                } catch (err) {
                    console.error('[bookmarks] refresh failed:', err);
                }
            } while (bookmarkRefreshQueued);
        } finally {
            bookmarkRefreshInFlight = null;
        }
    })();
    return bookmarkRefreshInFlight;
}

function syncAndRefreshBookmarks() {
    if (bookmarkCacheSyncInFlight) {
        bookmarkCacheSyncQueued = true;
        return bookmarkCacheSyncInFlight;
    }
    bookmarkCacheSyncInFlight = (async () => {
        try {
            do {
                bookmarkCacheSyncQueued = false;
                try {
                    await state.buildBookmarkCache({ persistInBackground: true, throwOnError: true });
                    await refreshBookmarks();
                } catch (err) {
                    console.error('[bookmarks] refresh failed:', err);
                }
            } while (bookmarkCacheSyncQueued);
        } finally {
            bookmarkCacheSyncInFlight = null;
        }
    })();
    return bookmarkCacheSyncInFlight;
}

async function refreshReadingList() {
    const entries = await readingListManager.getAllEntries();
    const container = document.getElementById('reading-list');
    if (container) {
        await readingListRenderer.renderReadingList(entries, container, refreshReadingList);
    }
}

function applyReadingListVisibility(visible) {
    const section = document.getElementById('reading-list-section');
    if (section) {
        // Hidden (never an error) on engines without chrome.readingList (ISSUE-257 FR-4.05).
        section.style.display = (visible && api.hasReadingListApi()) ? '' : 'none';
    }
}

// --- 初始化 ---

function applyStaticTranslations() {
    document.title = api.getMessage("extensionName");
    ui.searchBox.placeholder = api.getMessage("searchPlaceholder");

    // Apply accessible labels and titles
    ui.searchBox.setAttribute('aria-label', api.getMessage("searchAriaLabel"));

    const clearSearchLabel = api.getMessage("clearSearchAriaLabel");
    ui.clearSearchBtn.setAttribute('aria-label', clearSearchLabel);
    ui.clearSearchBtn.title = clearSearchLabel;

    const settingsToggle = document.getElementById('settings-toggle');
    if (settingsToggle) {
        const settingsLabel = api.getMessage("settingsAriaLabel");
        settingsToggle.setAttribute('aria-label', settingsLabel);
        settingsToggle.title = settingsLabel;
    }

    // Process all data-i18n attributes for static text elements
    document.querySelectorAll('[data-i18n]').forEach(el => {
        const key = el.getAttribute('data-i18n');
        const message = api.getMessage(key);
        if (message) {
            el.textContent = message;
        }
    });

    // data-i18n-title:tooltip 在地化(ISSUE-162 C4)。先前無任何處理迴圈,
    // 6 個元素的 title 永遠是空字串或硬編碼英文(14 語系皆然)。icon-only
    // 按鈕缺 aria-label 時一併補上。
    document.querySelectorAll('[data-i18n-title]').forEach(el => {
        const msg = api.getMessage(el.getAttribute('data-i18n-title'));
        if (msg) {
            el.title = msg;
            if (!el.hasAttribute('aria-label') || !el.getAttribute('aria-label')) {
                el.setAttribute('aria-label', msg);
            }
        }
    });

    // 注入 Material Symbols 圖示:[data-icon] 元素(icon-only 按鈕或 .btn-icon span)。
    // 與 data-i18n 分離(label 在 .btn-label),故文字在地化不會洗掉圖示。
    document.querySelectorAll('[data-icon]').forEach(el => {
        const size = parseInt(el.dataset.iconSize, 10) || 16;
        el.innerHTML = renderIcon(el.dataset.icon, { size });
    });
}

async function initialize() {
    const [, , , readingListVisible, aiGroupingVisible, uiLang, , , ] = await Promise.all([
        state.initLinkedTabs(), // Load linked tabs state first
        state.initWindowNames(), // Load window names
        state.loadBookmarkCache(), // Load cached bookmarks from storage
        state.initReadingListVisibility(), // Load Reading List visibility
        state.initAiGroupingVisibility(), // Load AI Grouping visibility
        state.initUiLanguage(), // Load UI Language Override state
        state.initHoverSummarize(), // Load Hover Summarize state
        state.initAiAutoNaming(), // Load AI Auto Naming state (drives bg listener gating via storage)
        state.initAiCleanupVisibility(), // Load AI Cleanup visibility state
        state.initPageReaderVisibility(), // Load Page Reader visibility state
        state.initNewswireVisibility(), // Load Newswire visibility state (BASE-016)
        state.initTabGroupingAvailability(), // ISSUE-257: tab groups unusable on Dia → hide grouping UI
        initSearchHistory(), // BASE-030: shared recent search keywords
        initPinnedWindows(), // BASE-031: pinned search window metadata before first updateTabList
        getMyWindowId() // Resolve own windowId before registering global tabs.onCreated listener
    ]);

    // ISSUE-257: a capability flag flipped (apiManager's guard observed a
    // failure in some context) — settingsBridge refreshed the cached value;
    // re-render so per-row group buttons follow it.
    document.addEventListener('capabilitiesChanged', () => { updateTabList(); });

    // Ensure custom language dictionary is loaded BEFORE applying any translations
    await api.loadCustomI18n(uiLang);

    state.pruneWindowNames().catch(console.error); // Non-blocking: only removes stale window IDs

    // Cold start (first install / cleared cache) must await so the first search isn't empty.
    // Warm start stays non-blocking and notifies search to re-run with fresh data.
    // Check the init flag — not cache length — so users with zero bookmarks
    // don't get treated as cold-start on every launch.
    let pendingWarmCacheRebuild = false;
    if (!state.isBookmarkCacheInitialized()) {
        await state.buildBookmarkCache();
    } else {
        // 暖啟動:目前 cache 是上個 session 的持久化快照,真正內容要等
        // 這個背景 rebuild 完成(bookmarkCacheReady)。tag prune 等
        // 「不可拿陳舊快照做破壞性決策」的工作須等該事件(ISSUE-162 B6)。
        pendingWarmCacheRebuild = true;
        state.buildBookmarkCache()
            .then(() => {
                pendingWarmCacheRebuild = false;
                document.dispatchEvent(new CustomEvent('bookmarkCacheReady'));
            })
            .catch(console.error);
    }
    applyStaticTranslations();

    // Inject centralized icons
    const noResultsIconContainer = document.querySelector('.no-results-icon');
    if (noResultsIconContainer) {
        noResultsIconContainer.innerHTML = SEARCH_NO_RESULTS_ICON_SVG;
    }

    search.initialize();
    ui.initThemeSwitcher();
    ui.initAiGrouper();
    ui.initAiCleanup();
    ui.initPageReader();
    // 區塊排序(BASE-015)、Workspace 快取、書籤標籤與閱讀清單摘要皆為獨立 storage 讀取：
    // 合併為單一並行批次，減少啟動序列 IPC 往返，並確保首次 refreshBookmarks /
    // refreshReadingList 時標籤圓點與 AI 摘要皆已就緒（避免已展開資料夾以空標籤快取）。
    await Promise.all([
        ui.initSectionOrder(),
        workspaceManager.initWorkspaces(),
        tagManager.initTags(),
        state.initReadingListSummary(),
        readingListSummaryStore.initSummaries(),
    ]);
    await updateTabList({ immediate: true, includeOtherWindows: true });

    refreshBookmarks();
    refreshReadingList();
    applyReadingListVisibility(state.isReadingListVisible());
    addEventListeners();
    initializeSearchUI();
    // Options page writes only to chrome.storage; react to those changes here.
    initSettingsBridge();
    initAiProviderErrorToast();
    // BASE-022 P3: undoable toast when the engine auto-groups tabs in this window.
    initAiRoutingToast();
    // BASE-024 P2: archive section (auto-archived + snoozed tabs) + archive toast.
    initArchiveSection();

    rssManager.initRssManager()
        .then(() => initRssSyncOnboarding())
        .catch(console.error);
    // 快訊區塊(BASE-016 N1):經 SW getState 回填+訂閱廣播;不進首屏關鍵路徑。
    // N3:區塊就緒後,若已啟用來源但未綁 Drive → 一次性引導 toast。
    ui.initNewswireSection()
        .then(() => initNewswireSyncOnboarding())
        .catch(console.error);
    keyboard.initialize();
    hoverSummarize.init(); // Initialize Hover Summarize feature
    // Workspace switcher dropdown + manage dialog. (Cache already loaded above,
    // before the first updateTabList.) onWorkspacesChanged keeps the Other
    // Windows titles in step with binding changes — e.g. the background
    // lifecycle re-binding a session-restored window.
    await initWorkspaceUI({ onWorkspacesChanged: () => updateTabList() });
    // Drive-sync status badge: non-blocking; reads initial status from storage
    // and listens for driveSyncStatusChanged (dispatched by initSettingsBridge).
    initDriveSyncBadge().catch(err => console.warn('[sync] badge init failed:', err));
    // Prune orphaned bookmarkTags entries (bookmarks deleted while we weren't
    // watching). 時機(ISSUE-162 B6):暖啟動時 cache 是上個 session 的快照、
    // 真正的 rebuild 在背景跑 — 立刻 prune 會拿陳舊快照誤刪「仍然存在的
    // 書籤」的 tag 綁定且無法復原。一律等 bookmarkCacheReady(暖啟動)
    // 或冷啟動已 await 完成的 cache。
    if (state.isBookmarkCacheInitialized() && !pendingWarmCacheRebuild) {
        tagManager.pruneOrphanedBookmarkTags(state.getBookmarkCache() || [])
            .catch(err => console.warn('[tags] prune failed:', err));
    } else {
        document.addEventListener('bookmarkCacheReady', () => {
            tagManager.pruneOrphanedBookmarkTags(state.getBookmarkCache() || [])
                .catch(err => console.warn('[tags] prune failed:', err));
        }, { once: true });
    }
    initSummaryRecorder();
    document.addEventListener('readingListSummaryAdded', () => refreshReadingList());
    // Pick up summaries written by other open sidepanels.
    readingListSummaryStore.subscribeToChanges(() => refreshReadingList());
    // Drop summaries for URLs no longer in the Reading List. Run after a real
    // entries fetch (empty list could mean "really empty" OR "fetch failed";
    // the store guards against the latter case internally).
    readingListManager.getAllEntries()
        .then(entries => readingListSummaryStore.pruneOrphans(entries.map(e => e.url)))
        .catch(err => console.warn('[rlSummary] prune failed:', err));
    const bookmarkToolsBtn = document.getElementById('bookmark-tools-btn');
    if (bookmarkToolsBtn) {
        // Mirror the workspace-switch-btn pattern: resolve aria-label at runtime
        // instead of hard-coding English in the markup so it tracks UI language.
        const bmToolsLabel = api.getMessage('bmToolsTitle') || 'Bookmark Tools';
        bookmarkToolsBtn.setAttribute('aria-label', bmToolsLabel);
        bookmarkToolsBtn.addEventListener('click', () => openBookmarkToolsDialog('tags'));
    }
    // 初始化完成、按鈕已接線:開放消費並處理本次開啟時已存在的轉送動作。
    panelReady = true;
    consumePendingPanelAction();

    // Keep multiple open sidepanels in sync: linkedTabs affects bookmark icons,
    // windowNames affects the "Other Windows" section labels.
    state.subscribeToStorageChanges({
        onLinkedTabsChanged: refreshBookmarks,
        onWindowNamesChanged: updateTabList,
    });

    // Listen for refresh request from settings or filtered bookmark actions (e.g. tag edits)
    document.addEventListener('refreshBookmarksRequired', () => {
        refreshBookmarks();
    });

    // Listen for folder expansion to reinitialize Sortable for dynamically rendered content
    document.addEventListener('folderExpanded', () => {
        dragDrop.initializeBookmarkSortable(refreshBookmarks, updateTabList);
    });
}

function addEventListeners() {
    // --- 事件監聽 ---
    // Debounced functions for bookmark & cross-window background updates
    const debouncedRefreshBookmarks = debounce(refreshBookmarks, 250);
    const debouncedSyncAndRefreshBookmarks = debounce(syncAndRefreshBookmarks, 250);
    const debouncedOtherWindowTabUpdate = debounce(() => {
        updateTabList({ includeOtherWindows: true });
    }, 120);

    const isMyWindow = (windowId) => (
        resolvedMyWindowId !== null && typeof windowId === 'number' && windowId === resolvedMyWindowId
    );

    chrome.tabs.onCreated.addListener((tab) => {
        // `tabs.onCreated` fires across ALL windows; only exempt tabs opened in
        // THIS sidepanel's window so unrelated tabs in Other Windows stay filtered (PR #266 review #6a).
        const inMyWindow = Boolean(tab && isMyWindow(tab.windowId));
        if (inMyWindow && typeof tab.id === 'number') {
            search.notifyTabCreatedDuringSearch(tab.id);
        }
        updateTabList({ includeOtherWindows: !inMyWindow });
    });

    chrome.tabs.onActivated.addListener((activeInfo) => {
        if (activeInfo && isMyWindow(activeInfo.windowId)) {
            tabActivationSeq++;
            lastFastActivatedTabId = activeInfo.tabId;
            lastFastActivatedWindowId = activeInfo.windowId;
            // Instant synchronous visual feedback before async Chrome IPC settles
            ui.applyActiveTabFast(activeInfo.tabId);
            updateTabList({ includeOtherWindows: false });
        } else if (resolvedMyWindowId === null) {
            if (activeInfo && typeof activeInfo.tabId === 'number') {
                tabActivationSeq++;
                lastFastActivatedTabId = activeInfo.tabId;
                lastFastActivatedWindowId = typeof activeInfo.windowId === 'number' ? activeInfo.windowId : null;
            }
            updateTabList({ includeOtherWindows: true });
        } else if (activeInfo && typeof activeInfo.tabId === 'number') {
            // Other-window activation does not change Other Windows DOM; keep cached metadata coherent
            const otherCache = ui.getOtherTabCache();
            if (otherCache.has(activeInfo.tabId)) {
                for (const t of otherCache.values()) {
                    if (t.windowId === activeInfo.windowId) {
                        t.active = (t.id === activeInfo.tabId);
                    }
                }
            }
        }
    });

    chrome.tabs.onMoved.addListener((_tabId, moveInfo) => {
        const inMyWindow = Boolean(moveInfo && isMyWindow(moveInfo.windowId));
        updateTabList({ includeOtherWindows: !inMyWindow });
    });

    chrome.tabs.onAttached.addListener(() => updateTabList({ includeOtherWindows: true }));
    chrome.tabs.onDetached.addListener(() => updateTabList({ includeOtherWindows: true }));

    // onRemoved can fire rapidly when closing multiple tabs; frame coalescing batches bursts cleanly
    chrome.tabs.onRemoved.addListener(async (tabId, removeInfo) => {
        if (tabId === lastFastActivatedTabId) {
            lastFastActivatedTabId = null;
        }
        search.notifyTabRemoved(tabId);
        hoverSummarize.removeFromCache(tabId); // Clean up hover summarize cache
        const inMyWindow = Boolean(
            removeInfo && isMyWindow(removeInfo.windowId) && !removeInfo.isWindowClosing
        );
        updateTabList({ includeOtherWindows: !inMyWindow });

        const removedLink = await state.removeLinkedTabByTabId(tabId);
        if (removedLink) {
            debouncedRefreshBookmarks(); // Only rebuild bookmarks when a linked tab was actually unlinked
        }
    });

    // onUpdated fires frequently during page loads (title, favicon, loading status changes)
    chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
        if (changeInfo && changeInfo.url) {
            hoverSummarize.invalidateCache(tabId); // Clear stale summary on URL change
            debouncedRefreshBookmarks(); // Only refresh bookmarks on URL navigation, not loading/title/favicon/audio ticks
        }

        // Skip intermediate loading-only ticks where no sidebar-visible property changed
        if (changeInfo
            && changeInfo.title === undefined
            && changeInfo.url === undefined
            && changeInfo.favIconUrl === undefined
            && changeInfo.audible === undefined
            && changeInfo.mutedInfo === undefined
            && changeInfo.pinned === undefined
            && changeInfo.groupId === undefined
            && changeInfo.splitViewId === undefined
            && changeInfo.status === 'loading') {
            return;
        }

        if (tab && isMyWindow(tab.windowId)) {
            updateTabList({ includeOtherWindows: false });
        } else {
            debouncedOtherWindowTabUpdate();
        }
    });

    const handleTabGroupEvent = (group) => {
        const inMyWindow = Boolean(group && isMyWindow(group.windowId));
        updateTabList({ includeOtherWindows: !inMyWindow });
    };
    chrome.tabGroups.onCreated.addListener(handleTabGroupEvent);
    chrome.tabGroups.onUpdated.addListener(handleTabGroupEvent);
    chrome.tabGroups.onRemoved.addListener(handleTabGroupEvent);
    chrome.tabGroups.onMoved.addListener(handleTabGroupEvent);

    // Window events for other windows section
    chrome.windows.onCreated.addListener(() => updateTabList({ includeOtherWindows: true }));
    chrome.windows.onRemoved.addListener(async (windowId) => {
        await state.removeWindowName(windowId);
        updateTabList({ includeOtherWindows: true });
    });

    // Bookmark events - single debounced pipeline rebuilds bookmarkCache FIRST before refreshing
    // and re-applying active search so search.handleSearch() never sees stale bookmarkCache data.
    chrome.bookmarks.onRemoved.addListener((id) => {
        state.removeLinksByBookmarkId(id);
        debouncedSyncAndRefreshBookmarks();
    });

    chrome.bookmarks.onChanged.addListener(() => {
        debouncedSyncAndRefreshBookmarks();
    });

    chrome.bookmarks.onCreated.addListener(() => {
        debouncedSyncAndRefreshBookmarks();
    });
    chrome.bookmarks.onMoved.addListener(() => {
        debouncedSyncAndRefreshBookmarks();
    });

    // Reading List events
    if (chrome.readingList && chrome.readingList.onEntryAdded) {
        const debouncedRefreshReadingList = debounce(refreshReadingList, 250);
        chrome.readingList.onEntryAdded.addListener(debouncedRefreshReadingList);
        chrome.readingList.onEntryRemoved.addListener(debouncedRefreshReadingList);
        chrome.readingList.onEntryUpdated.addListener(debouncedRefreshReadingList);
    }

    // Reading List visibility toggle from settings
    document.addEventListener('readingListVisibilityChanged', (e) => {
        applyReadingListVisibility(e.detail.visible);
    });

    // Listen for manual RSS fetch updates
    document.addEventListener('readingListUpdated', () => {
        refreshReadingList();
    });
}

// --- 搜尋 UI 事件處理 ---

function initializeSearchUI() {
    const historyBar = ui.initSearchHistoryBar({
        container: ui.searchHistoryBar,
        inputEl: ui.searchBox,
        commitOnArrowDown: true,
        onSelectQuery: (query) => {
            ui.searchBox.value = query;
            ui.clearSearchBtn.classList.remove('hidden');
            ui.searchBox.focus();
            search.handleSearch();
        },
    });

    // 監聽搜尋框輸入，顯示/隱藏清除按鈕
    ui.searchBox.addEventListener('input', () => {
        if (ui.searchBox.value.trim().length > 0) {
            ui.clearSearchBtn.classList.remove('hidden');
        } else {
            ui.clearSearchBtn.classList.add('hidden');
        }
    });

    const clearSearch = ({ restoreFocus = true } = {}) => {
        ui.searchBox.value = '';
        ui.clearSearchBtn.classList.add('hidden');
        if (restoreFocus) {
            ui.searchBox.focus();
        }
        search.handleSearch(); // 觸發搜尋以重置顯示
        historyBar.refresh();
    };

    // 清除按鈕事件
    ui.clearSearchBtn.addEventListener('click', () => clearSearch());

    if (ui.clearSearchCtaBtn) {
        ui.clearSearchCtaBtn.addEventListener('click', () => clearSearch());
    }

    // BASE-031: 釘選搜尋結果為新視窗 & 釘選視窗頂部回歸狀態列
    ui.initPinnedWindowUI({
        clearSearch,
        onRefreshTabs: updateTabList,
    }).catch(err => console.warn('[pinnedWindow] init failed:', err));

    // Commit active search query to history when user activates a search result row
    // Capture phase ensures item handlers calling stopPropagation() still commit the query.
    const RESULT_ROW_SELECTOR = '.tab-item, .bookmark-item, .reading-list-item, .archive-item, .newswire-item';
    if (ui.contentContainer) {
        ui.contentContainer.addEventListener('click', (e) => {
            if (ui.searchBox.value.trim().length === 0) return;
            if (e.target && e.target.closest && e.target.closest(RESULT_ROW_SELECTOR)) {
                recordSearchQuery(ui.searchBox.value);
            }
        }, { capture: true });
        ui.contentContainer.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' || ui.searchBox.value.trim().length === 0) return;
            if (e.target && e.target.closest && e.target.closest(RESULT_ROW_SELECTOR)) {
                recordSearchQuery(ui.searchBox.value);
            }
        }, { capture: true });
    }

    // 監聽搜尋結果更新事件
    document.addEventListener('searchResultUpdated', (e) => {
        ui.updateSearchResultCount(
            e.detail.tabCount,
            e.detail.bookmarkCount,
            e.detail.pinCandidateTabIds
        );
    });
}

// --- 啟動 ---
document.addEventListener('DOMContentLoaded', initialize);

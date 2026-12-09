/**
 * @jest-environment jsdom
 *
 * Behavioral regression tests for PR #270 Round-3 review fixes:
 * 1. `#4835079061`: `reconcileChildrenFast` in `domUtils.js` (deleting row 1 of 50 detaches ONLY row 1; shared across bookmark/readingList/archive renderers).
 * 2. 🟡 D (`#4835078962`): moving a reused `.tab-group-content` between two Other Windows invalidates `resolvedWindowId` so search hides Window A and reveals Window B.
 * 3. 🟡 F (`#4835078979`) + `#4835079044`: `readingListSortOrder` routes exclusively through `settingsBridge` (ignoring legacy `storage.sync`) and awaits initial hydration on first render with zero `date-newest` flash.
 * 4. `#4835079018`: `refilterDynamicSections` sets `hasActiveDomFilter = true` so typing -> dynamic rerender refilter -> immediate clear leaves 0 `.hidden` rows, 0 `<mark>`s, and 0 `.search-reveal`.
 * 5. `#4835079032`, `#4835079034`, `#4835079040`: uncapped `>4` `<mark>` highlights, adjacent `'o'` in `'oo'` merged into `<mark>oo</mark>`, `chrome://settings` bookmark displays `settings` domain match, and `.bookmark-folder` `title` equals `node.title`.
 * 6. `#4835079001` & `#4835079007`: `sidepanel.js` active-tab flashback guard (`102 -> 102`, never `102 -> 101 -> 102`), resilient `syncAndRefreshBookmarks` / `refreshBookmarks` error recovery, and non-blocking background `setStorage` persistence.
 */

import { jest } from '@jest/globals';
import {
    reconcileChildrenFast,
    createHighlightPool,
    renderPooledHighlight,
} from '../../modules/utils/domUtils.js';
import { findHighlightIntervals } from '../../modules/utils/searchUtils.js';
import * as state from '../../modules/stateManager.js';
import * as tagManager from '../../modules/bookmark/tagManager.js';
import * as tabRenderer from '../../modules/ui/tabRenderer.js';
import * as otherWindowRenderer from '../../modules/ui/otherWindowRenderer.js';
import {
    renderBookmarks,
    resetBookmarkCache,
    resetBookmarkListeners,
} from '../../modules/ui/bookmarkRenderer.js';
import {
    renderReadingList,
    resetReadingListCache,
    resetReadingListListeners,
} from '../../modules/ui/readingListRenderer.js';
import {
    refreshArchiveSection,
    resetArchiveCache,
} from '../../modules/ui/archiveRenderer.js';
import { initSettingsBridge } from '../../modules/ui/settingsBridge.js';
import * as searchManager from '../../modules/searchManager.js';

function createChromeHarness() {
    const localStore = { prefsMigratedFromSync: true };
    const syncStore = {};
    const sessionStore = {};
    const storageListeners = new Set();
    const sessionListeners = new Set();
    const listeners = {
        tabsOnCreated: [],
        tabsOnActivated: [],
        tabsOnMoved: [],
        tabsOnAttached: [],
        tabsOnDetached: [],
        tabsOnRemoved: [],
        tabsOnUpdated: [],
        tabGroupsOnCreated: [],
        tabGroupsOnUpdated: [],
        tabGroupsOnRemoved: [],
        tabGroupsOnMoved: [],
        windowsOnCreated: [],
        windowsOnRemoved: [],
        bookmarksOnCreated: [],
        bookmarksOnRemoved: [],
        bookmarksOnChanged: [],
        bookmarksOnMoved: [],
        readingListOnAdded: [],
        readingListOnRemoved: [],
        readingListOnUpdated: [],
        runtimeOnMessage: [],
    };

    let mockTree = [
        {
            id: '0',
            title: '',
            children: [
                { id: '1', title: 'Bookmarks Bar', parentId: '0', children: [] },
                { id: '2', title: 'Other Bookmarks', parentId: '0', children: [] },
            ],
        },
    ];

    const readKeys = (storeObj, keys) => {
        if (keys == null) return { ...storeObj };
        if (typeof keys === 'string') {
            return keys in storeObj ? { [keys]: storeObj[keys] } : {};
        }
        if (Array.isArray(keys)) {
            const out = {};
            for (const k of keys) {
                if (k in storeObj) out[k] = storeObj[k];
            }
            return out;
        }
        const out = {};
        for (const [k, defVal] of Object.entries(keys)) {
            out[k] = k in storeObj ? storeObj[k] : defVal;
        }
        return out;
    };

    const emitStorageChanged = (changes, areaName = 'local') => {
        for (const fn of storageListeners) {
            fn(changes, areaName);
        }
    };

    let interceptSortPrefRead = null;
    let interceptBookmarkCacheWrite = null;

    const chromeMock = {
        runtime: {
            id: 'test-ext-id',
            lastError: undefined,
            sendMessage: jest.fn(async () => ({ ok: true, events: [], status: {} })),
            onMessage: { addListener: (fn) => listeners.runtimeOnMessage.push(fn) },
            getURL: (p) => `chrome-extension://test-ext-id/${p}`,
            getManifest: () => ({ version: '1.0.0' }),
        },
        i18n: {
            getMessage: (key, subs) => {
                if (key === 'windowLabel') return `Window ${subs}`;
                if (key === 'linkedTabsIcon') return 'Linked Tabs';
                if (key === 'linkedTabsTooltip') return `${subs} open`;
                if (key === 'timeHoursAgo') return `${Array.isArray(subs) ? subs[0] : subs}h ago`;
                return key || '';
            },
            getUILanguage: () => 'en',
        },
        storage: {
            local: {
                get: jest.fn((keys, cb) => {
                    const keyList = Array.isArray(keys)
                        ? keys
                        : (typeof keys === 'string' ? [keys] : Object.keys(keys || {}));
                    if (interceptSortPrefRead && keyList.includes('pref_readingListSortOrder')) {
                        return interceptSortPrefRead(keys, cb, readKeys, localStore);
                    }
                    const out = readKeys(localStore, keys);
                    if (cb) cb(out);
                    return Promise.resolve(out);
                }),
                set: jest.fn((items, cb) => {
                    if (interceptBookmarkCacheWrite && 'arc_sidebar_bookmark_cache' in items) {
                        return interceptBookmarkCacheWrite(items, cb, localStore, emitStorageChanged);
                    }
                    const changes = {};
                    for (const [k, v] of Object.entries(items)) {
                        changes[k] = { oldValue: localStore[k], newValue: v };
                    }
                    Object.assign(localStore, items);
                    if (cb) cb();
                    emitStorageChanged(changes, 'local');
                    return Promise.resolve();
                }),
                remove: jest.fn((keys, cb) => {
                    const list = Array.isArray(keys) ? keys : [keys];
                    const changes = {};
                    for (const k of list) {
                        if (k in localStore) {
                            changes[k] = { oldValue: localStore[k], newValue: undefined };
                            delete localStore[k];
                        }
                    }
                    if (cb) cb();
                    if (Object.keys(changes).length) emitStorageChanged(changes, 'local');
                    return Promise.resolve();
                }),
            },
            sync: {
                get: jest.fn((keys, cb) => {
                    const out = readKeys(syncStore, keys);
                    if (cb) cb(out);
                    return Promise.resolve(out);
                }),
                set: jest.fn((items, cb) => {
                    const changes = {};
                    for (const [k, v] of Object.entries(items)) {
                        changes[k] = { oldValue: syncStore[k], newValue: v };
                    }
                    Object.assign(syncStore, items);
                    if (cb) cb();
                    emitStorageChanged(changes, 'sync');
                    return Promise.resolve();
                }),
                remove: jest.fn((keys, cb) => {
                    const list = Array.isArray(keys) ? keys : [keys];
                    for (const k of list) delete syncStore[k];
                    if (cb) cb();
                    return Promise.resolve();
                }),
            },
            session: {
                get: jest.fn((keys, cb) => {
                    const out = readKeys(sessionStore, keys);
                    if (cb) cb(out);
                    return Promise.resolve(out);
                }),
                set: jest.fn((items, cb) => {
                    Object.assign(sessionStore, items);
                    if (cb) cb();
                    return Promise.resolve();
                }),
                remove: jest.fn((keys, cb) => {
                    const list = Array.isArray(keys) ? keys : [keys];
                    for (const k of list) delete sessionStore[k];
                    if (cb) cb();
                    return Promise.resolve();
                }),
                onChanged: { addListener: (fn) => sessionListeners.add(fn) },
            },
            onChanged: {
                addListener: (fn) => storageListeners.add(fn),
                removeListener: (fn) => storageListeners.delete(fn),
            },
        },
        tabs: {
            query: jest.fn(async () => []),
            get: jest.fn(async (id) => ({ id, windowId: 1, title: `Tab ${id}`, url: `https://example.com/${id}` })),
            create: jest.fn(async (opts) => ({ id: 999, windowId: 1, ...opts })),
            update: jest.fn(async (id, props) => ({ id, ...props })),
            remove: jest.fn(async () => {}),
            group: jest.fn(async () => 1),
            ungroup: jest.fn(async () => {}),
            onCreated: { addListener: (fn) => listeners.tabsOnCreated.push(fn) },
            onActivated: { addListener: (fn) => listeners.tabsOnActivated.push(fn) },
            onMoved: { addListener: (fn) => listeners.tabsOnMoved.push(fn) },
            onAttached: { addListener: (fn) => listeners.tabsOnAttached.push(fn) },
            onDetached: { addListener: (fn) => listeners.tabsOnDetached.push(fn) },
            onRemoved: { addListener: (fn) => listeners.tabsOnRemoved.push(fn) },
            onUpdated: { addListener: (fn) => listeners.tabsOnUpdated.push(fn) },
        },
        tabGroups: {
            TAB_GROUP_ID_NONE: -1,
            query: jest.fn(async () => []),
            get: jest.fn(async (id) => ({ id, title: 'Group', color: 'blue', collapsed: false })),
            update: jest.fn(async (id, props) => ({ id, ...props })),
            onCreated: { addListener: (fn) => listeners.tabGroupsOnCreated.push(fn) },
            onUpdated: { addListener: (fn) => listeners.tabGroupsOnUpdated.push(fn) },
            onRemoved: { addListener: (fn) => listeners.tabGroupsOnRemoved.push(fn) },
            onMoved: { addListener: (fn) => listeners.tabGroupsOnMoved.push(fn) },
        },
        windows: {
            getCurrent: jest.fn(async () => ({ id: 1, incognito: false, type: 'normal' })),
            getAll: jest.fn(async () => [{ id: 1, incognito: false, type: 'normal', tabs: [] }]),
            update: jest.fn(async (id, props) => ({ id, ...props })),
            onCreated: { addListener: (fn) => listeners.windowsOnCreated.push(fn) },
            onRemoved: { addListener: (fn) => listeners.windowsOnRemoved.push(fn) },
        },
        bookmarks: {
            getTree: jest.fn((cb) => {
                if (cb) cb(mockTree);
                return Promise.resolve(mockTree);
            }),
            getSubTree: jest.fn((id, cb) => {
                const find = (nodes) => {
                    for (const n of nodes) {
                        if (String(n.id) === String(id)) return n;
                        if (n.children) {
                            const hit = find(n.children);
                            if (hit) return hit;
                        }
                    }
                    return null;
                };
                const found = find(mockTree);
                const res = found ? [found] : [];
                if (cb) cb(res);
                return Promise.resolve(res);
            }),
            get: jest.fn(async (id) => [{ id, title: 'BM', url: 'https://example.com' }]),
            onCreated: { addListener: (fn) => listeners.bookmarksOnCreated.push(fn) },
            onRemoved: { addListener: (fn) => listeners.bookmarksOnRemoved.push(fn) },
            onChanged: { addListener: (fn) => listeners.bookmarksOnChanged.push(fn) },
            onMoved: { addListener: (fn) => listeners.bookmarksOnMoved.push(fn) },
        },
        readingList: {
            query: jest.fn(async () => []),
            addEntry: jest.fn(async () => {}),
            removeEntry: jest.fn(async () => {}),
            updateEntry: jest.fn(async () => {}),
            onEntryAdded: { addListener: (fn) => listeners.readingListOnAdded.push(fn) },
            onEntryRemoved: { addListener: (fn) => listeners.readingListOnRemoved.push(fn) },
            onEntryUpdated: { addListener: (fn) => listeners.readingListOnUpdated.push(fn) },
        },
        commands: {
            getAll: jest.fn(async () => []),
        },
        alarms: {
            getAll: jest.fn(async () => []),
            clear: jest.fn(async () => true),
            create: jest.fn(),
            onAlarm: { addListener: () => {} },
        },
    };

    globalThis.chrome = chromeMock;

    return {
        chromeMock,
        localStore,
        syncStore,
        listeners,
        emitStorageChanged,
        getMockTree: () => mockTree,
        setMockTree: (t) => { mockTree = t; },
        setInterceptSortPrefRead: (fn) => { interceptSortPrefRead = fn; },
        setInterceptBookmarkCacheWrite: (fn) => { interceptBookmarkCacheWrite = fn; },
    };
}

function mountSidepanelDOM() {
    document.body.innerHTML = `
        <div id="workspace-row">
            <button id="workspace-switch-btn"><span class="workspace-switch-label"></span></button>
            <span id="drive-sync-badge" hidden></span>
        </div>
        <div id="pinned-window-bar" class="hidden">
            <span id="pinned-window-bar-label"></span>
            <button id="pinned-window-merge-btn"></button>
            <button id="pinned-window-more-btn"></button>
            <button id="pinned-window-unpin-btn"></button>
        </div>
        <div id="search-container">
            <div class="search-top-row">
                <input id="search-box" type="text" value="" />
                <button id="clear-search-btn" class="hidden"></button>
                <button id="settings-toggle"></button>
            </div>
            <div id="search-history-bar" class="hidden"></div>
            <div id="search-result-count" class="hidden"></div>
            <button id="pin-search-window-btn" class="hidden"></button>
        </div>
        <div id="no-search-results" class="hidden">
            <div class="no-results-icon"></div>
            <button id="clear-search-cta"></button>
            <button id="clear-search-cta-btn"></button>
        </div>
        <div id="content-container">
            <section id="tabs-section" class="panel-section" data-section-id="tabs">
                <div class="header-controls-right">
                    <div id="ai-download-progress" hidden><div class="ai-progress__fill"></div></div>
                    <button id="ai-group-btn"></button>
                    <button id="ai-cleanup-btn"></button>
                    <button id="page-reader-btn"></button>
                </div>
                <div id="ai-cleanup-section" class="hidden">
                    <button id="ai-cleanup-close"></button>
                    <div id="ai-cleanup-status"></div>
                    <div id="ai-cleanup-list"></div>
                    <div class="ai-cleanup-footer hidden">
                        <input type="checkbox" id="ai-cleanup-select-all" />
                        <button id="ai-cleanup-confirm"></button>
                    </div>
                </div>
                <div id="tab-list"></div>
            </section>
            <section id="other-windows-section" class="panel-section" data-section-id="otherWindows">
                <div id="other-windows-list"></div>
            </section>
            <div id="reading-list-section" class="panel-section" data-section-id="readingList">
                <button id="reading-list-toggle" aria-expanded="true"></button>
                <button id="clear-all-read-btn" class="hidden"></button>
                <select id="reading-list-sort">
                    <option value="date-newest">Newest</option>
                    <option value="date-oldest">Oldest</option>
                    <option value="title">Title</option>
                </select>
                <div id="reading-list"></div>
            </div>
            <section id="archive-section" class="panel-section" data-section-id="archive">
                <button id="archive-toggle" aria-expanded="true"></button>
                <span id="archive-count-badge" class="hidden">0</span>
                <button id="archive-clear-btn" class="hidden"></button>
                <div id="archive-list"></div>
            </section>
            <section id="bookmarks-section" class="panel-section" data-section-id="bookmarks">
                <button id="bookmark-tools-btn"></button>
                <div id="bookmark-list"></div>
            </section>
            <section id="newswire-section" class="panel-section" data-section-id="newswire">
                <button id="newswire-toggle" aria-expanded="true"></button>
                <span id="newswire-unread-badge" class="hidden"></span>
                <button id="newswire-pause-btn" class="hidden"></button>
                <button id="newswire-mark-read-btn" class="hidden"></button>
                <button id="newswire-clear-btn" class="hidden"></button>
                <div id="newswire-list"></div>
                <div id="newswire-empty" class="hidden"><button id="newswire-empty-cta"></button></div>
            </section>
        </div>
        <div id="toast-container" class="hidden">
            <span id="toast-message"></span>
            <button id="toast-undo-btn" class="hidden"></button>
            <button id="toast-close-btn"></button>
        </div>
    `;
}

let harness;

beforeEach(async () => {
    globalThis.Sortable = class MockSortable {
        destroy() {}
        option() {}
        static create() { return new MockSortable(); }
    };
    harness = createChromeHarness();
    mountSidepanelDOM();
    state.clearExpandedFolders();
    tabRenderer.resetTabListeners();
    otherWindowRenderer.resetOtherWindowCaches();
    resetBookmarkCache();
    resetBookmarkListeners();
    resetReadingListCache();
    resetReadingListListeners();
    resetArchiveCache();
    await state.initLinkedTabs();
    await tagManager.initTags();
    // searchManager keeps module state (hasActiveDomFilter, last query) across tests; clear it so a
    // test never inherits an active search from the previous one and passes for the wrong reason.
    document.getElementById('search-box').value = '';
    await searchManager.handleSearch();
});

describe('1. #4835079061 — shared reconcileChildrenFast in domUtils.js preserves surviving rows without detach', () => {
    test('deleting row 1 of 50 removes ONLY row 1 (removedNodes === 1, addedNodes === 0) and preserves focus', () => {
        const container = document.createElement('div');
        document.body.appendChild(container);

        const rows = Array.from({ length: 50 }, (_, idx) => {
            const el = document.createElement('div');
            el.className = 'row-item';
            el.tabIndex = 0;
            el.textContent = `Row ${idx + 1}`;
            return el;
        });

        reconcileChildrenFast(container, rows);
        expect(container.children).toHaveLength(50);

        rows[24].focus();
        let focusLost = false;
        rows[24].addEventListener('blur', () => { focusLost = true; });

        const removed = [];
        const added = [];
        const observer = new MutationObserver((records) => {
            for (const rec of records) {
                removed.push(...rec.removedNodes);
                added.push(...rec.addedNodes);
            }
        });
        observer.observe(container, { childList: true });

        try {
            reconcileChildrenFast(container, rows.slice(1));
            observer.takeRecords().forEach((rec) => {
                removed.push(...rec.removedNodes);
                added.push(...rec.addedNodes);
            });

            expect(removed).toEqual([rows[0]]);
            expect(added).toHaveLength(0);
            expect(container.children).toHaveLength(49);
            expect(container.firstElementChild).toBe(rows[1]);
            expect(document.activeElement).toBe(rows[24]);
            expect(focusLost).toBe(false);
        } finally {
            observer.disconnect();
        }
    });

    test('readingListRenderer and archiveRenderer delete row 1 of 50 in-place with 1 removal and 0 re-insertions', async () => {
        const rlContainer = document.getElementById('reading-list');
        const rlEntries = Array.from({ length: 50 }, (_, i) => ({
            url: `https://rl.example.com/${i}`,
            title: `Article ${String(i).padStart(2, '0')}`,
            hasBeenRead: false,
            creationTime: 50_000 - i * 100,
        }));

        await renderReadingList(rlEntries, rlContainer, () => {});
        expect(rlContainer.children).toHaveLength(50);
        const firstRlNode = rlContainer.firstElementChild;

        let rlRemoved = 0;
        let rlAdded = 0;
        const rlObserver = new MutationObserver((records) => {
            for (const r of records) {
                rlRemoved += r.removedNodes.length;
                rlAdded += r.addedNodes.length;
            }
        });
        rlObserver.observe(rlContainer, { childList: true });

        // Warm render removing item 0 of 50
        renderReadingList(rlEntries.slice(1), rlContainer, () => {});
        for (const r of rlObserver.takeRecords()) {
            rlRemoved += r.removedNodes.length;
            rlAdded += r.addedNodes.length;
        }
        rlObserver.disconnect();

        expect(rlRemoved).toBe(1);
        expect(rlAdded).toBe(0);
        expect(firstRlNode.isConnected).toBe(false);
        expect(rlContainer.children).toHaveLength(49);

        // Same verification for archiveRenderer with 50 archived items
        const archList = document.getElementById('archive-list');
        const now = Date.now();
        const archItems = Array.from({ length: 50 }, (_, i) => ({
            id: `arch-${i}`,
            url: `https://arch.example.com/${i}`,
            title: `Archived ${i}`,
            favIconUrl: '',
            archivedAt: now - (i + 1) * 60_000,
            source: 'auto',
        }));
        harness.localStore.archivedTabs = { schemaVersion: 1, items: archItems };
        harness.localStore.snoozedTabs = { schemaVersion: 1, items: [] };
        await refreshArchiveSection();
        expect(archList.children).toHaveLength(50);

        let archRemoved = 0;
        let archAdded = 0;
        const archObserver = new MutationObserver((records) => {
            for (const r of records) {
                archRemoved += r.removedNodes.length;
                archAdded += r.addedNodes.length;
            }
        });
        archObserver.observe(archList, { childList: true });

        harness.localStore.archivedTabs = { schemaVersion: 1, items: archItems.slice(1) };
        await refreshArchiveSection();
        for (const r of archObserver.takeRecords()) {
            archRemoved += r.removedNodes.length;
            archAdded += r.addedNodes.length;
        }
        archObserver.disconnect();

        expect(archRemoved).toBe(1);
        expect(archAdded).toBe(0);
        expect(archList.children).toHaveLength(49);
    });
});

describe('2. 🟡 D (#4835078962) — Tab group moved between two Other Windows resolves new window ID during search', () => {
    test('moving reused .tab-group-content from Other Window A (2) to Other Window B (3) hides Window A and reveals Window B', async () => {
        const currentWindowId = 1;
        // Initial layout: Group 77 ("Design Group") with Tab 701 ("Design System Roadmap") lives in Window 2
        const windowsBeforeMove = [
            { id: 1, type: 'normal', incognito: false, tabs: [] },
            {
                id: 2,
                type: 'normal',
                incognito: false,
                tabs: [
                    { id: 201, windowId: 2, groupId: -1, title: 'Inbox Mail', url: 'https://mail.example.com' },
                    { id: 701, windowId: 2, groupId: 77, title: 'Design System Roadmap', url: 'https://design.example.com/roadmap' },
                ],
            },
            {
                id: 3,
                type: 'normal',
                incognito: false,
                tabs: [
                    { id: 301, windowId: 3, groupId: -1, title: 'Team Calendar', url: 'https://calendar.example.com' },
                ],
            },
        ];
        const groupsBeforeMove = [
            { id: 77, windowId: 2, title: 'Frontend Specs', color: 'blue', collapsed: true },
        ];

        otherWindowRenderer.renderOtherWindowsSection(windowsBeforeMove, currentWindowId, groupsBeforeMove);

        const tab701El = document.querySelector('#other-windows-list .tab-item[data-tab-id="701"]');
        const groupContentBefore = tab701El.parentElement;
        expect(groupContentBefore.classList.contains('tab-group-content')).toBe(true);

        // First search populates WeakMap row metadata (including resolvedWindowId = 2)
        const searchBox = document.getElementById('search-box');
        searchBox.value = 'Roadmap';
        await searchManager.handleSearch();

        const win2Folder = document.querySelector('.window-folder[data-window-id="2"]');
        const win3Folder = document.querySelector('.window-folder[data-window-id="3"]');
        expect(win2Folder.classList.contains('hidden')).toBe(false);
        expect(win3Folder.classList.contains('hidden')).toBe(true);

        // Clear search before moving group
        searchBox.value = '';
        await searchManager.handleSearch();
        expect(win2Folder.classList.contains('hidden')).toBe(false);
        expect(win3Folder.classList.contains('hidden')).toBe(false);

        // Move Group 77 (preserving groupId 77, as Chromium tabGroups.move does) from Window 2 to Window 3
        const windowsAfterMove = [
            { id: 1, type: 'normal', incognito: false, tabs: [] },
            {
                id: 2,
                type: 'normal',
                incognito: false,
                tabs: [
                    { id: 201, windowId: 2, groupId: -1, title: 'Inbox Mail', url: 'https://mail.example.com' },
                ],
            },
            {
                id: 3,
                type: 'normal',
                incognito: false,
                tabs: [
                    { id: 301, windowId: 3, groupId: -1, title: 'Team Calendar', url: 'https://calendar.example.com' },
                    { id: 701, windowId: 3, groupId: 77, title: 'Design System Roadmap', url: 'https://design.example.com/roadmap' },
                ],
            },
        ];
        const groupsAfterMove = [
            { id: 77, windowId: 3, title: 'Frontend Specs', color: 'blue', collapsed: true },
        ];

        otherWindowRenderer.renderOtherWindowsSection(windowsAfterMove, currentWindowId, groupsAfterMove);

        // Confirm otherWindowRenderer reused the exact same .tab-group-content parent element!
        expect(tab701El.parentElement).toBe(groupContentBefore);

        let lastSearchDetail = null;
        const onSearchUpdated = (e) => { lastSearchDetail = e.detail; };
        document.addEventListener('searchResultUpdated', onSearchUpdated);

        try {
            searchBox.value = 'Roadmap';
            await searchManager.handleSearch();

            const win2Content = win2Folder.nextElementSibling;
            const win3Content = win3Folder.nextElementSibling;

            // Window 2 (no longer containing Group 77) MUST be hidden; Window 3 MUST be revealed & expanded!
            expect(win2Folder.classList.contains('hidden')).toBe(true);
            expect(win2Content.classList.contains('hidden')).toBe(true);

            expect(win3Folder.classList.contains('hidden')).toBe(false);
            expect(win3Content.classList.contains('hidden')).toBe(false);
            expect(win3Content.style.display).toBe('block');
            expect(win3Folder.getAttribute('aria-expanded')).toBe('true');
            expect(tab701El.classList.contains('hidden')).toBe(false);
            expect(lastSearchDetail?.tabCount).toBe(1);
        } finally {
            document.removeEventListener('searchResultUpdated', onSearchUpdated);
        }
    });
});

describe('3. 🟡 F (#4835078979) + #4835079044 — readingListSortOrder via settingsBridge & flash-free initial hydration', () => {
    test('first render awaits stored non-default sort order with zero date-newest flash, routes local updates via settingsBridge, and ignores legacy sync', async () => {
        harness.localStore.pref_readingListSortOrder = { v: 'title', t: 10 };
        initSettingsBridge();

        const container = document.getElementById('reading-list');
        const sortSelect = document.getElementById('reading-list-sort');
        const entries = [
            { url: 'https://c.example.com', title: 'Charlie', hasBeenRead: false, creationTime: 3000 },
            { url: 'https://b.example.com', title: 'Bravo', hasBeenRead: false, creationTime: 2000 },
            { url: 'https://a.example.com', title: 'Alpha', hasBeenRead: false, creationTime: 1000 },
        ];

        const observedOrders = [];
        const observer = new MutationObserver(() => {
            const titles = [...container.querySelectorAll('.reading-list-title')].map((el) => el.textContent);
            if (titles.length > 0) {
                observedOrders.push(titles);
            }
        });
        observer.observe(container, { childList: true });

        try {
            await renderReadingList(entries, container, () => {});
            for (const _r of observer.takeRecords()) {
                const titles = [...container.querySelectorAll('.reading-list-title')].map((el) => el.textContent);
                if (titles.length > 0) observedOrders.push(titles);
            }

            // Painted ONCE directly in 'title' order — zero initial ['Charlie', 'Bravo', 'Alpha'] flash!
            expect(observedOrders).toEqual([['Alpha', 'Bravo', 'Charlie']]);
            expect(sortSelect.value).toBe('title');

            // Legacy storage.sync and unprefixed storage.local writes MUST be ignored
            harness.emitStorageChanged({ readingListSortOrder: { newValue: 'date-newest' } }, 'sync');
            harness.emitStorageChanged({ readingListSortOrder: { newValue: 'date-newest' } }, 'local');
            await Promise.resolve();
            expect(sortSelect.value).toBe('title');
            expect([...container.querySelectorAll('.reading-list-title')].map((el) => el.textContent))
                .toEqual(['Alpha', 'Bravo', 'Charlie']);

            // Legitimate storage.local pref_readingListSortOrder update routes through settingsBridge -> readingListSortOrderChanged
            harness.localStore.pref_readingListSortOrder = { v: 'date-newest', t: 20 };
            harness.emitStorageChanged({
                pref_readingListSortOrder: {
                    oldValue: { v: 'title', t: 10 },
                    newValue: { v: 'date-newest', t: 20 },
                },
            }, 'local');
            await Promise.resolve();

            expect(sortSelect.value).toBe('date-newest');
            expect([...container.querySelectorAll('.reading-list-title')].map((el) => el.textContent))
                .toEqual(['Charlie', 'Bravo', 'Alpha']);

            // Subsequent warm renderReadingList executes synchronously without awaiting IPC
            const entriesWithDelta = [
                ...entries,
                { url: 'https://d.example.com', title: 'Delta', hasBeenRead: false, creationTime: 4000 },
            ];
            renderReadingList(entriesWithDelta, container, () => {});
            expect([...container.querySelectorAll('.reading-list-title')].map((el) => el.textContent))
                .toEqual(['Delta', 'Charlie', 'Bravo', 'Alpha']);
        } finally {
            observer.disconnect();
        }
    });

    test('coalesces overlapping renderReadingList calls while initial hydration is in flight so stale entries never overwrite newer entries', async () => {
        let resolvePrefRead;
        harness.setInterceptSortPrefRead((keys, cb, readKeys, localStore) => new Promise((resolve) => {
            resolvePrefRead = (extra = {}) => {
                const out = { ...readKeys(localStore, keys), ...extra };
                if (cb) cb(out);
                resolve(out);
            };
        }));

        const container = document.getElementById('reading-list');
        const staleEntries = [
            { url: 'https://stale.example.com', title: 'Stale Entry', hasBeenRead: false, creationTime: 1000 },
        ];
        const freshEntries = [
            { url: 'https://z.example.com', title: 'Zulu Fresh', hasBeenRead: false, creationTime: 2000 },
            { url: 'https://a.example.com', title: 'Alpha Fresh', hasBeenRead: false, creationTime: 1000 },
        ];

        const p1 = renderReadingList(staleEntries, container, () => {});
        await Promise.resolve();
        await Promise.resolve();
        expect(typeof resolvePrefRead).toBe('function');

        // Newer entries arrive before initial pref read finishes
        const p2 = renderReadingList(freshEntries, container, () => {});

        harness.setInterceptSortPrefRead(null);
        resolvePrefRead({ pref_readingListSortOrder: { v: 'title', t: 5 } });
        await Promise.all([p1, p2]);

        expect([...container.querySelectorAll('.reading-list-title')].map((el) => el.textContent))
            .toEqual(['Alpha Fresh', 'Zulu Fresh']);
    });
});

describe('4. #4835079018 — dynamic section refilter before 90ms input settles sets hasActiveDomFilter and cleans up on clear', () => {
    test('type query -> 120ms sectionContentRerendered refilter -> immediate clear leaves 0 hidden rows, 0 <mark>s, and 0 .search-reveal', async () => {
        jest.useFakeTimers();
        try {
            const rlContainer = document.getElementById('reading-list');
            await renderReadingList([
                { url: 'https://alpha.example.com', title: 'Alpha Guide', hasBeenRead: false, creationTime: 2000 },
                { url: 'https://beta.example.com', title: 'Beta Notes', hasBeenRead: false, creationTime: 1000 },
            ], rlContainer, () => {});

            const nwList = document.getElementById('newswire-list');
            nwList.classList.add('collapsed');
            nwList.innerHTML = `
                <div class="newswire-item" data-title="Alpha Breaking News" data-source="tree">
                    <span class="newswire-item__title">Alpha Breaking News</span>
                </div>
                <div class="newswire-item" data-title="Gamma Market Update" data-source="fj">
                    <span class="newswire-item__title">Gamma Market Update</span>
                </div>
            `;

            const archList = document.getElementById('archive-list');
            archList.classList.add('collapsed');
            archList.innerHTML = `
                <div class="archive-item" data-title="Archived Delta" data-url="https://delta.example.com">
                    <div class="archive-item-content"><span class="archive-item-title">Archived Delta</span></div>
                </div>
            `;

            searchManager.initialize();
            const searchBox = document.getElementById('search-box');

            // t = 0ms: user starts typing "Al" (90ms input timer -> t=90) and dynamic section rerenders (120ms refilter -> t=120)
            searchBox.value = 'Al';
            searchBox.dispatchEvent(new Event('input', { bubbles: true }));
            document.dispatchEvent(new CustomEvent('sectionContentRerendered', { detail: { section: 'newswire' } }));

            // t = 60ms: user continues typing "Alp" (resets 90ms input timer -> t=150!)
            jest.advanceTimersByTime(60);
            searchBox.value = 'Alp';
            searchBox.dispatchEvent(new Event('input', { bubbles: true }));

            // t = 125ms: 120ms dynamic refilter fires BEFORE t=150ms handleSearch!
            jest.advanceTimersByTime(65);

            // Confirm refilterDynamicSections mutated the DOM (hid non-matches, added <mark>, added .search-reveal)
            expect(document.querySelectorAll('.hidden').length).toBeGreaterThan(0);
            expect(document.querySelectorAll('mark').length).toBeGreaterThan(0);
            expect(nwList.classList.contains('search-reveal')).toBe(true);

            // t = 125ms: user immediately clears search before t=150ms handleSearch fires
            searchBox.value = '';
            await searchManager.handleSearch();

            expect(rlContainer.querySelectorAll('.reading-list-item.hidden')).toHaveLength(0);
            expect(nwList.querySelectorAll('.newswire-item.hidden')).toHaveLength(0);
            expect(archList.querySelectorAll('.archive-item.hidden')).toHaveLength(0);
            expect(document.querySelectorAll('mark')).toHaveLength(0);
            expect(document.querySelectorAll('.search-reveal')).toHaveLength(0);
        } finally {
            jest.useRealTimers();
        }
    });
});

describe('5. #4835079032, #4835079034, #4835079040 — uncapped highlights, adjacent <mark> merge, non-http(s) domain match, and folder title parity', () => {
    test('highlights all >4 matches in titles across tabs and bookmarks and merges adjacent matches ("o" in "oo" -> <mark>oo</mark>)', async () => {
        // Direct unit check on findHighlightIntervals + renderPooledHighlight
        expect(findHighlightIntervals('google.com', 'o')).toEqual([
            { start: 1, end: 3 },
            { start: 8, end: 9 },
        ]);
        // Partially overlapping keywords take the per-keyword regex path; touching matches still merge.
        expect(findHighlightIntervals('abba', 'ab ba')).toEqual([{ start: 0, end: 4 }]);
        const sampleEl = document.createElement('span');
        const pool = createHighlightPool();
        renderPooledHighlight(sampleEl, 'Foo Book', findHighlightIntervals('Foo Book', 'o'), pool, 'title-match');
        expect(sampleEl.innerHTML).toBe('F<mark class="title-match">oo</mark> B<mark class="title-match">oo</mark>k');

        const sixGitTitle = 'git one git two git three git four git five git six';
        tabRenderer.renderTabsAndGroups([
            { id: 10, windowId: 1, groupId: -1, title: sixGitTitle, url: 'https://example.com/1', active: true },
            { id: 11, windowId: 1, groupId: -1, title: 'Foo Book', url: 'https://example.com/2', active: false },
        ], [], { onAddToGroupClick: () => {} });

        const tree = [
            {
                id: '0',
                title: '',
                children: [
                    {
                        id: '1',
                        title: 'Bookmarks Bar',
                        parentId: '0',
                        children: [
                            { id: 'b-git', title: sixGitTitle, url: 'https://git-guide.example.com', parentId: '1' },
                            { id: 'b-oo', title: 'Xyz', url: 'https://google.com/page', parentId: '1' },
                            { id: 'b-chrome', title: 'Browser Preferences', url: 'chrome://settings/passwords', parentId: '1' },
                            {
                                id: 'f-eng',
                                title: 'Engineering',
                                parentId: '1',
                                children: [
                                    { id: 'b-sub1', title: 'Sub 1', url: 'https://sub1.example.com', parentId: 'f-eng' },
                                    { id: 'b-sub2', title: 'Sub 2', url: 'https://sub2.example.com', parentId: 'f-eng' },
                                ],
                            },
                        ],
                    },
                ],
            },
        ];
        harness.setMockTree(tree);
        await state.buildBookmarkCache();
        state.addExpandedFolder('1');

        const bmContainer = document.getElementById('bookmark-list');
        renderBookmarks(tree[0].children, bmContainer, '1', () => {});

        // #4835079040: folder title equals exact node.title (no " (2)" suffix), keeping dataset.childCount
        const engFolder = bmContainer.querySelector('.bookmark-folder[title="Engineering"]');
        expect(engFolder).not.toBeNull();
        expect(engFolder.title).toBe('Engineering');
        expect(engFolder.dataset.childCount).toBe('2');

        // #4835079032 (part 1): >4 matches in a title all receive <mark> in BOTH tabs and bookmarks
        const searchBox = document.getElementById('search-box');
        searchBox.value = 'git';
        await searchManager.handleSearch();

        const tab10Marks = document.querySelectorAll('.tab-item[data-tab-id="10"] .tab-title mark.title-match');
        const bmGitMarks = bmContainer.querySelectorAll('.bookmark-item[data-bookmark-id="b-git"] .bookmark-title mark.title-match');
        expect(tab10Marks).toHaveLength(6);
        expect(bmGitMarks).toHaveLength(6);

        // #4835079032 (part 2): searching 'o' merges adjacent 'o's into single <mark>oo</mark>
        searchBox.value = 'o';
        await searchManager.handleSearch();

        const tab11Title = document.querySelector('.tab-item[data-tab-id="11"] .tab-title');
        expect(tab11Title.innerHTML).toBe('F<mark class="title-match">oo</mark> B<mark class="title-match">oo</mark>k');

        const bmOoDomain = bmContainer.querySelector('.bookmark-item[data-bookmark-id="b-oo"] .matched-domain');
        expect(bmOoDomain).not.toBeNull();
        expect(bmOoDomain.innerHTML).toBe('g<mark class="url-match">oo</mark>gle.c<mark class="url-match">o</mark>m...');

        // #4835079034: non-http(s) bookmark 'chrome://settings/passwords' displays 'settings' domain match
        searchBox.value = 'settings';
        await searchManager.handleSearch();

        const chromeBm = bmContainer.querySelector('.bookmark-item[data-bookmark-id="b-chrome"]');
        expect(chromeBm).not.toBeNull();
        expect(chromeBm.getAttribute('data-matched-domain')).toBe('settings');
        expect(chromeBm.querySelector('.matched-domain')?.innerHTML)
            .toBe('<mark class="url-match">settings</mark>...');
        // Non-http(s) favicon stays on local fallback (does not hit external Google S2 endpoint)
        expect(chromeBm.querySelector('.bookmark-icon')?.getAttribute('src')).toBe('icons/fallback-favicon.svg');
    });
});

describe('6. #4835079001 & #4835079007 — sidepanel.js active-tab flashback guard & resilient non-blocking bookmark refresh', () => {
    const flushMicrotasks = async (ticks = 60) => {
        for (let i = 0; i < ticks; i++) {
            await Promise.resolve();
        }
    };

    function bootIsolatedSidepanel() {
        let capturedInit = null;
        const origAdd = document.addEventListener.bind(document);
        document.addEventListener = (type, listener, options) => {
            if (type === 'DOMContentLoaded') {
                capturedInit = listener;
                return;
            }
            origAdd(type, listener, options);
        };
        try {
            jest.isolateModules(() => {
                require('../../sidepanel.js');
            });
        } finally {
            document.addEventListener = origAdd;
        }
        expect(typeof capturedInit).toBe('function');
        capturedInit(new Event('DOMContentLoaded'));
    }

    test('#4835079001: in-flight pre-activation performTabListUpdate snapshot never flashes .active back to the old tab', async () => {
        jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
        try {
            jest.resetModules();
            const fresh = createChromeHarness();
            mountSidepanelDOM();

            const liveTabs = [
                { id: 101, windowId: 1, groupId: -1, title: 'Tab 101', url: 'https://101.test', active: true },
                { id: 102, windowId: 1, groupId: -1, title: 'Tab 102', url: 'https://102.test', active: false },
            ];
            let deferNextTabsQuery = false;
            let resolveDeferredTabsQuery = null;

            fresh.chromeMock.tabs.query.mockImplementation(() => {
                const snapshot = liveTabs.map((t) => ({ ...t }));
                if (deferNextTabsQuery) {
                    deferNextTabsQuery = false;
                    return new Promise((resolve) => {
                        resolveDeferredTabsQuery = () => resolve(snapshot);
                    });
                }
                return Promise.resolve(snapshot);
            });

            bootIsolatedSidepanel();
            await flushMicrotasks(80);

            const tab101El = document.querySelector('#tab-list .tab-item[data-tab-id="101"]');
            const tab102El = document.querySelector('#tab-list .tab-item[data-tab-id="102"]');
            expect(tab101El.classList.contains('active')).toBe(true);
            expect(tab102El.classList.contains('active')).toBe(false);

            // Start an in-flight tab update BEFORE activation (captures snapshot where 101 is still active)
            deferNextTabsQuery = true;
            fresh.listeners.tabsOnUpdated[0](101, { title: 'Tab 101 Loading' }, { ...liveTabs[0], title: 'Tab 101 Loading' });
            jest.advanceTimersByTime(20);
            await flushMicrotasks(10);
            expect(typeof resolveDeferredTabsQuery).toBe('function');

            // Observe every active tab transition from the moment user activates tab 102
            const observedActiveIds = [];
            const recordActive = () => {
                const activeEl = document.querySelector('#tab-list .tab-item.active');
                const id = activeEl ? Number(activeEl.dataset.tabId) : null;
                if (observedActiveIds[observedActiveIds.length - 1] !== id) {
                    observedActiveIds.push(id);
                }
            };
            const observer = new MutationObserver(recordActive);
            observer.observe(document.getElementById('tab-list'), {
                attributes: true,
                subtree: true,
                attributeFilter: ['class'],
            });

            // User switches to tab 102 while the pre-activation tabs.query is still in flight!
            liveTabs[0].active = false;
            liveTabs[1].active = true;
            fresh.listeners.tabsOnActivated[0]({ tabId: 102, windowId: 1 });
            recordActive();
            expect(observedActiveIds).toEqual([102]);

            // Resolve the stale pre-activation snapshot (where 101 had active: true!)
            resolveDeferredTabsQuery();
            await flushMicrotasks(30);
            recordActive();

            // Let trailing coalesced post-activation batch finish as well
            jest.runAllTimers();
            await flushMicrotasks(40);
            recordActive();
            observer.disconnect();

            // Must stay [102] throughout — NEVER flash [102, 101, 102]!
            expect(observedActiveIds).toEqual([102]);
            expect(tab102El.classList.contains('active')).toBe(true);
            expect(tab101El.classList.contains('active')).toBe(false);
        } finally {
            jest.useRealTimers();
        }
    });

    test('#4835079007: syncAndRefreshBookmarks recovers when first getTree fails, repaints without waiting for slow setStorage, and skips cache rebuild on refreshBookmarksRequired', async () => {
        jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
        const consoleErrSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            jest.resetModules();
            const fresh = createChromeHarness();
            mountSidepanelDOM();

            fresh.setMockTree([
                {
                    id: '0',
                    title: '',
                    children: [
                        {
                            id: '1',
                            title: 'Bookmarks Bar',
                            parentId: '0',
                            children: [
                                { id: '10', title: 'Initial Bookmark', url: 'https://init.test', parentId: '1' },
                            ],
                        },
                    ],
                },
            ]);

            bootIsolatedSidepanel();
            await flushMicrotasks(80);

            // Expand Bookmarks Bar so children are visible in DOM
            const rootFolder = document.querySelector('#bookmark-list .bookmark-folder[data-bookmark-id="1"]');
            expect(rootFolder).not.toBeNull();
            rootFolder.click();
            await flushMicrotasks(20);
            expect(document.querySelector('.bookmark-item[data-bookmark-id="10"]')).not.toBeNull();

            // 1. First getTree fails asynchronously with runtime.lastError while a 2nd bookmark event is queued
            const treeWithRecovered = [
                {
                    id: '0',
                    title: '',
                    children: [
                        {
                            id: '1',
                            title: 'Bookmarks Bar',
                            parentId: '0',
                            children: [
                                { id: '10', title: 'Initial Bookmark', url: 'https://init.test', parentId: '1' },
                                { id: '11', title: 'Recovered Bookmark', url: 'https://recovered.test', parentId: '1' },
                            ],
                        },
                    ],
                },
            ];
            fresh.setMockTree(treeWithRecovered);

            let failFirstGetTreeResolver = null;
            let shouldFailNext = true;
            fresh.chromeMock.bookmarks.getTree.mockImplementation((cb) => {
                if (shouldFailNext) {
                    shouldFailNext = false;
                    return new Promise((_, reject) => {
                        failFirstGetTreeResolver = () => {
                            fresh.chromeMock.runtime.lastError = { message: 'Transient getTree failure' };
                            if (cb) cb(undefined);
                            fresh.chromeMock.runtime.lastError = undefined;
                            reject(new Error('Transient getTree failure'));
                        };
                    });
                }
                const current = fresh.getMockTree();
                if (cb) cb(current);
                return Promise.resolve(current);
            });

            // Trigger 1st bookmark event -> starts pass 1 (blocked in failing getTree)
            fresh.listeners.bookmarksOnCreated[0]('11', { id: '11', title: 'Recovered Bookmark' });
            jest.advanceTimersByTime(260);
            await flushMicrotasks(10);
            expect(typeof failFirstGetTreeResolver).toBe('function');

            // While pass 1 is in-flight, a 2nd bookmark event arrives and queues pass 2
            fresh.listeners.bookmarksOnChanged[0]('11', { title: 'Recovered Bookmark' });
            jest.advanceTimersByTime(260);
            await flushMicrotasks(10);

            // Fail pass 1 -> loop must catch, continue to queued pass 2, and render 'Recovered Bookmark'!
            failFirstGetTreeResolver();
            await flushMicrotasks(60);

            expect(document.querySelector('.bookmark-item[data-bookmark-id="11"]')).not.toBeNull();

            // 2. Non-blocking persistence: hold storage.local.set for arc_sidebar_bookmark_cache open indefinitely
            let resolveSlowCachePersist = null;
            fresh.setInterceptBookmarkCacheWrite((items, cb, localStore, emitStorageChanged) => new Promise((resolve) => {
                resolveSlowCachePersist = () => {
                    Object.assign(localStore, items);
                    if (cb) cb();
                    emitStorageChanged({ arc_sidebar_bookmark_cache: { newValue: items.arc_sidebar_bookmark_cache } }, 'local');
                    resolve();
                };
            }));

            fresh.setMockTree([
                {
                    id: '0',
                    title: '',
                    children: [
                        {
                            id: '1',
                            title: 'Bookmarks Bar',
                            parentId: '0',
                            children: [
                                { id: '10', title: 'Initial Bookmark', url: 'https://init.test', parentId: '1' },
                                { id: '11', title: 'Recovered Bookmark', url: 'https://recovered.test', parentId: '1' },
                                { id: '12', title: 'Instant Repaint Bookmark', url: 'https://instant.test', parentId: '1' },
                            ],
                        },
                    ],
                },
            ]);

            // Activate search for 'Instant' so search also depends on updated in-memory bookmarkCache!
            const searchBox = document.getElementById('search-box');
            searchBox.value = 'Instant';
            searchBox.dispatchEvent(new Event('input', { bubbles: true }));
            jest.advanceTimersByTime(100);
            await flushMicrotasks(20);

            // Fire bookmark created event while storage write is stalled
            fresh.listeners.bookmarksOnCreated[0]('12', { id: '12', title: 'Instant Repaint Bookmark' });
            jest.advanceTimersByTime(260);
            await flushMicrotasks(40);

            // Visible DOM repaint AND filtered search result MUST already include '12' BEFORE storage.local.set resolves!
            expect(typeof resolveSlowCachePersist).toBe('function');
            expect(document.querySelector('.bookmark-item[data-bookmark-id="12"]')).not.toBeNull();

            fresh.setInterceptBookmarkCacheWrite(null);
            resolveSlowCachePersist();
            await flushMicrotasks(20);

            // 3. Dispatching refreshBookmarksRequired during an active search refreshes DOM without rewriting bookmarkCache to storage
            fresh.chromeMock.storage.local.set.mockClear();
            document.dispatchEvent(new CustomEvent('refreshBookmarksRequired'));
            await flushMicrotasks(30);

            const cacheWrites = fresh.chromeMock.storage.local.set.mock.calls.filter(
                ([payload]) => payload && 'arc_sidebar_bookmark_cache' in payload
            );
            expect(cacheWrites).toHaveLength(0);

            // 4. Standalone refreshBookmarks() loop also recovers when first getTree fails while a 2nd refresh is queued
            searchBox.value = '';
            searchBox.dispatchEvent(new Event('input', { bubbles: true }));
            jest.advanceTimersByTime(100);
            await flushMicrotasks(20);

            fresh.setMockTree([
                {
                    id: '0',
                    title: '',
                    children: [
                        {
                            id: '1',
                            title: 'Bookmarks Bar',
                            parentId: '0',
                            children: [
                                { id: '10', title: 'Initial Bookmark', url: 'https://init.test', parentId: '1' },
                                { id: '11', title: 'Recovered Bookmark', url: 'https://recovered.test', parentId: '1' },
                                { id: '12', title: 'Instant Repaint Bookmark', url: 'https://instant.test', parentId: '1' },
                                { id: '13', title: 'Direct Refresh Recovered', url: 'https://direct.test', parentId: '1' },
                            ],
                        },
                    ],
                },
            ]);
            let failDirectRefresh = null;
            let shouldFailDirectOnce = true;
            fresh.chromeMock.bookmarks.getTree.mockImplementation((cb) => {
                if (shouldFailDirectOnce) {
                    shouldFailDirectOnce = false;
                    return new Promise((_, reject) => {
                        failDirectRefresh = () => reject(new Error('Transient direct refresh failure'));
                    });
                }
                const current = fresh.getMockTree();
                if (cb) cb(current);
                return Promise.resolve(current);
            });

            document.dispatchEvent(new CustomEvent('refreshBookmarksRequired'));
            await flushMicrotasks(10);
            expect(typeof failDirectRefresh).toBe('function');

            // Queue a 2nd refreshBookmarks() while pass 1 is in-flight
            document.dispatchEvent(new CustomEvent('refreshBookmarksRequired'));
            failDirectRefresh();
            await flushMicrotasks(50);

            expect(document.querySelector('.bookmark-item[data-bookmark-id="13"]')).not.toBeNull();
        } finally {
            consoleErrSpy.mockRestore();
            jest.useRealTimers();
        }
    });

    test('#4835079007 follow-up: one transient getTree failure in the cache sync still repaints the new bookmark', async () => {
        jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
        const consoleErrSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            jest.resetModules();
            const fresh = createChromeHarness();
            mountSidepanelDOM();
            const makeTree = (children) => [{ id: '0', title: '', children: [{ id: '1', title: 'Bookmarks Bar', parentId: '0', children }] }];
            const initial = { id: '10', title: 'Initial Bookmark', url: 'https://init.test', parentId: '1' };
            fresh.setMockTree(makeTree([initial]));

            bootIsolatedSidepanel();
            await flushMicrotasks(80);
            document.querySelector('#bookmark-list .bookmark-folder[data-bookmark-id="1"]').click();
            await flushMicrotasks(20);
            expect(document.querySelector('.bookmark-item[data-bookmark-id="10"]')).not.toBeNull();

            // Only the cache rebuild's getTree fails and no second event is queued. The repaint fetches
            // its own tree, so the new bookmark must still appear (BASE ran the two independently).
            fresh.setMockTree(makeTree([initial, { id: '11', title: 'Brand New Bookmark', url: 'https://new.test', parentId: '1' }]));
            let failNext = true;
            fresh.chromeMock.bookmarks.getTree.mockImplementation((cb) => {
                if (failNext) {
                    failNext = false;
                    fresh.chromeMock.runtime.lastError = { message: 'Transient getTree failure' };
                    if (cb) cb(undefined);
                    fresh.chromeMock.runtime.lastError = undefined;
                    return undefined;
                }
                const current = fresh.getMockTree();
                if (cb) cb(current);
                return Promise.resolve(current);
            });

            fresh.listeners.bookmarksOnCreated[0]('11', { id: '11', title: 'Brand New Bookmark' });
            jest.advanceTimersByTime(260);
            await flushMicrotasks(60);

            expect(failNext).toBe(false);
            expect(document.querySelector('.bookmark-item[data-bookmark-id="11"]')).not.toBeNull();
        } finally {
            consoleErrSpy.mockRestore();
            jest.useRealTimers();
        }
    });

    test('#4835079001 follow-up: a stale batch started by an other-window event never flashes .active back either', async () => {
        jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
        try {
            jest.resetModules();
            const fresh = createChromeHarness();
            mountSidepanelDOM();

            const liveTabs = [
                { id: 101, windowId: 1, groupId: -1, title: 'Tab 101', url: 'https://101.test', active: true },
                { id: 102, windowId: 1, groupId: -1, title: 'Tab 102', url: 'https://102.test', active: false },
            ];
            const remoteTab = { id: 201, windowId: 2, groupId: -1, title: 'Remote', url: 'https://remote.test', active: true };
            let deferNextTabsQuery = false;
            let resolveDeferredTabsQuery = null;
            fresh.chromeMock.tabs.query.mockImplementation(() => {
                const snapshot = liveTabs.map((t) => ({ ...t }));
                if (deferNextTabsQuery) {
                    deferNextTabsQuery = false;
                    return new Promise((resolve) => {
                        resolveDeferredTabsQuery = () => resolve(snapshot);
                    });
                }
                return Promise.resolve(snapshot);
            });
            fresh.chromeMock.windows.getAll.mockImplementation(async () => ([
                { id: 1, incognito: false, type: 'normal', tabs: liveTabs.map((t) => ({ ...t })) },
                { id: 2, incognito: false, type: 'normal', tabs: [{ ...remoteTab }] },
            ]));

            bootIsolatedSidepanel();
            await flushMicrotasks(80);
            expect(document.querySelector('#tab-list .tab-item[data-tab-id="101"]').classList.contains('active')).toBe(true);

            // An other-window tab update starts an includeOtherWindows batch whose snapshot still has 101 active.
            deferNextTabsQuery = true;
            fresh.listeners.tabsOnUpdated[0](201, { title: 'Remote x' }, { ...remoteTab, title: 'Remote x' });
            jest.advanceTimersByTime(130);
            await flushMicrotasks(10);
            jest.advanceTimersByTime(30);
            await flushMicrotasks(20);
            expect(typeof resolveDeferredTabsQuery).toBe('function');

            liveTabs[0].active = false;
            liveTabs[1].active = true;
            fresh.listeners.tabsOnActivated[0]({ tabId: 102, windowId: 1 });

            const observedActiveIds = [];
            const recordActive = () => {
                const activeEl = document.querySelector('#tab-list .tab-item.active');
                const id = activeEl ? Number(activeEl.dataset.tabId) : null;
                if (observedActiveIds[observedActiveIds.length - 1] !== id) {
                    observedActiveIds.push(id);
                }
            };
            const observer = new MutationObserver(recordActive);
            observer.observe(document.getElementById('tab-list'), { attributes: true, subtree: true, attributeFilter: ['class'] });
            recordActive();

            resolveDeferredTabsQuery();
            await flushMicrotasks(30);
            recordActive();
            jest.runAllTimers();
            await flushMicrotasks(40);
            recordActive();
            observer.disconnect();

            expect(observedActiveIds).toEqual([102]);
        } finally {
            jest.useRealTimers();
        }
    });
});

/**
 * @jest-environment jsdom
 *
 * Unit & performance regression tests for:
 * - modules/stateManager.js (O(1) dual indexes, URL lookup index, pre-computed lowercase fields, storage write deduplication)
 * - modules/ui/bookmarkRenderer.js (keyed node pool, in-place DOM reconciliation, lazy folder children, stale-ID pruning, focus continuity)
 * - modules/ui/readingListRenderer.js (keyed incremental rendering, node reuse, stale pruning, sectionContentRerendered dispatch)
 * - modules/ui/archiveRenderer.js (keyed incremental rendering, node reuse, stale pruning, sectionContentRerendered dispatch)
 */

import * as state from '../../modules/stateManager.js';
import * as tagManager from '../../modules/bookmark/tagManager.js';
import {
    renderBookmarks,
    resetBookmarkCache,
    resetBookmarkListeners,
    getBookmarkNodeCacheSize,
} from '../../modules/ui/bookmarkRenderer.js';
import {
    renderReadingList,
    resetReadingListCache,
    resetReadingListListeners,
    getReadingListNodeCacheSize,
} from '../../modules/ui/readingListRenderer.js';
import {
    refreshArchiveSection,
    resetArchiveCache,
    getArchiveNodeCacheSize,
} from '../../modules/ui/archiveRenderer.js';
import { initSettingsBridge } from '../../modules/ui/settingsBridge.js';

let localStore;
let localSetCalls;
let mockTree;
let storageChangeListeners;
let delayedSortPrefResolver;

function emitStorageChanged(changes, areaName = 'local') {
    for (const fn of storageChangeListeners) {
        fn(changes, areaName);
    }
}

function installChromeMock() {
    localStore = {};
    localSetCalls = [];
    storageChangeListeners = new Set();
    delayedSortPrefResolver = null;
    mockTree = [
        {
            id: '0',
            title: '',
            children: [
                {
                    id: '1',
                    title: 'Bookmarks Bar',
                    parentId: '0',
                    children: [],
                },
                {
                    id: '2',
                    title: 'Other Bookmarks',
                    parentId: '0',
                    children: [],
                },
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

    globalThis.chrome = {
        runtime: {
            lastError: undefined,
            sendMessage: async () => ({ ok: true }),
            onMessage: { addListener: () => {} },
            getURL: (p) => `chrome-extension://test/${p}`,
        },
        i18n: {
            getMessage: (key, subs) => {
                if (key === 'linkedTabsIcon') return 'Linked Tabs';
                if (key === 'linkedTabsTooltip') return `${subs} open`;
                if (key === 'timeHoursAgo') return `${Array.isArray(subs) ? subs[0] : subs}h ago`;
                return '';
            },
            getUILanguage: () => 'en',
        },
        storage: {
            local: {
                get: (keys, cb) => {
                    const keyList = Array.isArray(keys) ? keys : (typeof keys === 'string' ? [keys] : Object.keys(keys || {}));
                    if (delayedSortPrefResolver && keyList.includes('pref_readingListSortOrder')) {
                        return new Promise((resolve) => {
                            delayedSortPrefResolver = (overrideItems = {}) => {
                                const out = { ...readKeys(localStore, keys), ...overrideItems };
                                if (cb) cb(out);
                                resolve(out);
                            };
                        });
                    }
                    const out = readKeys(localStore, keys);
                    if (cb) cb(out);
                    return Promise.resolve(out);
                },
                set: (items, cb) => {
                    localSetCalls.push(JSON.parse(JSON.stringify(items)));
                    const changes = {};
                    for (const [k, nextVal] of Object.entries(items)) {
                        changes[k] = { oldValue: localStore[k], newValue: nextVal };
                    }
                    Object.assign(localStore, items);
                    if (cb) cb();
                    emitStorageChanged(changes, 'local');
                    return Promise.resolve();
                },
                remove: (keys, cb) => {
                    const list = Array.isArray(keys) ? keys : [keys];
                    for (const k of list) delete localStore[k];
                    if (cb) cb();
                    return Promise.resolve();
                },
            },
            sync: {
                get: (_keys, cb) => {
                    if (cb) cb({});
                    return Promise.resolve({});
                },
                set: (_items, cb) => {
                    if (cb) cb();
                    return Promise.resolve();
                },
            },
            onChanged: {
                addListener: (fn) => storageChangeListeners.add(fn),
                removeListener: (fn) => storageChangeListeners.delete(fn),
            },
        },
        bookmarks: {
            getTree: (cb) => {
                if (cb) cb(mockTree);
                return Promise.resolve(mockTree);
            },
            getSubTree: (id, cb) => {
                const findNode = (nodes) => {
                    for (const n of nodes) {
                        if (String(n.id) === String(id)) return n;
                        if (n.children) {
                            const hit = findNode(n.children);
                            if (hit) return hit;
                        }
                    }
                    return null;
                };
                const found = findNode(mockTree);
                const res = found ? [found] : [];
                if (cb) cb(res);
                return Promise.resolve(res);
            },
        },
        windows: {
            getAll: async () => [],
        },
    };
}

beforeEach(async () => {
    installChromeMock();
    document.body.innerHTML = '';
    state.clearExpandedFolders();
    resetBookmarkCache();
    resetBookmarkListeners();
    resetReadingListCache();
    resetReadingListListeners();
    resetArchiveCache();
    await state.initLinkedTabs();
    await tagManager.initTags();
    localSetCalls = [];
});

describe('stateManager O(1) dual indexes & storage write deduplication', () => {
    test('maintains synchronized forward/reverse tab-bookmark indexes and avoids no-op storage writes', async () => {
        // Initial state: no links -> removals short-circuit in O(1) with zero storage writes
        expect(await state.removeLinkedTabByTabId(999)).toBe(false);
        expect(await state.removeLinksByBookmarkId('bm-missing')).toBe(false);
        expect(localSetCalls).toHaveLength(0);

        // Add links: one bookmark linked to two tabs, and one tab linked to two bookmarks
        expect(await state.addLinkedTab('bm-1', 101)).toBe(true);
        expect(await state.addLinkedTab('bm-1', 102)).toBe(true);
        expect(await state.addLinkedTab('bm-2', 101)).toBe(true);
        expect(localSetCalls).toHaveLength(3);

        // Duplicate link short-circuits without writing to storage
        expect(await state.addLinkedTab('bm-1', 101)).toBe(false);
        expect(localSetCalls).toHaveLength(3);

        // Verify O(1) forward & reverse lookups
        expect(state.getLinkedTabsByBookmarkId('bm-1')).toEqual([101, 102]);
        expect(state.getTabIdForBookmark('bm-1')).toBe(101);
        expect(state.getTabIdForBookmark('bm-none')).toBeNull();
        expect(state.getBookmarkIdsForTab(101)).toEqual(['bm-1', 'bm-2']);
        expect(state.getBookmarkIdByTabId(102)).toBe('bm-1');
        expect(state.getBookmarkIdByTabId(101)).toBe('bm-2');

        // Persisted schema remains exact { [bookmarkId]: number[] }
        expect(localStore.linkedTabs).toEqual({
            'bm-1': [101, 102],
            'bm-2': [101],
        });

        // Remove tab 101: removes from both bm-1 and bm-2 in one storage write, deletes empty bm-2
        localSetCalls = [];
        expect(await state.removeLinkedTabByTabId(101)).toBe(true);
        expect(localSetCalls).toHaveLength(1);
        expect(state.getBookmarkIdsForTab(101)).toEqual([]);
        expect(state.getBookmarkIdByTabId(101)).toBeNull();
        expect(state.getLinkedTabsByBookmarkId('bm-2')).toEqual([]);
        expect(state.getLinkedTabsByBookmarkId('bm-1')).toEqual([102]);
        expect('bm-2' in state.getAllLinkedTabs()).toBe(false);

        // Repeating removal of tab 101 is now a no-op with zero storage writes
        expect(await state.removeLinkedTabByTabId(101)).toBe(false);
        expect(localSetCalls).toHaveLength(1);

        // Remove remaining links by bookmark ID
        expect(await state.removeLinksByBookmarkId('bm-1')).toBe(true);
        expect(localSetCalls).toHaveLength(2);
        expect(state.getBookmarkIdByTabId(102)).toBeNull();
        expect(await state.removeLinksByBookmarkId('bm-1')).toBe(false);
        expect(localSetCalls).toHaveLength(2);
    });

    test('pre-computes non-enumerable _lowerTitle/_lowerUrl/_domain and O(1) URL index without altering persisted schema', async () => {
        mockTree = [
            {
                id: '0',
                title: '',
                children: [
                    {
                        id: '1',
                        title: 'Bookmarks Bar',
                        parentId: '0',
                        children: [
                            {
                                id: '10',
                                title: 'GitHub Repo',
                                url: 'https://GitHub.com/Tai-ch0802/arc-sidebar/#readme',
                                parentId: '1',
                            },
                            {
                                id: '11',
                                title: 'Duplicate GitHub Link',
                                url: 'https://github.com/Tai-ch0802/arc-sidebar',
                                parentId: '1',
                            },
                            {
                                id: '20',
                                title: 'Dev Docs',
                                parentId: '1',
                                children: [
                                    {
                                        id: '21',
                                        title: 'MDN Web Docs',
                                        url: 'https://developer.mozilla.org:443/en-US/docs/Web',
                                        parentId: '20',
                                    },
                                ],
                            },
                        ],
                    },
                ],
            },
        ];

        await state.buildBookmarkCache();

        // 1. Verify persisted chrome.storage schema is 100% clean (no extra keys serialized)
        const persisted = localStore.arc_sidebar_bookmark_cache;
        expect(Array.isArray(persisted)).toBe(true);
        const persistedBm10 = persisted.find(e => e.id === '10');
        expect(Object.keys(persistedBm10).sort()).toEqual(['id', 'parentId', 'path', 'title', 'type', 'url']);

        // 2. Verify in-memory cache entries carry non-enumerable pre-computed fields
        const cache = state.getBookmarkCache();
        const bm10 = state.getBookmarkFromCacheById('10');
        expect(bm10).not.toBeNull();
        expect(bm10._lowerTitle).toBe('github repo');
        expect(bm10._lowerUrl).toBe('https://github.com/tai-ch0802/arc-sidebar/#readme');
        expect(bm10._domain).toBe('github.com');
        expect(Object.keys(bm10).sort()).toEqual(['id', 'parentId', 'path', 'title', 'type', 'url']);

        const bm21 = state.getBookmarkFromCacheById('21');
        expect(bm21._domain).toBe('developer.mozilla.org');
        expect(bm21.path).toEqual(['Bookmarks Bar', 'Dev Docs']);
        expect(cache.length).toBe(5); // 2 folders + 3 bookmarks

        // 3. Verify O(1) URL lookup normalizes host case, trailing slash, and URL hash
        expect(state.hasBookmarkForUrl('https://GITHUB.com/Tai-ch0802/arc-sidebar/#other')).toBe(true);
        expect(state.getBookmarkIdsByUrl('https://github.com/Tai-ch0802/arc-sidebar/')).toEqual(['10', '11']);
        expect(state.hasBookmarkForUrl('https://nonexistent.example.org')).toBe(false);

        // Linked-tab lookup by URL runs in O(1) across matching bookmarks
        await state.addLinkedTab('11', 555);
        expect(state.getLinkedTabIdsByUrl('https://github.com/Tai-ch0802/arc-sidebar/#top')).toEqual([555]);

        // 4. Verify loadBookmarkCache re-hydrates non-enumerable fields & O(1) indexes from clean persisted storage
        await state.loadBookmarkCache();
        const reloaded10 = state.getBookmarkFromCacheById('10');
        expect(reloaded10._lowerTitle).toBe('github repo');
        expect(reloaded10._domain).toBe('github.com');
        expect(state.getBookmarkIdsByUrl('https://github.com/Tai-ch0802/arc-sidebar')).toEqual(['10', '11']);
    });

    test('folder open Set lookup is O(1) and deduplicates redundant toggles & windowName writes', async () => {
        expect(state.isFolderOpen('f1')).toBe(false);
        expect(state.setFolderOpen('f1', true)).toBe(true);
        expect(state.isFolderOpen('f1')).toBe(true);
        expect(state.isFolderExpanded('f1')).toBe(true);
        // Redundant open returns false (no-op)
        expect(state.setFolderOpen('f1', true)).toBe(false);
        expect(state.addExpandedFolder('f1')).toBe(false);
        // Close returns true once, then false
        expect(state.setFolderOpen('f1', false)).toBe(true);
        expect(state.setFolderOpen('f1', false)).toBe(false);

        await state.initWindowNames();
        localSetCalls = [];
        await state.setWindowName(7, 'Work');
        expect(localSetCalls).toHaveLength(1);
        // Setting same trimmed name does not re-write storage
        await state.setWindowName(7, '  Work  ');
        expect(localSetCalls).toHaveLength(1);
    });
});

describe('bookmarkRenderer keyed node pool, lazy folders & stale pruning', () => {
    const sampleTree = () => [
        {
            id: '1',
            title: 'Bookmarks Bar',
            children: [
                { id: '101', title: 'Alpha', url: 'https://alpha.example.com/page' },
                { id: '102', title: 'Beta', url: 'https://beta.example.com/docs' },
                {
                    id: '200',
                    title: 'Collapsed Subfolder',
                    children: [
                        { id: '201', title: 'Deep Item 1', url: 'https://deep1.example.com' },
                        { id: '202', title: 'Deep Item 2', url: 'https://deep2.example.com' },
                    ],
                },
            ],
        },
    ];

    test('reuses exact HTMLElement instances across in-place refreshes AND after container.innerHTML = ""', async () => {
        const container = document.createElement('div');
        container.id = 'bookmark-list';
        document.body.appendChild(container);

        state.addExpandedFolder('1'); // Expand Bookmarks Bar, leave subfolder '200' collapsed
        renderBookmarks(sampleTree(), container, '1', () => {});

        const barFolderFirst = container.querySelector('.bookmark-folder[data-bookmark-id="1"]');
        const alphaFirst = container.querySelector('.bookmark-item[data-bookmark-id="101"]');
        const betaFirst = container.querySelector('.bookmark-item[data-bookmark-id="102"]');
        const subFolderFirst = container.querySelector('.bookmark-folder[data-bookmark-id="200"]');

        expect(barFolderFirst).not.toBeNull();
        expect(alphaFirst).not.toBeNull();
        expect(betaFirst).not.toBeNull();
        expect(subFolderFirst).not.toBeNull();

        // Lazy rendering check: collapsed subfolder '200' did NOT build DOM for '201'/'202'
        expect(container.querySelector('.bookmark-item[data-bookmark-id="201"]')).toBeNull();
        // Folder title preserves exact node.title while exposing count on dataset.childCount
        expect(subFolderFirst.querySelector('.bookmark-title').textContent).toBe('Collapsed Subfolder');
        expect(subFolderFirst.dataset.childCount).toBe('2');
        expect(subFolderFirst.title).toBe('Collapsed Subfolder');

        // Focus beta item before in-place refresh
        betaFirst.focus();
        expect(document.activeElement).toBe(betaFirst);

        // 1. In-place refresh (no innerHTML wipe): exact same nodes & focus preserved
        renderBookmarks(sampleTree(), container, '1', () => {});
        expect(container.querySelector('.bookmark-item[data-bookmark-id="101"]')).toBe(alphaFirst);
        expect(container.querySelector('.bookmark-item[data-bookmark-id="102"]')).toBe(betaFirst);
        expect(container.querySelector('.bookmark-folder[data-bookmark-id="200"]')).toBe(subFolderFirst);
        expect(document.activeElement).toBe(betaFirst);

        // 2. Legacy caller clears container.innerHTML = '' before renderBookmarks:
        //    still re-attaches exact cached HTMLElement instances AND restores keyboard focus!
        container.innerHTML = '';
        renderBookmarks(sampleTree(), container, '1', () => {});
        expect(container.querySelector('.bookmark-item[data-bookmark-id="101"]')).toBe(alphaFirst);
        expect(container.querySelector('.bookmark-item[data-bookmark-id="102"]')).toBe(betaFirst);
        expect(document.activeElement).toBe(betaFirst);

        // 3. Patching title & linked tab updates existing element in place without replacing node
        await state.addLinkedTab('101', 77);
        const updatedTree = sampleTree();
        updatedTree[0].children[0].title = 'Alpha Renamed';
        renderBookmarks(updatedTree, container, '1', () => {});

        const alphaAfterPatch = container.querySelector('.bookmark-item[data-bookmark-id="101"]');
        expect(alphaAfterPatch).toBe(alphaFirst);
        expect(alphaAfterPatch.querySelector('.bookmark-title').textContent).toBe('Alpha Renamed');
        expect(alphaAfterPatch.querySelector('.linked-tab-icon')).not.toBeNull();
    });

    test('preserves cached nodes during forceExpandAll search and prunes deleted IDs on unfiltered top-level render', () => {
        const container = document.createElement('div');
        container.id = 'bookmark-list';
        document.body.appendChild(container);

        state.addExpandedFolder('1');
        renderBookmarks(sampleTree(), container, '1', () => {});
        // Rendered: folder '1', items '101', '102', folder '200' -> 4 cached records
        expect(getBookmarkNodeCacheSize()).toBe(4);

        const alphaEl = container.querySelector('.bookmark-item[data-bookmark-id="101"]');

        // Simulate filtered search inside collapsed folder '200' (`forceExpandAll: true`)
        const filteredSearchTree = [
            {
                id: '1',
                title: 'Bookmarks Bar',
                children: [
                    {
                        id: '200',
                        title: 'Collapsed Subfolder',
                        children: [
                            { id: '201', title: 'Deep Item 1', url: 'https://deep1.example.com' },
                        ],
                    },
                ],
            },
        ];
        renderBookmarks(filteredSearchTree, container, '1', () => {}, {
            forceExpandAll: true,
            highlightRegexes: [/(Deep)/gi],
        });

        // Search revealed '201' with <mark>, AND did NOT evict '101'/'102' from cache
        expect(container.querySelector('.bookmark-item[data-bookmark-id="201"] mark')).not.toBeNull();
        expect(getBookmarkNodeCacheSize()).toBe(5); // '1', '101', '102', '200', '201'

        // Clear search -> full unfiltered render restores '101' from cache (same reference!)
        // and clears collapsed subfolder '200' DOM children so no stale <mark> remains
        renderBookmarks(sampleTree(), container, '1', () => {});
        expect(container.querySelector('.bookmark-item[data-bookmark-id="101"]')).toBe(alphaEl);
        expect(container.querySelectorAll('mark')).toHaveLength(0);
        expect(container.querySelector('.bookmark-item[data-bookmark-id="201"]')).toBeNull();

        // Delete '102' and '200' (including '201'/'202') -> top-level render prunes stale IDs from cache
        const prunedTree = [
            {
                id: '1',
                title: 'Bookmarks Bar',
                children: [
                    { id: '101', title: 'Alpha', url: 'https://alpha.example.com/page' },
                ],
            },
        ];
        renderBookmarks(prunedTree, container, '1', () => {});
        expect(getBookmarkNodeCacheSize()).toBe(2); // Only '1' and '101' remain
    });

    test('PR #270 #2: .matched-domain clears detached <mark>/Text nodes across o -> xyz -> com transitions without duplicating text', () => {
        const container = document.createElement('div');
        container.id = 'bookmark-list';
        document.body.appendChild(container);

        const tree = [
            {
                id: '1',
                title: 'Bookmarks Bar',
                children: [
                    { id: '10', title: 'Xyz', url: 'https://google.com/a' },
                ],
            },
        ];

        // 1. Search 'o' -> title 'Xyz' misses, URL domain 'google.com' matches 2 intervals ('oo', 'o')
        renderBookmarks(tree, container, '1', () => {}, {
            forceExpandAll: true,
            highlightRegexes: [/o+/gi],
        });
        const bmEl = container.querySelector('.bookmark-item[data-bookmark-id="10"]');
        expect(bmEl).not.toBeNull();
        expect(bmEl.querySelector('.matched-domain')?.innerHTML)
            .toBe('g<mark class="url-match">oo</mark>gle.c<mark class="url-match">o</mark>m...');

        // 2. Search 'xyz' -> title 'Xyz' matches, so .matched-domain is detached & reset
        renderBookmarks(tree, container, '1', () => {}, {
            forceExpandAll: true,
            highlightRegexes: [/xyz/gi],
        });
        expect(bmEl.querySelector('.bookmark-title')?.innerHTML).toBe('<mark class="title-match">Xyz</mark>');
        expect(bmEl.querySelector('.matched-domain')).toBeNull();

        // 3. Search 'com' -> title misses, .matched-domain re-mounts cleanly with zero stale nodes
        renderBookmarks(tree, container, '1', () => {}, {
            forceExpandAll: true,
            highlightRegexes: [/com/gi],
        });
        const domainEl = bmEl.querySelector('.matched-domain');
        expect(domainEl).not.toBeNull();
        expect(domainEl.innerHTML).toBe('google.<mark class="url-match">com</mark>...');
        expect(domainEl.textContent).toBe('google.com...');
        expect(domainEl.querySelectorAll('mark')).toHaveLength(1);
    });
});

describe('readingListRenderer & archiveRenderer keyed incremental rendering', () => {
    test('readingListRenderer reuses DOM nodes by URL, patches changes in place, prunes removed URLs, and dispatches sectionContentRerendered', async () => {
        const container = document.createElement('div');
        container.id = 'reading-list';
        document.body.appendChild(container);

        const events = [];
        const onRerender = (e) => events.push(e.detail?.section);
        document.addEventListener('sectionContentRerendered', onRerender);

        try {
            const entries1 = [
                { url: 'https://a.example.com', title: 'Article A', hasBeenRead: false, creationTime: 2000 },
                { url: 'https://b.example.com', title: 'Article B', hasBeenRead: false, creationTime: 1000 },
            ];
            await renderReadingList(entries1, container, () => {});

            const nodeA = container.querySelector('.reading-list-item[data-url="https://a.example.com"]');
            const nodeB = container.querySelector('.reading-list-item[data-url="https://b.example.com"]');
            expect(nodeA).not.toBeNull();
            expect(nodeB).not.toBeNull();
            expect(getReadingListNodeCacheSize()).toBe(2);
            expect(events).toContain('readingList');

            nodeB.focus();
            expect(document.activeElement).toBe(nodeB);

            // Re-render with Article A marked read (moves below unread B) and title updated
            const entries2 = [
                { url: 'https://a.example.com', title: 'Article A Updated', hasBeenRead: true, creationTime: 2000 },
                { url: 'https://b.example.com', title: 'Article B', hasBeenRead: false, creationTime: 1000 },
            ];
            await renderReadingList(entries2, container, () => {});

            const nodeAAfter = container.querySelector('.reading-list-item[data-url="https://a.example.com"]');
            const nodeBAfter = container.querySelector('.reading-list-item[data-url="https://b.example.com"]');
            expect(nodeAAfter).toBe(nodeA);
            expect(nodeBAfter).toBe(nodeB);
            expect(nodeAAfter.classList.contains('is-read')).toBe(true);
            expect(nodeAAfter.querySelector('.reading-list-title').textContent).toBe('Article A Updated');
            expect(container.firstElementChild).toBe(nodeB);
            expect(document.activeElement).toBe(nodeB);

            // Remove Article A -> cache prunes stale URL
            await renderReadingList([entries2[1]], container, () => {});
            expect(getReadingListNodeCacheSize()).toBe(1);
            expect(container.children).toHaveLength(1);
        } finally {
            document.removeEventListener('sectionContentRerendered', onRerender);
        }
    });

    test('archiveRenderer reuses DOM nodes by item ID, patches snooze->archive transition, prunes removed IDs, and dispatches sectionContentRerendered', async () => {
        document.body.innerHTML = `
            <section id="archive-section" class="hidden">
                <span id="archive-count-badge" class="hidden">0</span>
                <button id="archive-clear-btn" class="hidden"></button>
                <div id="archive-list"></div>
            </section>
        `;
        const list = document.getElementById('archive-list');
        const now = Date.now();

        localStore.snoozedTabs = {
            schemaVersion: 1,
            items: [{ id: 's-1', url: 'https://snooze.example.com', title: 'Snoozed 1', favIconUrl: '', snoozedAt: now - 1000, wakeAt: now + 3600_000 }],
        };
        localStore.archivedTabs = {
            schemaVersion: 1,
            items: [
                { id: 'a-1', url: 'https://arch1.example.com', title: 'Archived 1', favIconUrl: '', archivedAt: now - 7200_000, source: 'auto' },
                { id: 'a-2', url: 'https://arch2.example.com', title: 'Archived 2', favIconUrl: '', archivedAt: now - 3600_000, source: 'auto' },
            ],
        };

        const events = [];
        const onRerender = (e) => events.push(e.detail?.section);
        document.addEventListener('sectionContentRerendered', onRerender);

        try {
            await refreshArchiveSection();
            const rowS1 = list.querySelector('.archive-item[data-item-id="s-1"]');
            const rowA1 = list.querySelector('.archive-item[data-item-id="a-1"]');
            const rowA2 = list.querySelector('.archive-item[data-item-id="a-2"]');
            expect(rowS1).not.toBeNull();
            expect(rowA1).not.toBeNull();
            expect(rowA2).not.toBeNull();
            expect(getArchiveNodeCacheSize()).toBe(3);
            expect(events).toContain('archive');

            rowA1.focus();
            expect(document.activeElement).toBe(rowA1);

            // Remove a-2 and cancel snooze on s-1 (moving s-1 into archivedTabs with same id)
            localStore.snoozedTabs = { schemaVersion: 1, items: [] };
            localStore.archivedTabs = {
                schemaVersion: 1,
                items: [
                    { id: 's-1', url: 'https://snooze.example.com', title: 'Snoozed 1', favIconUrl: '', archivedAt: now - 3600_000, source: 'snooze-cancel' },
                    { id: 'a-1', url: 'https://arch1.example.com', title: 'Archived 1', favIconUrl: '', archivedAt: now - 7200_000, source: 'auto' },
                ],
            };

            await refreshArchiveSection();

            // Exact HTMLElement identities reused, a-2 pruned, and keyboard focus on a-1 untouched!
            expect(list.querySelector('.archive-item[data-item-id="s-1"]')).toBe(rowS1);
            expect(rowS1.dataset.kind).toBe('archived');
            expect(rowS1.classList.contains('archive-item--snoozed')).toBe(false);
            expect(list.querySelector('.archive-item[data-item-id="a-1"]')).toBe(rowA1);
            expect(document.activeElement).toBe(rowA1);
            expect(getArchiveNodeCacheSize()).toBe(2);
        } finally {
            document.removeEventListener('sectionContentRerendered', onRerender);
        }
    });

    test('high-volume 1,200-bookmark keyed refresh performs zero DOM allocations or storage writes on warm passes with exact O(1) lookups', async () => {
        const container = document.createElement('div');
        container.id = 'bookmark-list';
        document.body.appendChild(container);

        const folders = [];
        for (let f = 0; f < 15; f++) {
            const folderId = `f_${f}`;
            state.addExpandedFolder(folderId);
            const children = [];
            for (let b = 0; b < 80; b++) {
                const bmId = `bm_${f}_${b}`;
                children.push({
                    id: bmId,
                    title: `Bookmark ${f}-${b}`,
                    url: `https://site-${f}.example.com/item/${b}`,
                    parentId: folderId,
                });
            }
            folders.push({ id: folderId, title: `Folder ${f}`, parentId: '1', children });
        }

        const rootNodes = [{ id: '1', title: 'Bookmarks Bar', children: folders }];
        mockTree = [{ id: '0', title: '', children: rootNodes }];
        state.addExpandedFolder('1');

        await state.buildBookmarkCache();
        for (let i = 0; i < 50; i++) {
            await state.addLinkedTab(`bm_${i % 15}_${i}`, 1000 + i);
        }

        // Initial cold render of 1,216 nodes
        renderBookmarks(rootNodes, container, '1', () => {});
        const sampleEl = container.querySelector('.bookmark-item[data-bookmark-id="bm_7_40"]');
        expect(sampleEl).not.toBeNull();
        expect(getBookmarkNodeCacheSize()).toBe(1216); // 1 root + 15 folders + 1,200 bookmarks

        // Reset storage write counter and spy on DOM node creation / child list mutations
        localSetCalls = [];
        const createElSpy = jest.spyOn(document, 'createElement');
        const cloneSpy = jest.spyOn(Node.prototype, 'cloneNode');
        let childListMutations = 0;
        const observer = new MutationObserver((records) => {
            for (const r of records) {
                if (r.type === 'childList') childListMutations += r.addedNodes.length + r.removedNodes.length;
            }
        });
        observer.observe(container, { childList: true, subtree: true });

        try {
            // 5 warm re-renders + duplicate/no-op state ops must produce ZERO DOM allocations, ZERO childList churn, and ZERO storage writes
            for (let r = 0; r < 5; r++) {
                renderBookmarks(rootNodes, container, '1', () => {});
            }
            expect(await state.addLinkedTab('bm_0_0', 1000)).toBe(false);
            expect(await state.removeLinkedTabByTabId(999999)).toBe(false);
            expect(state.setFolderOpen('f_0', true)).toBe(false);

            for (let q = 0; q < 500; q++) {
                const f = q % 15;
                const b = q % 80;
                expect(state.hasBookmarkForUrl(`https://site-${f}.example.com/item/${b}`)).toBe(true);
            }
            expect(state.getTabIdForBookmark('bm_2_2')).toBe(1002);
            expect(state.getBookmarkIdsForTab(1002)).toEqual(['bm_2_2']);
            expect(state.hasBookmarkForUrl('https://site-14.example.com/item/999')).toBe(false);

            expect(createElSpy).not.toHaveBeenCalled();
            expect(cloneSpy).not.toHaveBeenCalled();
            expect(childListMutations).toBe(0);
            expect(localSetCalls).toHaveLength(0);
            expect(container.querySelector('.bookmark-item[data-bookmark-id="bm_7_40"]')).toBe(sampleEl);
        } finally {
            observer.disconnect();
            createElSpy.mockRestore();
            cloneSpy.mockRestore();
        }
    });

    test('PR #270 #4a: readingListRenderer reacts to readingListSortOrderChanged via settingsBridge and ignores legacy storage.sync', async () => {
        document.body.innerHTML = `
            <select id="reading-list-sort">
                <option value="date-newest">Newest</option>
                <option value="date-oldest">Oldest</option>
                <option value="title">Title</option>
            </select>
            <div id="reading-list"></div>
        `;
        localStore.prefsMigratedFromSync = true;
        initSettingsBridge();
        const sortSelect = document.getElementById('reading-list-sort');
        const container = document.getElementById('reading-list');

        const entries = [
            { url: 'https://z.example.com', title: 'Zulu', hasBeenRead: false, creationTime: 3000 },
            { url: 'https://a.example.com', title: 'Alpha', hasBeenRead: false, creationTime: 2000 },
            { url: 'https://b.example.com', title: 'Bravo', hasBeenRead: false, creationTime: 1000 },
        ];

        await renderReadingList(entries, container, () => {});

        const readTitles = () => [...container.querySelectorAll('.reading-list-title')].map((el) => el.textContent);
        const zuluNode = container.querySelector('.reading-list-item[data-url="https://z.example.com"]');

        // Initial default: date-newest -> Zulu (3000), Alpha (2000), Bravo (1000)
        expect(sortSelect.value).toBe('date-newest');
        expect(readTitles()).toEqual(['Zulu', 'Alpha', 'Bravo']);

        // Legacy storage.sync write from an un-upgraded device MUST be ignored (ISSUE-257 / BASE-014 §3.4)
        emitStorageChanged({
            readingListSortOrder: {
                oldValue: undefined,
                newValue: 'title',
            },
        }, 'sync');
        await Promise.resolve();
        expect(sortSelect.value).toBe('date-newest');
        expect(readTitles()).toEqual(['Zulu', 'Alpha', 'Bravo']);

        // External storage.onChanged in local area -> settingsBridge dispatches readingListSortOrderChanged
        localStore.pref_readingListSortOrder = { v: 'title', t: 100 };
        emitStorageChanged({
            pref_readingListSortOrder: {
                oldValue: undefined,
                newValue: { v: 'title', t: 100 },
            },
        }, 'local');
        await Promise.resolve();

        expect(sortSelect.value).toBe('title');
        expect(readTitles()).toEqual(['Alpha', 'Bravo', 'Zulu']);
        // Keyed DOM node reuse preserved during sort change
        expect(container.querySelector('.reading-list-item[data-url="https://z.example.com"]')).toBe(zuluNode);

        // External storage.onChanged -> 'date-oldest'
        localStore.pref_readingListSortOrder = { v: 'date-oldest', t: 200 };
        emitStorageChanged({
            pref_readingListSortOrder: {
                oldValue: { v: 'title', t: 100 },
                newValue: { v: 'date-oldest', t: 200 },
            },
        }, 'local');
        await Promise.resolve();

        expect(sortSelect.value).toBe('date-oldest');
        expect(readTitles()).toEqual(['Bravo', 'Alpha', 'Zulu']);

        // Subsequent warm renderReadingList executes synchronously and preserves 'date-oldest'
        renderReadingList(entries, container, () => {});
        expect(sortSelect.value).toBe('date-oldest');
        expect(readTitles()).toEqual(['Bravo', 'Alpha', 'Zulu']);
    });

    test('PR #270 #4b: user changing #reading-list-sort while initial getStorage is in flight renders immediately and is never clobbered by stale hydration', async () => {
        document.body.innerHTML = `
            <select id="reading-list-sort">
                <option value="date-newest">Newest</option>
                <option value="date-oldest">Oldest</option>
                <option value="title">Title</option>
            </select>
            <div id="reading-list"></div>
        `;
        localStore.prefsMigratedFromSync = true;
        // Intercept the initial pref_readingListSortOrder read so it stays in-flight
        delayedSortPrefResolver = true;

        const sortSelect = document.getElementById('reading-list-sort');
        const container = document.getElementById('reading-list');
        const entries = [
            { url: 'https://z.example.com', title: 'Zulu', hasBeenRead: false, creationTime: 3000 },
            { url: 'https://a.example.com', title: 'Alpha', hasBeenRead: false, creationTime: 2000 },
            { url: 'https://b.example.com', title: 'Bravo', hasBeenRead: false, creationTime: 1000 },
        ];

        const initialRenderPromise = renderReadingList(entries, container, () => {});
        // Allow ensurePrefsMigrated() check to reach the intercepted pref_readingListSortOrder get
        await Promise.resolve();
        await Promise.resolve();
        expect(typeof delayedSortPrefResolver).toBe('function');
        const resolveStaleInitialRead = delayedSortPrefResolver;
        delayedSortPrefResolver = null;

        const readTitles = () => [...container.querySelectorAll('.reading-list-title')].map((el) => el.textContent);
        // No initial flash before hydration settles!
        expect(readTitles()).toEqual([]);

        // User changes sort order to 'title' BEFORE initial storage read finishes -> paints immediately
        sortSelect.value = 'title';
        sortSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();

        expect(sortSelect.value).toBe('title');
        expect(readTitles()).toEqual(['Alpha', 'Bravo', 'Zulu']);

        // Now resolve the stale initial read with 'date-oldest' — must be discarded!
        resolveStaleInitialRead({
            pref_readingListSortOrder: { v: 'date-oldest', t: 1 },
        });
        await initialRenderPromise;

        expect(sortSelect.value).toBe('title');
        expect(readTitles()).toEqual(['Alpha', 'Bravo', 'Zulu']);
    });
});

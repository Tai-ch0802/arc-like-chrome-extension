/**
 * @jest-environment jsdom
 *
 * Performance & behavioral unit tests for:
 *  - modules/utils/searchUtils.js (compiled query plans, XSS-safe highlightText, scoreSearchMatch)
 *  - modules/searchManager.js (idle empty-query short-circuit, WeakMap row cache + invalidation, read/write batching)
 *  - modules/commandPalette/dataProvider.js & searchContext.js (session corpus cache + event invalidation + smart ranking)
 *  - modules/spotlight/spotlightController.js (O(1) ArrowUp/ArrowDown selection & keyed DOM row reuse)
 */

import {
    compileSearchQueryPlan,
    findHighlightIntervals,
    extractDomain,
    matchesLowerKeywords,
} from '../../modules/utils/searchUtils.js';
import { createHighlightPool, renderPooledHighlight } from '../../modules/utils/domUtils.js';

// Set up Chrome API event emitter helpers before importing stateful modules
function createChromeEvent() {
    const listeners = new Set();
    return {
        addListener: (fn) => listeners.add(fn),
        removeListener: (fn) => listeners.delete(fn),
        emit: (...args) => {
            for (const fn of listeners) fn(...args);
        },
    };
}

const tabsEvents = {
    onCreated: createChromeEvent(),
    onRemoved: createChromeEvent(),
    onUpdated: createChromeEvent(),
    onActivated: createChromeEvent(),
    onAttached: createChromeEvent(),
    onDetached: createChromeEvent(),
    onMoved: createChromeEvent(),
    onReplaced: createChromeEvent(),
};

const bookmarksEvents = {
    onCreated: createChromeEvent(),
    onRemoved: createChromeEvent(),
    onChanged: createChromeEvent(),
    onMoved: createChromeEvent(),
    onImportEnded: createChromeEvent(),
};

const readingListEvents = {
    onEntryAdded: createChromeEvent(),
    onEntryRemoved: createChromeEvent(),
    onEntryUpdated: createChromeEvent(),
};

const storageOnChanged = createChromeEvent();
const localStore = {};

let domInitialized = false;

function setupMockDomAndChrome() {
    if (!domInitialized) {
        document.body.innerHTML = `
            <div id="search-container">
                <input type="text" id="search-box" value="">
                <button id="clear-search-btn" class="hidden"></button>
                <div id="search-history-bar" class="hidden"></div>
                <div id="search-result-count" class="hidden"></div>
                <button id="pin-search-window-btn" class="hidden"></button>
            </div>
            <div id="no-search-results" class="hidden"></div>
            <div id="content-container">
                <div id="tab-list"></div>
                <div id="other-windows-list"></div>
                <div id="reading-list-section">
                    <button id="reading-list-toggle" aria-expanded="true"></button>
                    <div id="reading-list"></div>
                </div>
                <div id="bookmark-list"></div>
                <div id="archive-list"></div>
                <div id="newswire-list"></div>
            </div>
            <div class="spotlight-shell">
                <input type="text" id="spotlight-input" value="">
                <div id="spotlight-history-bar" class="hidden"></div>
                <div id="spotlight-results"></div>
            </div>
        `;
        domInitialized = true;
    } else {
        document.getElementById('search-box').value = '';
        document.getElementById('search-result-count').classList.add('hidden');
        document.getElementById('no-search-results').classList.add('hidden');
        document.getElementById('content-container').classList.remove('hidden');
        document.getElementById('tab-list').replaceChildren();
        document.getElementById('other-windows-list').replaceChildren();
        document.getElementById('reading-list').replaceChildren();
        document.getElementById('bookmark-list').replaceChildren();
        document.getElementById('archive-list').replaceChildren();
        document.getElementById('newswire-list').replaceChildren();
        document.getElementById('spotlight-input').value = '';
        document.getElementById('spotlight-results').replaceChildren();
    }

    globalThis.chrome = {
        i18n: {
            getMessage: (key, subs) => {
                const dict = {
                    cmdPaletteActionSettings: 'Open Settings',
                    cmdPaletteActionBookmarkTools: 'Bookmark Tools',
                    cmdPaletteActionSmartGroup: 'Smart Auto-Grouping',
                    cmdPaletteGroupActions: 'Actions',
                    cmdPaletteGroupTabs: 'Tabs',
                    cmdPaletteGroupBookmarks: 'Bookmarks',
                    cmdPaletteGroupReadingList: 'Reading List',
                    cmdPaletteGroupWorkspaces: 'Workspaces',
                    cmdPaletteEmpty: 'No results',
                };
                if (dict[key]) return dict[key];
                if (key === 'cmdPaletteWorkspaceTabs' && Array.isArray(subs)) {
                    return `${subs[0]} tab(s)`;
                }
                return '';
            },
            getUILanguage: () => 'en',
        },
        runtime: {
            getURL: (p) => `chrome-extension://test-ext-id/${p}`,
            openOptionsPage: jest.fn(),
        },
        storage: {
            onChanged: storageOnChanged,
            local: {
                get: (keys, cb) => {
                    const res = {};
                    const list = Array.isArray(keys) ? keys : (typeof keys === 'string' ? [keys] : Object.keys(keys || localStore));
                    for (const k of list) {
                        if (k in localStore) res[k] = localStore[k];
                    }
                    if (cb) cb(res);
                    return Promise.resolve(res);
                },
                set: (items, cb) => {
                    Object.assign(localStore, items);
                    if (cb) cb();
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
                get: (_k, cb) => { if (cb) cb({}); return Promise.resolve({}); },
                set: (_i, cb) => { if (cb) cb(); return Promise.resolve(); },
            },
            session: {
                get: (_k, cb) => { if (cb) cb({}); return Promise.resolve({}); },
                set: (_i, cb) => { if (cb) cb(); return Promise.resolve(); },
                remove: (_k, cb) => { if (cb) cb(); return Promise.resolve(); },
                onChanged: createChromeEvent(),
            },
        },
        tabs: {
            ...tabsEvents,
            query: jest.fn(async () => []),
            update: jest.fn(async () => ({})),
            create: jest.fn(async (opts) => ({ id: 999, ...opts })),
        },
        windows: {
            WINDOW_ID_CURRENT: -2,
            update: jest.fn(async () => ({})),
            getCurrent: jest.fn(async () => ({ id: 1, incognito: false })),
            getLastFocused: jest.fn(async () => ({ id: 1, incognito: false })),
        },
        bookmarks: {
            ...bookmarksEvents,
            getTree: jest.fn((cb) => {
                const tree = [{ id: '0', children: [{ id: '1', title: 'Bookmarks Bar', children: [] }] }];
                if (cb) cb(tree);
                return Promise.resolve(tree);
            }),
        },
        readingList: {
            ...readingListEvents,
            query: jest.fn(async () => []),
        },
        commands: {
            getAll: async () => [],
        },
    };
}

setupMockDomAndChrome();

const searchManager = require('../../modules/searchManager.js');
const tabRenderer = require('../../modules/ui/tabRenderer.js');
const otherWindowRenderer = require('../../modules/ui/otherWindowRenderer.js');
const bookmarkRenderer = require('../../modules/ui/bookmarkRenderer.js');
const stateManager = require('../../modules/stateManager.js');
const tagManager = require('../../modules/bookmark/tagManager.js');
const searchContext = require('../../modules/commandPalette/searchContext.js');
const dataProvider = require('../../modules/commandPalette/dataProvider.js');
const spotlightController = require('../../modules/spotlight/spotlightController.js');

searchManager.initialize();

describe('searchUtils — compiled query plans, XSS-safe highlighting, and relevance scoring', () => {
    it('memoizes compiled query plans and returns frozen empty singleton for blank queries', () => {
        const emptyA = compileSearchQueryPlan('');
        const emptyB = compileSearchQueryPlan('   ');
        expect(emptyA).toBe(emptyB);
        expect(emptyA.isEmpty).toBe(true);

        const plan1 = compileSearchQueryPlan('  GitHub   PR  gitHub ');
        const plan2 = compileSearchQueryPlan('GitHub   PR  gitHub');
        expect(plan1).toBe(plan2);
        expect(plan1.uniqueKeywords).toEqual(['github', 'pr']);
        expect(plan1.regexes).toHaveLength(2);
        expect(plan1.combinedRegex).toBeInstanceOf(RegExp);
    });

    it('highlights single, multi, adjacent, and overlapping keywords via pooled DOM nodes without XSS', () => {
        const maliciousTitle = '<img src=x onerror="alert(\'XSS\')"> & <script>evil()</script>';
        const plan = compileSearchQueryPlan('onerror <script>');
        const container = document.createElement('span');
        const pool = createHighlightPool();
        renderPooledHighlight(
            container,
            maliciousTitle,
            findHighlightIntervals(maliciousTitle, plan),
            pool,
            'title-match'
        );

        expect(container.querySelector('img')).toBeNull();
        expect(container.querySelector('script')).toBeNull();
        expect(container.textContent).toBe(maliciousTitle);
        expect(Array.from(container.querySelectorAll('mark.title-match')).map((m) => m.textContent))
            .toEqual(['onerror', '<script>']);

        // Overlapping multi-keyword merge parity ('ab' + 'bc' -> '<mark>abc</mark>')
        const overlapPlan = compileSearchQueryPlan('ab bc');
        renderPooledHighlight(container, 'xabcy', findHighlightIntervals('xabcy', overlapPlan), pool, 'title-match');
        expect(container.innerHTML).toBe('x<mark class="title-match">abc</mark>y');

        // Single-keyword URL match class + trailing suffix
        const urlPlan = compileSearchQueryPlan('github');
        renderPooledHighlight(container, 'sub.github.com', findHighlightIntervals('sub.github.com', urlPlan), pool, 'url-match', '...');
        expect(container.innerHTML).toBe('sub.<mark class="url-match">github</mark>.com...');
    });

    it('memoizes extractDomain and matchesLowerKeywords accurately', () => {
        expect(extractDomain('https://docs.github.com:8443/en/rest')).toBe('docs.github.com');
        expect(extractDomain('https://docs.github.com:8443/en/rest')).toBe('docs.github.com');
        expect(matchesLowerKeywords('hello world', ['world'])).toBe(true);
        expect(matchesLowerKeywords('hello world', ['mars', 'venus'])).toBe(false);
    });
});

describe('searchManager — idle short-circuit, WeakMap metadata cache invalidation, and batched writes', () => {
    beforeEach(() => {
        setupMockDomAndChrome();
        tabRenderer.resetTabListeners();
    });

    it('short-circuits idle empty-query handleSearch() in O(1) without touching DOM rows', async () => {
        const tabs = [
            { id: 101, windowId: 1, groupId: -1, title: 'Alpha Docs', url: 'https://alpha.example.com', active: true },
            { id: 102, windowId: 1, groupId: -1, title: 'Beta Console', url: 'https://beta.example.com', active: false },
        ];
        tabRenderer.renderTabsAndGroups(tabs, [], { onAddToGroupClick: () => {} });

        const tabEl = document.querySelector('.tab-item[data-tab-id="101"]');
        expect(tabEl).not.toBeNull();

        let searchEvents = 0;
        const onUpdated = () => { searchEvents++; };
        document.addEventListener('searchResultUpdated', onUpdated);

        try {
            // Search box is empty and search was never active -> short-circuit before touching any row!
            for (let i = 0; i < 15; i++) {
                await searchManager.handleSearch();
            }
            expect(searchManager.getCachedRowMeta(tabEl)).toBeUndefined();
            expect(searchEvents).toBe(0);

            // If UI was left in a dirty/loading state (#search-result-count visible), empty handleSearch resets it
            const countEl = document.getElementById('search-result-count');
            countEl.classList.remove('hidden');
            await searchManager.handleSearch();
            expect(searchEvents).toBe(1);
        } finally {
            document.removeEventListener('searchResultUpdated', onUpdated);
        }
    });

    it('caches row metadata in WeakMap, skips writes on unhighlighted rows, and auto-invalidates on title/url changes', async () => {
        const tabs = [
            { id: 201, windowId: 1, groupId: -1, title: 'Alpha Specification', url: 'https://alpha-docs.dev/spec', active: true },
            { id: 202, windowId: 1, groupId: -1, title: 'Unrelated Music & Audio', url: 'https://music.example.org/play', active: false },
        ];
        tabRenderer.renderTabsAndGroups(tabs, [], { onAddToGroupClick: () => {} });

        const archiveList = document.getElementById('archive-list');
        const archItem = document.createElement('div');
        archItem.className = 'archive-item';
        archItem.dataset.title = 'Archived Alpha Note';
        archItem.dataset.url = 'https://notes.alpha.org/1';
        archItem.innerHTML = '<div class="archive-item-content"><span class="archive-item-title">Archived Alpha Note</span></div>';
        archiveList.appendChild(archItem);

        const tab1El = document.querySelector('.tab-item[data-tab-id="201"]');
        const tab2El = document.querySelector('.tab-item[data-tab-id="202"]');
        const tab2TitleEl = tab2El.querySelector('.tab-title');

        // Spy on textContent/innerHTML setter of the non-matching tab's title element
        let tab2TitleMutations = 0;
        const origInnerDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
        const origTextDesc = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
        Object.defineProperty(tab2TitleEl, 'innerHTML', {
            get() { return origInnerDesc.get.call(this); },
            set(v) { tab2TitleMutations++; origInnerDesc.set.call(this, v); },
            configurable: true,
        });
        Object.defineProperty(tab2TitleEl, 'textContent', {
            get() { return origTextDesc.get.call(this); },
            set(v) { tab2TitleMutations++; origTextDesc.set.call(this, v); },
            configurable: true,
        });

        const searchBox = document.getElementById('search-box');
        searchBox.value = 'Alpha';

        const lastPayload = { detail: null };
        const onResult = (e) => { lastPayload.detail = e.detail; };
        document.addEventListener('searchResultUpdated', onResult);

        try {
            await searchManager.handleSearch();

            // Tab 1 & Archive item matched; Tab 2 hidden with ZERO title innerHTML/textContent mutations
            expect(tab1El.classList.contains('hidden')).toBe(false);
            expect(tab2El.classList.contains('hidden')).toBe(true);
            expect(tab2TitleMutations).toBe(0);
            expect(tab1El.querySelector('mark.title-match')?.textContent).toBe('Alpha');
            expect(archItem.querySelector('mark.title-match')?.textContent).toBe('Alpha');
            expect(lastPayload.detail).toEqual({
                tabCount: 2, // 1 tab + 1 archive item
                bookmarkCount: 0,
                pinCandidateTabIds: [201],
            });

            // Verify WeakMap cached normalized metadata
            const meta1 = searchManager.getCachedRowMeta(tab1El);
            expect(meta1.lowerTitle).toBe('alpha specification');
            expect(meta1.lowerDomain).toBe('alpha-docs.dev');

            // Mutate Tab 1 title & URL + Archive item dataset, re-render tabs, and verify automatic invalidation!
            tabs[0].title = 'Delta Release Portal';
            tabs[0].url = 'https://portal.delta-cloud.io/v2';
            tabRenderer.renderTabsAndGroups(tabs, [], { onAddToGroupClick: () => {} });

            archItem.dataset.title = 'Updated Zeta Memo';
            archItem.dataset.url = 'https://zeta-vault.net/memo';
            archItem.querySelector('.archive-item-title').textContent = 'Updated Zeta Memo';
            delete archItem.querySelector('.archive-item-title').dataset.originalText;

            // Searching 'Alpha' now yields 0 matches because both rows invalidated their stale metadata
            await searchManager.handleSearch();
            expect(tab1El.classList.contains('hidden')).toBe(true);
            expect(archItem.classList.contains('hidden')).toBe(true);
            expect(searchManager.getCachedRowMeta(tab1El).lowerTitle).toBe('delta release portal');
            expect(searchManager.getCachedRowMeta(tab1El).lowerDomain).toBe('portal.delta-cloud.io');

            // Searching by new URL domain 'delta-cloud' matches Tab 1 via domain badge
            searchBox.value = 'delta-cloud';
            await searchManager.handleSearch();
            expect(tab1El.classList.contains('hidden')).toBe(false);
            expect(tab1El.querySelector('.matched-domain mark.url-match')?.textContent).toBe('delta-cloud');

            // Clearing search restores everything and subsequent empty handleSearch short-circuits
            searchBox.value = '';
            await searchManager.handleSearch();
            expect(tab1El.classList.contains('hidden')).toBe(false);
            expect(tab2El.classList.contains('hidden')).toBe(false);
            expect(tab1El.querySelector('.matched-domain')).toBeNull();
            expect(tab1El.querySelector('mark')).toBeNull();
            expect(tab2TitleMutations).toBe(0);
        } finally {
            document.removeEventListener('searchResultUpdated', onResult);
        }
    });

    it('preserves search exemption exports and handles tag: scoping + search-reveal cleanup accurately', async () => {
        const tabs = [
            { id: 301, windowId: 1, groupId: -1, title: 'React Docs', url: 'https://react.dev', active: true },
            { id: 302, windowId: 1, groupId: -1, title: 'Followup Blank', url: 'https://unrelated.org', active: false },
        ];
        tabRenderer.renderTabsAndGroups(tabs, [], { onAddToGroupClick: () => {} });

        const archiveList = document.getElementById('archive-list');
        archiveList.classList.add('collapsed');
        const archItem = document.createElement('div');
        archItem.className = 'archive-item';
        archItem.dataset.title = 'React Archive';
        archItem.dataset.url = 'https://react.dev/archive';
        archItem.innerHTML = '<div class="archive-item-content"><span class="archive-item-title">React Archive</span></div>';
        archiveList.appendChild(archItem);

        const tree = [{
            id: '0',
            children: [{
                id: '1',
                title: 'Bookmarks Bar',
                children: [
                    { id: 'bm-work', parentId: '1', title: 'Work Spec', url: 'https://work.example.com' },
                    { id: 'bm-fun', parentId: '1', title: 'Fun Video', url: 'https://fun.example.com' },
                ],
            }],
        }];
        chrome.bookmarks.getTree = jest.fn((cb) => { if (cb) cb(tree); return Promise.resolve(tree); });
        localStore.tags = { tw: { id: 'tw', name: 'Work', color: 'red', createdAt: 1 } };
        localStore.bookmarkTags = { 'bm-work': ['tw'] };
        await stateManager.buildBookmarkCache();
        await tagManager.initTags();

        const searchBox = document.getElementById('search-box');
        searchBox.value = 'react';
        searchManager.notifyTabCreatedDuringSearch(302);
        expect([...searchManager.getSearchExemptTabIds()]).toEqual([302]);

        await searchManager.handleSearch();
        const tab1El = document.querySelector('.tab-item[data-tab-id="301"]');
        const tab2El = document.querySelector('.tab-item[data-tab-id="302"]');
        expect(tab1El.classList.contains('hidden')).toBe(false);
        expect(tab2El.classList.contains('hidden')).toBe(false); // exempted!
        expect(archiveList.classList.contains('search-reveal')).toBe(true);

        searchManager.notifyTabRemoved(302);
        expect(searchManager.getSearchExemptTabIds().has(302)).toBe(false);

        // Switch to tag:Work query -> hides tabs & archive, clears search-reveal, renders only bm-work
        searchBox.value = 'tag:Work';
        await searchManager.handleSearch();
        expect(tab1El.classList.contains('hidden')).toBe(true);
        expect(archItem.classList.contains('hidden')).toBe(true);
        expect(archiveList.classList.contains('search-reveal')).toBe(false);
        expect(document.querySelectorAll('#bookmark-list .bookmark-item')).toHaveLength(1);
        expect(document.querySelector('#bookmark-list .bookmark-item')?.dataset.bookmarkId).toBe('bm-work');

        // Clear search -> fires refreshBookmarksRequired and restores tabs/archive visibility
        let refreshDispatched = false;
        const onRefresh = () => { refreshDispatched = true; };
        document.addEventListener('refreshBookmarksRequired', onRefresh);
        try {
            searchBox.value = '';
            await searchManager.handleSearch();
            expect(refreshDispatched).toBe(true);
            expect(tab1El.classList.contains('hidden')).toBe(false);
            expect(archItem.classList.contains('hidden')).toBe(false);
        } finally {
            document.removeEventListener('refreshBookmarksRequired', onRefresh);
        }
    });

    it('prunes non-matching sibling bookmarks inside folders even when every top-level folder has a match', async () => {
        const tree = [{
            id: '0',
            children: [{
                id: '1',
                title: 'Bookmarks Bar',
                children: [
                    {
                        id: 'f1',
                        parentId: '1',
                        title: 'Folder One',
                        children: [
                            { id: 'b1-hit', parentId: 'f1', title: 'GitHub Repo One', url: 'https://github.com/one' },
                            { id: 'b1-miss', parentId: 'f1', title: 'Cooking Recipe', url: 'https://food.example.com/1' },
                        ],
                    },
                    {
                        id: 'f2',
                        parentId: '1',
                        title: 'Folder Two',
                        children: [
                            { id: 'b2-hit', parentId: 'f2', title: 'GitHub Repo Two', url: 'https://github.com/two' },
                            { id: 'b2-miss', parentId: 'f2', title: 'Travel Diary', url: 'https://travel.example.com/2' },
                        ],
                    },
                ],
            }],
        }];
        chrome.bookmarks.getTree = jest.fn((cb) => { if (cb) cb(tree); return Promise.resolve(tree); });
        await stateManager.buildBookmarkCache();

        const searchBox = document.getElementById('search-box');
        searchBox.value = 'github';
        await searchManager.handleSearch();

        const renderedBookmarkIds = [...document.querySelectorAll('#bookmark-list .bookmark-item')]
            .map((el) => el.dataset.bookmarkId);
        expect(renderedBookmarkIds).toEqual(['b1-hit', 'b2-hit']);
    });

    it('PR #270 #1: re-applies filtered & highlighted bookmark tree after refreshBookmarks overwrites #bookmark-list with full tree', async () => {
        const tree = [{
            id: '0',
            children: [{
                id: '1',
                title: 'Bookmarks Bar',
                children: [
                    { id: 'bm-foo-1', parentId: '1', title: 'Foo Guide', url: 'https://foo.example.com/1' },
                    { id: 'bm-bar-2', parentId: '1', title: 'Bar Manual', url: 'https://bar.example.com/2' },
                    {
                        id: 'folder-sub',
                        parentId: '1',
                        title: 'Subfolder',
                        children: [
                            { id: 'bm-foo-3', parentId: 'folder-sub', title: 'Deep Foo Reference', url: 'https://deep.example.com/3' },
                            { id: 'bm-baz-4', parentId: 'folder-sub', title: 'Unrelated Baz', url: 'https://baz.example.com/4' },
                        ],
                    },
                ],
            }],
        }];
        chrome.bookmarks.getTree = jest.fn((cb) => { if (cb) cb(tree); return Promise.resolve(tree); });
        await stateManager.buildBookmarkCache();

        const container = document.getElementById('bookmark-list');
        const searchBox = document.getElementById('search-box');
        searchBox.value = 'foo';
        await searchManager.handleSearch();

        // Initial active search shows only matching bookmarks with <mark> highlights
        const getRenderedIds = () => [...container.querySelectorAll('.bookmark-item')].map((el) => el.dataset.bookmarkId);
        expect(getRenderedIds()).toEqual(['bm-foo-1', 'bm-foo-3']);
        expect(container.querySelectorAll('mark.title-match')).toHaveLength(2);

        // Repeat handleSearch() without external renderBookmarks -> fast-path skips redundant bookmark re-render
        const genAfterFiltered = bookmarkRenderer.getBookmarkRenderGeneration();
        await searchManager.handleSearch();
        expect(bookmarkRenderer.getBookmarkRenderGeneration()).toBe(genAfterFiltered);

        // Simulate performBookmarkRefresh() rendering full unfiltered tree (with unchanged `tree` ref!)
        // followed immediately by searchManager.handleSearch()
        stateManager.addExpandedFolder('1');
        bookmarkRenderer.renderBookmarks(tree[0].children, container, '1', () => {});
        // Sanity check: right after unfiltered renderBookmarks, 'bm-bar-2' was mounted without highlights
        expect(getRenderedIds()).toContain('bm-bar-2');

        await searchManager.handleSearch();

        // Must NOT skip: #bookmark-list must again contain ONLY matching filtered & <mark>-highlighted bookmarks!
        expect(getRenderedIds()).toEqual(['bm-foo-1', 'bm-foo-3']);
        expect(container.querySelector('.bookmark-item[data-bookmark-id="bm-bar-2"]')).toBeNull();
        expect(container.querySelector('.bookmark-item[data-bookmark-id="bm-baz-4"]')).toBeNull();
        expect(container.querySelectorAll('mark.title-match')).toHaveLength(2);
    });

    it('PR #270 #2: .matched-domain badge has zero stale <mark> or duplicated suffixes on a -> xyz -> com across bookmarks and tabs', async () => {
        const tabs = [
            { id: 701, windowId: 1, groupId: -1, title: 'Xyz', url: 'https://banana.com/x', active: true },
        ];
        tabRenderer.renderTabsAndGroups(tabs, [], { onAddToGroupClick: () => {} });

        const tree = [{
            id: '0',
            children: [{
                id: '1',
                title: 'Bookmarks Bar',
                children: [
                    { id: 'bm-banana', parentId: '1', title: 'Xyz', url: 'https://banana.com/x' },
                ],
            }],
        }];
        chrome.bookmarks.getTree = jest.fn((cb) => { if (cb) cb(tree); return Promise.resolve(tree); });
        await stateManager.buildBookmarkCache();

        const searchBox = document.getElementById('search-box');

        // 1. 'a' -> domain match with 3 non-adjacent <mark> nodes
        searchBox.value = 'a';
        await searchManager.handleSearch();
        expect(document.querySelector('#bookmark-list .matched-domain')?.innerHTML)
            .toBe('b<mark class="url-match">a</mark>n<mark class="url-match">a</mark>n<mark class="url-match">a</mark>.com...');
        expect(document.querySelector('#tab-list .matched-domain')?.innerHTML)
            .toBe('b<mark class="url-match">a</mark>n<mark class="url-match">a</mark>n<mark class="url-match">a</mark>.com...');

        // 2. 'xyz' -> title match, domain badge hidden
        searchBox.value = 'xyz';
        await searchManager.handleSearch();
        expect(document.querySelector('#bookmark-list .matched-domain')).toBeNull();
        expect(document.querySelector('#tab-list .matched-domain')).toBeNull();

        // 3. 'com' -> domain match with 1 <mark> node and zero leftover children
        searchBox.value = 'com';
        await searchManager.handleSearch();
        const bmDomain = document.querySelector('#bookmark-list .matched-domain');
        const tabDomain = document.querySelector('#tab-list .matched-domain');
        expect(bmDomain?.innerHTML).toBe('banana.<mark class="url-match">com</mark>...');
        expect(tabDomain?.innerHTML).toBe('banana.<mark class="url-match">com</mark>...');
    });

    it('PR #270 #3: re-hides non-matching recycled newswire/archive rows after external className overwrites during active search', async () => {
        const newswireList = document.getElementById('newswire-list');
        const nwMatch = document.createElement('div');
        nwMatch.className = 'newswire-item';
        nwMatch.dataset.title = 'Alpha CPI Report';
        nwMatch.dataset.source = 'tree';
        nwMatch.innerHTML = '<span class="newswire-item__time">10:00:00</span><span class="newswire-item__source">tree</span><span class="newswire-item__title">Alpha CPI Report</span>';

        const nwRecycled = document.createElement('div');
        nwRecycled.className = 'newswire-item';
        nwRecycled.dataset.title = 'Unrelated Oil Inventory';
        nwRecycled.dataset.source = 'jin10';
        nwRecycled.innerHTML = '<span class="newswire-item__time">10:00:01</span><span class="newswire-item__source">jin10</span><span class="newswire-item__title">Unrelated Oil Inventory</span>';
        newswireList.append(nwMatch, nwRecycled);

        const archiveList = document.getElementById('archive-list');
        const archItem = document.createElement('div');
        archItem.className = 'archive-item archive-item--snoozed';
        archItem.dataset.title = 'Snoozed Shopping Cart';
        archItem.dataset.url = 'https://shop.example.com/cart';
        archItem.innerHTML = '<div class="archive-item-content"><span class="archive-item-title">Snoozed Shopping Cart</span></div>';
        archiveList.appendChild(archItem);

        const searchBox = document.getElementById('search-box');
        searchBox.value = 'Alpha';
        await searchManager.handleSearch();

        expect(nwMatch.classList.contains('hidden')).toBe(false);
        expect(nwRecycled.classList.contains('hidden')).toBe(true);
        expect(archItem.classList.contains('hidden')).toBe(true);

        // Simulate row recycling / kind transition stripping '.hidden' via className assignment
        nwRecycled.className = 'newswire-item newswire-item--p0';
        nwRecycled.dataset.title = 'Recycled Non-Matching Headline';
        nwRecycled.querySelector('.newswire-item__title').textContent = 'Recycled Non-Matching Headline';

        archItem.className = 'archive-item';

        // Trigger dynamic section refilter via public DOM event contract (120ms debounce)
        document.dispatchEvent(new CustomEvent('sectionContentRerendered', { detail: { section: 'newswire' } }));
        await new Promise((resolve) => setTimeout(resolve, 160));

        expect(nwRecycled.classList.contains('hidden')).toBe(true);
        expect(archItem.classList.contains('hidden')).toBe(true);
        expect(nwMatch.classList.contains('hidden')).toBe(false);
    });

    it('PR #270 #8 (searchManager): restores collapsed audio indicator badges on playing tab groups and other-window folders when clearing search', async () => {
        const tabs = [
            {
                id: 801,
                windowId: 1,
                groupId: 55,
                title: 'Lo-Fi Radio Stream',
                url: 'https://radio.example.com',
                active: false,
                audible: true,
                mutedInfo: { muted: false },
            },
        ];
        const groups = [
            { id: 55, windowId: 1, title: 'Music', color: 'blue', collapsed: true },
        ];
        tabRenderer.renderTabsAndGroups(tabs, groups, { onAddToGroupClick: () => {} });

        const otherWindows = [
            {
                id: 2,
                type: 'normal',
                incognito: false,
                tabs: [
                    {
                        id: 901,
                        windowId: 2,
                        groupId: -1,
                        title: 'Podcast Stream',
                        url: 'https://podcast.example.com',
                        active: true,
                        audible: true,
                        mutedInfo: { muted: false },
                    },
                ],
            },
        ];
        otherWindowRenderer.renderOtherWindowsSection(otherWindows, 1, [], { currentWindowIncognito: false });

        const groupHeader = document.querySelector('#tab-list .tab-group-header');
        const groupBadge = groupHeader.querySelector('.group-audio-indicator');
        const winFolder = document.querySelector('#other-windows-list .window-folder');
        const winBadge = winFolder.querySelector('.group-audio-indicator');

        expect(groupBadge.classList.contains('hidden')).toBe(false);
        expect(winBadge.classList.contains('hidden')).toBe(false);

        // Simulate user expanding the other-window folder before searching (which hides winBadge)
        winFolder.click();
        expect(winBadge.classList.contains('hidden')).toBe(true);

        // Active search matches both playing tabs -> expands group & window folder, hiding collapsed badges
        const searchBox = document.getElementById('search-box');
        searchBox.value = 'Stream';
        await searchManager.handleSearch();
        expect(groupBadge.classList.contains('hidden')).toBe(true);
        expect(winBadge.classList.contains('hidden')).toBe(true);

        // Clear search -> both group (data-collapsed="true") and window folder collapse, immediately restoring audio badges!
        searchBox.value = '';
        await searchManager.handleSearch();
        expect(groupBadge.classList.contains('hidden')).toBe(false);
        expect(winBadge.classList.contains('hidden')).toBe(false);
    });
});

describe('Spotlight dataProvider — session corpus caching, invalidation, and 100% BASE parity', () => {
    beforeEach(async () => {
        setupMockDomAndChrome();
        searchContext.setOriginWindowId(10);

        chrome.tabs.query = jest.fn(async () => [
            { id: 1, windowId: 20, title: 'Legacy Git Mirror', url: 'https://mirror.example.com/git', active: false, lastAccessed: 1000 },
            { id: 2, windowId: 10, title: 'GitHub Pull Requests', url: 'https://github.com/pulls', active: true, lastAccessed: Date.now() },
            { id: 3, windowId: 10, title: 'Spotlight Self', url: 'chrome-extension://test-ext-id/spotlight.html', active: false },
        ]);

        chrome.readingList.query = jest.fn(async () => [
            { title: 'Git Internals Deep Dive', url: 'https://git-scm.com/book', hasBeenRead: false },
        ]);

        const tree = [{
            id: '0',
            children: [{
                id: '1',
                title: 'Bookmarks Bar',
                children: [
                    { id: 'b1', parentId: '1', title: 'Random Blog about legit tips', url: 'https://blog.example.com/post' },
                    { id: 'b2', parentId: '1', title: 'GitHub', url: 'https://github.com' },
                    { id: 'b3', parentId: '1', title: 'Tagged Dev Reference', url: 'https://devdocs.io/javascript' },
                ],
            }],
        }];
        chrome.bookmarks.getTree = jest.fn((cb) => {
            if (cb) cb(tree);
            return Promise.resolve(tree);
        });
        localStore.tags = { t1: { id: 't1', name: 'Dev', color: 'blue', createdAt: 1 } };
        localStore.bookmarkTags = { b3: ['t1'] };

        await stateManager.buildBookmarkCache();
        await tagManager.initTags();
        dataProvider.invalidateSpotlightCorpus('all');
    });

    it('caches candidate corpus across consecutive keystrokes with zero redundant Chrome IPC and matches BASE ranking', async () => {
        const queries = ['', 'g', 'gi', 'git', 'gith', 'githu', 'github'];
        let emptyGroups = [];
        let lastGroups = [];
        for (const q of queries) {
            const res = await dataProvider.searchAll(q);
            if (q === '') emptyGroups = res;
            lastGroups = res;
        }

        // Across 7 consecutive keystrokes, Chrome IPC was invoked ONLY ONCE!
        expect(chrome.tabs.query).toHaveBeenCalledTimes(1);
        expect(chrome.readingList.query).toHaveBeenCalledTimes(1);
        expect(chrome.bookmarks.getTree).toHaveBeenCalledTimes(1);

        // Empty query preserves chrome.tabs.query natural order (tab-1 before active origin-window tab-2)
        // and excludes Spotlight's own spotlight.html tab!
        const emptyTabGroup = emptyGroups.find((g) => g.type === 'tab');
        expect(emptyTabGroup.items.map((i) => i.id)).toEqual(['tab-1', 'tab-2']);

        // Match-position ranking parity with BASE ('git' at index 0 in 'GitHub' beats index 20 in 'Random Blog about legit tips')
        const gitGroups = await dataProvider.searchAll('git');
        const bmGroup = gitGroups.find((g) => g.type === 'bookmark');
        expect(bmGroup.items.map((i) => i.id)).toEqual(['bookmark-b2', 'bookmark-b1']);

        // In tabs, 'GitHub Pull Requests' (index 0) beats 'Legacy Git Mirror' (index 7)
        const tabGroup = gitGroups.find((g) => g.type === 'tab');
        expect(tabGroup.items.map((i) => i.id)).toEqual(['tab-2', 'tab-1']);

        // Verify 'github' still matched tab-2 & bookmark-b2 with zero extra IPC
        expect(lastGroups.some((g) => g.type === 'tab')).toBe(true);
        expect(lastGroups.some((g) => g.type === 'bookmark')).toBe(true);
        expect(chrome.tabs.query).toHaveBeenCalledTimes(1);

        // Verify tag:dev scoping uses indexed bookmarks without triggering extra tab/readingList IPC
        const tagGroups = await dataProvider.searchAll('tag:dev');
        expect(tagGroups).toHaveLength(1);
        expect(tagGroups[0].type).toBe('bookmark');
        expect(tagGroups[0].items.map((i) => i.id)).toEqual(['bookmark-b3']);
        expect(chrome.tabs.query).toHaveBeenCalledTimes(1);
    });

    it('produces 100% identical results and top-8 ordering to BASE c96a0e4 across multi-word, single-word, CJK, and regex special chars', async () => {
        const tabsFixture = [
            { id: 10, windowId: 2, title: 'Background Docs', url: 'https://docs.example.com/intro', active: false },
            { id: 11, windowId: 10, title: 'Currently Viewing Active Tab', url: 'https://active.example.com', active: true },
            { id: 12, windowId: 10, title: 'Git Book Guide', url: 'https://guides.example.com/read', active: false },
            { id: 13, windowId: 10, title: 'C++ (v2) [test].* Spec', url: 'https://cpp.example.com', active: false },
            { id: 14, windowId: 10, title: '繁體中文 重點：測試筆記', url: 'https://notes.example.tw/zh', active: false },
        ];
        const bookmarksFixture = [
            { id: 'bm1', parentId: '1', title: 'Git documentation', url: 'https://git-scm.com/docs' },
            { id: 'bm2', parentId: '1', title: 'Gitea self-hosted', url: 'https://gitea.io' },
            { id: 'bm3', parentId: '1', title: 'Gitpod cloud IDE', url: 'https://gitpod.io' },
            { id: 'bm4', parentId: '1', title: 'GitHub', url: 'https://github.com' },
            { id: 'bm5', parentId: '1', title: 'GitLab', url: 'https://gitlab.com' },
            { id: 'bm6', parentId: '1', title: 'GitKraken client', url: 'https://gitkraken.com' },
            { id: 'bm7', parentId: '1', title: 'Learn Git Branching', url: 'https://learngitbranching.js.org' },
            { id: 'bm8', parentId: '1', title: 'Digital Ocean Git Tutorial', url: 'https://digitalocean.com/git' },
            { id: 'bm9', parentId: '1', title: 'Awesome Pro Git Book Online', url: 'https://git-scm.com/book/en/v2' },
            { id: 'bm10', parentId: '1', title: 'Book of Shaders', url: 'https://thebookofshaders.com/git-mirror' },
        ];

        chrome.tabs.query = jest.fn(async () => tabsFixture);
        const tree = [{ id: '0', children: [{ id: '1', title: 'Bookmarks Bar', children: bookmarksFixture }] }];
        chrome.bookmarks.getTree = jest.fn((cb) => { if (cb) cb(tree); return Promise.resolve(tree); });
        await stateManager.buildBookmarkCache();
        dataProvider.invalidateSpotlightCorpus('all');

        // Reference BASE scoreFilter implementation from c96a0e4
        const baseScoreFilter = (items, q, getHaystack) => {
            if (!q) return items.slice(0, 8);
            const scored = [];
            for (const item of items) {
                const hay = (getHaystack(item) || '').toLowerCase();
                const idx = hay.indexOf(q);
                if (idx >= 0) scored.push({ item, score: idx });
            }
            scored.sort((a, b) => a.score - b.score);
            return scored.slice(0, 8).map((s) => s.item);
        };

        const testQueries = [
            '',
            '   ',
            'git',
            'book git',
            'git book',
            'c++ (v2) [test].*',
            '繁體中文',
            '重點：測試',
            'shaders.com/git',
        ];

        for (const rawQuery of testQueries) {
            const q = rawQuery.trim().toLowerCase();
            const groups = await dataProvider.searchAll(rawQuery);
            const actualTabIds = (groups.find((g) => g.type === 'tab')?.items || []).map((i) => i.id);
            const actualBmIds = (groups.find((g) => g.type === 'bookmark')?.items || []).map((i) => i.id);

            const expectedTabIds = baseScoreFilter(tabsFixture, q, (t) => `${t.title || ''} ${t.url || ''}`)
                .map((t) => `tab-${t.id}`);
            const expectedBmIds = baseScoreFilter(bookmarksFixture, q, (b) => `${b.title || ''} ${b.url || ''}`)
                .map((b) => `bookmark-${b.id}`);

            expect(actualTabIds).toEqual(expectedTabIds);
            expect(actualBmIds).toEqual(expectedBmIds);
        }

        // Specifically verify 'book git' does NOT match split-word AND items!
        const bookGitGroups = await dataProvider.searchAll('book git');
        expect(bookGitGroups).toEqual([]);
    });

    it('selectively invalidates on tabs.onUpdated / tabs.onReplaced and invalidates query memo after TTL expiry via corpusBuildEpoch', async () => {
        let currentTabs = [
            { id: 5, windowId: 10, title: 'Prerender Target Git Page', url: 'https://git.example.com/page', active: true },
        ];
        chrome.tabs.query = jest.fn(async () => currentTabs);
        dataProvider.invalidateSpotlightCorpus('all');

        const initial = await dataProvider.searchAll('git');
        expect(initial.find((g) => g.type === 'tab')?.items.map((i) => i.id)).toEqual(['tab-5']);
        expect(chrome.tabs.query).toHaveBeenCalledTimes(1);
        expect(chrome.readingList.query).toHaveBeenCalledTimes(1);

        // 1. chrome.tabs.onReplaced replaces tab 5 -> tab 105 (prerender / instant navigation)
        currentTabs = [
            { id: 105, windowId: 10, title: 'Prerender Target Git Page', url: 'https://git.example.com/page', active: true },
        ];
        tabsEvents.onReplaced.emit(105, 5);

        const afterReplace = await dataProvider.searchAll('git');
        const replacedTabItems = afterReplace.find((g) => g.type === 'tab')?.items || [];
        expect(replacedTabItems.map((i) => i.id)).toEqual(['tab-105']);
        expect(chrome.tabs.query).toHaveBeenCalledTimes(2);
        expect(chrome.readingList.query).toHaveBeenCalledTimes(1); // readingList stays cached!

        await replacedTabItems[0].handler();
        expect(chrome.tabs.update).toHaveBeenCalledWith(105, { active: true });

        // 2. Simulate silent change + TTL expiry (> 10_000ms) with identical corpus length (1 tab):
        //    corpusBuildEpoch MUST invalidate sessionQueryCache so stale 'tab-105' memo is never served!
        const baseNow = Date.now();
        const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(baseNow + 15_000);
        try {
            currentTabs = [
                { id: 205, windowId: 10, title: 'TTL Refreshed Git Page', url: 'https://git.example.com/ttl', active: true },
            ];
            const afterTtl = await dataProvider.searchAll('git');
            expect(chrome.tabs.query).toHaveBeenCalledTimes(3);
            expect(afterTtl.find((g) => g.type === 'tab')?.items.map((i) => i.id)).toEqual(['tab-205']);
        } finally {
            nowSpy.mockRestore();
        }
    });

    it('refreshes the warm tabs corpus on tabs.onUpdated, onCreated and onRemoved', async () => {
        let currentTabs = [
            { id: 7, windowId: 10, title: 'Git Original Title', url: 'https://git.example.com/one', active: false },
        ];
        chrome.tabs.query = jest.fn(async () => currentTabs);
        dataProvider.invalidateSpotlightCorpus('all');
        const gitTabTitles = async () =>
            ((await dataProvider.searchAll('git')).find((g) => g.type === 'tab')?.items || []).map((i) => i.title);

        expect(await gitTabTitles()).toEqual(['Git Original Title']);

        currentTabs = [{ ...currentTabs[0], title: 'Git Renamed Title' }];
        tabsEvents.onUpdated.emit(7, { title: 'Git Renamed Title' }, currentTabs[0]);
        expect(await gitTabTitles()).toEqual(['Git Renamed Title']);

        const created = { id: 8, windowId: 10, title: 'Git New Tab', url: 'https://git.example.com/two', active: false };
        currentTabs = [...currentTabs, created];
        tabsEvents.onCreated.emit(created);
        expect(await gitTabTitles()).toEqual(['Git Renamed Title', 'Git New Tab']);

        currentTabs = [created];
        tabsEvents.onRemoved.emit(7, { windowId: 10, isWindowClosing: false });
        expect(await gitTabTitles()).toEqual(['Git New Tab']);
        expect(chrome.tabs.query).toHaveBeenCalledTimes(4);
    });

    it('keeps prefix-narrowed warm results identical to cold results on a > 32-entry corpus, including non-prefix transitions', async () => {
        const words = ['Alpha Report', 'Beta Notes', 'Gamma alpha mix'];
        const manyTabs = Array.from({ length: 60 }, (_, i) => ({
            id: 1000 + i,
            windowId: 10,
            title: `${words[i % 3]} ${i}`,
            url: `https://site${i}.example.com/${words[i % 3].split(' ')[0].toLowerCase()}`,
            active: false,
        }));
        chrome.tabs.query = jest.fn(async () => manyTabs);
        const tabIds = (groups) => (groups.find((g) => g.type === 'tab')?.items || []).map((i) => i.id);

        // 'al' -> 'bet' and 'be' -> 'gam' are longer queries that do NOT extend the previous one,
        // so they must not be answered from the previous prefix's narrowed subset. Every query is
        // distinct: a repeated query is served from the memo and would skip the narrowing path.
        const sequence = ['a', 'al', 'bet', 'be', 'gam', 'gamma', 'not', 'notes 1', 'mix'];
        const cold = new Map();
        for (const q of sequence) {
            dataProvider.invalidateSpotlightCorpus('all');
            cold.set(q, tabIds(await dataProvider.searchAll(q)));
        }
        expect(cold.get('bet').length).toBeGreaterThan(0);
        expect(cold.get('gam').length).toBeGreaterThan(0);

        dataProvider.invalidateSpotlightCorpus('all');
        for (const q of sequence) {
            expect({ q, ids: tabIds(await dataProvider.searchAll(q)) }).toEqual({ q, ids: cold.get(q) });
        }
    });
});

describe('spotlightController — O(1) keyboard selection movement and keyed row reuse', () => {
    beforeEach(async () => {
        setupMockDomAndChrome();
        chrome.tabs.query = jest.fn(async () =>
            Array.from({ length: 8 }, (_, i) => ({
                id: 500 + i,
                windowId: 1,
                title: `Project Tab ${i}`,
                url: `https://project.dev/tab/${i}`,
                favIconUrl: 'https://project.dev/favicon.ico',
                active: i === 0,
            }))
        );
        await spotlightController.initSpotlight();
    });

    it('updates ONLY outgoing and incoming active rows in O(1) on ArrowDown/ArrowUp and reuses DOM row elements across refreshes', async () => {
        const resultsEl = document.getElementById('spotlight-results');
        const inputEl = document.getElementById('spotlight-input');
        const rows = Array.from(resultsEl.querySelectorAll('.cmd-palette-row'));
        expect(rows.length).toBeGreaterThanOrEqual(8);

        expect(rows[0].classList.contains('active')).toBe(true);
        expect(rows[0].getAttribute('aria-selected')).toBe('true');

        // Attach mutation counters to every row's setAttribute to prove O(1) touches (only 2 rows mutated!)
        let totalSetAttrCalls = 0;
        const origSetAttribute = Element.prototype.setAttribute;
        const setAttrSpy = jest.spyOn(Element.prototype, 'setAttribute').mockImplementation(function (name, val) {
            if (this.classList && this.classList.contains('cmd-palette-row')) {
                totalSetAttrCalls++;
            }
            return origSetAttribute.call(this, name, val);
        });

        try {
            // ArrowDown: 0 -> 1 (must touch ONLY row 0 and row 1 = 2 setAttribute('aria-selected') calls!)
            inputEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
            expect(rows[0].classList.contains('active')).toBe(false);
            expect(rows[1].classList.contains('active')).toBe(true);
            expect(inputEl.getAttribute('aria-activedescendant')).toBe('spotlight-row-1');
            expect(totalSetAttrCalls).toBe(2);

            // ArrowUp: 1 -> 0 (again ONLY 2 row setAttribute calls)
            totalSetAttrCalls = 0;
            inputEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
            expect(rows[0].classList.contains('active')).toBe(true);
            expect(rows[1].classList.contains('active')).toBe(false);
            expect(totalSetAttrCalls).toBe(2);

            // ArrowUp at top boundary (0 -> 0): true O(1) no-op (0 calls!)
            totalSetAttrCalls = 0;
            inputEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
            expect(totalSetAttrCalls).toBe(0);
        } finally {
            setAttrSpy.mockRestore();
        }

        // Verify keyed DOM element & favicon <img> identity preservation across query filter refresh
        const projectTabRowBefore = rows.find((r) => r.textContent.includes('Project Tab 3'));
        const faviconImgBefore = projectTabRowBefore.querySelector('img');
        expect(faviconImgBefore).not.toBeNull();

        inputEl.value = 'Project Tab 3';
        await spotlightController.refresh();

        const projectTabRowAfter = resultsEl.querySelector('.cmd-palette-row');
        expect(projectTabRowAfter).toBe(projectTabRowBefore);
        expect(projectTabRowAfter.querySelector('img')).toBe(faviconImgBefore);
    });

    it('supports cross-platform Ctrl+N/Ctrl+P and PageDown/PageUp while keeping action rows free of shortcut badges', async () => {
        window.close = jest.fn();
        const inputEl = document.getElementById('spotlight-input');
        const resultsEl = document.getElementById('spotlight-results');
        const rows = Array.from(resultsEl.querySelectorAll('.cmd-palette-row'));
        expect(rows.length).toBeGreaterThanOrEqual(6);

        // Action row (index 0) has no subtitle -> querySelector('.cmd-palette-subtitle') must be null!
        expect(rows[0].querySelector('.cmd-palette-subtitle')).toBeNull();
        expect(rows[0].querySelector('.cmd-palette-shortcut')).toBeNull();

        inputEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true }));
        expect(rows[1].classList.contains('active')).toBe(true);

        inputEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true }));
        expect(rows[6].classList.contains('active')).toBe(true);

        inputEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, bubbles: true }));
        expect(rows[5].classList.contains('active')).toBe(true);

        // Alt+2 must NOT trigger unrequested quick-jump or close Spotlight
        const alt2 = new KeyboardEvent('keydown', { key: '2', code: 'Numpad2', altKey: true, bubbles: true, cancelable: true });
        inputEl.dispatchEvent(alt2);
        expect(alt2.defaultPrevented).toBe(false);
        expect(rows[5].classList.contains('active')).toBe(true);
        expect(window.close).not.toHaveBeenCalled();

        inputEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true }));
        expect(rows[0].classList.contains('active')).toBe(true);
    });

    it('executes the clicked row rather than the active one, and updates reused rows in place', async () => {
        window.close = jest.fn();
        const inputEl = document.getElementById('spotlight-input');
        const resultsEl = document.getElementById('spotlight-results');
        const rowWithTitle = (title) => Array.from(resultsEl.querySelectorAll('.cmd-palette-row'))
            .find((r) => r.querySelector('.cmd-palette-title')?.textContent === title);

        inputEl.value = 'Project Tab';
        await spotlightController.refresh();
        const rows = Array.from(resultsEl.querySelectorAll('.cmd-palette-row'));
        expect(rows[0].classList.contains('active')).toBe(true);

        // A reused row must pick up a renamed title and a new favicon.
        const rowBefore = rowWithTitle('Project Tab 3');
        expect(rowBefore).toBeDefined();
        const baseQuery = chrome.tabs.query.getMockImplementation();
        chrome.tabs.query = jest.fn(async () => (await baseQuery()).map((t) => (t.id === 503
            ? { ...t, title: 'Project Tab 3 Renamed', favIconUrl: 'https://project.dev/new-icon.png' }
            : t)));
        tabsEvents.onUpdated.emit(503, { title: 'Project Tab 3 Renamed' }, { id: 503 });
        await spotlightController.refresh();

        const rowAfter = rowWithTitle('Project Tab 3 Renamed');
        expect(rowAfter).toBe(rowBefore);
        expect(rowAfter.querySelector('img')?.getAttribute('src')).toBe('https://project.dev/new-icon.png');

        // Clicking a non-active row runs that row's handler.
        expect(rowAfter.classList.contains('active')).toBe(false);
        rowAfter.querySelector('.cmd-palette-title').click();
        for (let i = 0; i < 10 && window.close.mock.calls.length === 0; i++) {
            await new Promise((r) => setTimeout(r, 0));
        }
        expect(chrome.tabs.update).toHaveBeenCalledWith(503, { active: true });
        expect(chrome.tabs.update).not.toHaveBeenCalledWith(500, { active: true });
        expect(window.close).toHaveBeenCalled();
    });
});

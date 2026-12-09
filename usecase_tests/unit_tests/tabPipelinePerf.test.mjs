/**
 * @jest-environment jsdom
 *
 * Comprehensive unit & regression tests for the Tab Pipeline performance overhaul:
 * - Keyed DOM node identity & minimal mutation reconciliation (`tabRenderer`, `splitViewRenderer`, `reconcileChildren`)
 * - Keyed multi-window DOM reconciliation & reference-safe delegation (`otherWindowRenderer`)
 * - Idempotent O(1) SortableJS lifecycle & disconnected container pruning (`dragDropManager`)
 * - Frame/hidden-safe IPC coalescing, scope escalation, instant `onActivated`, and
 *   wasted bookmark-rebuild elimination (`tabUpdateScheduler` & `sidepanel.js`).
 */
import { jest } from '@jest/globals';
import * as tabRenderer from '../../modules/ui/tabRenderer.js';
import * as otherWindowRenderer from '../../modules/ui/otherWindowRenderer.js';
import * as dragDrop from '../../modules/dragDropManager.js';
import { reconcileChildrenFast } from '../../modules/utils/domUtils.js';
import { createTabUpdateScheduler, normalizeTabUpdateOptions } from '../../modules/ui/tab/tabUpdateScheduler.js';
import { suppressAnchorTitle, restoreAnchorTitle } from '../../modules/ui/hoverTooltip.js';

function installChromeMock() {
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
        bookmarksOnRemoved: [],
        bookmarksOnChanged: [],
        bookmarksOnCreated: [],
        bookmarksOnMoved: [],
        storageOnChanged: [],
        sessionOnChanged: [],
        runtimeOnMessage: [],
    };

    const makeEvent = (bucket) => ({
        addListener: (fn) => { bucket.push(fn); },
        removeListener: (fn) => {
            const idx = bucket.indexOf(fn);
            if (idx >= 0) bucket.splice(idx, 1);
        },
    });

    const localStore = {};
    const syncStore = {};
    const sessionStore = {};

    const makeArea = (store) => ({
        get: jest.fn((keys, cb) => {
            let res = {};
            if (!keys) {
                res = { ...store };
            } else if (typeof keys === 'string') {
                if (keys in store) res[keys] = store[keys];
            } else if (Array.isArray(keys)) {
                for (const k of keys) {
                    if (k in store) res[k] = store[k];
                }
            } else if (typeof keys === 'object') {
                res = { ...keys, ...store };
            }
            if (cb) cb(res);
            return Promise.resolve(res);
        }),
        set: jest.fn((items, cb) => {
            Object.assign(store, items);
            if (cb) cb();
            return Promise.resolve();
        }),
        remove: jest.fn((keys, cb) => {
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) delete store[k];
            if (cb) cb();
            return Promise.resolve();
        }),
    });

    const chromeMock = {
        windows: {
            WINDOW_ID_CURRENT: -2,
            getCurrent: jest.fn(async () => ({ id: 1, incognito: false, type: 'normal' })),
            getAll: jest.fn(async () => [{ id: 1, incognito: false, type: 'normal', tabs: [] }]),
            create: jest.fn(async (opts) => ({ id: 99, tabs: [] })),
            update: jest.fn(async (id, opts) => ({ id, ...opts })),
            onCreated: makeEvent(listeners.windowsOnCreated),
            onRemoved: makeEvent(listeners.windowsOnRemoved),
        },
        tabs: {
            query: jest.fn(async () => []),
            get: jest.fn(async (id) => ({ id, index: 0, windowId: 1, title: 'Tab', url: 'https://example.com' })),
            create: jest.fn(async (opts) => ({ id: 500, windowId: 1, ...opts })),
            update: jest.fn(async (id, opts) => ({ id, ...opts })),
            remove: jest.fn(async () => {}),
            move: jest.fn(async () => {}),
            group: jest.fn(async () => 10),
            ungroup: jest.fn(async () => {}),
            onCreated: makeEvent(listeners.tabsOnCreated),
            onActivated: makeEvent(listeners.tabsOnActivated),
            onMoved: makeEvent(listeners.tabsOnMoved),
            onAttached: makeEvent(listeners.tabsOnAttached),
            onDetached: makeEvent(listeners.tabsOnDetached),
            onRemoved: makeEvent(listeners.tabsOnRemoved),
            onUpdated: makeEvent(listeners.tabsOnUpdated),
        },
        tabGroups: {
            query: jest.fn(async () => []),
            update: jest.fn(async (id, opts) => ({ id, ...opts })),
            move: jest.fn(async () => {}),
            onCreated: makeEvent(listeners.tabGroupsOnCreated),
            onUpdated: makeEvent(listeners.tabGroupsOnUpdated),
            onRemoved: makeEvent(listeners.tabGroupsOnRemoved),
            onMoved: makeEvent(listeners.tabGroupsOnMoved),
        },
        bookmarks: {
            getTree: jest.fn((cb) => {
                const tree = [{ id: '0', children: [{ id: '1', title: 'Bookmarks Bar', children: [] }] }];
                if (cb) cb(tree);
                return Promise.resolve(tree);
            }),
            getChildren: jest.fn((id, cb) => { if (cb) cb([]); return Promise.resolve([]); }),
            get: jest.fn((id, cb) => { if (cb) cb([]); return Promise.resolve([]); }),
            getSubTree: jest.fn((id, cb) => { if (cb) cb([]); return Promise.resolve([]); }),
            search: jest.fn((q, cb) => { if (cb) cb([]); return Promise.resolve([]); }),
            create: jest.fn(async (opts) => ({ id: 'bm_new', ...opts })),
            update: jest.fn(async (id, opts) => ({ id, ...opts })),
            move: jest.fn(async (id, opts) => ({ id, ...opts })),
            remove: jest.fn((id, cb) => { if (cb) cb(); return Promise.resolve(); }),
            removeTree: jest.fn((id, cb) => { if (cb) cb(); return Promise.resolve(); }),
            onRemoved: makeEvent(listeners.bookmarksOnRemoved),
            onChanged: makeEvent(listeners.bookmarksOnChanged),
            onCreated: makeEvent(listeners.bookmarksOnCreated),
            onMoved: makeEvent(listeners.bookmarksOnMoved),
        },
        storage: {
            local: makeArea(localStore),
            sync: makeArea(syncStore),
            session: {
                ...makeArea(sessionStore),
                onChanged: makeEvent(listeners.sessionOnChanged),
            },
            onChanged: makeEvent(listeners.storageOnChanged),
        },
        i18n: {
            getMessage: jest.fn((key) => key),
            getUILanguage: jest.fn(() => 'en'),
        },
        runtime: {
            lastError: null,
            getURL: jest.fn((p) => `chrome-extension://test/${p}`),
            getManifest: jest.fn(() => ({ version: '1.17.1' })),
            sendMessage: jest.fn(async () => ({})),
            openOptionsPage: jest.fn(async () => {}),
            onMessage: makeEvent(listeners.runtimeOnMessage),
        },
        readingList: {
            query: jest.fn(async () => []),
            onEntryAdded: makeEvent([]),
            onEntryRemoved: makeEvent([]),
            onEntryUpdated: makeEvent([]),
        },
        alarms: {
            getAll: jest.fn(async () => []),
            clear: jest.fn(async () => true),
            create: jest.fn(),
            onAlarm: makeEvent([]),
        },
    };

    globalThis.chrome = chromeMock;
    return { chromeMock, listeners, localStore, syncStore, sessionStore };
}

function setupBaseDOM() {
    document.body.innerHTML = `
        <div id="workspace-row"><button id="workspace-switch-btn"><span class="workspace-switch-label"></span></button><span id="drive-sync-badge" hidden></span></div>
        <div id="pinned-window-bar" class="hidden"><span id="pinned-window-bar-label"></span><button id="pinned-window-merge-btn"></button><button id="pinned-window-more-btn"></button><button id="pinned-window-unpin-btn"></button></div>
        <div id="search-container">
            <div class="search-top-row">
                <input type="text" id="search-box" value="" />
                <button id="clear-search-btn" class="hidden"></button>
                <button id="settings-toggle"></button>
            </div>
            <div id="search-history-bar" class="hidden"></div>
            <div id="search-result-count" class="hidden"></div>
            <button id="pin-search-window-btn" class="hidden"></button>
        </div>
        <div id="no-search-results" class="hidden"><div class="no-results-icon"></div><button id="clear-search-cta"></button></div>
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
                <select id="reading-list-sort"><option value="date-newest"></option></select>
                <button id="clear-all-read-btn" class="hidden"></button>
                <div id="reading-list"></div>
            </div>
            <section id="bookmarks-section" class="panel-section" data-section-id="bookmarks">
                <button id="bookmark-tools-btn"></button>
                <div id="bookmark-list"></div>
            </section>
            <section id="archive-section" class="panel-section hidden" data-section-id="archive">
                <button id="archive-toggle" aria-expanded="true"></button>
                <span id="archive-count-badge" class="hidden"></span>
                <button id="archive-clear-btn" class="hidden"></button>
                <div id="archive-list"></div>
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

let env = installChromeMock();
setupBaseDOM();

describe('reconcileChildrenFast — zero-detach minimal DOM child reconciliation', () => {
    it('performs zero DOM mutations when child order is unchanged', () => {
        const container = document.createElement('div');
        const items = [1, 2, 3, 4].map((n) => {
            const el = document.createElement('div');
            el.dataset.id = String(n);
            return el;
        });
        reconcileChildrenFast(container, items);
        expect(Array.from(container.children)).toEqual(items);

        let mutations = 0;
        const observer = new MutationObserver((records) => { mutations += records.length; });
        observer.observe(container, { childList: true });

        reconcileChildrenFast(container, items);
        mutations += observer.takeRecords().length;
        observer.disconnect();
        expect(mutations).toBe(0);
    });

    it('removes a closed leading item without detaching or re-inserting surviving siblings', () => {
        const container = document.createElement('div');
        const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((id) => {
            const el = document.createElement('div');
            el.id = id;
            return el;
        });
        reconcileChildrenFast(container, [a, b, c, d]);

        const removedIds = [];
        const addedIds = [];
        const collect = (records) => {
            for (const r of records) {
                r.removedNodes.forEach((n) => removedIds.push(n.id));
                r.addedNodes.forEach((n) => addedIds.push(n.id));
            }
        };
        const observer = new MutationObserver(collect);
        observer.observe(container, { childList: true });

        reconcileChildrenFast(container, [b, c, d]);
        collect(observer.takeRecords());
        observer.disconnect();

        expect(Array.from(container.children)).toEqual([b, c, d]);
        expect(removedIds).toEqual(['a']);
        expect(addedIds).toEqual([]); // b, c, d were NEVER detached & re-added!
    });

    it('handles head-to-tail, tail-to-head, interior shuffles, and empty clearing accurately', () => {
        const container = document.createElement('div');
        const nodes = [0, 1, 2, 3, 4].map((i) => {
            const el = document.createElement('span');
            el.textContent = String(i);
            return el;
        });

        reconcileChildrenFast(container, nodes);
        // Move first to last -> single node moved
        reconcileChildrenFast(container, [nodes[1], nodes[2], nodes[3], nodes[4], nodes[0]]);
        expect(Array.from(container.children)).toEqual([nodes[1], nodes[2], nodes[3], nodes[4], nodes[0]]);

        // Move last back to first
        reconcileChildrenFast(container, nodes);
        expect(Array.from(container.children)).toEqual(nodes);

        // Arbitrary shuffle + new insertion + deletion
        const fresh = document.createElement('span');
        fresh.textContent = 'fresh';
        const shuffled = [nodes[3], fresh, nodes[1], nodes[4]];
        reconcileChildrenFast(container, shuffled);
        expect(Array.from(container.children)).toEqual(shuffled);

        // Clear to empty
        reconcileChildrenFast(container, []);
        expect(container.childElementCount).toBe(0);
    });
});

describe('tabRenderer & splitViewRenderer — keyed DOM reuse, click & focus stability', () => {
    beforeEach(() => {
        env = installChromeMock();
        setupBaseDOM();
        tabRenderer.resetTabListeners();
        restoreAnchorTitle();
    });

    const makeTabs = () => ([
        { id: 101, windowId: 1, groupId: -1, title: 'Docs', url: 'https://docs.example.com', favIconUrl: 'https://docs.example.com/icon.png', active: true, audible: false, mutedInfo: { muted: false } },
        { id: 102, windowId: 1, groupId: 10, title: 'Repo PR', url: 'https://github.com/org/repo', favIconUrl: '', active: false, audible: true, mutedInfo: { muted: false } },
        { id: 103, windowId: 1, groupId: 10, title: 'CI Build', url: 'https://ci.example.com', favIconUrl: '', active: false, audible: false, mutedInfo: { muted: false } },
    ]);
    const makeGroups = () => ([
        { id: 10, windowId: 1, title: 'Engineering', color: 'blue', collapsed: false },
    ]);

    it('preserves exact HTMLElement references across updates and skips untouched DOM subtrees', () => {
        const tabs1 = makeTabs();
        const groups1 = makeGroups();
        tabRenderer.renderTabsAndGroups(tabs1, groups1, { onAddToGroupClick: () => {} });

        const el101 = tabRenderer.getTabElementsCache().get(101);
        const el102 = tabRenderer.getTabElementsCache().get(102);
        const el103 = tabRenderer.getTabElementsCache().get(103);
        const hdr10 = tabRenderer.getGroupHeaderElementsCache().get(10);
        const closeBtn102 = el102.querySelector('.close-btn');
        const audioBtn102 = el102.querySelector('.tab-audio-btn');

        // Observe untouched row 101 while row 103 updates its title
        let untouchedRowMutations = 0;
        const observer = new MutationObserver((records) => { untouchedRowMutations += records.length; });
        observer.observe(el101, { attributes: true, childList: true, subtree: true, characterData: true });

        const tabs2 = makeTabs();
        tabs2[2] = { ...tabs2[2], title: 'CI Build — Passed' };
        tabRenderer.renderTabsAndGroups(tabs2, makeGroups(), { onAddToGroupClick: () => {} });
        untouchedRowMutations += observer.takeRecords().length;
        observer.disconnect();

        expect(untouchedRowMutations).toBe(0);
        expect(tabRenderer.getTabElementsCache().get(101)).toBe(el101);
        expect(tabRenderer.getTabElementsCache().get(102)).toBe(el102);
        expect(tabRenderer.getTabElementsCache().get(103)).toBe(el103);
        expect(tabRenderer.getGroupHeaderElementsCache().get(10)).toBe(hdr10);
        expect(el102.querySelector('.close-btn')).toBe(closeBtn102);
        expect(el102.querySelector('.tab-audio-btn')).toBe(audioBtn102);
        expect(el103.querySelector('.tab-title').textContent).toBe('CI Build — Passed');
    });

    it('does NOT swallow button clicks when rapid background updates fire between mousedown and click', () => {
        const tabs = makeTabs();
        const groups = makeGroups();
        tabRenderer.renderTabsAndGroups(tabs, groups, { onAddToGroupClick: () => {} });

        const el102 = tabRenderer.getTabElementsCache().get(102);
        const closeBtn = el102.querySelector('.close-btn');

        // User starts pressing close button
        closeBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));

        // Simulate 10 rapid page-loading ticks mutating title, favicon, and audio while mouse is held down
        for (let tick = 0; tick < 10; tick++) {
            const nextTabs = makeTabs();
            nextTabs[1] = {
                ...nextTabs[1],
                title: `Loading step ${tick}`,
                favIconUrl: `https://github.com/icon-${tick}.png`,
                audible: tick % 2 === 0,
            };
            tabRenderer.renderTabsAndGroups(nextTabs, groups, { onAddToGroupClick: () => {} });
        }

        // Button is STILL the exact same connected DOM node, so mouseup -> click succeeds!
        expect(closeBtn.isConnected).toBe(true);
        expect(el102.querySelector('.close-btn')).toBe(closeBtn);

        closeBtn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        closeBtn.click();

        expect(env.chromeMock.tabs.remove).toHaveBeenCalledWith(102);
    });

    it('preserves keyboard focus (document.activeElement) across background updates and tab reordering', () => {
        const tabs = makeTabs();
        const groups = makeGroups();
        tabRenderer.renderTabsAndGroups(tabs, groups, { onAddToGroupClick: () => {} });

        const el103 = tabRenderer.getTabElementsCache().get(103);
        el103.focus();
        expect(document.activeElement).toBe(el103);

        // Another tab updates & tab 103 moves out of group 10 to top-level position 0
        const movedTabs = [
            { ...tabs[2], groupId: -1, title: 'CI Build (Ungrouped)' },
            { ...tabs[0] },
            { ...tabs[1] },
        ];
        tabRenderer.renderTabsAndGroups(movedTabs, groups, { onAddToGroupClick: () => {} });

        expect(document.activeElement).toBe(el103);
        expect(el103.dataset.groupId).toBeUndefined();
    });

    it('applyActiveTabFast updates .active and aria-selected synchronously in O(1) and stays coherent with renderTabsAndGroups', () => {
        const tabs = makeTabs();
        const groups = makeGroups();
        tabRenderer.renderTabsAndGroups(tabs, groups, { onAddToGroupClick: () => {} });

        const el101 = tabRenderer.getTabElementsCache().get(101);
        const el102 = tabRenderer.getTabElementsCache().get(102);
        expect(el101.classList.contains('active')).toBe(true);
        expect(el102.classList.contains('active')).toBe(false);

        // Synchronous O(1) switch before any IPC render
        const applied = tabRenderer.applyActiveTabFast(102);
        expect(applied).toBe(true);
        expect(el101.classList.contains('active')).toBe(false);
        expect(el101.hasAttribute('aria-selected')).toBe(false);
        expect(el102.classList.contains('active')).toBe(true);
        expect(el102.getAttribute('aria-selected')).toBe('true');

        // Trailing render confirming tab 102 is active keeps state 100% consistent
        const confirmedTabs = makeTabs().map((t) => ({ ...t, active: t.id === 102 }));
        tabRenderer.renderTabsAndGroups(confirmedTabs, groups, { onAddToGroupClick: () => {} });
        expect(el102.classList.contains('active')).toBe(true);
        expect(el101.classList.contains('active')).toBe(false);
    });

    it('keeps suppressed hoverNativeTitle fresh mid-hover and reconciles splitView transitions cleanly', () => {
        const tabs = [
            { id: 1, windowId: 1, groupId: -1, splitViewId: 77, title: 'Left Split', url: 'https://a.test', active: true },
            { id: 2, windowId: 1, groupId: -1, splitViewId: 77, title: 'Right Split', url: 'https://b.test', active: false },
        ];
        tabRenderer.renderTabsAndGroups(tabs, [], {});

        const el1 = tabRenderer.getTabElementsCache().get(1);
        const el2 = tabRenderer.getTabElementsCache().get(2);
        expect(el1.classList.contains('in-split-view')).toBe(true);
        expect(el1.parentElement.classList.contains('tab-split-group')).toBe(true);

        suppressAnchorTitle(el1);
        expect(el1.hasAttribute('title')).toBe(false);

        // Update title mid-hover AND dissolve split view + close tab 2
        tabRenderer.renderTabsAndGroups([
            { id: 1, windowId: 1, groupId: -1, splitViewId: -1, title: 'Solo Updated', url: 'https://a.test/new', active: true },
        ], [], {});

        // Exact same HTMLElement reused, split class removed, stashed title updated without restoring native tooltip, closed tab pruned
        expect(tabRenderer.getTabElementsCache().get(1)).toBe(el1);
        expect(tabRenderer.getTabElementsCache().has(2)).toBe(false);
        expect(tabRenderer.getTabCache().has(2)).toBe(false);
        expect(el2.isConnected).toBe(false);
        expect(el1.classList.contains('in-split-view')).toBe(false);
        expect(el1.hasAttribute('title')).toBe(false);
        expect(el1.dataset.hoverNativeTitle).toBe('Solo Updated\nhttps://a.test/new');
    });

    it('retries failed favicons immediately on loading -> complete, after 30s backoff, or on online event; renders stop after 3 retries until the next online event', () => {
        let now = 1_000_000;
        const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
        const iconUrl = 'https://docs.example.com/icon.png';
        try {
            tabRenderer.renderTabsAndGroups([
                { id: 77, windowId: 1, groupId: -1, status: 'loading', title: 'Loading...', url: 'https://docs.example.com', favIconUrl: iconUrl, active: true },
            ], [], {});

            const tabEl = tabRenderer.getTabElementsCache().get(77);
            const img = tabEl.querySelector('.tab-favicon');
            expect(img.getAttribute('src')).toBe(iconUrl);

            // Failure #1 during loading -> fallback icon
            img.dispatchEvent(new Event('error'));
            expect(img.getAttribute('src')).toBe('icons/fallback-favicon.svg');

            // Re-render at status: 'complete' -> immediate retry #1 (clears src first)
            const removeAttrSpy = jest.spyOn(img, 'removeAttribute');
            tabRenderer.renderTabsAndGroups([
                { id: 77, windowId: 1, groupId: -1, status: 'complete', title: 'Docs Ready', url: 'https://docs.example.com', favIconUrl: iconUrl, active: true },
            ], [], {});
            expect(removeAttrSpy).toHaveBeenCalledWith('src');
            expect(img.getAttribute('src')).toBe(iconUrl);

            // Failure #2 while already 'complete' -> no immediate retry at +1s
            img.dispatchEvent(new Event('error'));
            expect(img.getAttribute('src')).toBe('icons/fallback-favicon.svg');
            removeAttrSpy.mockClear();

            now += 1_000;
            tabRenderer.renderTabsAndGroups([
                { id: 77, windowId: 1, groupId: -1, status: 'complete', title: 'Docs Ready (+1s)', url: 'https://docs.example.com', favIconUrl: iconUrl, active: true },
            ], [], {});
            expect(removeAttrSpy).not.toHaveBeenCalled();
            expect(img.getAttribute('src')).toBe('icons/fallback-favicon.svg');

            // At +30s backoff -> retry #2 fires!
            now += 30_000;
            tabRenderer.renderTabsAndGroups([
                { id: 77, windowId: 1, groupId: -1, status: 'complete', title: 'Docs Ready (+31s)', url: 'https://docs.example.com', favIconUrl: iconUrl, active: true },
            ], [], {});
            expect(removeAttrSpy).toHaveBeenCalledWith('src');
            expect(img.getAttribute('src')).toBe(iconUrl);

            // Failure #3 -> window 'online' event immediately triggers a retry without waiting 30s,
            // and resets the retry budget (failures counted while offline say nothing about the icon).
            img.dispatchEvent(new Event('error'));
            removeAttrSpy.mockClear();
            window.dispatchEvent(new Event('online'));
            expect(removeAttrSpy).toHaveBeenCalledWith('src');
            expect(img.getAttribute('src')).toBe(iconUrl);

            // Permanent 404: renders retry 3 more times after the 30s backoff...
            for (let i = 0; i < 3; i++) {
                img.dispatchEvent(new Event('error'));
                removeAttrSpy.mockClear();
                now += 30_000;
                tabRenderer.renderTabsAndGroups([
                    { id: 77, windowId: 1, groupId: -1, status: 'complete', title: `Docs Ready (retry ${i})`, url: 'https://docs.example.com', favIconUrl: iconUrl, active: true },
                ], [], {});
                expect(removeAttrSpy).toHaveBeenCalledWith('src');
            }

            // ...then stop retrying, even after +60s...
            img.dispatchEvent(new Event('error'));
            removeAttrSpy.mockClear();
            now += 60_000;
            tabRenderer.renderTabsAndGroups([
                { id: 77, windowId: 1, groupId: -1, status: 'complete', title: 'Docs Ready (+91s)', url: 'https://docs.example.com', favIconUrl: iconUrl, active: true },
            ], [], {});
            expect(removeAttrSpy).not.toHaveBeenCalled();
            expect(img.getAttribute('src')).toBe('icons/fallback-favicon.svg');

            // ...but the next 'online' event still retries: failures counted while offline say
            // nothing about the icon itself.
            window.dispatchEvent(new Event('online'));
            expect(removeAttrSpy).toHaveBeenCalledWith('src');
            expect(img.getAttribute('src')).toBe(iconUrl);
            removeAttrSpy.mockRestore();
        } finally {
            nowSpy.mockRestore();
        }
    });
});

describe('otherWindowRenderer — keyed multi-window reconciliation & live delegated state', () => {
    beforeEach(() => {
        env = installChromeMock();
        setupBaseDOM();
        otherWindowRenderer.resetOtherWindowCaches();
    });

    const buildWindows = ({ win2Muted = false, tab201Title = 'Mail', tab201WinId = 2 } = {}) => ([
        { id: 1, type: 'normal', incognito: false, tabs: [{ id: 1, windowId: 1, title: 'Current', url: 'https://cur.test' }] },
        {
            id: 2,
            type: 'normal',
            incognito: false,
            tabs: [
                ...(tab201WinId === 2 ? [{
                    id: 201,
                    windowId: 2,
                    groupId: 20,
                    title: tab201Title,
                    url: 'https://mail.example.com',
                    audible: !win2Muted,
                    mutedInfo: { muted: win2Muted },
                }] : []),
                { id: 202, windowId: 2, groupId: -1, title: 'Notes', url: 'https://notes.example.com', audible: false, mutedInfo: { muted: false } },
            ],
        },
        {
            id: 3,
            type: 'normal',
            incognito: false,
            tabs: [
                { id: 301, windowId: 3, groupId: -1, title: 'Spec', url: 'https://spec.example.com', audible: false, mutedInfo: { muted: false } },
                ...(tab201WinId === 3 ? [{
                    id: 201,
                    windowId: 3,
                    groupId: -1,
                    title: tab201Title,
                    url: 'https://mail.example.com',
                    audible: false,
                    mutedInfo: { muted: win2Muted },
                }] : []),
            ],
        },
    ]);
    const allGroups = [{ id: 20, windowId: 2, title: 'Comms', color: 'green', collapsed: false }];

    it('reuses window folder, group header, and tab DOM nodes and preserves user-expanded folder state across updates', () => {
        otherWindowRenderer.renderOtherWindowsSection(buildWindows(), 1, allGroups, { currentWindowIncognito: false });

        const folder2 = otherWindowRenderer.getOtherWindowFolderElementsCache().get(2);
        const group20 = otherWindowRenderer.getOtherGroupHeaderElementsCache().get(20);
        const tab201 = otherWindowRenderer.getOtherTabElementsCache().get(201);
        const tab202 = otherWindowRenderer.getOtherTabElementsCache().get(202);
        const content2 = folder2.nextElementSibling;

        expect(folder2.getAttribute('aria-expanded')).toBe('false');
        expect(content2.style.display).toBe('none');

        // User clicks folder2 to expand it and focuses tab202
        folder2.click();
        expect(folder2.getAttribute('aria-expanded')).toBe('true');
        expect(content2.style.display).toBe('block');
        tab202.focus();

        // Background tick updates tab201's title
        otherWindowRenderer.renderOtherWindowsSection(
            buildWindows({ tab201Title: 'Mail (3 unread)' }),
            1,
            allGroups,
            { currentWindowIncognito: false }
        );

        // Exact DOM elements preserved, folder2 stays expanded, keyboard focus stays on tab202!
        expect(otherWindowRenderer.getOtherWindowFolderElementsCache().get(2)).toBe(folder2);
        expect(otherWindowRenderer.getOtherGroupHeaderElementsCache().get(20)).toBe(group20);
        expect(otherWindowRenderer.getOtherTabElementsCache().get(201)).toBe(tab201);
        expect(otherWindowRenderer.getOtherTabElementsCache().get(202)).toBe(tab202);
        expect(folder2.getAttribute('aria-expanded')).toBe('true');
        expect(content2.style.display).toBe('block');
        expect(tab201.querySelector('.tab-title').textContent).toBe('Mail (3 unread)');
        expect(document.activeElement).toBe(tab202);
    });

    it('delegated listeners always read the latest tab mutedInfo and windowId after cross-window updates (zero stale closures)', () => {
        otherWindowRenderer.renderOtherWindowsSection(buildWindows({ win2Muted: false }), 1, allGroups, { currentWindowIncognito: false });
        const tab201 = otherWindowRenderer.getOtherTabElementsCache().get(201);
        const audioBtn = tab201.querySelector('.tab-audio-btn');

        // Update 1: tab 201 becomes muted AND moves to window 3
        otherWindowRenderer.renderOtherWindowsSection(
            buildWindows({ win2Muted: true, tab201WinId: 3 }),
            1,
            allGroups,
            { currentWindowIncognito: false }
        );

        // Same element reused inside window 3
        expect(otherWindowRenderer.getOtherTabElementsCache().get(201)).toBe(tab201);

        // Clicking audio button toggles from latest muted=true -> muted: false
        audioBtn.click();
        expect(env.chromeMock.tabs.update).toHaveBeenCalledWith(201, { muted: false });

        // Clicking row activates tab 201 and focuses window 3 (NOT stale window 2!)
        tab201.click();
        expect(env.chromeMock.tabs.update).toHaveBeenCalledWith(201, { active: true });
        expect(env.chromeMock.windows.update).toHaveBeenCalledWith(3, { focused: true });

        // Clearing all other windows empties DOM and caches cleanly
        otherWindowRenderer.renderOtherWindowsSection([{ id: 1, type: 'normal', tabs: [] }], 1, []);
        expect(document.getElementById('other-windows-list').childElementCount).toBe(0);
        expect(otherWindowRenderer.getOtherTabElementsCache().size).toBe(0);
        expect(otherWindowRenderer.getOtherWindowFolderElementsCache().size).toBe(0);
    });
});

describe('dragDropManager — idempotent O(1) SortableJS reuse & disconnected pruning', () => {
    let createdSortables = [];

    class FakeSortable {
        constructor(el, options) {
            this.el = el;
            this.options = options;
            this.destroyed = false;
            createdSortables.push(this);
        }
        destroy() {
            this.destroyed = true;
        }
    }

    beforeEach(() => {
        createdSortables = [];
        globalThis.Sortable = FakeSortable;
        env = installChromeMock();
        setupBaseDOM();
        dragDrop.resetSortableInstances();
    });

    afterEach(() => {
        dragDrop.resetSortableInstances();
        delete globalThis.Sortable;
    });

    it('reuses live Sortable instances across repeated tab & bookmark refreshes, updates callback refs, and prunes disconnected containers', async () => {
        const tabList = document.getElementById('tab-list');
        const groupA = document.createElement('div');
        groupA.className = 'tab-group-content';
        tabList.appendChild(groupA);

        const bmList = document.getElementById('bookmark-list');
        const folder1 = document.createElement('div');
        folder1.className = 'folder-content';
        bmList.appendChild(folder1);

        const refreshV1 = jest.fn();
        const updateV1 = jest.fn();
        dragDrop.initializeTabSortable(updateV1);
        dragDrop.initializeBookmarkSortable(refreshV1, updateV1);

        expect(createdSortables).toHaveLength(4); // tabList, groupA, bmList, folder1
        const tabRootInst = dragDrop.getTabSortableMap().get(tabList);
        const groupAInst = dragDrop.getTabSortableMap().get(groupA);
        const bmRootInst = dragDrop.getBookmarkSortableMap().get(bmList);
        const folder1Inst = dragDrop.getBookmarkSortableMap().get(folder1);

        // Simulate 20 consecutive tab & bookmark refreshes with updated callback refs
        const refreshV2 = jest.fn();
        const updateV2 = jest.fn();
        for (let i = 0; i < 20; i++) {
            dragDrop.initializeTabSortable(updateV2);
            dragDrop.initializeBookmarkSortable(refreshV2, updateV2);
        }

        // ZERO new Sortable instances created, ZERO existing instances destroyed!
        expect(createdSortables).toHaveLength(4);
        expect(tabRootInst.destroyed).toBe(false);
        expect(groupAInst.destroyed).toBe(false);
        expect(bmRootInst.destroyed).toBe(false);
        expect(folder1Inst.destroyed).toBe(false);
        expect(dragDrop.getTabSortableMap().get(tabList)).toBe(tabRootInst);
        expect(dragDrop.getBookmarkSortableMap().get(folder1)).toBe(folder1Inst);

        // Verify reused Sortable invokes the LATEST callback ref (refreshV2), never stale refreshV1
        const fakeBmItem = document.createElement('div');
        fakeBmItem.className = 'bookmark-item';
        fakeBmItem.dataset.bookmarkId = 'bm_1';
        folder1.dataset.parentId = 'f_1';
        await folder1Inst.options.onEnd({ item: fakeBmItem, to: folder1, newIndex: 0 });
        expect(refreshV1).not.toHaveBeenCalled();
        expect(refreshV2).toHaveBeenCalledTimes(1);

        // Add groupB and detach groupA + folder1 -> only groupB gets new Sortable, detached ones get destroyed & pruned
        const groupB = document.createElement('div');
        groupB.className = 'tab-group-content';
        tabList.appendChild(groupB);
        groupA.remove();
        folder1.remove();

        dragDrop.initializeTabSortable(updateV2);
        dragDrop.initializeBookmarkSortable(refreshV2, updateV2);

        expect(createdSortables).toHaveLength(5); // +1 for groupB only
        expect(groupAInst.destroyed).toBe(true);
        expect(folder1Inst.destroyed).toBe(true);
        expect(dragDrop.getTabSortableMap().has(groupA)).toBe(false);
        expect(dragDrop.getTabSortableMap().has(groupB)).toBe(true);
        expect(dragDrop.getBookmarkSortableMap().has(folder1)).toBe(false);
    });
});

describe('createTabUpdateScheduler & sidepanel orchestration — IPC coalescing, scope escalation, and bookmark rebuild gating', () => {
    it('coalesces concurrent triggers in the same frame into ONE execution and escalates includeOtherWindows monotonically', async () => {
        const executedScopes = [];
        let rafQueue = [];
        const scheduler = createTabUpdateScheduler(
            async (scope) => {
                executedScopes.push(scope);
            },
            {
                isHidden: () => false,
                requestAnimationFrame: (cb) => {
                    rafQueue.push(cb);
                    return rafQueue.length;
                },
                cancelAnimationFrame: () => {},
            }
        );

        // Burst of 5 calls in the same frame: false, false, true, false, false
        const p1 = scheduler.schedule({ includeOtherWindows: false });
        const p2 = scheduler.schedule({ includeOtherWindows: false });
        const p3 = scheduler.schedule({ includeOtherWindows: true });
        const p4 = scheduler.schedule({ includeOtherWindows: false });
        const p5 = scheduler.schedule(42); // Raw numeric Chrome tabId arg defaults to true safely

        expect(executedScopes).toHaveLength(0);
        expect(rafQueue).toHaveLength(1);

        // Flush RAF frame
        const tick = rafQueue.shift();
        tick(16);

        await Promise.all([p1, p2, p3, p4, p5]);
        expect(executedScopes).toEqual([{ includeOtherWindows: true }]);
    });

    it('coalesces triggers arriving while an IPC batch is in-flight into ONE trailing batch', async () => {
        const executedScopes = [];
        let releaseFirstBatch;
        let callIdx = 0;

        const scheduler = createTabUpdateScheduler(
            async (scope) => {
                callIdx++;
                executedScopes.push({ callIdx, ...scope });
                if (callIdx === 1) {
                    await new Promise((res) => { releaseFirstBatch = res; });
                }
            },
            { requestAnimationFrame: null }
        );

        // Start Batch 1 immediately (like initial boot)
        const pInitial = scheduler.schedule({ immediate: true, includeOtherWindows: true });
        await Promise.resolve(); // let execute() enter in-flight await
        expect(executedScopes).toHaveLength(1);

        // While Batch 1 is awaiting Chrome IPC, 6 current-window events arrive
        const trailingPromises = [];
        for (let i = 0; i < 6; i++) {
            trailingPromises.push(scheduler.schedule({ includeOtherWindows: false }));
        }

        // Still only 1 execution while Batch 1 is in-flight (no overlapping IPC storm!)
        expect(executedScopes).toHaveLength(1);

        // Release Batch 1 -> trailing Batch 2 executes ONCE with includeOtherWindows: false
        releaseFirstBatch();
        await pInitial;
        await Promise.all(trailingPromises);

        expect(executedScopes).toEqual([
            { callIdx: 1, includeOtherWindows: true },
            { callIdx: 2, includeOtherWindows: false },
        ]);
    });

    it('falls back immediately to timer scheduling when document is hidden (backgrounded tab RAF freeze guard)', async () => {
        let rafCalled = false;
        let runs = 0;
        const scheduler = createTabUpdateScheduler(
            async () => { runs++; },
            {
                isHidden: () => true,
                requestAnimationFrame: () => {
                    rafCalled = true;
                    return 1; // Intentionally never fires (frozen RAF!)
                },
            }
        );

        await scheduler.schedule({ includeOtherWindows: false });
        expect(rafCalled).toBe(false);
        expect(runs).toBe(1);
        expect(normalizeTabUpdateOptions(null)).toEqual({ includeOtherWindows: true, immediate: false });
    });

    it('sidepanel.js integration: instant onActivated fast-path skips cross-window IPC and tabs.onUpdated/onRemoved avoid wasted bookmark rebuilds', async () => {
        jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
        const flushAsync = async (ticks = 60) => {
            for (let i = 0; i < ticks; i++) {
                await Promise.resolve();
            }
        };
        try {
            jest.resetModules();
            const fresh = installChromeMock();
            setupBaseDOM();

            const liveTabs = [
                { id: 11, windowId: 1, groupId: -1, title: 'First', url: 'https://one.test', active: true },
                { id: 12, windowId: 1, groupId: -1, title: 'Second', url: 'https://two.test', active: false },
            ];
            fresh.chromeMock.tabs.query.mockImplementation(async () => liveTabs.map((t) => ({ ...t })));
            fresh.chromeMock.windows.getCurrent.mockResolvedValue({ id: 1, incognito: false, type: 'normal' });
            fresh.chromeMock.windows.getAll.mockResolvedValue([
                { id: 1, incognito: false, type: 'normal', tabs: liveTabs },
                { id: 2, incognito: false, type: 'normal', tabs: [{ id: 90, windowId: 2, groupId: -1, title: 'Win2', url: 'https://w2.test' }] },
            ]);
            // Pre-link tab 12 to bookmark 'bm_linked' in local storage
            fresh.localStore.linkedTabs = { bm_linked: [12] };
            fresh.localStore.arc_sidebar_bookmark_cache = [];

            jest.isolateModules(() => {
                require('../../sidepanel.js');
            });
            document.dispatchEvent(new Event('DOMContentLoaded'));

            // Flush async initialize() microtasks completely
            await flushAsync(80);

            const tab11El = document.querySelector('#tab-list .tab-item[data-tab-id="11"]');
            const tab12El = document.querySelector('#tab-list .tab-item[data-tab-id="12"]');
            expect(tab11El).not.toBeNull();
            expect(tab12El).not.toBeNull();
            expect(tab11El.classList.contains('active')).toBe(true);

            // Reset counters after initial load
            fresh.chromeMock.windows.getAll.mockClear();
            fresh.chromeMock.bookmarks.getTree.mockClear();

            // 1. Fire chrome.tabs.onActivated for tab 12 in current window (1)
            liveTabs[0].active = false;
            liveTabs[1].active = true;
            fresh.listeners.tabsOnActivated[0]({ tabId: 12, windowId: 1 });

            // Instant synchronous O(1) visual feedback BEFORE timers/IPC flush!
            expect(tab12El.classList.contains('active')).toBe(true);
            expect(tab11El.classList.contains('active')).toBe(false);

            jest.runAllTimers();
            for (let i = 0; i < 10; i++) await Promise.resolve();

            // Current-window onActivated did NOT call getAllWindowsWithTabs!
            expect(fresh.chromeMock.windows.getAll).not.toHaveBeenCalled();

            // 2. Fire 5 non-URL tabs.onUpdated events (loading, title, favicon, audible)
            fresh.listeners.tabsOnUpdated[0](12, { status: 'loading' }, { ...liveTabs[1] });
            fresh.listeners.tabsOnUpdated[0](12, { title: 'Second Loaded' }, { ...liveTabs[1], title: 'Second Loaded' });
            fresh.listeners.tabsOnUpdated[0](12, { favIconUrl: 'https://two.test/fav.ico' }, { ...liveTabs[1] });
            fresh.listeners.tabsOnUpdated[0](12, { audible: true }, { ...liveTabs[1], audible: true });
            fresh.listeners.tabsOnUpdated[0](12, { status: 'complete' }, { ...liveTabs[1] });

            jest.advanceTimersByTime(500);
            for (let i = 0; i < 10; i++) await Promise.resolve();

            // ZERO bookmark rebuilds on non-URL tab updates, and ZERO cross-window getAll calls!
            expect(fresh.chromeMock.bookmarks.getTree).not.toHaveBeenCalled();
            expect(fresh.chromeMock.windows.getAll).not.toHaveBeenCalled();

            // 3. Closing UNLINKED tab 11 triggers ZERO bookmark rebuilds
            fresh.listeners.tabsOnRemoved[0](11, { windowId: 1, isWindowClosing: false });
            jest.advanceTimersByTime(500);
            for (let i = 0; i < 10; i++) await Promise.resolve();
            expect(fresh.chromeMock.bookmarks.getTree).not.toHaveBeenCalled();

            // 4. Closing LINKED tab 12 DOES trigger debounced bookmark refresh
            fresh.listeners.tabsOnRemoved[0](12, { windowId: 1, isWindowClosing: false });
            for (let i = 0; i < 10; i++) await Promise.resolve();
            jest.advanceTimersByTime(300);
            for (let i = 0; i < 10; i++) await Promise.resolve();
            expect(fresh.chromeMock.bookmarks.getTree).toHaveBeenCalledTimes(1);
        } finally {
            jest.useRealTimers();
        }
    });
});

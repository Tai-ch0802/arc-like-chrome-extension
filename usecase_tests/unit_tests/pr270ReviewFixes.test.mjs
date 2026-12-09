/**
 * @jest-environment jsdom
 *
 * Dedicated regression tests for PR #270 Round-1 & Round-2 review findings:
 * - #5 & #4835079030: Spotlight pooled row re-attaches detached `.cmd-palette-subtitle` when reused,
 *   and rows without subtitles (e.g. action rows) have `row.querySelector('.cmd-palette-subtitle') === null`
 *   with zero unrequested shortcut badge DOM pollution.
 * - #6 / #4835078993 & #4835079027: Spotlight `Ctrl+N` / `Ctrl+P` navigation works uniformly across
 *   macOS, Windows, and Linux (`TYPE_APP_POPUP` reserves no browser keys), and `Alt/Cmd+1..9` is not claimed.
 * - 🟡 E / #4835078972: `tabRenderer` & `otherWindowRenderer` retry failed favicons:
 *     (a) `loading` failure -> immediate retry on `complete`,
 *     (b) failure while already `complete` -> no retry at +1s, retries at +30s backoff,
 *     (c) `unloaded` tab failure (or late timeout) -> retries at +30s backoff or on `complete`,
 *     (d) `window` `'online'` event immediately retries failed favicons across live cached rows,
 *     (e) stops retrying after `FAVICON_MAX_RETRIES` (3) permanent 404 retry failures.
 * - #8: `otherWindowRenderer` & `tabRenderer` stamp `dataset.hasPlaying` and unconditionally reconcile
 *   collapsed `.group-audio-indicator` visibility after expand -> search -> collapse cycles.
 */
import { jest } from '@jest/globals';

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

function installMockDomAndChrome() {
    document.body.innerHTML = `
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

    const localStore = {};
    globalThis.chrome = {
        i18n: {
            getMessage: (key) => {
                const dict = {
                    cmdPaletteActionSettings: 'Open Settings',
                    cmdPaletteActionBookmarkTools: 'Bookmark Tools',
                    cmdPaletteGroupActions: 'Actions',
                    cmdPaletteGroupTabs: 'Tabs',
                    cmdPaletteGroupBookmarks: 'Bookmarks',
                    cmdPaletteGroupReadingList: 'Reading List',
                    cmdPaletteGroupWorkspaces: 'Workspaces',
                    cmdPaletteEmpty: 'No results',
                };
                return dict[key] || key;
            },
            getUILanguage: () => 'en',
        },
        runtime: {
            lastError: null,
            getURL: (p) => `chrome-extension://test-ext-id/${p}`,
            openOptionsPage: jest.fn(),
        },
        storage: {
            onChanged: createChromeEvent(),
            local: {
                get: (keys, cb) => {
                    const res = {};
                    const list = Array.isArray(keys)
                        ? keys
                        : (typeof keys === 'string' ? [keys] : Object.keys(keys || localStore));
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
            onCreated: createChromeEvent(),
            onRemoved: createChromeEvent(),
            onUpdated: createChromeEvent(),
            onActivated: createChromeEvent(),
            onAttached: createChromeEvent(),
            onDetached: createChromeEvent(),
            onMoved: createChromeEvent(),
            onReplaced: createChromeEvent(),
            query: jest.fn(async () => []),
            update: jest.fn(async (id, opts) => ({ id, ...opts })),
            create: jest.fn(async (opts) => ({ id: 999, ...opts })),
            remove: jest.fn(async () => {}),
        },
        tabGroups: {
            query: jest.fn(async () => []),
            update: jest.fn(async (id, opts) => ({ id, ...opts })),
            move: jest.fn(async () => {}),
            onCreated: createChromeEvent(),
            onUpdated: createChromeEvent(),
            onRemoved: createChromeEvent(),
            onMoved: createChromeEvent(),
        },
        windows: {
            WINDOW_ID_CURRENT: -2,
            update: jest.fn(async (id, opts) => ({ id, ...opts })),
            getCurrent: jest.fn(async () => ({ id: 1, incognito: false, type: 'normal' })),
            getLastFocused: jest.fn(async () => ({ id: 1, incognito: false, type: 'normal' })),
            getAll: jest.fn(async () => []),
        },
        bookmarks: {
            onCreated: createChromeEvent(),
            onRemoved: createChromeEvent(),
            onChanged: createChromeEvent(),
            onMoved: createChromeEvent(),
            onImportEnded: createChromeEvent(),
            getTree: jest.fn((cb) => {
                const tree = [{ id: '0', children: [{ id: '1', title: 'Bookmarks Bar', children: [] }] }];
                if (cb) cb(tree);
                return Promise.resolve(tree);
            }),
        },
        readingList: {
            onEntryAdded: createChromeEvent(),
            onEntryRemoved: createChromeEvent(),
            onEntryUpdated: createChromeEvent(),
            query: jest.fn(async () => []),
        },
        commands: {
            getAll: async () => [],
        },
    };
}

installMockDomAndChrome();

const spotlightController = require('../../modules/spotlight/spotlightController.js');
const dataProvider = require('../../modules/commandPalette/dataProvider.js');
const tabRenderer = require('../../modules/ui/tabRenderer.js');
const otherWindowRenderer = require('../../modules/ui/otherWindowRenderer.js');

describe('PR #270 Review #5 & #4835079030 — Spotlight pooled row subtitle remounting & clean DOM contract', () => {
    beforeEach(() => {
        installMockDomAndChrome();
    });

    it('keeps action rows without subtitle completely free of .cmd-palette-subtitle and re-attaches subtitle on pooled rows', async () => {
        let currentTabUrl = 'https://a.com';
        chrome.tabs.query = jest.fn(async () => [
            {
                id: 42,
                windowId: 1,
                title: 'Target Pooled Tab',
                url: currentTabUrl,
                favIconUrl: 'https://a.com/favicon.ico',
                active: true,
            },
        ]);

        await spotlightController.initSpotlight();
        const inputEl = document.getElementById('spotlight-input');
        const resultsEl = document.getElementById('spotlight-results');

        // Empty query renders visible action rows first; action rows have no subtitle and must NOT carry any shortcut badge!
        const firstActionRow = resultsEl.querySelector('.cmd-palette-row');
        expect(firstActionRow).not.toBeNull();
        expect(firstActionRow.querySelector('.cmd-palette-subtitle')).toBeNull();
        expect(firstActionRow.querySelector('.cmd-palette-shortcut')).toBeNull();
        expect(Array.from(firstActionRow.children).map((el) => el.className)).toEqual([
            'cmd-palette-icon',
            'cmd-palette-meta',
        ]);

        inputEl.value = 'Target Pooled Tab';
        await spotlightController.refresh();

        // Step 1: Initial non-empty subtitle ('https://a.com')
        const rowStep1 = resultsEl.querySelector('.cmd-palette-row');
        expect(rowStep1).not.toBeNull();
        const metaStep1 = rowStep1.querySelector('.cmd-palette-meta');
        const subtitleStep1 = rowStep1.querySelector('.cmd-palette-subtitle');
        expect(subtitleStep1).not.toBeNull();
        expect(subtitleStep1.isConnected).toBe(true);
        expect(subtitleStep1.parentNode).toBe(metaStep1);
        expect(subtitleStep1.textContent).toBe('https://a.com');
        expect(Array.from(metaStep1.children).map((el) => el.className)).toEqual([
            'cmd-palette-title',
            'cmd-palette-subtitle',
        ]);

        // Step 2: Same pooled item key ('tab-42') transitions to empty subtitle ('')
        currentTabUrl = '';
        dataProvider.invalidateSpotlightCorpus('tabs');
        await spotlightController.refresh();

        const rowStep2 = resultsEl.querySelector('.cmd-palette-row');
        expect(rowStep2).toBe(rowStep1); // Exact pooled row reused
        expect(rowStep2.querySelector('.cmd-palette-subtitle')).toBeNull();
        expect(Array.from(metaStep1.children).map((el) => el.className)).toEqual([
            'cmd-palette-title',
        ]);

        // Step 3: Same pooled item key ('tab-42') transitions to a new non-empty subtitle ('https://b.com')
        currentTabUrl = 'https://b.com';
        dataProvider.invalidateSpotlightCorpus('tabs');
        await spotlightController.refresh();

        const rowStep3 = resultsEl.querySelector('.cmd-palette-row');
        expect(rowStep3).toBe(rowStep1); // Exact pooled row reused
        const subtitleStep3 = rowStep3.querySelector('.cmd-palette-subtitle');
        expect(subtitleStep3).not.toBeNull();
        expect(subtitleStep3.isConnected).toBe(true);
        expect(subtitleStep3.parentNode).toBe(metaStep1);
        expect(subtitleStep3.textContent).toBe('https://b.com');
        expect(Array.from(metaStep1.children).map((el) => el.className)).toEqual([
            'cmd-palette-title',
            'cmd-palette-subtitle',
        ]);
    });
});

describe('PR #270 Review #4835078993 & #4835079027 — Cross-platform Ctrl+N / Ctrl+P in Spotlight popup', () => {
    const origPlatformDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(navigator), 'platform')
        || Object.getOwnPropertyDescriptor(navigator, 'platform');
    const origUADataDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(navigator), 'userAgentData')
        || Object.getOwnPropertyDescriptor(navigator, 'userAgentData');

    function mockNavigatorPlatform(platform, uaPlatform = undefined) {
        Object.defineProperty(navigator, 'platform', {
            value: platform,
            configurable: true,
        });
        Object.defineProperty(navigator, 'userAgentData', {
            value: uaPlatform !== undefined ? { platform: uaPlatform } : undefined,
            configurable: true,
        });
    }

    function restoreNavigatorPlatform() {
        if (origPlatformDesc) {
            Object.defineProperty(navigator, 'platform', origPlatformDesc);
        } else {
            delete navigator.platform;
        }
        if (origUADataDesc) {
            Object.defineProperty(navigator, 'userAgentData', origUADataDesc);
        } else {
            delete navigator.userAgentData;
        }
    }

    beforeEach(async () => {
        installMockDomAndChrome();
        window.close = jest.fn();
        chrome.tabs.query = jest.fn(async () => [
            { id: 1, windowId: 1, title: 'Tab Alpha', url: 'https://alpha.test', active: true },
            { id: 2, windowId: 1, title: 'Tab Beta', url: 'https://beta.test', active: false },
            { id: 3, windowId: 1, title: 'Tab Gamma', url: 'https://gamma.test', active: false },
        ]);
        await spotlightController.initSpotlight();
    });

    afterEach(() => {
        restoreNavigatorPlatform();
    });

    it('moves selection and prevents default on Ctrl+N / Ctrl+P uniformly across macOS, Windows, and Linux', () => {
        const inputEl = document.getElementById('spotlight-input');
        const rows = Array.from(document.querySelectorAll('#spotlight-results .cmd-palette-row'));

        for (const [platform, uaPlatform] of [
            ['MacIntel', 'macOS'],
            ['Win32', 'Windows'],
            ['Linux x86_64', 'Linux'],
        ]) {
            mockNavigatorPlatform(platform, uaPlatform);
            spotlightController.setActive(0);
            expect(rows[0].classList.contains('active')).toBe(true);

            const ctrlN = new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true, cancelable: true });
            inputEl.dispatchEvent(ctrlN);
            expect(ctrlN.defaultPrevented).toBe(true);
            expect(rows[1].classList.contains('active')).toBe(true);

            const ctrlP = new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, bubbles: true, cancelable: true });
            inputEl.dispatchEvent(ctrlP);
            expect(ctrlP.defaultPrevented).toBe(true);
            expect(rows[0].classList.contains('active')).toBe(true);

            // Modified combos (Ctrl+Shift+N, Cmd+N, Alt+Numpad2) must NOT be claimed
            const ctrlShiftN = new KeyboardEvent('keydown', {
                key: 'n',
                ctrlKey: true,
                shiftKey: true,
                bubbles: true,
                cancelable: true,
            });
            inputEl.dispatchEvent(ctrlShiftN);
            expect(ctrlShiftN.defaultPrevented).toBe(false);
            expect(rows[0].classList.contains('active')).toBe(true);

            const altNumpad2 = new KeyboardEvent('keydown', {
                key: '2',
                code: 'Numpad2',
                altKey: true,
                bubbles: true,
                cancelable: true,
            });
            inputEl.dispatchEvent(altNumpad2);
            expect(altNumpad2.defaultPrevented).toBe(false);
            expect(window.close).not.toHaveBeenCalled();
        }
    });
});

describe('PR #270 Review 🟡 E (#4835078972) — Favicon 30s backoff, unloaded/complete recovery, online event, & 3-retry cap', () => {
    let now = 5_000_000;
    let nowSpy;

    beforeEach(() => {
        now = 5_000_000;
        nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
        installMockDomAndChrome();
        tabRenderer.resetTabListeners();
        otherWindowRenderer.resetOtherWindowCaches();
    });

    afterEach(() => {
        nowSpy.mockRestore();
    });

    it('tabRenderer handles (a) loading -> complete, (b) complete +30s backoff, (c) unloaded failure, (d) online event, and (e) 3-retry cap', () => {
        const iconA = 'https://example.com/a.png';
        const iconB = 'https://example.com/b.png';
        const iconC = 'https://example.com/c.png';

        const renderThreeTabs = (statusA, statusB, statusC, tick = 0, urlA = iconA) => {
            tabRenderer.renderTabsAndGroups([
                { id: 10, windowId: 1, groupId: -1, status: statusA, title: `Tab A ${tick}`, url: 'https://example.com/a', favIconUrl: urlA, active: true },
                { id: 11, windowId: 1, groupId: -1, status: statusB, title: `Tab B ${tick}`, url: 'https://example.com/b', favIconUrl: iconB, active: false },
                { id: 12, windowId: 1, groupId: -1, status: statusC, title: `Tab C ${tick}`, url: 'https://example.com/c', favIconUrl: iconC, active: false },
            ], [], {});
        };

        // Initial render: Tab A loading, Tab B already complete, Tab C unloaded (discarded/restored)
        renderThreeTabs('loading', 'complete', 'unloaded', 0);
        const imgA = tabRenderer.getTabElementsCache().get(10).querySelector('.tab-favicon');
        const imgB = tabRenderer.getTabElementsCache().get(11).querySelector('.tab-favicon');
        const imgC = tabRenderer.getTabElementsCache().get(12).querySelector('.tab-favicon');

        // All three fail (e.g. Wi-Fi offline blip) -> failCount = 1 on each
        imgA.dispatchEvent(new Event('error'));
        imgB.dispatchEvent(new Event('error'));
        imgC.dispatchEvent(new Event('error'));
        expect(imgA.getAttribute('src')).toBe('icons/fallback-favicon.svg');
        expect(imgB.getAttribute('src')).toBe('icons/fallback-favicon.svg');
        expect(imgC.getAttribute('src')).toBe('icons/fallback-favicon.svg');

        const spyA = jest.spyOn(imgA, 'removeAttribute');
        const spyB = jest.spyOn(imgB, 'removeAttribute');
        const spyC = jest.spyOn(imgC, 'removeAttribute');

        // At +1s: Tab A finishes loading ('complete') -> (a) immediate retry!
        //         Tab B is already 'complete' -> (b) NO retry at +1s!
        //         Tab C is still 'unloaded' -> (c) NO retry at +1s!
        now += 1_000;
        renderThreeTabs('complete', 'complete', 'unloaded', 1);
        expect(spyA).toHaveBeenCalledWith('src');
        expect(imgA.getAttribute('src')).toBe(iconA);
        expect(spyB).not.toHaveBeenCalled();
        expect(imgB.getAttribute('src')).toBe('icons/fallback-favicon.svg');
        expect(spyC).not.toHaveBeenCalled();
        expect(imgC.getAttribute('src')).toBe('icons/fallback-favicon.svg');

        // At +30s from initial failure: both Tab B ('complete') and Tab C (still 'unloaded') retry via 30s backoff!
        now += 29_500;
        renderThreeTabs('complete', 'complete', 'unloaded', 2);
        expect(spyB).toHaveBeenCalledWith('src');
        expect(imgB.getAttribute('src')).toBe(iconB);
        expect(spyC).toHaveBeenCalledWith('src');
        expect(imgC.getAttribute('src')).toBe(iconC);

        // (d) Simulate offline failure again on Tab B (failCount = 2), then network reconnects after only +2s:
        //     window 'online' event immediately retries Tab B without waiting 30s!
        imgB.dispatchEvent(new Event('error'));
        expect(imgB.getAttribute('src')).toBe('icons/fallback-favicon.svg');
        spyB.mockClear();
        now += 2_000;
        window.dispatchEvent(new Event('online'));
        expect(spyB).toHaveBeenCalledWith('src');
        expect(imgB.getAttribute('src')).toBe(iconB);

        // (e) Permanent 404 cap on Tab B: after the 'online' above reset its budget, renders retry
        //     at most 3 more times (failCount > FAVICON_MAX_RETRIES stops them)...
        imgB.dispatchEvent(new Event('error')); // failCount = 1
        for (let i = 0; i < 3; i++) {
            spyB.mockClear();
            now += 30_000;
            renderThreeTabs('complete', 'complete', 'complete', 3 + i);
            expect(spyB).toHaveBeenCalledWith('src');
            imgB.dispatchEvent(new Event('error')); // failCount = 2, 3, 4
        }
        spyB.mockClear();
        now += 120_000;
        renderThreeTabs('complete', 'complete', 'complete', 6);
        expect(spyB).not.toHaveBeenCalled();
        expect(imgB.getAttribute('src')).toBe('icons/fallback-favicon.svg');

        //     ...until the next 'online' event grants a fresh budget.
        window.dispatchEvent(new Event('online'));
        expect(spyB).toHaveBeenCalledWith('src');
        expect(imgB.getAttribute('src')).toBe(iconB);

        // Changing favIconUrl to a new URL resets the counter and loads immediately
        const freshUrl = 'https://example.com/fresh.png';
        imgA.dispatchEvent(new Event('error'));
        renderThreeTabs('complete', 'complete', 'complete', 7, freshUrl);
        expect(imgA.getAttribute('src')).toBe(freshUrl);

        spyA.mockRestore();
        spyB.mockRestore();
        spyC.mockRestore();
    });

    it('otherWindowRenderer handles loading -> complete, complete/unloaded 30s backoff, online recovery, and 3-retry cap', () => {
        const iconUrl = 'https://remote.example.com/icon.png';
        const makeWindows = (status20, status21, tick = 0) => ([
            { id: 1, type: 'normal', incognito: false, tabs: [{ id: 1, windowId: 1, title: 'Cur', url: 'https://cur.test' }] },
            {
                id: 2,
                type: 'normal',
                incognito: false,
                tabs: [
                    { id: 20, windowId: 2, groupId: -1, status: status20, title: `Remote A ${tick}`, url: 'https://remote.example.com/a', favIconUrl: iconUrl },
                    { id: 21, windowId: 2, groupId: -1, status: status21, title: `Remote B ${tick}`, url: 'https://remote.example.com/b', favIconUrl: iconUrl },
                ],
            },
        ]);

        // Tab 20 starts 'complete', Tab 21 starts 'unloaded'
        otherWindowRenderer.renderOtherWindowsSection(makeWindows('complete', 'unloaded', 0), 1, []);
        const img20 = otherWindowRenderer.getOtherTabElementsCache().get(20).querySelector('.tab-favicon');
        const img21 = otherWindowRenderer.getOtherTabElementsCache().get(21).querySelector('.tab-favicon');

        // Failure #1 on both
        img20.dispatchEvent(new Event('error'));
        img21.dispatchEvent(new Event('error'));
        expect(img20.getAttribute('src')).toBe('icons/fallback-favicon.svg');
        expect(img21.getAttribute('src')).toBe('icons/fallback-favicon.svg');

        const spy20 = jest.spyOn(img20, 'removeAttribute');
        const spy21 = jest.spyOn(img21, 'removeAttribute');

        // +1s: Tab 20 stays 'complete' (no retry yet); Tab 21 transitions 'unloaded' -> 'complete' (immediate retry!)
        now += 1_000;
        otherWindowRenderer.renderOtherWindowsSection(makeWindows('complete', 'complete', 1), 1, []);
        expect(spy20).not.toHaveBeenCalled();
        expect(spy21).toHaveBeenCalledWith('src');
        expect(img21.getAttribute('src')).toBe(iconUrl);

        // +30s: Tab 20 retries via 30s backoff!
        now += 30_000;
        otherWindowRenderer.renderOtherWindowsSection(makeWindows('complete', 'complete', 2), 1, []);
        expect(spy20).toHaveBeenCalledWith('src');
        expect(img20.getAttribute('src')).toBe(iconUrl);

        // 'online' retries at once and resets the budget
        img20.dispatchEvent(new Event('error'));
        spy20.mockClear();
        window.dispatchEvent(new Event('online'));
        expect(spy20).toHaveBeenCalledTimes(1);

        // Renders then retry at most 3 more times (failCount > FAVICON_MAX_RETRIES stops them)...
        img20.dispatchEvent(new Event('error')); // failCount = 1
        for (let i = 0; i < 3; i++) {
            spy20.mockClear();
            now += 30_000;
            otherWindowRenderer.renderOtherWindowsSection(makeWindows('complete', 'complete', 3 + i), 1, []);
            expect(spy20).toHaveBeenCalledTimes(1);
            img20.dispatchEvent(new Event('error')); // failCount = 2, 3, 4
        }
        spy20.mockClear();
        now += 60_000;
        otherWindowRenderer.renderOtherWindowsSection(makeWindows('complete', 'complete', 6), 1, []);
        expect(spy20).not.toHaveBeenCalled();
        expect(img20.getAttribute('src')).toBe('icons/fallback-favicon.svg');

        // ...until the next 'online' event.
        window.dispatchEvent(new Event('online'));
        expect(spy20).toHaveBeenCalledTimes(1);
        expect(img20.getAttribute('src')).toBe(iconUrl);

        spy20.mockRestore();
        spy21.mockRestore();
    });
});

describe.each([
    ['tabRenderer',
        (url, tick) => tabRenderer.renderTabsAndGroups([
            { id: 30, windowId: 1, groupId: -1, status: 'complete', title: `Flaky ${tick}`, url: 'https://example.com/flaky', favIconUrl: url, active: true },
        ], [], {}),
        () => tabRenderer.getTabElementsCache().get(30).querySelector('.tab-favicon')],
    ['otherWindowRenderer',
        (url, tick) => otherWindowRenderer.renderOtherWindowsSection([
            { id: 1, type: 'normal', incognito: false, tabs: [{ id: 1, windowId: 1, title: 'Cur', url: 'https://cur.test' }] },
            { id: 2, type: 'normal', incognito: false, tabs: [
                { id: 40, windowId: 2, groupId: -1, status: 'complete', title: `Flaky ${tick}`, url: 'https://example.com/flaky', favIconUrl: url },
            ] },
        ], 1, []),
        () => otherWindowRenderer.getOtherTabElementsCache().get(40).querySelector('.tab-favicon')],
])('PR #270 round 3 — %s favicon retry budget once renders hit the cap', (_name, renderRow, getImg) => {
    const FALLBACK = 'icons/fallback-favicon.svg';
    const iconUrl = 'https://example.com/flaky.png';
    let now;
    let nowSpy;
    let tick;
    const render = (url = iconUrl) => renderRow(url, tick++);
    const fail = () => getImg().dispatchEvent(new Event('error'));
    // Long offline spell: the first load and all 3 backoff retries fail, so renders stop retrying.
    const exhaustRenderRetries = (url = iconUrl) => {
        fail();
        for (let i = 0; i < 3; i++) {
            now += 31_000;
            render(url);
            expect(getImg().getAttribute('src')).toBe(url);
            fail();
        }
        now += 31_000;
        render(url);
        expect(getImg().getAttribute('src')).toBe(FALLBACK);
    };

    beforeEach(() => {
        now = 7_000_000;
        tick = 0;
        nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
        installMockDomAndChrome();
        tabRenderer.resetTabListeners();
        otherWindowRenderer.resetOtherWindowCaches();
        render();
    });

    afterEach(() => {
        nowSpy.mockRestore();
    });

    it('online retries the capped icon and restores the render retry budget, however often the link flaps', () => {
        exhaustRenderRetries();

        window.dispatchEvent(new Event('online'));
        expect(getImg().getAttribute('src')).toBe(iconUrl);

        // Server still unreachable right after 'online': renders back off and retry again.
        fail();
        now += 31_000;
        render();
        expect(getImg().getAttribute('src')).toBe(iconUrl);

        // Captive portal / flapping Wi-Fi: the link keeps coming up while requests fail.
        for (let i = 0; i < 5; i++) {
            fail();
            window.dispatchEvent(new Event('online'));
            expect(getImg().getAttribute('src')).toBe(iconUrl);
        }
    });

    it('a changed favIconUrl loads at once and gets its own retry budget', () => {
        exhaustRenderRetries();

        const nextUrl = 'https://example.com/next.png';
        render(nextUrl);
        expect(getImg().getAttribute('src')).toBe(nextUrl);
        fail();
        now += 31_000;
        render(nextUrl);
        expect(getImg().getAttribute('src')).toBe(nextUrl);
    });
});

describe('PR #270 Review #8 — Collapsed window and group audio badge synchronization', () => {
    beforeEach(() => {
        installMockDomAndChrome();
        tabRenderer.resetTabListeners();
        otherWindowRenderer.resetOtherWindowCaches();
    });

    it('restores Other Window collapsed audio badge after expand -> searchManager collapse -> renderOtherWindowsSection with audible unchanged', () => {
        const windows = [
            { id: 1, type: 'normal', incognito: false, tabs: [{ id: 1, windowId: 1, title: 'Main', url: 'https://main.test' }] },
            {
                id: 2,
                type: 'normal',
                incognito: false,
                tabs: [
                    {
                        id: 201,
                        windowId: 2,
                        groupId: 30,
                        title: 'Lo-Fi Radio',
                        url: 'https://radio.example.com',
                        audible: true,
                        mutedInfo: { muted: false },
                    },
                ],
            },
        ];
        const groups = [{ id: 30, windowId: 2, title: 'Music', color: 'purple', collapsed: true }];

        // 1. Initial render: Window 2 and Group 30 are both collapsed with audible: true -> badges visible
        otherWindowRenderer.renderOtherWindowsSection(windows, 1, groups, { currentWindowIncognito: false });

        const folder2 = otherWindowRenderer.getOtherWindowFolderElementsCache().get(2);
        const folderContent2 = folder2.nextElementSibling;
        const windowAudioBadge = folder2.querySelector('.group-audio-indicator');
        const groupHeader30 = otherWindowRenderer.getOtherGroupHeaderElementsCache().get(30);
        const groupContent30 = groupHeader30.nextElementSibling;
        const groupAudioBadge = groupHeader30.querySelector('.group-audio-indicator');

        expect(folder2.dataset.hasPlaying).toBe('true');
        expect(groupHeader30.dataset.hasPlaying).toBe('true');
        expect(folderContent2.style.display).toBe('none');
        expect(windowAudioBadge.classList.contains('hidden')).toBe(false);
        expect(groupContent30.style.display).toBe('none');
        expect(groupAudioBadge.classList.contains('hidden')).toBe(false);

        // 2. User expands Window 2 and Group 30 -> both audio badges hide while expanded
        folder2.click();
        expect(folderContent2.style.display).toBe('block');
        expect(windowAudioBadge.classList.contains('hidden')).toBe(true);

        groupHeader30.click();
        expect(groupContent30.style.display).toBe('block');
        expect(groupAudioBadge.classList.contains('hidden')).toBe(true);

        // 3. Simulate searchManager collapsing folderContent & groupContent on search clear,
        //    then re-running renderOtherWindowsSection with audible: true unchanged
        folderContent2.style.display = 'none';
        groupContent30.style.display = 'none';
        otherWindowRenderer.renderOtherWindowsSection(windows, 1, groups, { currentWindowIncognito: false });

        expect(windowAudioBadge.classList.contains('hidden')).toBe(false);
        expect(folder2.getAttribute('aria-expanded')).toBe('false');
        expect(groupAudioBadge.classList.contains('hidden')).toBe(false);
    });

    it('restores current-window tab group collapsed audio badge after external search expand/collapse mutations when hasPlaying is unchanged', () => {
        const tabs = [
            { id: 101, windowId: 1, groupId: 10, title: 'Podcast', url: 'https://pod.example.com', audible: true, mutedInfo: { muted: false }, active: true },
        ];
        const groups = [{ id: 10, windowId: 1, title: 'Audio Group', color: 'blue', collapsed: true }];

        tabRenderer.renderTabsAndGroups(tabs, groups, {});
        const header10 = tabRenderer.getGroupHeaderElementsCache().get(10);
        const content10 = header10.nextElementSibling;
        const badge10 = header10.querySelector('.group-audio-indicator');

        expect(header10.dataset.hasPlaying).toBe('true');
        expect(content10.style.display).toBe('none');
        expect(badge10.classList.contains('hidden')).toBe(false);

        // Simulate searchManager temporarily expanding group 10 and hiding its collapsed speaker badge
        content10.style.display = 'block';
        header10.setAttribute('aria-expanded', 'true');
        header10.querySelector('.tab-group-arrow').classList.remove('is-collapsed');
        badge10.classList.add('hidden');

        // Re-render with collapsed: true and audible: true unchanged -> badge & collapsed header state restored!
        tabRenderer.renderTabsAndGroups(tabs, groups, {});
        expect(content10.style.display).toBe('none');
        expect(header10.getAttribute('aria-expanded')).toBe('false');
        expect(header10.querySelector('.tab-group-arrow').classList.contains('is-collapsed')).toBe(true);
        expect(badge10.classList.contains('hidden')).toBe(false);
    });
});

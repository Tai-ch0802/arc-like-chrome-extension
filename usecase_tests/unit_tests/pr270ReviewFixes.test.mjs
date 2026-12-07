/**
 * @jest-environment jsdom
 *
 * Dedicated regression tests for PR #270 review findings (#5, #6, #7, #8):
 * - #5: Spotlight pooled row re-attaches detached `.cmd-palette-subtitle` when reused with a non-empty subtitle
 * - #6: Spotlight `Ctrl+N` / `Ctrl+P` navigation is strictly gated to macOS (not claimed on Windows/Linux)
 * - #7: `tabRenderer` & `otherWindowRenderer` retry transient mid-load (`status: 'loading'`) favicon failures
 *       once when `status: 'complete'` arrives (clearing `src` attribute first), without infinite retry loops
 * - #8: `otherWindowRenderer` & `tabRenderer` stamp `dataset.hasPlaying` and unconditionally reconcile
 *       collapsed `.group-audio-indicator` visibility after expand -> search -> collapse cycles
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

describe('PR #270 Review #5 — Spotlight pooled row subtitle remounting', () => {
    beforeEach(() => {
        installMockDomAndChrome();
    });

    it('re-attaches .cmd-palette-subtitle inside .cmd-palette-meta in correct child order after subtitle transitions non-empty -> empty -> non-empty', async () => {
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
        inputEl.value = 'Target Pooled Tab';
        await spotlightController.refresh();

        // Step 1: Initial non-empty subtitle ('https://a.com')
        const rowStep1 = resultsEl.querySelector('.cmd-palette-row');
        expect(rowStep1).not.toBeNull();
        const metaStep1 = rowStep1.querySelector('.cmd-palette-meta');
        const subtitleStep1 = metaStep1.querySelector('.cmd-palette-subtitle');
        expect(subtitleStep1).not.toBeNull();
        expect(subtitleStep1.isConnected).toBe(true);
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
        expect(rowStep2.querySelector('.cmd-palette-meta .cmd-palette-subtitle')).toBeNull();
        expect(Array.from(metaStep1.children).map((el) => el.className)).toEqual([
            'cmd-palette-title',
        ]);

        // Step 3: Same pooled item key ('tab-42') transitions to a new non-empty subtitle ('https://b.com')
        currentTabUrl = 'https://b.com';
        dataProvider.invalidateSpotlightCorpus('tabs');
        await spotlightController.refresh();

        const rowStep3 = resultsEl.querySelector('.cmd-palette-row');
        expect(rowStep3).toBe(rowStep1); // Exact pooled row reused
        const subtitleStep3 = rowStep3.querySelector('.cmd-palette-meta .cmd-palette-subtitle');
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

describe('PR #270 Review #6 — Spotlight Ctrl+N / Ctrl+P gated strictly to macOS', () => {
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

    it('isMacPlatform accurately distinguishes macOS/iOS from Windows and Linux', () => {
        expect(spotlightController.isMacPlatform({ userAgentData: { platform: 'macOS' }, platform: 'MacIntel' })).toBe(true);
        expect(spotlightController.isMacPlatform({ platform: 'MacIntel' })).toBe(true);
        expect(spotlightController.isMacPlatform({ platform: 'iPad' })).toBe(true);
        expect(spotlightController.isMacPlatform({ userAgentData: { platform: 'Windows' }, platform: 'Win32' })).toBe(false);
        expect(spotlightController.isMacPlatform({ platform: 'Win32' })).toBe(false);
        expect(spotlightController.isMacPlatform({ userAgentData: { platform: 'Linux' }, platform: 'Linux x86_64' })).toBe(false);
        expect(spotlightController.isMacPlatform({ platform: 'Linux x86_64' })).toBe(false);
        expect(spotlightController.isMacPlatform(null)).toBe(false);
    });

    it('moves selection and prevents default on Ctrl+N / Ctrl+P on macOS (without Shift/Meta/Alt)', () => {
        mockNavigatorPlatform('MacIntel', 'macOS');
        const inputEl = document.getElementById('spotlight-input');
        const rows = Array.from(document.querySelectorAll('#spotlight-results .cmd-palette-row'));
        expect(rows[0].classList.contains('active')).toBe(true);

        const ctrlN = new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true, cancelable: true });
        inputEl.dispatchEvent(ctrlN);
        expect(ctrlN.defaultPrevented).toBe(true);
        expect(rows[1].classList.contains('active')).toBe(true);

        const ctrlP = new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, bubbles: true, cancelable: true });
        inputEl.dispatchEvent(ctrlP);
        expect(ctrlP.defaultPrevented).toBe(true);
        expect(rows[0].classList.contains('active')).toBe(true);

        // Ctrl+Shift+N must NOT be claimed even on macOS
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
    });

    it('ignores Ctrl+N and Ctrl+P on Windows and Linux while keeping ArrowDown/ArrowUp working', () => {
        const inputEl = document.getElementById('spotlight-input');
        const rows = Array.from(document.querySelectorAll('#spotlight-results .cmd-palette-row'));

        for (const [platform, uaPlatform] of [['Win32', 'Windows'], ['Linux x86_64', 'Linux']]) {
            mockNavigatorPlatform(platform, uaPlatform);
            spotlightController.setActive(0);
            expect(rows[0].classList.contains('active')).toBe(true);

            // Ctrl+N on Windows/Linux: NOT preventDefaulted, selection does NOT move
            const ctrlN = new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true, cancelable: true });
            inputEl.dispatchEvent(ctrlN);
            expect(ctrlN.defaultPrevented).toBe(false);
            expect(rows[0].classList.contains('active')).toBe(true);

            // ArrowDown still navigates normally
            const arrowDown = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
            inputEl.dispatchEvent(arrowDown);
            expect(arrowDown.defaultPrevented).toBe(true);
            expect(rows[1].classList.contains('active')).toBe(true);

            // Ctrl+P on Windows/Linux: NOT preventDefaulted, selection stays on row 1
            const ctrlP = new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, bubbles: true, cancelable: true });
            inputEl.dispatchEvent(ctrlP);
            expect(ctrlP.defaultPrevented).toBe(false);
            expect(rows[1].classList.contains('active')).toBe(true);
        }
    });
});

describe('PR #270 Review #7 — Bounded favicon retry on loading -> complete transition', () => {
    beforeEach(() => {
        installMockDomAndChrome();
        tabRenderer.resetTabListeners();
        otherWindowRenderer.resetOtherWindowCaches();
    });

    it('tabRenderer retries a mid-load failed favicon once at status: complete and stops on permanent 404', () => {
        const iconUrl = 'https://example.com/icon.png';

        // 1. Render loading tab -> favicon starts with iconUrl
        tabRenderer.renderTabsAndGroups([
            { id: 10, windowId: 1, groupId: -1, status: 'loading', title: 'Example', url: 'https://example.com', favIconUrl: iconUrl, active: true },
        ], [], {});

        const tabEl = tabRenderer.getTabElementsCache().get(10);
        const img = tabEl.querySelector('.tab-favicon');
        expect(img.getAttribute('src')).toBe(iconUrl);

        // 2. Transient error mid-load -> fallback favicon appears
        img.dispatchEvent(new Event('error'));
        expect(img.getAttribute('src')).toBe('icons/fallback-favicon.svg');

        // Still loading tick -> does not spam retries before load completes
        tabRenderer.renderTabsAndGroups([
            { id: 10, windowId: 1, groupId: -1, status: 'loading', title: 'Example...', url: 'https://example.com', favIconUrl: iconUrl, active: true },
        ], [], {});
        expect(img.getAttribute('src')).toBe('icons/fallback-favicon.svg');

        // 3. Re-render with status: 'complete' and SAME favIconUrl -> clears src and retries!
        const removeAttrSpy = jest.spyOn(img, 'removeAttribute');
        tabRenderer.renderTabsAndGroups([
            { id: 10, windowId: 1, groupId: -1, status: 'complete', title: 'Example', url: 'https://example.com', favIconUrl: iconUrl, active: true },
        ], [], {});

        expect(removeAttrSpy).toHaveBeenCalledWith('src');
        expect(img.getAttribute('src')).toBe(iconUrl);
        expect(img.classList.contains('hidden')).toBe(false);

        // 4. Error fires a SECOND time at status: 'complete' (permanent 404) -> fallback icon, zero further retries
        img.dispatchEvent(new Event('error'));
        expect(img.getAttribute('src')).toBe('icons/fallback-favicon.svg');
        removeAttrSpy.mockClear();

        for (let tick = 0; tick < 5; tick++) {
            tabRenderer.renderTabsAndGroups([
                { id: 10, windowId: 1, groupId: -1, status: 'complete', title: `Example (${tick})`, url: 'https://example.com', favIconUrl: iconUrl, active: true },
            ], [], {});
        }
        expect(removeAttrSpy).not.toHaveBeenCalled();
        expect(img.getAttribute('src')).toBe('icons/fallback-favicon.svg');

        // 5. Changing favIconUrl to a new URL resets failure state and loads the new favicon
        const newIconUrl = 'https://example.com/new-icon.png';
        tabRenderer.renderTabsAndGroups([
            { id: 10, windowId: 1, groupId: -1, status: 'complete', title: 'Example v2', url: 'https://example.com', favIconUrl: newIconUrl, active: true },
        ], [], {});
        expect(img.getAttribute('src')).toBe(newIconUrl);
        removeAttrSpy.mockRestore();
    });

    it('otherWindowRenderer retries a mid-load failed favicon once at status: complete and stops on permanent 404', () => {
        const iconUrl = 'https://example.com/other-icon.png';
        const makeWindows = (status, title = 'Remote Tab', favIconUrl = iconUrl) => ([
            { id: 1, type: 'normal', incognito: false, tabs: [{ id: 1, windowId: 1, title: 'Cur', url: 'https://cur.test' }] },
            {
                id: 2,
                type: 'normal',
                incognito: false,
                tabs: [{ id: 20, windowId: 2, groupId: -1, status, title, url: 'https://example.com', favIconUrl }],
            },
        ]);

        // 1. Initial loading render
        otherWindowRenderer.renderOtherWindowsSection(makeWindows('loading'), 1, []);
        const tabEl = otherWindowRenderer.getOtherTabElementsCache().get(20);
        const img = tabEl.querySelector('.tab-favicon');
        expect(img.getAttribute('src')).toBe(iconUrl);

        // 2. Error fires during loading -> switches to fallback
        img.dispatchEvent(new Event('error'));
        expect(img.getAttribute('src')).toBe('icons/fallback-favicon.svg');

        // 3. Re-render at status: 'complete' with same favIconUrl -> clears src and retries!
        const removeAttrSpy = jest.spyOn(img, 'removeAttribute');
        otherWindowRenderer.renderOtherWindowsSection(makeWindows('complete'), 1, []);
        expect(removeAttrSpy).toHaveBeenCalledWith('src');
        expect(img.getAttribute('src')).toBe(iconUrl);
        expect(img.classList.contains('hidden')).toBe(false);

        // 4. Error fires a SECOND time at status: 'complete' -> subsequent 'complete' ticks never loop
        img.dispatchEvent(new Event('error'));
        expect(img.getAttribute('src')).toBe('icons/fallback-favicon.svg');
        removeAttrSpy.mockClear();

        for (let tick = 0; tick < 5; tick++) {
            otherWindowRenderer.renderOtherWindowsSection(makeWindows('complete', `Remote Tab ${tick}`), 1, []);
        }
        expect(removeAttrSpy).not.toHaveBeenCalled();
        expect(img.getAttribute('src')).toBe('icons/fallback-favicon.svg');
        removeAttrSpy.mockRestore();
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

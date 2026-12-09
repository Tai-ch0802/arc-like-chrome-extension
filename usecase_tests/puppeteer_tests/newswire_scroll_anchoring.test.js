const { setupBrowser, teardownBrowser, expandBookmarksBar, waitForTabCount } = require('./setup');

/**
 * PR #270 Round-2 regressions (real-Chrome layout & event pipeline E2E):
 *  - 🔴 newswireRenderer 300-row cap scroll jump (and 60-row below-cap parity)
 *  - 🟡 A prefers-reduced-motion: reduce universal suppression over SortableJS inline transitions
 *  - 🟡 B hoverSummarizeManager ignoring unrelated inner scroll (#newswire-list) while cancelling on document scroll
 *
 * Kept without `happy_path_` prefix so `npm run test:full` runs it as an edge-case / regression suite.
 */

function makeEventsNewestFirst(prefix, startIdx, count) {
    const baseTs = Date.now();
    const out = [];
    const topIdx = startIdx + count - 1;
    for (let i = topIdx; i >= startIdx; i--) {
        const ts = baseTs + i * 10;
        out.push({
            id: `tree:${prefix}-${i}`,
            source: 'tree',
            sourceId: `${prefix}-${i}`,
            tsSource: ts,
            tsIngest: ts,
            title: `Newswire anchor fixture #${i} — macro flash headline`,
            url: `https://example.com/newswire/${prefix}/${i}`,
            importance: i % 3,
            srcImportant: false,
        });
    }
    return out;
}

describe('Newswire Scroll Anchoring, Reduced Motion & Scoped Hover Scroll Cancel (PR #270 R2)', () => {
    let browser;
    let page;
    let optionsPage;
    let extensionId;

    const broadcastToSidepanel = (payload) =>
        optionsPage.evaluate((msg) => chrome.runtime.sendMessage(msg).catch(() => {}), payload);

    const flushTwoFrames = () =>
        page.evaluate(() => new Promise((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(resolve));
        }));

    const clearNewswireList = async () => {
        await broadcastToSidepanel({ type: 'newswire:cleared' });
        await page.waitForFunction(
            () => document.querySelectorAll('#newswire-list .newswire-item').length === 0,
            { timeout: 5000 }
        );
    };

    beforeAll(async () => {
        const setup = await setupBrowser();
        browser = setup.browser;
        page = setup.page;
        extensionId = setup.extensionId;

        await page.waitForSelector('#newswire-section', { timeout: 15000 });
        await page.waitForSelector('#tab-list', { timeout: 15000 });

        optionsPage = await browser.newPage();
        await optionsPage.goto(`chrome-extension://${extensionId}/options.html`, { waitUntil: 'domcontentloaded' });
        await optionsPage.waitForSelector('#opt-nav', { timeout: 15000 });
        // Keep sidepanel page in foreground so RAF polling & layout remain active
        await page.bringToFront();

        // Ensure newswire section is visible and expanded with real layout height
        await page.evaluate(async () => {
            await chrome.storage.local.set({
                pref_newswireVisible: { v: true, t: Date.now() },
                newswireCollapsed: false,
            });
            const toggle = document.getElementById('newswire-toggle');
            const list = document.getElementById('newswire-list');
            if (toggle && list && list.classList.contains('collapsed')) {
                toggle.click();
            }
        });

        await page.waitForFunction(() => {
            const section = document.getElementById('newswire-section');
            const list = document.getElementById('newswire-list');
            return Boolean(
                section
                && list
                && getComputedStyle(section).display !== 'none'
                && !list.classList.contains('collapsed')
            );
        }, { timeout: 5000 });

        //Deterministically wait until initNewswireSection() has attached its runtime listener
        await page.waitForFunction(async () => {
            const pauseBtn = document.getElementById('newswire-pause-btn');
            return Boolean(pauseBtn);
        }, { timeout: 5000 });

        for (let attempt = 0; attempt < 20; attempt++) {
            await broadcastToSidepanel({ type: 'newswire:status', statuses: { tree: 'connected' } });
            const ready = await page.$eval(
                '#newswire-pause-btn',
                (el) => !el.classList.contains('hidden')
            );
            if (ready) break;
            await flushTwoFrames();
        }
        await page.waitForFunction(
            () => !document.getElementById('newswire-pause-btn').classList.contains('hidden'),
            { timeout: 5000 }
        );
    }, 120000);

    afterAll(async () => {
        await teardownBrowser(browser);
    });

    test('keeps the visible row anchored within ±1px at the 300-row cap across +1 and +3 incoming items', async () => {
        await clearNewswireList();

        // Seed 300 rows (hits MAX_NEWSWIRE_ROWS cap)
        const seed300 = makeEventsNewestFirst('cap', 1, 300);
        await broadcastToSidepanel({ type: 'newswire:events', events: seed300 });
        await page.waitForFunction(
            () => document.querySelectorAll('#newswire-list .newswire-item').length === 300,
            { timeout: 10000 }
        );

        const initial = await page.evaluate(() => new Promise((resolve) => {
            const section = document.getElementById('newswire-section');
            const list = document.getElementById('newswire-list');
            section.scrollIntoView({ block: 'start' });
            list.scrollTop = 600;
            requestAnimationFrame(() => requestAnimationFrame(() => {
                const listRect = list.getBoundingClientRect();
                const items = Array.from(list.querySelectorAll('.newswire-item'));
                const target = items.find((el) => {
                    const r = el.getBoundingClientRect();
                    return (r.top - listRect.top) >= 20 && (r.bottom - listRect.top) <= list.clientHeight;
                });
                const targetRect = target.getBoundingClientRect();
                resolve({
                    targetId: target.dataset.eventId,
                    scrollTop: list.scrollTop,
                    clientHeight: list.clientHeight,
                    scrollHeight: list.scrollHeight,
                    relTop: Math.round((targetRect.top - listRect.top) * 100) / 100,
                    viewportTop: Math.round(targetRect.top * 100) / 100,
                });
            }));
        }));

        expect(initial.scrollTop).toBe(600);
        expect(initial.scrollHeight).toBeGreaterThan(initial.clientHeight + 600);
        expect(initial.targetId).toBeTruthy();

        // Deliver +1 live event at the 300-row cap
        await broadcastToSidepanel({
            type: 'newswire:events',
            events: makeEventsNewestFirst('cap', 301, 1),
        });
        await page.waitForFunction(
            () => Boolean(document.querySelector('#newswire-list [data-event-id="tree:cap-301"]')),
            { timeout: 5000 }
        );
        await flushTwoFrames();

        const after1 = await page.evaluate((targetId) => {
            const list = document.getElementById('newswire-list');
            const target = list.querySelector(`[data-event-id="${targetId}"]`);
            const listRect = list.getBoundingClientRect();
            const targetRect = target.getBoundingClientRect();
            return {
                count: list.childElementCount,
                scrollTop: list.scrollTop,
                relTop: Math.round((targetRect.top - listRect.top) * 100) / 100,
                viewportTop: Math.round(targetRect.top * 100) / 100,
            };
        }, initial.targetId);

        // Deliver +3 more live events at the 300-row cap
        await broadcastToSidepanel({
            type: 'newswire:events',
            events: makeEventsNewestFirst('cap', 302, 3),
        });
        await page.waitForFunction(
            () => Boolean(document.querySelector('#newswire-list [data-event-id="tree:cap-304"]')),
            { timeout: 5000 }
        );
        await flushTwoFrames();

        const after3 = await page.evaluate((targetId) => {
            const list = document.getElementById('newswire-list');
            const target = list.querySelector(`[data-event-id="${targetId}"]`);
            const listRect = list.getBoundingClientRect();
            const targetRect = target.getBoundingClientRect();
            return {
                count: list.childElementCount,
                scrollTop: list.scrollTop,
                relTop: Math.round((targetRect.top - listRect.top) * 100) / 100,
                viewportTop: Math.round(targetRect.top * 100) / 100,
            };
        }, initial.targetId);

        expect(after1.count).toBe(300);
        expect(after3.count).toBe(300);

        const drift1 = Math.abs(after1.viewportTop - initial.viewportTop);
        const drift3 = Math.abs(after3.viewportTop - initial.viewportTop);
        if (drift1 > 1 || drift3 > 1) {
            throw new Error(
                `300-row cap scroll jump on ${initial.targetId}: ` +
                `relTop ${initial.relTop}px -> ${after1.relTop}px (+1) -> ${after3.relTop}px (+3) ` +
                `(viewportTop ${initial.viewportTop}px -> ${after1.viewportTop}px -> ${after3.viewportTop}px; ` +
                `scrollTop ${initial.scrollTop} -> ${after1.scrollTop} -> ${after3.scrollTop})`
            );
        }
        expect(drift1).toBeLessThanOrEqual(1);
        expect(drift3).toBeLessThanOrEqual(1);
    }, 120000);

    test('keeps the visible row anchored within ±1px below the cap (60 rows) across +1 and +3 incoming items', async () => {
        await clearNewswireList();

        const seed60 = makeEventsNewestFirst('sub', 1, 60);
        await broadcastToSidepanel({ type: 'newswire:events', events: seed60 });
        await page.waitForFunction(
            () => document.querySelectorAll('#newswire-list .newswire-item').length === 60,
            { timeout: 10000 }
        );

        const initial = await page.evaluate(() => new Promise((resolve) => {
            const section = document.getElementById('newswire-section');
            const list = document.getElementById('newswire-list');
            section.scrollIntoView({ block: 'start' });
            const maxScroll = list.scrollHeight - list.clientHeight;
            const desiredScroll = Math.min(600, Math.max(400, maxScroll - 120));
            list.scrollTop = desiredScroll;
            requestAnimationFrame(() => requestAnimationFrame(() => {
                const listRect = list.getBoundingClientRect();
                const items = Array.from(list.querySelectorAll('.newswire-item'));
                const target = items.find((el) => {
                    const r = el.getBoundingClientRect();
                    return (r.top - listRect.top) >= 20 && (r.bottom - listRect.top) <= list.clientHeight;
                });
                const targetRect = target.getBoundingClientRect();
                resolve({
                    targetId: target.dataset.eventId,
                    scrollTop: list.scrollTop,
                    maxScroll,
                    relTop: Math.round((targetRect.top - listRect.top) * 100) / 100,
                    viewportTop: Math.round(targetRect.top * 100) / 100,
                });
            }));
        }));

        expect(initial.scrollTop).toBeGreaterThanOrEqual(400);
        expect(initial.maxScroll).toBeGreaterThan(initial.scrollTop + 50);

        await broadcastToSidepanel({
            type: 'newswire:events',
            events: makeEventsNewestFirst('sub', 61, 1),
        });
        await page.waitForFunction(
            () => Boolean(document.querySelector('#newswire-list [data-event-id="tree:sub-61"]')),
            { timeout: 5000 }
        );
        await flushTwoFrames();

        const after1 = await page.evaluate((targetId) => {
            const list = document.getElementById('newswire-list');
            const target = list.querySelector(`[data-event-id="${targetId}"]`);
            const listRect = list.getBoundingClientRect();
            const targetRect = target.getBoundingClientRect();
            return {
                count: list.childElementCount,
                scrollTop: list.scrollTop,
                relTop: Math.round((targetRect.top - listRect.top) * 100) / 100,
                viewportTop: Math.round(targetRect.top * 100) / 100,
            };
        }, initial.targetId);

        await broadcastToSidepanel({
            type: 'newswire:events',
            events: makeEventsNewestFirst('sub', 62, 3),
        });
        await page.waitForFunction(
            () => Boolean(document.querySelector('#newswire-list [data-event-id="tree:sub-64"]')),
            { timeout: 5000 }
        );
        await flushTwoFrames();

        const after3 = await page.evaluate((targetId) => {
            const list = document.getElementById('newswire-list');
            const target = list.querySelector(`[data-event-id="${targetId}"]`);
            const listRect = list.getBoundingClientRect();
            const targetRect = target.getBoundingClientRect();
            return {
                count: list.childElementCount,
                scrollTop: list.scrollTop,
                relTop: Math.round((targetRect.top - listRect.top) * 100) / 100,
                viewportTop: Math.round(targetRect.top * 100) / 100,
            };
        }, initial.targetId);

        expect(after1.count).toBe(61);
        expect(after3.count).toBe(64);

        const drift1 = Math.abs(after1.viewportTop - initial.viewportTop);
        const drift3 = Math.abs(after3.viewportTop - initial.viewportTop);
        if (drift1 > 1 || drift3 > 1) {
            throw new Error(
                `60-row below-cap scroll jump on ${initial.targetId}: ` +
                `relTop ${initial.relTop}px -> ${after1.relTop}px (+1) -> ${after3.relTop}px (+3) ` +
                `(viewportTop ${initial.viewportTop}px -> ${after1.viewportTop}px -> ${after3.viewportTop}px)`
            );
        }
        expect(drift1).toBeLessThanOrEqual(1);
        expect(drift3).toBeLessThanOrEqual(1);
    }, 120000);

    test('prefers-reduced-motion: reduce suppresses transitions (<= 0.001s) even over SortableJS inline transition styles', async () => {
        let createdTabId = null;
        let createdBookmarkId = null;

        try {
            const fixtures = await page.evaluate(async () => {
                const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
                const groupId = await chrome.tabs.group({ tabIds: [tab.id] });
                await chrome.tabGroups.update(groupId, { title: 'RM Group' });
                const bm = await chrome.bookmarks.create({
                    parentId: '1',
                    title: 'RM Bookmark Fixture',
                    url: 'https://example.com/rm-bookmark',
                });
                return { tabId: tab.id, bookmarkId: bm.id };
            });
            createdTabId = fixtures.tabId;
            createdBookmarkId = fixtures.bookmarkId;

            await expandBookmarksBar(page);
            await page.waitForSelector('.tab-group-header', { timeout: 10000 });
            await page.waitForSelector(`.bookmark-item[data-bookmark-id="${createdBookmarkId}"]`, { timeout: 10000 });

            await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
            await page.waitForFunction(
                () => window.matchMedia('(prefers-reduced-motion: reduce)').matches,
                { timeout: 5000 }
            );

            const durations = await page.evaluate((bmId) => {
                const parseMaxSeconds = (raw) =>
                    Math.max(
                        ...String(raw)
                            .split(',')
                            .map((part) => {
                                const trimmed = part.trim();
                                if (trimmed.endsWith('ms')) return parseFloat(trimmed) / 1000;
                                return parseFloat(trimmed) || 0;
                            })
                    );

                const groupHeader = document.querySelector('.tab-group-header');
                const bookmarkItem = document.querySelector(`.bookmark-item[data-bookmark-id="${bmId}"]`);
                const tabItem = document.querySelector('.tab-item');

                // Simulate SortableJS FLIP inline transition injection during drag reordering
                groupHeader.style.transition = 'transform 150ms';
                bookmarkItem.style.transition = 'transform 150ms';
                tabItem.style.transition = 'transform 150ms';

                const result = {
                    groupHeaderRaw: getComputedStyle(groupHeader).transitionDuration,
                    bookmarkItemRaw: getComputedStyle(bookmarkItem).transitionDuration,
                    tabItemRaw: getComputedStyle(tabItem).transitionDuration,
                    groupHeaderSec: parseMaxSeconds(getComputedStyle(groupHeader).transitionDuration),
                    bookmarkItemSec: parseMaxSeconds(getComputedStyle(bookmarkItem).transitionDuration),
                    tabItemSec: parseMaxSeconds(getComputedStyle(tabItem).transitionDuration),
                };

                groupHeader.style.transition = '';
                bookmarkItem.style.transition = '';
                tabItem.style.transition = '';
                return result;
            }, createdBookmarkId);

            expect(durations.groupHeaderSec).toBeLessThanOrEqual(0.001);
            expect(durations.bookmarkItemSec).toBeLessThanOrEqual(0.001);
            expect(durations.tabItemSec).toBeLessThanOrEqual(0.001);
        } finally {
            await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'no-preference' }]);
            await page.evaluate(async (tabId, bmId) => {
                if (tabId !== null) {
                    try { await chrome.tabs.remove(tabId); } catch (_) { }
                }
                if (bmId !== null) {
                    try { await chrome.bookmarks.remove(bmId); } catch (_) { }
                }
            }, createdTabId, createdBookmarkId);
        }
    }, 120000);

    test('prefers-reduced-motion: reduce never overrides the SortableJS touch fallback ghost inline transform', async () => {
        try {
            await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
            await page.waitForFunction(
                () => window.matchMedia('(prefers-reduced-motion: reduce)').matches,
                { timeout: 5000 }
            );

            const transforms = await page.evaluate(() => {
                // Touch drags always use SortableJS fallback mode: the ghost is a cloneNode() of the
                // dragged row that KEEPS .sortable-chosen, adds .sortable-fallback/.sortable-drag, and
                // follows the finger via an inline `transform: matrix(...)`. The class lists below mirror
                // ghosts observed during real touch drags. An `!important` transform rule matching the
                // ghost freezes it in place while the finger moves.
                const measure = (className) => {
                    const el = document.createElement('div');
                    el.className = className;
                    el.style.cssText = 'position: fixed; top: 0; left: 0; pointer-events: none; transform: matrix(1, 0, 0, 1, 0, 100);';
                    document.body.appendChild(el);
                    const value = getComputedStyle(el).transform;
                    el.remove();
                    return value;
                };
                return {
                    tabGhost: measure('tab-item active sortable-chosen sortable-fallback sortable-drag'),
                    bookmarkGhost: measure('bookmark-item sortable-chosen sortable-fallback sortable-drag'),
                    chosenRowInList: measure('tab-item sortable-chosen'),
                };
            });

            expect(transforms.tabGhost).toBe('matrix(1, 0, 0, 1, 0, 100)');
            expect(transforms.bookmarkGhost).toBe('matrix(1, 0, 0, 1, 0, 100)');
            // The chosen row left in the list still drops its scale feedback under reduced motion.
            expect(transforms.chosenRowInList).toBe('none');
        } finally {
            await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'no-preference' }]);
        }
    }, 30000);

    test('scrolling #newswire-list or prepending live newswire items preserves active tab hover tooltip, while scrolling document dismisses it', async () => {
        const extraTabIds = [];
        try {
            // Ensure #newswire-list has scrollable rows AND document itself has scrollable overflow
            await clearNewswireList();
            await broadcastToSidepanel({
                type: 'newswire:events',
                events: makeEventsNewestFirst('hov', 1, 60),
            });
            await page.waitForFunction(
                () => document.querySelectorAll('#newswire-list .newswire-item').length === 60,
                { timeout: 10000 }
            );

            const createdIds = await page.evaluate(async () => {
                const ids = [];
                for (let i = 0; i < 25; i++) {
                    const t = await chrome.tabs.create({ url: 'about:blank', active: false });
                    ids.push(t.id);
                }
                return ids;
            });
            extraTabIds.push(...createdIds);
            await waitForTabCount(page, 25, 15000);

            await page.evaluate(() => new Promise((resolve) => {
                window.scrollTo(0, 0);
                const list = document.getElementById('newswire-list');
                list.scrollTop = 100;
                requestAnimationFrame(() => requestAnimationFrame(resolve));
            }));

            // Hover the first .tab-item and wait for the real hover summary tooltip to appear
            await page.hover('.tab-item');
            await page.waitForSelector('.hover-tooltip.visible', { timeout: 8000 });

            // 1) Scroll #newswire-list (inner scrollable element) and wait for native scroll event + 2 rAFs
            const visibleAfterInnerScroll = await page.evaluate(() => new Promise((resolve) => {
                const list = document.getElementById('newswire-list');
                const onScroll = () => {
                    requestAnimationFrame(() => requestAnimationFrame(() => {
                        const tt = document.querySelector('.hover-tooltip');
                        resolve(Boolean(tt && tt.classList.contains('visible')));
                    }));
                };
                list.addEventListener('scroll', onScroll, { once: true });
                list.scrollTop = 280;
            }));
            expect(visibleAfterInnerScroll).toBe(true);

            // 2) Prepend a live newswire event while scrolled down inside #newswire-list
            await broadcastToSidepanel({
                type: 'newswire:events',
                events: makeEventsNewestFirst('hov', 61, 1),
            });
            await page.waitForFunction(
                () => Boolean(document.querySelector('#newswire-list [data-event-id="tree:hov-61"]')),
                { timeout: 5000 }
            );
            await flushTwoFrames();

            const visibleAfterPrepend = await page.$eval(
                '.hover-tooltip',
                (el) => el.classList.contains('visible')
            );
            expect(visibleAfterPrepend).toBe(true);

            // 3) Scroll document/window -> MUST dismiss the active hover tooltip immediately
            const visibleAfterWindowScroll = await page.evaluate(() => new Promise((resolve) => {
                const onWinScroll = () => {
                    requestAnimationFrame(() => requestAnimationFrame(() => {
                        const tt = document.querySelector('.hover-tooltip');
                        resolve(Boolean(tt && tt.classList.contains('visible')));
                    }));
                };
                window.addEventListener('scroll', onWinScroll, { once: true });
                window.scrollTo(0, 120);
            }));
            expect(visibleAfterWindowScroll).toBe(false);
        } finally {
            await page.mouse.move(0, 0);
            await page.evaluate(async (ids) => {
                window.scrollTo(0, 0);
                if (ids.length > 0) {
                    try { await chrome.tabs.remove(ids); } catch (_) { }
                }
            }, extraTabIds);
        }
    }, 120000);
});

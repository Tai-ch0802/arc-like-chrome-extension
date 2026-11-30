const { setupBrowser, teardownBrowser } = require('./setup');

describe('Pin Search Results to Window & Bidirectional Merge (BASE-031)', () => {
    let browser;
    let page;
    let extensionId;
    let sidePanelUrl;
    const extraWindowIds = new Set();
    const createdTabIds = new Set();

    beforeAll(async () => {
        const setup = await setupBrowser();
        browser = setup.browser;
        page = setup.page;
        extensionId = setup.extensionId;
        sidePanelUrl = setup.sidePanelUrl;
        await page.waitForSelector('#tab-list', { timeout: 15000 });
    }, 120000);

    afterAll(async () => {
        try {
            await page.evaluate(async (winIds, tabIds) => {
                for (const wid of winIds) {
                    await chrome.windows.remove(wid).catch(() => {});
                }
                if (tabIds.length > 0) {
                    await chrome.tabs.remove(tabIds).catch(() => {});
                }
                await chrome.storage.local.remove(['pinnedSearchWindows', 'searchHistory']);
            }, [...extraWindowIds], [...createdTabIds]);
        } catch { /* ignore */ }
        await teardownBrowser(browser);
    });

    test('end-to-end: pin search results (excluding native pinned), merge back as named group, undo, and merge from Other Windows', async () => {
        // 1. Identify origin window and seed test tabs with settled http URLs
        const originWinId = await page.evaluate(async () => {
            const w = await chrome.windows.getCurrent();
            return w.id;
        });

        const seeded = await page.evaluate(async (windowId) => {
            const waitUrlSettled = async (tabId) => {
                for (let i = 0; i < 60; i++) {
                    const t = await chrome.tabs.get(tabId);
                    if (t && t.url && t.url.startsWith('https://')) return t;
                    await new Promise(r => setTimeout(r, 100));
                }
                return chrome.tabs.get(tabId);
            };

            const pinnedMatch = await chrome.tabs.create({
                windowId,
                url: 'https://example.com/?role=pinned-mail',
                pinned: true,
                active: false,
            });
            const matchA = await chrome.tabs.create({
                windowId,
                url: 'https://example.com/?role=hit-a',
                active: false,
            });
            const matchB = await chrome.tabs.create({
                windowId,
                url: 'https://example.org/?role=hit-b',
                active: false,
            });
            const stayUnmatched = await chrome.tabs.create({
                windowId,
                url: 'https://www.iana.org/',
                active: false,
            });

            await Promise.all([
                waitUrlSettled(pinnedMatch.id),
                waitUrlSettled(matchA.id),
                waitUrlSettled(matchB.id),
                waitUrlSettled(stayUnmatched.id),
            ]);

            return {
                pinnedMatchId: pinnedMatch.id,
                matchAId: matchA.id,
                matchBId: matchB.id,
                stayUnmatchedId: stayUnmatched.id,
            };
        }, originWinId);

        createdTabIds.add(seeded.pinnedMatchId);
        createdTabIds.add(seeded.matchAId);
        createdTabIds.add(seeded.matchBId);
        createdTabIds.add(seeded.stayUnmatchedId);

        // Wait until all seeded tabs appear in the sidebar DOM
        await page.waitForFunction(
            (ids) => ids.every(id => !!document.querySelector(`.tab-item[data-tab-id="${id}"]`)),
            { timeout: 15000, polling: 100 },
            [seeded.pinnedMatchId, seeded.matchAId, seeded.matchBId, seeded.stayUnmatchedId]
        );

        // 2. Search "example" -> matches pinnedMatch, matchA, matchB, but Pin button must count ONLY 2 (excluding native pinned!)
        await page.evaluate(() => {
            const box = document.getElementById('search-box');
            box.value = 'example';
            box.dispatchEvent(new Event('input', { bubbles: true }));
        });

        await page.waitForFunction(
            () => {
                const btn = document.getElementById('pin-search-window-btn');
                return btn && !btn.classList.contains('hidden') && btn.textContent.includes('(2)');
            },
            { timeout: 15000, polling: 100 }
        );

        // 3. Click "Pin to window (2)" -> extracts matchA & matchB without reloading (same tabIds!)
        await page.click('#pin-search-window-btn');

        const extractInfo = await page.waitForFunction(
            async (aId, bId, pId, origWId) => {
                const a = await chrome.tabs.get(aId).catch(() => null);
                const b = await chrome.tabs.get(bId).catch(() => null);
                const p = await chrome.tabs.get(pId).catch(() => null);
                const box = document.getElementById('search-box');
                if (!a || !b || !p) return null;
                if (a.windowId === origWId || a.windowId !== b.windowId) return null;
                if (p.windowId !== origWId || !p.pinned) return null;
                if (box && box.value !== '') return null;
                const { pinnedSearchWindows } = await chrome.storage.local.get('pinnedSearchWindows');
                const entry = pinnedSearchWindows && pinnedSearchWindows[String(a.windowId)];
                if (!entry || entry.query !== 'example') return null;
                return { pinnedWindowId: a.windowId, entry };
            },
            { timeout: 15000, polling: 100 },
            seeded.matchAId,
            seeded.matchBId,
            seeded.pinnedMatchId,
            originWinId
        ).then(h => h.jsonValue());

        const pinnedWindowId = extractInfo.pinnedWindowId;
        extraWindowIds.add(pinnedWindowId);

        // Verify no extra blank tab was spawned in the pinned window (only matchA & matchB)
        const pinnedWinTabsInitial = await page.evaluate(
            (wId) => chrome.tabs.query({ windowId: wId }),
            pinnedWindowId
        );
        expect(pinnedWinTabsInitial.map(t => t.id).sort()).toEqual([seeded.matchAId, seeded.matchBId].sort());

        // Verify Other Windows in origin sidepanel shows `.is-pinned-window` with "example"
        await page.waitForFunction(
            (wId) => {
                const row = document.querySelector(`.window-folder.is-pinned-window[data-window-id="${wId}"]`);
                return row && row.textContent.includes('example') && !!row.querySelector('.window-pin-badge');
            },
            { timeout: 15000, polling: 100 },
            pinnedWindowId
        );

        // 4. Open a follow-up child tab in the pinned window (URL does NOT contain "example")
        //    AND open sidepanel.html inside the pinned window to exercise its top banner!
        const followupTabId = await page.evaluate(async (wId) => {
            const t = await chrome.tabs.create({ windowId: wId, url: 'https://www.rfc-editor.org/', active: false });
            for (let i = 0; i < 60; i++) {
                const cur = await chrome.tabs.get(t.id);
                if (cur && cur.url && cur.url.startsWith('https://')) break;
                await new Promise(r => setTimeout(r, 100));
            }
            return t.id;
        }, pinnedWindowId);
        createdTabIds.add(followupTabId);

        const pinnedPanelTargetPromise = browser.waitForTarget(
            t => t.type() === 'page' && t.url() === `${sidePanelUrl}#pinned-win`,
            { timeout: 15000 }
        );
        const pinnedPanelTabId = await page.evaluate(async ({ wId, url }) => {
            const t = await chrome.tabs.create({ windowId: wId, url: `${url}#pinned-win`, active: true });
            return t.id;
        }, { wId: pinnedWindowId, url: sidePanelUrl });
        createdTabIds.add(pinnedPanelTabId);

        const pinnedPanelTarget = await pinnedPanelTargetPromise;
        const pinnedPanelPage = await pinnedPanelTarget.page();

        await pinnedPanelPage.waitForFunction(
            () => {
                const bar = document.getElementById('pinned-window-bar');
                const label = document.getElementById('pinned-window-bar-label');
                return bar && !bar.classList.contains('hidden') && label?.textContent === 'example';
            },
            { timeout: 15000, polling: 100 }
        );

        // Remove the helper panel tab right after clicking Merge? Even simpler: close helper tab?
        // Actually clicking `#pinned-window-merge-btn` moves ALL tabs of pinnedWindowId (matchA, matchB, followup, helper)
        // back to originWindowId, closing pinnedWindowId automatically AND bundling them into group "example"!
        await pinnedPanelPage.click('#pinned-window-merge-btn');

        // 5. Verify in origin window: pinnedWindowId is closed, matchA/matchB/followup are in originWinId
        //    AND grouped under a Tab Group titled "example"!
        const mergedState = await page.waitForFunction(
            async (origWId, oldPinnedWId, aId, bId, fId) => {
                const oldWin = await chrome.windows.get(oldPinnedWId).catch(() => null);
                if (oldWin) return null; // wait until closed
                const [a, b, f] = await Promise.all([
                    chrome.tabs.get(aId).catch(() => null),
                    chrome.tabs.get(bId).catch(() => null),
                    chrome.tabs.get(fId).catch(() => null),
                ]);
                if (!a || !b || !f) return null;
                if (a.windowId !== origWId || b.windowId !== origWId || f.windowId !== origWId) return null;
                if (a.groupId <= 0 || a.groupId !== b.groupId || a.groupId !== f.groupId) return null;
                const grp = await chrome.tabGroups.get(a.groupId).catch(() => null);
                if (!grp || grp.title !== 'example') return null;
                const undoBtn = document.getElementById('toast-undo-btn');
                const toastVisible = undoBtn && !undoBtn.classList.contains('hidden')
                    && !document.getElementById('toast-container')?.classList.contains('hidden');
                if (!toastVisible) return null;
                return { groupId: grp.id, groupTitle: grp.title };
            },
            { timeout: 15000, polling: 100 },
            originWinId,
            pinnedWindowId,
            seeded.matchAId,
            seeded.matchBId,
            followupTabId
        ).then(h => h.jsonValue());

        expect(mergedState.groupTitle).toBe('example');
        extraWindowIds.delete(pinnedWindowId);

        // 6. Click Undo on the Toast in origin window -> splits those tabs back out into a restored pinned window!
        await page.click('#toast-undo-btn');

        const undoneInfo = await page.waitForFunction(
            async (origWId, aId, fId) => {
                const a = await chrome.tabs.get(aId).catch(() => null);
                const f = await chrome.tabs.get(fId).catch(() => null);
                if (!a || !f || a.windowId === origWId || a.windowId !== f.windowId) return null;
                const row = document.querySelector(`.window-folder.is-pinned-window[data-window-id="${a.windowId}"]`);
                if (!row) return null;
                return { restoredWindowId: a.windowId };
            },
            { timeout: 15000, polling: 100 },
            originWinId,
            seeded.matchAId,
            followupTabId
        ).then(h => h.jsonValue());

        const restoredWindowId = undoneInfo.restoredWindowId;
        extraWindowIds.add(restoredWindowId);

        // 7. Merge back directly from Origin Window's "Other Windows" `.window-merge-btn`!
        await page.click(`.window-folder.is-pinned-window[data-window-id="${restoredWindowId}"] .window-merge-btn`);

        await page.waitForFunction(
            async (origWId, targetClosedWId, aId, bId, fId) => {
                const closed = await chrome.windows.get(targetClosedWId).catch(() => null);
                if (closed) return false;
                const [a, b, f] = await Promise.all([
                    chrome.tabs.get(aId).catch(() => null),
                    chrome.tabs.get(bId).catch(() => null),
                    chrome.tabs.get(fId).catch(() => null),
                ]);
                if (!a || !b || !f) return false;
                if (a.windowId !== origWId || b.windowId !== origWId || f.windowId !== origWId) return false;
                if (a.groupId <= 0) return false;
                const grp = await chrome.tabGroups.get(a.groupId).catch(() => null);
                return Boolean(grp && grp.title === 'example');
            },
            { timeout: 15000, polling: 100 },
            originWinId,
            restoredWindowId,
            seeded.matchAId,
            seeded.matchBId,
            followupTabId
        );
        extraWindowIds.delete(restoredWindowId);
    }, 90000);
}, 180000);

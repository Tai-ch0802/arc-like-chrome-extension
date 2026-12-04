const http = require('http');
const { setupBrowser, teardownBrowser } = require('./setup');

describe('Pin Search Results to Window & Bidirectional Merge (BASE-031)', () => {
    let browser;
    let page;
    let sidePanelUrl;
    let server;
    let baseUrl;
    const extraWindowIds = new Set();
    const createdTabIds = new Set();

    // Pure literal HTML switch (zero request dataflow into response body — CodeQL js/reflected-xss)
    function resolveFixtureHtml(rawUrl) {
        const pathname = new URL(rawUrl || '/', 'http://127.0.0.1').pathname;
        switch (pathname) {
            case '/pinquery-mail':
                return '<!doctype html><html><head><title>PinqueryMail</title></head><body>PinqueryMail</body></html>';
            case '/pinquery-hit-a':
                return '<!doctype html><html><head><title>PinqueryHitA</title></head><body>PinqueryHitA</body></html>';
            case '/pinquery-hit-b':
                return '<!doctype html><html><head><title>PinqueryHitB</title></head><body>PinqueryHitB</body></html>';
            case '/unrelated-stay':
                return '<!doctype html><html><head><title>UnrelatedStay</title></head><body>UnrelatedStay</body></html>';
            case '/followup-doc':
                return '<!doctype html><html><head><title>FollowupDoc</title></head><body>FollowupDoc</body></html>';
            case '/ws-doc':
                return '<!doctype html><html><head><title>WorkspaceBoundDoc</title></head><body>WorkspaceBoundDoc</body></html>';
            default:
                return '<!doctype html><html><head><title>Fixture</title></head><body>Fixture</body></html>';
        }
    }

    beforeAll(async () => {
        server = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(resolveFixtureHtml(req.url));
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}`;

        const setup = await setupBrowser();
        browser = setup.browser;
        page = setup.page;
        sidePanelUrl = setup.sidePanelUrl;
        await page.waitForSelector('#tab-list', { timeout: 15000 });
    }, 120000);

    afterEach(async () => {
        try {
            await page.evaluate(async (winIds, tabIds) => {
                const box = document.getElementById('search-box');
                if (box && box.value !== '') {
                    box.value = '';
                    box.dispatchEvent(new Event('input', { bubbles: true }));
                }
                for (const wid of winIds) {
                    await chrome.windows.remove(wid).catch(() => {});
                }
                if (tabIds.length > 0) {
                    await chrome.tabs.remove(tabIds).catch(() => {});
                }
                await chrome.storage.session.remove(['pinnedSearchWindows']);
                await chrome.storage.local.remove(['searchHistory']);
            }, [...extraWindowIds], [...createdTabIds]);
        } catch { /* ignore */ }
        extraWindowIds.clear();
        createdTabIds.clear();
    });

    afterAll(async () => {
        await teardownBrowser(browser);
        if (server) {
            await new Promise((resolve) => server.close(() => resolve()));
        }
    });

    test('end-to-end: pin search results (session storage, excluding native pinned), merge back as named group, undo, and keyboard-merge from Other Windows', async () => {
        // 1. Identify origin window and seed local 127.0.0.1 tabs (zero external network dependency)
        const originWinId = await page.evaluate(async () => {
            const w = await chrome.windows.getCurrent();
            return w.id;
        });

        const seeded = await page.evaluate(async ({ windowId, rootUrl }) => {
            const waitUrlSettled = async (tabId) => {
                for (let i = 0; i < 60; i++) {
                    const t = await chrome.tabs.get(tabId);
                    if (t && t.url && t.url.startsWith('http://127.0.0.1:')) return t;
                    await new Promise(r => setTimeout(r, 50));
                }
                return chrome.tabs.get(tabId);
            };

            const pinnedMatch = await chrome.tabs.create({
                windowId,
                url: `${rootUrl}/pinquery-mail`,
                pinned: true,
                active: false,
            });
            const matchA = await chrome.tabs.create({
                windowId,
                url: `${rootUrl}/pinquery-hit-a`,
                active: false,
            });
            const matchB = await chrome.tabs.create({
                windowId,
                url: `${rootUrl}/pinquery-hit-b`,
                active: false,
            });
            const stayUnmatched = await chrome.tabs.create({
                windowId,
                url: `${rootUrl}/unrelated-stay`,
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
        }, { windowId: originWinId, rootUrl: baseUrl });

        createdTabIds.add(seeded.pinnedMatchId);
        createdTabIds.add(seeded.matchAId);
        createdTabIds.add(seeded.matchBId);
        createdTabIds.add(seeded.stayUnmatchedId);

        // Wait until all seeded tabs appear in the sidebar DOM with settled titles
        await page.waitForFunction(
            (ids) => ids.every(id => {
                const titleEl = document.querySelector(`.tab-item[data-tab-id="${id}"] .tab-title`);
                return titleEl && titleEl.textContent && titleEl.textContent !== 'Loading...';
            }),
            { timeout: 15000, polling: 100 },
            [seeded.pinnedMatchId, seeded.matchAId, seeded.matchBId, seeded.stayUnmatchedId]
        );

        // 2. Search "pinquery" -> matches pinnedMatch, matchA, matchB, but Pin button must count ONLY 2 (excluding native pinned!)
        await page.evaluate(() => {
            const box = document.getElementById('search-box');
            box.value = 'pinquery';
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
        //    and persists metadata in `chrome.storage.session` (never `chrome.storage.local`)!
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
                const sessionData = await chrome.storage.session.get('pinnedSearchWindows');
                const localData = await chrome.storage.local.get('pinnedSearchWindows');
                const entry = sessionData.pinnedSearchWindows && sessionData.pinnedSearchWindows[String(a.windowId)];
                if (!entry || entry.query !== 'pinquery') return null;
                return {
                    pinnedWindowId: a.windowId,
                    entry,
                    hasLocalLeak: Boolean(localData.pinnedSearchWindows),
                };
            },
            { timeout: 15000, polling: 100 },
            seeded.matchAId,
            seeded.matchBId,
            seeded.pinnedMatchId,
            originWinId
        ).then(h => h.jsonValue());

        expect(extractInfo.hasLocalLeak).toBe(false);
        const pinnedWindowId = extractInfo.pinnedWindowId;
        extraWindowIds.add(pinnedWindowId);

        // Verify no extra blank tab was spawned in the pinned window (only matchA & matchB)
        const pinnedWinTabsInitial = await page.evaluate(
            (wId) => chrome.tabs.query({ windowId: wId }),
            pinnedWindowId
        );
        expect(pinnedWinTabsInitial.map(t => t.id).sort()).toEqual([seeded.matchAId, seeded.matchBId].sort());

        // Verify Other Windows in origin sidepanel shows `.is-pinned-window` with "pinquery"
        await page.waitForFunction(
            (wId) => {
                const row = document.querySelector(`.window-folder.is-pinned-window[data-window-id="${wId}"]`);
                return row && row.textContent.includes('pinquery') && !!row.querySelector('.window-pin-badge');
            },
            { timeout: 15000, polling: 100 },
            pinnedWindowId
        );

        // 4. Open a follow-up child tab in the pinned window (URL does NOT contain "pinquery")
        //    AND open sidepanel.html inside the pinned window to exercise its top banner!
        const followupTabId = await page.evaluate(async ({ wId, rootUrl }) => {
            const t = await chrome.tabs.create({ windowId: wId, url: `${rootUrl}/followup-doc`, active: false });
            for (let i = 0; i < 60; i++) {
                const cur = await chrome.tabs.get(t.id);
                if (cur && cur.url && cur.url.startsWith('http://127.0.0.1:')) break;
                await new Promise(r => setTimeout(r, 50));
            }
            return t.id;
        }, { wId: pinnedWindowId, rootUrl: baseUrl });
        createdTabIds.add(followupTabId);

        const panelTagUrl = `${sidePanelUrl}#pinned-win-${pinnedWindowId}`;
        const pinnedPanelTargetPromise = browser.waitForTarget(
            t => t.type() === 'page' && t.url() === panelTagUrl,
            { timeout: 15000 }
        );
        const pinnedPanelTabId = await page.evaluate(async ({ wId, url }) => {
            const t = await chrome.tabs.create({ windowId: wId, url, active: true });
            return t.id;
        }, { wId: pinnedWindowId, url: panelTagUrl });
        createdTabIds.add(pinnedPanelTabId);

        const pinnedPanelTarget = await pinnedPanelTargetPromise;
        const pinnedPanelPage = await pinnedPanelTarget.page();

        await pinnedPanelPage.waitForFunction(
            () => {
                const bar = document.getElementById('pinned-window-bar');
                const label = document.getElementById('pinned-window-bar-label');
                return bar && !bar.classList.contains('hidden') && label?.textContent === 'pinquery';
            },
            { timeout: 15000, polling: 100 }
        );

        await pinnedPanelPage.click('#pinned-window-merge-btn');

        // 5. Verify in origin window: pinnedWindowId is closed, matchA/matchB/followup are in originWinId
        //    AND grouped under a Tab Group titled "pinquery"!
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
                if (!grp || grp.title !== 'pinquery') return null;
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

        expect(mergedState.groupTitle).toBe('pinquery');
        extraWindowIds.delete(pinnedWindowId);

        // 6. Click Undo on the Toast in origin window -> splits those tabs back out into a restored pinned window!
        await page.click('#toast-undo-btn');

        const undoneInfo = await page.waitForFunction(
            async (origWId, aId, bId, fId) => {
                const [a, b, f] = await Promise.all([
                    chrome.tabs.get(aId).catch(() => null),
                    chrome.tabs.get(bId).catch(() => null),
                    chrome.tabs.get(fId).catch(() => null),
                ]);
                if (!a || !b || !f || a.windowId === origWId) return null;
                if (a.windowId !== b.windowId || a.windowId !== f.windowId) return null;
                const row = document.querySelector(`.window-folder.is-pinned-window[data-window-id="${a.windowId}"]`);
                if (!row) return null;
                return { restoredWindowId: a.windowId };
            },
            { timeout: 15000, polling: 100 },
            originWinId,
            seeded.matchAId,
            seeded.matchBId,
            followupTabId
        ).then(h => h.jsonValue());

        const restoredWindowId = undoneInfo.restoredWindowId;
        extraWindowIds.add(restoredWindowId);

        // 7. Keyboard navigation check (PR #266 review #6c) + merge back from Other Windows `.window-merge-btn`!
        await page.bringToFront();
        await page.evaluate((wId) => {
            const row = document.querySelector(`.window-folder.is-pinned-window[data-window-id="${wId}"]`);
            row?.focus();
        }, restoredWindowId);
        await page.keyboard.press('ArrowRight');
        await page.waitForFunction(
            () => document.activeElement?.classList.contains('window-merge-btn') === true,
            { timeout: 5000, polling: 100 }
        );
        await page.keyboard.press('Enter');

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
                return Boolean(grp && grp.title === 'pinquery');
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

    test('restores previous Workspace binding when undoing a merge of a workspace-bound regular window (PR #266 review #4)', async () => {
        const originWinId = await page.evaluate(async () => {
            const w = await chrome.windows.getCurrent();
            return w.id;
        });

        // Create a workspace-bound second window
        const wsSetup = await page.evaluate(async (rootUrl) => {
            const wsMod = await import('./modules/workspace/workspaceManager.js');
            await wsMod.initWorkspaces();
            const win = await chrome.windows.create({
                url: `${rootUrl}/ws-doc`,
                focused: false,
            });
            const tabId = win.tabs[0].id;
            for (let i = 0; i < 60; i++) {
                const cur = await chrome.tabs.get(tabId);
                if (cur && cur.url && cur.url.startsWith('http://127.0.0.1:')) break;
                await new Promise(r => setTimeout(r, 50));
            }
            const ws = await wsMod.createWorkspace({
                name: 'Review4Workspace',
                color: 'blue',
                snapshotWindowId: win.id,
            });
            await wsMod.setActiveWorkspace(win.id, ws.id);
            return { wsId: ws.id, winId: win.id, tabId };
        }, baseUrl);

        extraWindowIds.add(wsSetup.winId);
        createdTabIds.add(wsSetup.tabId);

        await page.waitForFunction(
            (wId) => !!document.querySelector(`.window-folder[data-window-id="${wId}"] .window-merge-btn`),
            { timeout: 15000, polling: 100 },
            wsSetup.winId
        );

        // Merge the workspace-bound regular window into originWinId
        await page.click(`.window-folder[data-window-id="${wsSetup.winId}"] .window-merge-btn`);

        await page.waitForFunction(
            async (origWId, closedWId, tId) => {
                const closed = await chrome.windows.get(closedWId).catch(() => null);
                if (closed) return false;
                const t = await chrome.tabs.get(tId).catch(() => null);
                const undoBtn = document.getElementById('toast-undo-btn');
                return Boolean(
                    t && t.windowId === origWId
                    && undoBtn && !undoBtn.classList.contains('hidden')
                    && !document.getElementById('toast-container')?.classList.contains('hidden')
                );
            },
            { timeout: 15000, polling: 100 },
            originWinId,
            wsSetup.winId,
            wsSetup.tabId
        );
        extraWindowIds.delete(wsSetup.winId);

        // Click Undo -> restores a standalone window AND re-attaches `wsSetup.wsId`!
        await page.click('#toast-undo-btn');

        const rebound = await page.waitForFunction(
            async (origWId, tId, expectedWsId) => {
                const t = await chrome.tabs.get(tId).catch(() => null);
                if (!t || t.windowId === origWId) return null;
                const { windowWorkspaceMap } = await chrome.storage.local.get('windowWorkspaceMap');
                if (!windowWorkspaceMap || windowWorkspaceMap[String(t.windowId)] !== expectedWsId) return null;
                return { restoredWindowId: t.windowId };
            },
            { timeout: 15000, polling: 100 },
            originWinId,
            wsSetup.tabId,
            wsSetup.wsId
        ).then(h => h.jsonValue());

        expect(typeof rebound.restoredWindowId).toBe('number');
        extraWindowIds.add(rebound.restoredWindowId);

        // Clean up the test workspace
        await page.evaluate(async (wsId) => {
            const wsMod = await import('./modules/workspace/workspaceManager.js');
            await wsMod.deleteWorkspace(wsId);
        }, wsSetup.wsId);
    }, 60000);
}, 180000);

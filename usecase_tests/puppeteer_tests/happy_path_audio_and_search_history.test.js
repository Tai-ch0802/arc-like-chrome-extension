const http = require('http');
const { setupBrowser, teardownBrowser } = require('./setup');

describe('Audio Indicator, Shared Search History & Search Exemption (BASE-030)', () => {
    let browser;
    let page;
    let extensionId;
    let server;
    let baseUrl;
    let createdTabIds = [];
    let extraWindowIds = [];

    // Pure literal HTML switch (zero request dataflow into response body — CodeQL js/reflected-xss)
    function resolveFixtureHtml(rawUrl) {
        const pathname = new URL(rawUrl || '/', 'http://127.0.0.1').pathname;
        switch (pathname) {
            case '/background-audio':
                return '<!doctype html><html><head><title>AudioFixture</title></head><body>AudioFixture</body></html>';
            case '/docs':
                return '<!doctype html><html><head><title>alpha-history-target</title></head><body>alpha-history-target</body></html>';
            case '/matched':
                return '<!doctype html><html><head><title>exemption-match-keyword-page</title></head><body>exemption-match-keyword-page</body></html>';
            case '/old-unrelated':
                return '<!doctype html><html><head><title>OldUnrelatedPage</title></head><body>OldUnrelatedPage</body></html>';
            case '/followup-child':
                return '<!doctype html><html><head><title>FollowupBrowse</title></head><body>FollowupBrowse</body></html>';
            case '/other-win-unrelated':
                return '<!doctype html><html><head><title>OtherWinUnrelated</title></head><body>OtherWinUnrelated</body></html>';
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
        extensionId = setup.extensionId;
        await page.waitForSelector('#tab-list', { timeout: 15000 });
    }, 120000);

    afterEach(async () => {
        if (extraWindowIds.length > 0) {
            try {
                await page.evaluate(async (wids) => {
                    for (const wid of wids) {
                        await chrome.windows.remove(wid).catch(() => {});
                    }
                }, extraWindowIds);
            } catch { /* ignore */ }
            extraWindowIds = [];
        }
        if (createdTabIds.length > 0) {
            try {
                await page.evaluate((ids) => new Promise(resolve => {
                    chrome.tabs.remove(ids, () => resolve());
                }), createdTabIds);
            } catch { /* ignore */ }
            createdTabIds = [];
        }
        try {
            await page.evaluate(async () => {
                await chrome.storage.local.remove(['searchHistory']);
                await chrome.storage.session.remove(['spotlightOriginWindowId']);
            });
        } catch { /* ignore */ }
    });

    afterAll(async () => {
        await teardownBrowser(browser);
        if (server) {
            await new Promise((resolve) => server.close(() => resolve()));
        }
    });

    async function ensureOnSidePanel() {
        if (!page.url().includes('sidepanel.html')) {
            await page.goto(`chrome-extension://${extensionId}/sidepanel.html`, { waitUntil: 'domcontentloaded' });
            await page.waitForSelector('#tab-list', { timeout: 15000 });
        }
    }

    async function createTestTab(pathAndQuery, active = false) {
        const fullUrl = `${baseUrl}${pathAndQuery}`;
        const tab = await page.evaluate(({ targetUrl, isActive }) => new Promise(resolve => {
            chrome.tabs.create({ url: targetUrl, active: isActive }, resolve);
        }), { targetUrl: fullUrl, isActive: active });
        createdTabIds.push(tab.id);
        return tab;
    }

    test('displays mute indicator on muted tab and unmutes on click without stealing focus', async () => {
        await ensureOnSidePanel();

        // Keep `page` (sidepanel.html tab) active in headless Chrome so RAF polling
        // stays live; `bgTab` is inactive and must remain inactive when muted/unmuted.
        const bgTab = await createTestTab('/background-audio', false);

        await page.waitForSelector(`.tab-item[data-tab-id="${bgTab.id}"]`, { timeout: 15000 });

        // Silent unmuted tab hides .tab-audio-btn
        const initialHidden = await page.$eval(
            `.tab-item[data-tab-id="${bgTab.id}"] .tab-audio-btn`,
            el => el.classList.contains('hidden')
        );
        expect(initialHidden).toBe(true);

        // Mute the background tab via Chrome API
        await page.evaluate((tabId) => new Promise(resolve => {
            chrome.tabs.update(tabId, { muted: true }, resolve);
        }), bgTab.id);

        // Audio button becomes visible in 'muted' state
        await page.waitForFunction(
            (tabId) => {
                const btn = document.querySelector(`.tab-item[data-tab-id="${tabId}"] .tab-audio-btn`);
                return btn && !btn.classList.contains('hidden') && btn.dataset.audioState === 'muted';
            },
            { timeout: 15000 },
            bgTab.id
        );

        // Click the audio button to unmute directly from the sidebar
        await page.click(`.tab-item[data-tab-id="${bgTab.id}"] .tab-audio-btn`);

        await page.waitForFunction(
            (tabId) => {
                const btn = document.querySelector(`.tab-item[data-tab-id="${tabId}"] .tab-audio-btn`);
                return btn && btn.classList.contains('hidden') && btn.dataset.audioState === 'silent';
            },
            { timeout: 15000 },
            bgTab.id
        );

        // Verify Chrome tab state: unmuted AND background tab did NOT steal active focus
        const afterState = await page.evaluate((tabId) => new Promise(resolve => {
            chrome.tabs.get(tabId, resolve);
        }), bgTab.id);
        expect(afterState.mutedInfo.muted).toBe(false);
        expect(afterState.active).toBe(false);
    }, 60000);

    test('commits search keyword on explicit intent, shares chips with Spotlight, and blocks recording when Spotlight origin turns incognito/invalid', async () => {
        await ensureOnSidePanel();
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#search-box', { timeout: 15000 });

        const docTab = await createTestTab('/docs', false);
        await page.waitForFunction(
            (tId) => document.querySelector(`.tab-item[data-tab-id="${tId}"] .tab-title`)?.textContent === 'alpha-history-target',
            { timeout: 15000, polling: 100 },
            docTab.id
        );

        // Typing alone must NOT pollute storage with half-typed prefixes
        await page.focus('#search-box');
        await page.type('#search-box', 'alpha-history');

        const duringTyping = await page.evaluate(() => new Promise(resolve => {
            chrome.storage.local.get(['searchHistory'], res => resolve(res.searchHistory || []));
        }));
        expect(duringTyping).toEqual([]);

        // Pressing Enter commits the query
        await page.keyboard.press('Enter');
        await page.waitForFunction(
            () => new Promise(resolve => {
                chrome.storage.local.get(['searchHistory'], res => {
                    resolve(Array.isArray(res.searchHistory) && res.searchHistory[0] === 'alpha-history');
                });
            }),
            { timeout: 10000 }
        );

        // Clearing search keeps focus on #search-box and reveals the recent history chip bar
        await page.click('#clear-search-btn');
        await page.waitForFunction(
            () => {
                const bar = document.getElementById('search-history-bar');
                const chip = bar?.querySelector('.search-history-chip__label');
                return bar && !bar.classList.contains('hidden') && chip?.textContent === 'alpha-history';
            },
            { timeout: 10000 }
        );

        // Clicking the chip populates #search-box and re-runs search
        await page.click('#search-history-bar .search-history-chip__label');
        await page.waitForFunction(
            () => {
                const box = document.getElementById('search-box');
                const bar = document.getElementById('search-history-bar');
                return box?.value === 'alpha-history' && bar?.classList.contains('hidden');
            },
            { timeout: 10000 }
        );

        // Navigate to Spotlight and verify the same history chip is shared there
        await page.goto(`chrome-extension://${extensionId}/spotlight.html`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#spotlight-input', { timeout: 15000 });
        await page.waitForFunction(
            () => {
                const bar = document.getElementById('spotlight-history-bar');
                const chip = bar?.querySelector('.search-history-chip__label');
                return bar && !bar.classList.contains('hidden') && chip?.textContent === 'alpha-history';
            },
            { timeout: 15000 }
        );

        // Clicking the chip in Spotlight filters Spotlight without closing the window
        await page.click('#spotlight-history-bar .search-history-chip__label');
        await page.waitForFunction(
            () => document.getElementById('spotlight-input')?.value === 'alpha-history',
            { timeout: 10000 }
        );

        // Dynamic origin window change (PR #266 review #2): switching spotlightOriginWindowId
        // to an unresolvable/incognito origin fails closed and blocks recording new queries!
        await page.evaluate(async () => {
            await chrome.storage.session.set({ spotlightOriginWindowId: 99999999 });
            const mod = await import('./modules/searchHistoryStore.js');
            await mod.recordSearchQuery('should-never-record');
        });
        const historyAfterBlocked = await page.evaluate(() => new Promise(resolve => {
            chrome.storage.local.get(['searchHistory'], res => resolve(res.searchHistory || []));
        }));
        expect(historyAfterBlocked).toEqual(['alpha-history']);

        // Clear Spotlight input and delete the chip via × (manual deletion still allowed)
        await page.evaluate(() => {
            const input = document.getElementById('spotlight-input');
            input.value = '';
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await page.waitForFunction(
            () => !document.getElementById('spotlight-history-bar')?.classList.contains('hidden'),
            { timeout: 10000 }
        );
        await page.click('#spotlight-history-bar .search-history-chip__remove');
        await page.waitForFunction(
            () => document.getElementById('spotlight-history-bar')?.classList.contains('hidden'),
            { timeout: 10000 }
        );
    }, 60000);

    test('exempts newly opened tabs ONLY in the current window during active search until search is modified or cleared', async () => {
        await ensureOnSidePanel();
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#search-box', { timeout: 15000 });

        const matchedTab = await createTestTab('/matched', false);
        const unrelatedOldTab = await createTestTab('/old-unrelated', false);

        await page.waitForFunction(
            (matchId, oldId) => {
                const m = document.querySelector(`.tab-item[data-tab-id="${matchId}"] .tab-title`);
                const o = document.querySelector(`.tab-item[data-tab-id="${oldId}"] .tab-title`);
                return m?.textContent === 'exemption-match-keyword-page'
                    && o?.textContent === 'OldUnrelatedPage';
            },
            { timeout: 15000, polling: 100 },
            matchedTab.id,
            unrelatedOldTab.id
        );

        // Apply keyword filter
        await page.evaluate(() => {
            const box = document.getElementById('search-box');
            box.value = 'exemption-match-keyword';
            box.dispatchEvent(new Event('input', { bubbles: true }));
        });

        await page.waitForFunction(
            (matchId, oldId) => {
                const m = document.querySelector(`.tab-item[data-tab-id="${matchId}"]`);
                const o = document.querySelector(`.tab-item[data-tab-id="${oldId}"]`);
                return m && !m.classList.contains('hidden') && o && o.classList.contains('hidden');
            },
            { timeout: 15000, polling: 100 },
            matchedTab.id,
            unrelatedOldTab.id
        );

        // Open a brand-new tab in the CURRENT window whose URL/title does NOT contain the search keyword
        const childNewTab = await createTestTab('/followup-child', false);

        // Also open a tab in ANOTHER window whose URL/title does NOT contain the search keyword (PR #266 review #6a)
        const otherWinInfo = await page.evaluate(async (url) => {
            const w = await chrome.windows.create({ url, focused: false });
            return { windowId: w.id, tabId: w.tabs[0].id };
        }, `${baseUrl}/other-win-unrelated`);
        extraWindowIds.push(otherWinInfo.windowId);

        // Current window's new tab stays visible (exempted), while other window's new tab is NOT exempted!
        await page.waitForFunction(
            (newId, oldId, otherWinTabId) => {
                const n = document.querySelector(`#tab-list .tab-item[data-tab-id="${newId}"]`);
                const o = document.querySelector(`#tab-list .tab-item[data-tab-id="${oldId}"]`);
                const otherTab = document.querySelector(`#other-windows-list .tab-item[data-tab-id="${otherWinTabId}"]`);
                return n && !n.classList.contains('hidden')
                    && o && o.classList.contains('hidden')
                    && otherTab && otherTab.classList.contains('hidden');
            },
            { timeout: 15000, polling: 100 },
            childNewTab.id,
            unrelatedOldTab.id,
            otherWinInfo.tabId
        );

        // Modifying the search query revokes the current-window exemption
        await page.evaluate(() => {
            const box = document.getElementById('search-box');
            box.value = 'exemption-match';
            box.dispatchEvent(new Event('input', { bubbles: true }));
        });

        await page.waitForFunction(
            (matchId, newId) => {
                const m = document.querySelector(`.tab-item[data-tab-id="${matchId}"]`);
                const n = document.querySelector(`.tab-item[data-tab-id="${newId}"]`);
                return m && !m.classList.contains('hidden') && n && n.classList.contains('hidden');
            },
            { timeout: 15000, polling: 100 },
            matchedTab.id,
            childNewTab.id
        );
    }, 60000);
}, 180000);

const { setupBrowser, teardownBrowser } = require('./setup');

describe('Audio Indicator, Shared Search History & Search Exemption (BASE-030)', () => {
    let browser;
    let page;
    let extensionId;
    let createdTabIds = [];

    beforeAll(async () => {
        const setup = await setupBrowser();
        browser = setup.browser;
        page = setup.page;
        extensionId = setup.extensionId;
        await page.waitForSelector('#tab-list', { timeout: 15000 });
    }, 120000);

    afterEach(async () => {
        if (createdTabIds.length > 0) {
            try {
                await page.evaluate((ids) => new Promise(resolve => {
                    chrome.tabs.remove(ids, () => resolve());
                }), createdTabIds);
            } catch { /* ignore */ }
            createdTabIds = [];
        }
        try {
            await page.evaluate(() => new Promise(resolve => {
                chrome.storage.local.remove(['searchHistory'], () => resolve());
            }));
        } catch { /* ignore */ }
    });

    afterAll(async () => {
        await teardownBrowser(browser);
    });

    async function ensureOnSidePanel() {
        if (!page.url().includes('sidepanel.html')) {
            await page.goto(`chrome-extension://${extensionId}/sidepanel.html`, { waitUntil: 'domcontentloaded' });
            await page.waitForSelector('#tab-list', { timeout: 15000 });
        }
    }

    async function createTestTab(url, active = false) {
        const tab = await page.evaluate(({ targetUrl, isActive }) => new Promise(resolve => {
            chrome.tabs.create({ url: targetUrl, active: isActive }, resolve);
        }), { targetUrl: url, isActive: active });
        createdTabIds.push(tab.id);
        return tab;
    }

    test('displays mute indicator on muted tab and unmutes on click without stealing focus', async () => {
        await ensureOnSidePanel();

        // Keep `page` (sidepanel.html tab) active in headless Chrome so RAF polling
        // stays live; `bgTab` is inactive and must remain inactive when muted/unmuted.
        const bgTab = await createTestTab('https://example.com/background-audio', false);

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

    test('commits search keyword on explicit intent and shares history chips between Sidepanel and Spotlight', async () => {
        await ensureOnSidePanel();
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#search-box', { timeout: 15000 });

        await createTestTab('https://alpha-history-target.example.com/docs', false);
        await page.waitForSelector('.tab-item', { timeout: 15000 });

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

        // Clear Spotlight input and delete the chip via ×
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

    test('exempts newly opened tabs during active search until search is modified or cleared', async () => {
        await ensureOnSidePanel();
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#search-box', { timeout: 15000 });

        const matchedTab = await createTestTab('https://exemption-match-keyword.example.com/a', false);
        const unrelatedOldTab = await createTestTab('https://old-unrelated-page.example.org/b', false);

        await page.waitForSelector(`.tab-item[data-tab-id="${matchedTab.id}"]`, { timeout: 15000 });
        await page.waitForSelector(`.tab-item[data-tab-id="${unrelatedOldTab.id}"]`, { timeout: 15000 });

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
            { timeout: 15000 },
            matchedTab.id,
            unrelatedOldTab.id
        );

        // Open a brand-new tab whose URL/title does NOT contain the search keyword
        const childNewTab = await createTestTab('https://brand-new-extension-browse.net/followup', false);

        // Newly opened tab stays visible (exempted) alongside the search hits!
        await page.waitForFunction(
            (newId, oldId) => {
                const n = document.querySelector(`.tab-item[data-tab-id="${newId}"]`);
                const o = document.querySelector(`.tab-item[data-tab-id="${oldId}"]`);
                return n && !n.classList.contains('hidden') && o && o.classList.contains('hidden');
            },
            { timeout: 15000 },
            childNewTab.id,
            unrelatedOldTab.id
        );

        // Modifying the search query revokes the exemption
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
            { timeout: 15000 },
            matchedTab.id,
            childNewTab.id
        );
    }, 60000);
}, 180000);

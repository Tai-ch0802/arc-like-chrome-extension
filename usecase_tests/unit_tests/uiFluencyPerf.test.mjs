/**
 * @jest-environment jsdom
 *
 * Unit tests for BASE-032 UI Fluency & CSS Rendering Pipeline optimizations:
 * 1. newswireRenderer burst batching, single sectionContentRerendered dispatch,
 *    300-row cap enforcement, zero-reflow scrollTop=0 fast path, and XSS/dataset integrity.
 * 2. hoverSummarizeManager + hoverTooltip scroll-triggered hover cancellation,
 *    intra-row mouseover/mouseout deduplication, and single read-before-write tooltip layout.
 * 3. sidepanel.css & options.css compositor-only transition and containment contracts.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
    initNewswireSection,
    flushNewswireLiveQueue,
    MAX_NEWSWIRE_ROWS,
} from '../../modules/ui/newswireRenderer.js';
import * as hoverSummarize from '../../modules/ui/hoverSummarizeManager.js';
import * as hoverTooltip from '../../modules/ui/hoverTooltip.js';
import * as state from '../../modules/stateManager.js';
import * as searchManager from '../../modules/searchManager.js';

function createNewswireDom() {
    document.body.innerHTML = `
        <div id="content-container">
            <section id="tabs-section" class="panel-section">
                <div id="tab-list"></div>
            </section>
            <section id="newswire-section" class="panel-section">
                <div class="section-header-row">
                    <button id="newswire-toggle" aria-expanded="true">
                        <h2 class="section-header">Newswire</h2>
                        <span id="newswire-unread-badge" class="hidden"></span>
                    </button>
                    <div class="header-controls-right">
                        <button id="newswire-pause-btn" class="hidden">Pause</button>
                        <button id="newswire-mark-read-btn" class="hidden">Mark read</button>
                        <button id="newswire-clear-btn" class="hidden">Clear</button>
                    </div>
                </div>
                <div id="newswire-list"></div>
                <div id="newswire-empty">
                    <button id="newswire-empty-cta">Settings</button>
                </div>
            </section>
        </div>
    `;
}

function makeNewswireEvent(index, overrides = {}) {
    const ts = 1_700_000_000_000 + index * 1000;
    return {
        id: `tree:ev-${index}`,
        source: 'tree',
        sourceId: `ev-${index}`,
        tsSource: ts,
        tsIngest: ts,
        title: `Headline #${index}`,
        url: `https://example.com/news/${index}`,
        importance: index % 3,
        read: false,
        ...overrides,
    };
}

describe('newswireRenderer high-frequency stream batching & zero-reflow fluency', () => {
    let runtimeListeners;
    let initialStateResponse;
    let createdTabs;
    let sentMessages;

    beforeEach(() => {
        runtimeListeners = new Set();
        createdTabs = [];
        sentMessages = [];
        initialStateResponse = {
            enabledAny: true,
            events: [],
            lastSeenTs: 0,
        };

        globalThis.chrome = {
            i18n: { getMessage: () => '' },
            storage: {
                local: {
                    get: (_defaults, cb) => {
                        const res = typeof _defaults === 'object' && !Array.isArray(_defaults)
                            ? { ..._defaults }
                            : {};
                        if (typeof cb === 'function') cb(res);
                        return Promise.resolve(res);
                    },
                    set: (_items, cb) => {
                        if (typeof cb === 'function') cb();
                        return Promise.resolve();
                    },
                },
                onChanged: { addListener: () => {} },
            },
            runtime: {
                onMessage: {
                    addListener: (fn) => runtimeListeners.add(fn),
                },
                sendMessage: (msg) => {
                    sentMessages.push(msg);
                    if (msg?.action === 'newswire:getState') {
                        return Promise.resolve(initialStateResponse);
                    }
                    return Promise.resolve({ ok: true });
                },
                openOptionsPage: () => {},
            },
            tabs: {
                create: (opts) => {
                    createdTabs.push(opts);
                    return Promise.resolve(opts);
                },
                get: (id) => Promise.resolve({ id, title: `Tab ${id}`, url: `https://example.com/${id}` }),
            },
            commands: { getAll: async () => [] },
        };

        createNewswireDom();
    });

    afterEach(() => {
        flushNewswireLiveQueue();
        hoverTooltip.hideImmediately();
        hoverTooltip.restoreAnchorTitle();
    });

    const emitRuntimeMessage = (msg) => {
        for (const fn of runtimeListeners) {
            fn(msg);
        }
    };

    it('coalesces a synchronous multi-message burst into a single sectionContentRerendered dispatch and preserves ordering', async () => {
        await initNewswireSection();

        let rerenderCount = 0;
        const onRerender = (e) => {
            if (e.detail?.section === 'newswire') rerenderCount += 1;
        };
        document.addEventListener('sectionContentRerendered', onRerender);

        try {
            // Simulate 25 rapid single-event messages arriving in the same synchronous turn
            for (let i = 1; i <= 25; i++) {
                emitRuntimeMessage({
                    type: 'newswire:events',
                    events: [makeNewswireEvent(i)],
                });
            }

            // Flush microtask burst
            await Promise.resolve();

            expect(rerenderCount).toBe(1);

            const list = document.getElementById('newswire-list');
            expect(list.childElementCount).toBe(25);
            // Message 25 arrived last (newest) → must sit at index 0; message 1 at tail
            expect(list.firstElementChild.dataset.eventId).toBe('tree:ev-25');
            expect(list.lastElementChild.dataset.eventId).toBe('tree:ev-1');
        } finally {
            document.removeEventListener('sectionContentRerendered', onRerender);
        }
    });

    it('applies same-tick newswire:read messages accurately even before microtask burst flush', async () => {
        await initNewswireSection();
        const list = document.getElementById('newswire-list');

        emitRuntimeMessage({
            type: 'newswire:events',
            events: [makeNewswireEvent(50), makeNewswireEvent(49)],
        });
        // Arrives synchronously before microtask flush (matches W5 benchmark & rapid SW broadcasts)
        emitRuntimeMessage({
            type: 'newswire:read',
            id: 'tree:ev-50',
        });

        await Promise.resolve();

        const row50 = list.querySelector('[data-event-id="tree:ev-50"]');
        const row49 = list.querySelector('[data-event-id="tree:ev-49"]');
        expect(row50.classList.contains('is-read')).toBe(true);
        expect(row49.classList.contains('is-read')).toBe(false);

        // Subsequent newswire:read on an already-mounted row hits O(1) rowsById index
        emitRuntimeMessage({
            type: 'newswire:read',
            id: 'tree:ev-49',
        });
        expect(row49.classList.contains('is-read')).toBe(true);
    });

    it('enforces the 300-row cap cleanly without throwing on 420+ burst items', async () => {
        // Seed 200 initial rows (newest -> oldest: 200 down to 1)
        const initial = [];
        for (let i = 200; i >= 1; i--) {
            initial.push(makeNewswireEvent(i));
        }
        initialStateResponse = {
            enabledAny: true,
            events: initial,
            lastSeenTs: 0,
        };

        await initNewswireSection();
        const list = document.getElementById('newswire-list');
        expect(list.childElementCount).toBe(200);

        // Push a 220-item live burst (newest -> oldest: 420 down to 201)
        const burst = [];
        for (let i = 420; i >= 201; i--) {
            burst.push(makeNewswireEvent(i));
        }

        expect(() => {
            emitRuntimeMessage({ type: 'newswire:events', events: burst });
            flushNewswireLiveQueue();
        }).not.toThrow();

        expect(list.childElementCount).toBe(MAX_NEWSWIRE_ROWS);
        expect(MAX_NEWSWIRE_ROWS).toBe(300);
        expect(list.firstElementChild.dataset.eventId).toBe('tree:ev-420');
        expect(list.lastElementChild.dataset.eventId).toBe('tree:ev-121');
    });

    it('skips scrollHeight reflow reads when scrollTop === 0 and compensates scrollTop when scrolled down', async () => {
        await initNewswireSection();
        const list = document.getElementById('newswire-list');

        let scrollHeightReads = 0;
        let simulatedScrollHeight = 600;
        Object.defineProperty(list, 'scrollHeight', {
            configurable: true,
            get() {
                scrollHeightReads += 1;
                return simulatedScrollHeight;
            },
        });

        // Case 1: user is at top of feed (scrollTop === 0) → ZERO scrollHeight reads!
        list.scrollTop = 0;
        emitRuntimeMessage({
            type: 'newswire:events',
            events: [makeNewswireEvent(10), makeNewswireEvent(9)],
        });
        await Promise.resolve();

        expect(scrollHeightReads).toBe(0);
        expect(list.scrollTop).toBe(0);

        // Case 2: user is scrolled down reading older items (scrollTop = 120 > AT_TOP_PX)
        list.scrollTop = 120;
        let readPhase = 0;
        Object.defineProperty(list, 'scrollHeight', {
            configurable: true,
            get() {
                scrollHeightReads += 1;
                readPhase += 1;
                return readPhase === 1 ? 600 : 690; // +90px added at top
            },
        });

        emitRuntimeMessage({
            type: 'newswire:events',
            events: [makeNewswireEvent(13), makeNewswireEvent(12), makeNewswireEvent(11)],
        });
        await Promise.resolve();

        expect(scrollHeightReads).toBe(2);
        expect(list.scrollTop).toBe(210); // 120 + (690 - 600)
    });

    it('preserves textContent XSS safety, dataset.title/source/url integrity, and delegated link clicks', async () => {
        await initNewswireSection();
        const list = document.getElementById('newswire-list');

        const maliciousTitle = '<img src=x onerror="window.__xss=true">CPI Surprise 2.8%';
        emitRuntimeMessage({
            type: 'newswire:events',
            events: [
                makeNewswireEvent(1, {
                    id: 'jin10:xss-1',
                    source: 'jin10',
                    title: maliciousTitle,
                    url: 'https://www.jin10.com/detail/1',
                    importance: 0,
                }),
                makeNewswireEvent(2, {
                    id: 'jin10:bad-scheme',
                    source: 'jin10',
                    title: 'Blocked JS URL',
                    url: 'javascript:alert(1)',
                    importance: 1,
                }),
            ],
        });
        await Promise.resolve();

        const xssRow = list.querySelector('[data-event-id="jin10:xss-1"]');
        expect(xssRow).not.toBeNull();
        expect(xssRow.querySelector('img')).toBeNull();
        expect(window.__xss).toBeUndefined();
        expect(xssRow.dataset.title).toBe(maliciousTitle);
        expect(xssRow.dataset.source).toBe('jin10');
        expect(xssRow.dataset.url).toBe('https://www.jin10.com/detail/1');
        expect(xssRow.classList.contains('newswire-item--p0')).toBe(true);
        expect(xssRow.querySelector('.newswire-item__title').textContent).toBe(maliciousTitle);

        // Delegated click opens valid https tab and marks row as read
        xssRow.querySelector('.newswire-item__title').click();
        expect(xssRow.classList.contains('is-read')).toBe(true);
        expect(createdTabs).toEqual([{ url: 'https://www.jin10.com/detail/1' }]);
        expect(sentMessages).toContainEqual({ action: 'newswire:markRead', id: 'jin10:xss-1' });

        // Clicking a javascript: URL row does NOT open a tab
        const badUrlRow = list.querySelector('[data-event-id="jin10:bad-scheme"]');
        badUrlRow.click();
        expect(createdTabs).toHaveLength(1);
    });

    it('PR #270 #3: recycled newswire rowPool items pushed during an active search are properly hidden on refilter', async () => {
        // Add search-box to DOM so searchManager can filter #newswire-list
        const searchInput = document.createElement('input');
        searchInput.id = 'search-box';
        searchInput.value = '';
        document.body.prepend(searchInput);

        // Seed 300 initial rows so any new live event recycles tail DOM nodes from rowPool
        const initial = [];
        for (let i = MAX_NEWSWIRE_ROWS; i >= 1; i--) {
            initial.push(makeNewswireEvent(i, {
                title: i === MAX_NEWSWIRE_ROWS ? 'CPI Core Match #300' : `Routine Feed #${i}`,
            }));
        }
        initialStateResponse = {
            enabledAny: true,
            events: initial,
            lastSeenTs: 0,
        };

        await initNewswireSection();
        const list = document.getElementById('newswire-list');
        expect(list.childElementCount).toBe(MAX_NEWSWIRE_ROWS);

        const tailBeforeRecycle = list.lastElementChild;

        // Activate search for 'CPI' -> 299 non-matching rows (including tailBeforeRecycle) become .hidden
        searchInput.value = 'CPI';
        await searchManager.handleSearch();
        expect(tailBeforeRecycle.classList.contains('hidden')).toBe(true);

        // Push event #301 -> evicts tailBeforeRecycle into rowPool
        emitRuntimeMessage({
            type: 'newswire:events',
            events: [makeNewswireEvent(301, { title: 'BOJ Unrelated Announcement 1' })],
        });
        flushNewswireLiveQueue();

        // Push event #302 -> pops tailBeforeRecycle from rowPool for the new non-matching row!
        emitRuntimeMessage({
            type: 'newswire:events',
            events: [makeNewswireEvent(302, { title: 'BOJ Unrelated Announcement 2' })],
        });
        flushNewswireLiveQueue();

        // Confirm the exact recycled DOM element was reused at the top of the list
        expect(list.firstElementChild).toBe(tailBeforeRecycle);

        // Run dynamic section refilter (what sectionContentRerendered triggers)
        searchManager.refilterDynamicSections();

        // Both new non-matching rows (including recycled tailBeforeRecycle) MUST be hidden, while matching row #300 stays visible!
        expect(list.firstElementChild.classList.contains('hidden')).toBe(true);
        const visibleRows = [...list.querySelectorAll('.newswire-item:not(.hidden)')];
        expect(visibleRows).toHaveLength(1);
        expect(visibleRows[0].dataset.eventId).toBe(`tree:ev-${MAX_NEWSWIRE_ROWS}`);
    });
});

describe('hoverSummarizeManager & hoverTooltip scroll cancellation and layout fluency', () => {
    let tabGetCalls;

    beforeEach(() => {
        jest.useFakeTimers();
        tabGetCalls = 0;

        globalThis.chrome = {
            i18n: { getMessage: () => '' },
            storage: { onChanged: { addListener: () => {} } },
            commands: { getAll: async () => [] },
            runtime: {},
            tabs: {
                get: (tabId) => {
                    tabGetCalls += 1;
                    return Promise.resolve({
                        id: tabId,
                        title: `Article ${tabId}`,
                        url: `https://developer.chrome.com/articles/${tabId}`,
                    });
                },
            },
        };

        state.setHoverSummarizeEnabled(true);

        document.body.innerHTML = `
            <div id="content-container">
                <div id="tab-list">
                    <div class="tab-item" data-tab-id="101" title="Article 101\nhttps://developer.chrome.com/articles/101">
                        <img class="tab-favicon" alt="" />
                        <div class="tab-content-wrapper">
                            <span class="tab-title">Article 101</span>
                        </div>
                        <div class="tab-actions">
                            <button class="close-btn" aria-label="Close">×</button>
                        </div>
                    </div>
                    <div class="tab-item" data-tab-id="102" title="Article 102\nhttps://developer.chrome.com/articles/102">
                        <span class="tab-title">Article 102</span>
                    </div>
                </div>
            </div>
        `;

        hoverSummarize.init();
    });

    afterEach(() => {
        hoverTooltip.hideImmediately();
        hoverTooltip.restoreAnchorTitle();
        jest.useRealTimers();
    });

    it('immediately cancels pending hover timer and restores native title when #content-container scrolls', async () => {
        const contentContainer = document.getElementById('content-container');
        const row = document.querySelector('.tab-item[data-tab-id="101"]');

        row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        // Native title is stashed while hover is pending
        expect(row.hasAttribute('title')).toBe(false);
        expect(row.dataset.hoverNativeTitle).toContain('Article 101');

        // Advance halfway through 2000ms debounce, then scroll #content-container
        jest.advanceTimersByTime(900);
        contentContainer.dispatchEvent(new Event('scroll'));

        // Native title must be restored immediately on scroll
        expect(row.getAttribute('title')).toContain('Article 101');
        expect(row.dataset.hoverNativeTitle).toBeUndefined();

        // Advance well past 2000ms debounce: summarize must NOT fire!
        jest.advanceTimersByTime(2500);
        await Promise.resolve();

        expect(tabGetCalls).toBe(0);
        const tt = document.querySelector('.hover-tooltip');
        expect(tt ? tt.classList.contains('visible') : false).toBe(false);
    });

    it('hides an already-visible tooltip immediately when scrolling occurs', () => {
        const contentContainer = document.getElementById('content-container');
        const row = document.querySelector('.tab-item[data-tab-id="101"]');

        // Force-show a summary tooltip and flush rAF
        const origRaf = globalThis.requestAnimationFrame;
        globalThis.requestAnimationFrame = (cb) => {
            cb(0);
            return 1;
        };
        try {
            hoverTooltip.showSummary('Cached concise summary', 'developer.chrome.com', row);
        } finally {
            globalThis.requestAnimationFrame = origRaf;
        }

        const tt = document.querySelector('.hover-tooltip');
        expect(tt).not.toBeNull();
        expect(tt.classList.contains('visible')).toBe(true);

        contentContainer.dispatchEvent(new Event('scroll'));
        expect(tt.classList.contains('visible')).toBe(false);
    });

    it('deduplicates intra-row mouseover/mouseout across child elements without restarting the debounce', async () => {
        const row = document.querySelector('.tab-item[data-tab-id="101"]');
        const favicon = row.querySelector('.tab-favicon');
        const titleSpan = row.querySelector('.tab-title');
        const closeBtn = row.querySelector('.close-btn');

        favicon.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        jest.advanceTimersByTime(1200);

        // Move pointer across descendants inside the same .tab-item
        favicon.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: titleSpan }));
        titleSpan.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: favicon }));
        jest.advanceTimersByTime(500);

        titleSpan.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: closeBtn }));
        closeBtn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: titleSpan }));

        // Only 300ms left on the original 2000ms timer (would not fire yet if restarted!)
        expect(tabGetCalls).toBe(0);
        jest.advanceTimersByTime(350);
        await Promise.resolve();

        expect(tabGetCalls).toBe(1);
        // Stashed native title remains intact throughout intra-row transitions
        expect(row.dataset.hoverNativeTitle).toContain('Article 101');
    });

    it('measures anchor geometry BEFORE mutating tooltip DOM in showSummary (single read-then-write pass)', () => {
        const row = document.querySelector('.tab-item[data-tab-id="102"]');
        // Pre-create tooltip once so we observe an update pass
        hoverTooltip.showLoading(row);
        const tt = document.querySelector('.hover-tooltip');
        const textEl = tt.querySelector('.hover-tooltip__text');

        const events = [];
        row.getBoundingClientRect = () => {
            // At the moment geometry is read, textEl must still hold its pre-write value ('')
            events.push(`read:rect(text="${textEl.textContent}")`);
            return { left: 10, right: 290, top: 40, bottom: 72, width: 280, height: 32 };
        };

        hoverTooltip.showSummary('Read-before-write summary', 'example.com', row);
        events.push(`after:write(text="${textEl.textContent}")`);

        expect(events).toEqual([
            'read:rect(text="")',
            'after:write(text="Read-before-write summary")',
        ]);
    });
});

describe('CSS compositing & containment contracts (sidepanel.css, options.css)', () => {
    const repoRoot = path.resolve(process.cwd());
    const sidepanelCss = fs.readFileSync(path.join(repoRoot, 'sidepanel.css'), 'utf8');
    const optionsCss = fs.readFileSync(path.join(repoRoot, 'options.css'), 'utf8');

    it('eliminates expensive transition: all rules across sidepanel.css and options.css', () => {
        expect(sidepanelCss).not.toMatch(/transition\s*:\s*all\b/);
        expect(sidepanelCss).not.toMatch(/--settings-transition\s*:\s*all\b/);
        expect(optionsCss).not.toMatch(/transition\s*:\s*all\b/);
    });

    it('preserves [hidden] { display: none !important } and snappy 140ms cubic-bezier(0.2, 0, 0, 1) motion tokens', () => {
        expect(sidepanelCss).toMatch(/\[hidden\][\s\S]*?display:\s*none\s*!important/);
        expect(sidepanelCss).toContain('--arc-anim-duration-fast: 140ms;');
        expect(sidepanelCss).toContain('cubic-bezier(0.2, 0, 0, 1)');
    });

    it('applies overscroll-behavior: contain, layout/style containment, and prefers-reduced-motion blocks', () => {
        expect(sidepanelCss).toContain('overscroll-behavior: contain;');
        expect(sidepanelCss).toContain('contain: layout style;');
        expect(sidepanelCss).toContain('@media (prefers-reduced-motion: reduce)');
        expect(optionsCss).toContain('overscroll-behavior: contain;');
        expect(optionsCss).toContain('@media (prefers-reduced-motion: reduce)');
    });
});

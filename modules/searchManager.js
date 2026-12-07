import * as ui from './uiManager.js';
import * as state from './stateManager.js';
import * as api from './apiManager.js';
import { getTabCache, getTabElementsCache, getGroupHeaderElementsCache } from './ui/tabRenderer.js';
import {
    getOtherTabCache,
    getOtherTabElementsCache,
    getOtherGroupHeaderElementsCache,
    getOtherWindowFolderElementsCache,
} from './ui/otherWindowRenderer.js';
import { debounce } from './utils/functionUtils.js';
import {
    findHighlightIntervals,
    matchesLowerKeywords,
    extractDomain,
    compileSearchQueryPlan,
    bookmarkMatchesTags,
} from './utils/searchUtils.js';
import { createSearchExemptionTracker } from './utils/searchHistory.js';
import { selectPinWorkingSetTabs } from './window/pinnedWindowLogic.js';
import * as tagManager from './bookmark/tagManager.js';

// BASE-030: Newly created tabs in the current window are exempted during an active query
// until the query changes or is cleared.
const exemptionTracker = createSearchExemptionTracker();

const SEARCH_INPUT_DEBOUNCE_MS = 90;
const EMPTY_ARRAY = Object.freeze([]);

/**
 * WeakMap storing per-DOM-element normalized search metadata & child element refs.
 * Automatically garbage-collected when rows are removed and auto-invalidated when
 * raw title/url/source attributes or tab data change.
 * @type {WeakMap<Element, object>}
 */
const rowMetaCache = new WeakMap();

/**
 * WeakMap storing normalized lowercase fields per bookmarkCache entry object.
 * @type {WeakMap<object, {rawTitle: string, lowerTitle: string, rawUrl: string, domain: string, lowerDomain: string}>}
 */
const bookmarkItemMetaCache = new WeakMap();

/**
 * WeakMap caching `id -> bookmarkCacheItem` lookup Map per `bookmarkCache` array instance.
 * @type {WeakMap<Array, Map<string, object>>}
 */
const bookmarkArrayIdMapCache = new WeakMap();

/** Track elements that currently hold `<mark>` highlights or `.matched-domain` badges for O(K) cleanup. */
const dirtyHighlightedTitles = new Set();
const dirtyDomainBadges = new Set();

// Static section counts cached from the latest full search pass so dynamic section
// re-filters (archive/newswire) do not re-render the bookmark tree (PR #223).
let lastStaticCounts = {
    tabCount: 0,
    otherWindowsTabCount: 0,
    readingListCount: 0,
    bookmarkCount: 0,
    pinCandidateTabIds: [],
};

/** @type {Set<number>} Visible tab IDs in the current window for `selectPinWorkingSetTabs`. */
let lastVisibleCurrentTabIds = new Set();

/** Whether non-bookmark DOM sections currently have active search visibility/highlight mutations. */
let hasActiveDomFilter = false;

/** Whether the bookmark tree is currently showing a filtered view. */
let isFiltering = false;

/** Whether `setSearchLoading(true)` was triggered and awaits reset via `searchResultUpdated`. */
let hasPendingLoadingUI = false;

/** Monotonic generation counter guarding against stale async `getBookmarkTree()` resolutions. */
let bookmarkSearchGeneration = 0;

/** Cached bookmark tree & filtered tree for avoiding redundant tree cloning on identical match sets. */
let fallbackBookmarkTreeCache = null;
let fallbackBookmarkCacheRef = null;
let lastSourceTreeRef = null;
let lastVisibleBookmarkIds = null;
let lastFilteredBookmarkTree = null;
let lastRenderedBookmarkHighlightKey = null;
let lastFilteredRenderGen = -1;

/** Scheduled `input` coalescing handles. */
let pendingInputTimer = null;
let pendingInputRaf = null;

// --- Resilient DOM Getters (O(1) on connected live UI, safe across jsdom test resets) ---

function getSearchBox() {
    return (ui.searchBox && ui.searchBox.isConnected)
        ? ui.searchBox
        : (document.getElementById('search-box') || ui.searchBox);
}

function getBookmarkListContainer() {
    return (ui.bookmarkListContainer && ui.bookmarkListContainer.isConnected)
        ? ui.bookmarkListContainer
        : (document.getElementById('bookmark-list') || ui.bookmarkListContainer);
}

function getSearchResultCountEl() {
    return (ui.searchResultCount && ui.searchResultCount.isConnected)
        ? ui.searchResultCount
        : (document.getElementById('search-result-count') || ui.searchResultCount);
}

function getNoSearchResultsEl() {
    return (ui.noSearchResults && ui.noSearchResults.isConnected)
        ? ui.noSearchResults
        : (document.getElementById('no-search-results') || ui.noSearchResults);
}

function cancelScheduledInputSearch() {
    if (pendingInputTimer !== null) {
        clearTimeout(pendingInputTimer);
        pendingInputTimer = null;
    }
    if (pendingInputRaf !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(pendingInputRaf);
        pendingInputRaf = null;
    }
}

export function notifyTabCreatedDuringSearch(tabId) {
    const searchBox = getSearchBox();
    const rawQuery = searchBox ? searchBox.value : '';
    return exemptionTracker.onTabCreated(tabId, rawQuery);
}

export function notifyTabRemoved(tabId) {
    exemptionTracker.onTabRemoved(tabId);
}

export function getSearchExemptTabIds() {
    return exemptionTracker.getExemptTabIds();
}

/**
 * Exposes cached row metadata for unit tests verifying WeakMap caching and invalidation.
 * @param {Element} el
 * @returns {object|undefined}
 */
export function getCachedRowMeta(el) {
    return rowMetaCache.get(el);
}

// --- WeakMap Metadata Readers with Automatic Invalidation ---

/**
 * Reads or refreshes cached normalized metadata for a `.tab-item` element.
 * @param {HTMLElement} item
 * @param {object|undefined} tab
 * @param {boolean} resolveOtherWindow
 */
function getTabRowMeta(item, tab, resolveOtherWindow = false) {
    let meta = rowMetaCache.get(item);
    const refs = item._refs;
    let titleEl = refs ? refs.title : (meta ? meta.titleEl : null);
    if (!titleEl || (meta && titleEl.parentNode && !item.contains(titleEl))) {
        titleEl = item.querySelector('.tab-title');
    }
    let titleWrapper = refs ? refs.titleWrapper : (meta ? meta.titleWrapper : null);
    if (!titleWrapper || (meta && titleWrapper.parentNode && !item.contains(titleWrapper))) {
        titleWrapper = item.querySelector('.tab-content-wrapper');
    }

    const rawTitle = tab
        ? (tab.title || '')
        : (titleEl ? (titleEl.getAttribute('data-original-text') ?? titleEl.textContent ?? '') : '');
    const rawUrl = tab ? (tab.url || '') : (item.getAttribute('data-url') || '');

    if (!meta) {
        const domain = extractDomain(rawUrl);
        meta = {
            kind: 'tab',
            rawTitle,
            lowerTitle: rawTitle.toLowerCase(),
            rawUrl,
            domain,
            lowerDomain: domain.toLowerCase(),
            titleEl,
            titleWrapper,
            domainEl: null,
            titlePool: { marks: [], texts: [], mountedCount: 0 },
            domainPool: { marks: [], texts: [], mountedCount: 0 },
            isHidden: item.classList.contains('hidden'),
            lastHighlightKey: '',
            lastDomainHighlightKey: '',
            appliedUrlMatch: false,
            appliedMatchedDomain: '',
            rawTabIdAttr: undefined,
            parsedTabId: undefined,
            rawGroupIdAttr: undefined,
            parsedGroupId: undefined,
            parsedDomGroupId: undefined,
            lastParentEl: null,
            resolvedWindowId: undefined,
        };
        rowMetaCache.set(item, meta);
    } else {
        meta.titleEl = titleEl;
        meta.titleWrapper = titleWrapper;
        if (meta.rawTitle !== rawTitle) {
            meta.rawTitle = rawTitle;
            meta.lowerTitle = rawTitle.toLowerCase();
            meta.lastHighlightKey = '';
        }
        if (meta.rawUrl !== rawUrl) {
            meta.rawUrl = rawUrl;
            meta.domain = extractDomain(rawUrl);
            meta.lowerDomain = meta.domain.toLowerCase();
            meta.lastDomainHighlightKey = '';
        }
    }

    // Resolve tabId & groupId without repeated parseInt or DOMStringMap proxy overhead
    if (tab && typeof tab.id === 'number') {
        meta.parsedTabId = tab.id;
    } else {
        const rawTid = item.getAttribute('data-tab-id');
        if (meta.rawTabIdAttr !== rawTid) {
            meta.rawTabIdAttr = rawTid;
            const parsed = rawTid ? parseInt(rawTid, 10) : NaN;
            meta.parsedTabId = Number.isNaN(parsed) ? undefined : parsed;
        }
    }

    if (tab && tab.groupId !== undefined) {
        meta.parsedGroupId = tab.groupId;
    } else {
        const rawGid = item.getAttribute('data-group-id');
        if (meta.rawGroupIdAttr !== rawGid) {
            meta.rawGroupIdAttr = rawGid;
            const parsed = rawGid ? parseInt(rawGid, 10) : NaN;
            meta.parsedGroupId = Number.isNaN(parsed) ? undefined : parsed;
        }
    }

    if (resolveOtherWindow) {
        if (tab && tab.groupId !== undefined) {
            meta.parsedDomGroupId = tab.groupId > 0 ? tab.groupId : undefined;
        } else {
            const rawGid = item.getAttribute('data-group-id');
            if (meta.rawGroupIdAttr !== rawGid) {
                meta.rawGroupIdAttr = rawGid;
                const parsed = rawGid ? parseInt(rawGid, 10) : NaN;
                meta.parsedDomGroupId = Number.isNaN(parsed) ? undefined : parsed;
            } else if (meta.parsedDomGroupId === undefined && meta.parsedGroupId !== undefined) {
                meta.parsedDomGroupId = meta.parsedGroupId;
            }
        }
        const parentEl = item.parentElement;
        if (meta.lastParentEl !== parentEl) {
            meta.lastParentEl = parentEl;
            const winStr = item.closest('.folder-content')?.previousElementSibling?.getAttribute('data-window-id');
            const parsedWin = winStr ? parseInt(winStr, 10) : NaN;
            meta.resolvedWindowId = Number.isNaN(parsedWin) ? undefined : parsedWin;
        }
    }

    return meta;
}

/**
 * Reads or refreshes cached metadata for a `.tab-group-header` element.
 * @param {HTMLElement} header
 */
function getGroupHeaderMeta(header) {
    let meta = rowMetaCache.get(header);
    const refs = header._refs;
    let titleEl = refs ? refs.title : (meta ? meta.titleEl : null);
    if (!titleEl) titleEl = header.querySelector('.tab-group-title');
    let arrowEl = refs ? refs.arrow : (meta ? meta.arrowEl : null);
    if (!arrowEl) arrowEl = header.querySelector('.tab-group-arrow');
    let audioBadgeEl = refs ? refs.audioBadge : (meta ? meta.audioBadgeEl : null);
    if (!audioBadgeEl) audioBadgeEl = header.querySelector('.group-audio-indicator');

    const rawTitle = titleEl ? (titleEl.textContent || '') : '';
    if (!meta) {
        meta = {
            kind: 'group-header',
            titleEl,
            arrowEl,
            audioBadgeEl,
            rawTitle,
            lowerTitle: rawTitle.toLowerCase(),
        };
        rowMetaCache.set(header, meta);
    } else {
        meta.titleEl = titleEl;
        meta.arrowEl = arrowEl;
        meta.audioBadgeEl = audioBadgeEl;
        if (meta.rawTitle !== rawTitle) {
            meta.rawTitle = rawTitle;
            meta.lowerTitle = rawTitle.toLowerCase();
        }
    }
    return meta;
}

/**
 * Reads or refreshes cached child refs for a `.window-folder` element.
 * @param {HTMLElement} folder
 */
function getWindowFolderMeta(folder) {
    let meta = rowMetaCache.get(folder);
    const refs = folder._refs;
    if (!meta) {
        meta = {
            kind: 'window-folder',
            iconEl: (refs && refs.icon) || folder.querySelector('.window-icon'),
            audioBadgeEl: (refs && refs.audioBadge) || folder.querySelector('.group-audio-indicator'),
        };
        rowMetaCache.set(folder, meta);
    } else {
        if (!meta.iconEl) {
            meta.iconEl = (refs && refs.icon) || folder.querySelector('.window-icon');
        }
        if (!meta.audioBadgeEl) {
            meta.audioBadgeEl = (refs && refs.audioBadge) || folder.querySelector('.group-audio-indicator');
        }
    }
    return meta;
}

function hasPlayingAudioState(el) {
    return el.dataset.hasPlaying === 'true'
        || el.dataset.hasPlayingChild === 'true'
        || Boolean(el._state && el._state.hasPlaying);
}

/**
 * Reads or refreshes cached metadata for list-style rows (`.reading-list-item`, `.archive-item`, `.newswire-item`).
 * Invalidates automatically whenever `dataset.title`, `dataset.url`, `dataset.source`, or unhighlighted title text changes.
 * @param {HTMLElement} item
 * @param {string} titleSelector
 * @param {string|null} contentSelector
 */
function getListRowMeta(item, titleSelector, contentSelector) {
    let meta = rowMetaCache.get(item);
    let titleEl = meta ? meta.titleEl : null;
    if (!titleEl || (titleEl.parentNode && !item.contains(titleEl))) {
        titleEl = item.querySelector(titleSelector);
    }
    let contentEl = contentSelector ? (meta ? meta.contentEl : null) : null;
    if (contentSelector && (!contentEl || (contentEl.parentNode && !item.contains(contentEl)))) {
        contentEl = item.querySelector(contentSelector);
    }

    const attrTitle = item.getAttribute('data-title');
    const rawTitle = attrTitle !== null
        ? attrTitle
        : (titleEl ? (titleEl.getAttribute('data-original-text') ?? titleEl.textContent ?? '') : '');
    const rawUrl = item.getAttribute('data-url') || '';
    const rawSource = item.getAttribute('data-source') || '';

    if (!meta) {
        const domain = extractDomain(rawUrl);
        meta = {
            kind: 'list-row',
            rawTitle,
            lowerTitle: rawTitle.toLowerCase(),
            rawUrl,
            domain,
            lowerDomain: domain.toLowerCase(),
            rawSource,
            lowerSource: rawSource.toLowerCase(),
            titleEl,
            contentEl,
            domainEl: null,
            titlePool: { marks: [], texts: [], mountedCount: 0 },
            domainPool: { marks: [], texts: [], mountedCount: 0 },
            isHidden: item.classList.contains('hidden'),
            lastHighlightKey: '',
            lastDomainHighlightKey: '',
        };
        rowMetaCache.set(item, meta);
    } else {
        meta.titleEl = titleEl;
        meta.contentEl = contentEl;
        if (meta.rawTitle !== rawTitle) {
            meta.rawTitle = rawTitle;
            meta.lowerTitle = rawTitle.toLowerCase();
            meta.lastHighlightKey = '';
        }
        if (meta.rawUrl !== rawUrl) {
            meta.rawUrl = rawUrl;
            meta.domain = extractDomain(rawUrl);
            meta.lowerDomain = meta.domain.toLowerCase();
            meta.lastDomainHighlightKey = '';
        }
        if (meta.rawSource !== rawSource) {
            meta.rawSource = rawSource;
            meta.lowerSource = rawSource.toLowerCase();
        }
    }
    return meta;
}

/**
 * Reads or computes normalized lowercase fields for a bookmarkCache item.
 * @param {object} item
 */
function getBookmarkItemMeta(item) {
    const rawTitle = item.title || '';
    const rawUrl = item.url || '';

    // Fast path if stateManager already pre-populated normalized fields and raw strings still match
    let meta = bookmarkItemMetaCache.get(item);
    if (!meta) {
        const lowerTitle = typeof item._lowerTitle === 'string' ? item._lowerTitle : rawTitle.toLowerCase();
        const domain = typeof item._domain === 'string' ? item._domain : extractDomain(rawUrl);
        meta = {
            rawTitle,
            lowerTitle,
            rawUrl,
            domain,
            lowerDomain: domain.toLowerCase(),
        };
        bookmarkItemMetaCache.set(item, meta);
        return meta;
    }

    if (meta.rawTitle !== rawTitle) {
        meta.rawTitle = rawTitle;
        meta.lowerTitle = rawTitle.toLowerCase();
    }
    if (meta.rawUrl !== rawUrl) {
        meta.rawUrl = rawUrl;
        meta.domain = extractDomain(rawUrl);
        meta.lowerDomain = meta.domain.toLowerCase();
    }
    return meta;
}

/**
 * Returns a cached `id -> item` Map for the given `bookmarkCache` array.
 * @param {Array} cache
 * @returns {Map<string, object>}
 */
function getBookmarkIdMap(cache) {
    let map = bookmarkArrayIdMapCache.get(cache);
    if (!map || map.size !== cache.length) {
        map = new Map();
        for (let i = 0; i < cache.length; i++) {
            const entry = cache[i];
            map.set(entry.id, entry);
        }
        bookmarkArrayIdMapCache.set(cache, map);
    }
    return map;
}

// --- Batched DOM Write Helpers (Zero Redundant innerHTML / textContent Mutations) ---

function toggleRowHiddenFast(item, meta, shouldHide) {
    if (item.classList.contains('hidden') !== shouldHide) {
        item.classList.toggle('hidden', shouldHide);
    }
    meta.isHidden = shouldHide;
}

function toggleClassIfNeeded(el, className, shouldHave) {
    if (el.classList.contains(className) !== shouldHave) {
        el.classList.toggle(className, shouldHave);
    }
}

const MAX_DOM_HIGHLIGHT_MARKS = 4;

function setTextNodeFast(textNode, val) {
    if (textNode._val !== val) {
        textNode.nodeValue = val;
        textNode._val = val;
    }
}

function restoreTitleElement(titleEl, meta) {
    if (!titleEl) return;
    const orig = titleEl.getAttribute('data-original-text');
    if (orig !== null) {
        if (meta && meta.titlePool.texts.length > 0 && titleEl.firstChild === meta.titlePool.texts[0]) {
            while (titleEl.lastChild && titleEl.lastChild !== meta.titlePool.texts[0]) {
                titleEl.removeChild(titleEl.lastChild);
            }
            setTextNodeFast(meta.titlePool.texts[0], orig);
        } else {
            titleEl.textContent = orig;
        }
        titleEl.removeAttribute('data-original-text');
    }
    if (meta) {
        meta.lastHighlightKey = '';
        meta.titlePool.mountedCount = 0;
    }
    dirtyHighlightedTitles.delete(titleEl);
}

/**
 * Renders `<mark>` segments into `containerEl` using reusable `Text` and `<mark>`
 * DOM nodes stored on `pool`, updating `.nodeValue` in place with incremental tail
 * grow/shrink without invoking the HTML parser (`innerHTML`) or re-allocating nodes.
 */
function renderHighlightNodesFromPool(containerEl, pool, rawText, intervals, markClass, trailingSuffix = '') {
    const m = intervals.length > MAX_DOM_HIGHLIGHT_MARKS ? MAX_DOM_HIGHLIGHT_MARKS : intervals.length;
    while (pool.marks.length < m) {
        const markEl = document.createElement('mark');
        markEl.className = markClass;
        const markText = document.createTextNode('');
        markText._val = '';
        markEl.appendChild(markText);
        markEl._text = markText;
        pool.marks.push(markEl);
    }
    while (pool.texts.length < m + 1) {
        const t = document.createTextNode('');
        t._val = '';
        pool.texts.push(t);
    }

    setTextNodeFast(pool.texts[0], rawText.slice(0, intervals[0].start));
    for (let i = 0; i < m; i++) {
        const seg = intervals[i];
        setTextNodeFast(pool.marks[i]._text, rawText.slice(seg.start, seg.end));
        const nextStart = (i + 1 < m) ? intervals[i + 1].start : rawText.length;
        const tailSlice = rawText.slice(seg.end, nextStart);
        setTextNodeFast(
            pool.texts[i + 1],
            (i + 1 === m && trailingSuffix) ? (tailSlice + trailingSuffix) : tailSlice
        );
    }

    const prevM = pool.mountedCount;
    if (
        prevM <= 0
        || containerEl.firstChild !== pool.texts[0]
        || containerEl.childNodes.length !== prevM * 2 + 1
    ) {
        const frag = document.createDocumentFragment();
        frag.appendChild(pool.texts[0]);
        for (let i = 0; i < m; i++) {
            frag.appendChild(pool.marks[i]);
            frag.appendChild(pool.texts[i + 1]);
        }
        containerEl.replaceChildren(frag);
        pool.mountedCount = m;
        return;
    }

    if (m < prevM) {
        let toPop = (prevM - m) * 2;
        while (toPop > 0 && containerEl.lastChild && containerEl.lastChild !== pool.texts[0]) {
            containerEl.removeChild(containerEl.lastChild);
            toPop--;
        }
        pool.mountedCount = m;
    } else if (m > prevM) {
        if (m - prevM === 1) {
            containerEl.appendChild(pool.marks[prevM]);
            containerEl.appendChild(pool.texts[prevM + 1]);
        } else {
            const frag = document.createDocumentFragment();
            for (let i = prevM; i < m; i++) {
                frag.appendChild(pool.marks[i]);
                frag.appendChild(pool.texts[i + 1]);
            }
            containerEl.appendChild(frag);
        }
        pool.mountedCount = m;
    }
}

function removeDomainBadge(item, meta) {
    if (meta && meta.domainEl) {
        if (meta.domainEl.parentNode) {
            meta.domainEl.remove();
        }
        if (meta.domainEl.firstChild) {
            meta.domainEl.replaceChildren();
        }
        meta.domainPool.mountedCount = 0;
        dirtyDomainBadges.delete(meta.domainEl);
        meta.lastDomainHighlightKey = '';
    } else if (!meta) {
        const existing = item.querySelector('.matched-domain');
        if (existing) {
            existing.remove();
            if (existing.firstChild) {
                existing.replaceChildren();
            }
            dirtyDomainBadges.delete(existing);
        }
    }
}

/**
 * Applies or clears title `<mark>` highlighting and URL `.matched-domain` badge
 * on a row using cached metadata and pooled DOM nodes (zero `innerHTML` writes).
 */
function applyRowHighlightAndDomainWrite(item, meta, plan, matches, titleMatches, showDomain, domainParentEl) {
    const titleEl = meta.titleEl;
    const hasKeywords = Boolean(plan && plan.hasKeywords);

    if (matches && hasKeywords) {
        if (titleEl) {
            const stashedOrig = titleEl.getAttribute('data-original-text');
            const hasOriginal = stashedOrig !== null;
            if (!titleMatches) {
                if (hasOriginal) {
                    restoreTitleElement(titleEl, meta);
                } else {
                    meta.lastHighlightKey = '';
                }
            } else {
                const originalTitle = hasOriginal ? stashedOrig : (titleEl.textContent || '');
                const targetKey = `${plan.highlightKey}\u0000${originalTitle}`;

                if (!(hasOriginal && meta.lastHighlightKey === targetKey)) {
                    const intervals = findHighlightIntervals(originalTitle, plan);
                    if (intervals) {
                        renderHighlightNodesFromPool(titleEl, meta.titlePool, originalTitle, intervals, 'title-match');
                        if (!hasOriginal) {
                            titleEl.setAttribute('data-original-text', originalTitle);
                        }
                        meta.lastHighlightKey = targetKey;
                        dirtyHighlightedTitles.add(titleEl);
                    } else if (hasOriginal) {
                        restoreTitleElement(titleEl, meta);
                    } else {
                        meta.lastHighlightKey = '';
                    }
                }
            }
        }

        if (showDomain && meta.domain && domainParentEl) {
            let domainEl = meta.domainEl;
            if (!domainEl) {
                domainEl = item.querySelector('.matched-domain');
                if (!domainEl) {
                    domainEl = document.createElement('div');
                    domainEl.className = 'matched-domain';
                }
                meta.domainEl = domainEl;
            }
            const domainKey = `${plan.highlightKey}\u0000${meta.domain}`;
            if (meta.lastDomainHighlightKey !== domainKey || !domainEl.firstChild) {
                const domainIntervals = findHighlightIntervals(meta.domain, plan);
                if (domainIntervals) {
                    renderHighlightNodesFromPool(domainEl, meta.domainPool, meta.domain, domainIntervals, 'url-match', '...');
                } else {
                    domainEl.textContent = `${meta.domain}...`;
                    meta.domainPool.mountedCount = 0;
                }
                meta.lastDomainHighlightKey = domainKey;
            }
            if (domainEl.parentNode !== domainParentEl) {
                domainParentEl.appendChild(domainEl);
            }
            dirtyDomainBadges.add(domainEl);
        } else if (meta.domainEl && meta.domainEl.parentNode) {
            removeDomainBadge(item, meta);
        }
    } else if (!hasKeywords) {
        restoreTitleElement(titleEl, meta);
        if (meta.domainEl && meta.domainEl.parentNode) {
            removeDomainBadge(item, meta);
        }
    } else {
        if (meta.domainEl && meta.domainEl.parentNode) {
            removeDomainBadge(item, meta);
        }
    }
}

/**
 * O(K) cleanup of any remaining `<mark>` titles or `.matched-domain` badges
 * (e.g. when switching from a keyword query to a pure `tag:` query or clearing search).
 */
function clearDirtyHighlights() {
    if (dirtyHighlightedTitles.size > 0) {
        for (const titleEl of dirtyHighlightedTitles) {
            const orig = titleEl.getAttribute('data-original-text');
            if (orig !== null) {
                titleEl.textContent = orig;
                titleEl.removeAttribute('data-original-text');
            }
        }
        dirtyHighlightedTitles.clear();
    }
    if (dirtyDomainBadges.size > 0) {
        for (const badgeEl of dirtyDomainBadges) {
            if (badgeEl.parentNode) {
                badgeEl.remove();
            }
            if (badgeEl.firstChild) {
                badgeEl.replaceChildren();
            }
        }
        dirtyDomainBadges.clear();
    }
}

function applyGroupHeaderWrite(op, hasKeywords) {
    const { header, content, meta, visibleTabsCount, groupTitleMatches } = op;
    const hasVisibleChildren = visibleTabsCount > 0;
    toggleClassIfNeeded(header, 'hidden', !hasVisibleChildren && !groupTitleMatches);

    if (!content) return;
    const arrow = meta.arrowEl;
    const audioBadge = meta.audioBadgeEl;
    if ((hasVisibleChildren || groupTitleMatches) && hasKeywords) {
        if (content.style.display !== 'block') content.style.display = 'block';
        if (arrow) toggleClassIfNeeded(arrow, 'is-collapsed', false);
        if (audioBadge) toggleClassIfNeeded(audioBadge, 'hidden', true);
        if (header.getAttribute('aria-expanded') !== 'true') {
            header.setAttribute('aria-expanded', 'true');
        }
    } else if (!hasKeywords) {
        const isCollapsed = header.getAttribute('data-collapsed') === 'true';
        const desiredDisplay = isCollapsed ? 'none' : 'block';
        if (content.style.display !== desiredDisplay) content.style.display = desiredDisplay;
        if (arrow) toggleClassIfNeeded(arrow, 'is-collapsed', isCollapsed);
        if (audioBadge) {
            const hasPlaying = hasPlayingAudioState(header);
            toggleClassIfNeeded(audioBadge, 'hidden', !(isCollapsed && hasPlaying));
        }
        const desiredAria = (!isCollapsed).toString();
        if (header.getAttribute('aria-expanded') !== desiredAria) {
            header.setAttribute('aria-expanded', desiredAria);
        }
    }
}

// --- Read-Then-Write Section Passes ---

function normalizeLowerKeywords(keywords) {
    if (!Array.isArray(keywords) || keywords.length === 0) return EMPTY_ARRAY;
    let allLowerStrings = true;
    for (let i = 0; i < keywords.length; i++) {
        const k = keywords[i];
        if (typeof k !== 'string' || k.length === 0 || k !== k.toLowerCase()) {
            allLowerStrings = false;
            break;
        }
    }
    if (allLowerStrings) return keywords;
    const out = [];
    for (let i = 0; i < keywords.length; i++) {
        const k = keywords[i];
        if (typeof k === 'string' && k.length > 0) {
            out.push(k.toLowerCase());
        }
    }
    return out;
}

function computeTabsAndGroupsPass(lowerKeywords) {
    const tabElements = getTabElementsCache();
    const groupHeaderElements = getGroupHeaderElementsCache();
    const tabsCache = getTabCache();
    const hasKeywords = lowerKeywords.length > 0;

    const groupVisibility = new Map();
    const visibleIds = new Set();
    const tabOps = [];
    let visibleCount = 0;

    // Phase 1: Pure Read & Compute
    for (const [tabId, item] of tabElements) {
        const tab = tabsCache.get(tabId);
        const meta = getTabRowMeta(item, tab, false);
        const titleMatches = matchesLowerKeywords(meta.lowerTitle, lowerKeywords);
        const urlMatches = matchesLowerKeywords(meta.lowerDomain, lowerKeywords);
        const resolvedTabId = meta.parsedTabId;
        const isExempt = hasKeywords && typeof resolvedTabId === 'number' && exemptionTracker.isExempt(resolvedTabId);
        const matches = !hasKeywords || titleMatches || urlMatches || isExempt;
        const urlOnlyMatch = hasKeywords && urlMatches && !titleMatches;
        const groupId = meta.parsedGroupId;

        if (matches) {
            visibleCount++;
            visibleIds.add(tabId);
            if (groupId > 0) {
                groupVisibility.set(groupId, (groupVisibility.get(groupId) || 0) + 1);
            }
        }

        tabOps.push({ item, meta, matches, titleMatches, urlOnlyMatch });
    }

    const groupOps = [];
    for (const [groupId, header] of groupHeaderElements) {
        const content = header.nextElementSibling;
        const meta = getGroupHeaderMeta(header);
        const visibleTabsCount = groupVisibility.get(groupId) || 0;
        const groupTitleMatches = matchesLowerKeywords(meta.lowerTitle, lowerKeywords);
        groupOps.push({ header, content, meta, visibleTabsCount, groupTitleMatches });
    }

    return { visibleCount, visibleIds, tabOps, groupOps, hasKeywords };
}

function applyTabUrlMatchDataset(item, meta, urlOnlyMatch) {
    if (urlOnlyMatch) {
        if (!meta.appliedUrlMatch) {
            item.setAttribute('data-url-match', 'true');
            meta.appliedUrlMatch = true;
        }
        if (meta.appliedMatchedDomain !== meta.domain) {
            item.setAttribute('data-matched-domain', meta.domain);
            meta.appliedMatchedDomain = meta.domain;
        }
    } else if (meta.appliedUrlMatch) {
        item.removeAttribute('data-url-match');
        item.removeAttribute('data-matched-domain');
        meta.appliedUrlMatch = false;
        meta.appliedMatchedDomain = '';
    }
}

function writeTabsAndGroupsPass(pass, plan, applyHighlights) {
    const { tabOps, groupOps, visibleIds, hasKeywords } = pass;
    lastVisibleCurrentTabIds = visibleIds;

    for (let i = 0; i < tabOps.length; i++) {
        const { item, meta, matches, titleMatches, urlOnlyMatch } = tabOps[i];
        toggleRowHiddenFast(item, meta, !matches);
        applyTabUrlMatchDataset(item, meta, urlOnlyMatch);

        if (applyHighlights) {
            applyRowHighlightAndDomainWrite(item, meta, plan, matches, titleMatches, urlOnlyMatch, meta.titleWrapper);
        }
    }

    for (let i = 0; i < groupOps.length; i++) {
        applyGroupHeaderWrite(groupOps[i], hasKeywords);
    }
}

/**
 * Filters current-window tabs and tab groups, returning the visible tab count.
 * Exported for direct unit/integration callers.
 * @param {readonly string[]} keywords
 * @returns {number}
 */
function filterTabsAndGroups(keywords) {
    const lowerKeywords = normalizeLowerKeywords(keywords);
    if (lowerKeywords.length > 0) {
        hasActiveDomFilter = true;
    }
    const pass = computeTabsAndGroupsPass(lowerKeywords);
    writeTabsAndGroupsPass(pass, null, false);
    return pass.visibleCount;
}

function computeOtherWindowsPass(lowerKeywords) {
    const list = document.getElementById('other-windows-list');
    if (!list) return null;

    const otherTabsCache = getOtherTabCache();
    const otherTabElements = getOtherTabElementsCache();
    const groupHeaders = getOtherGroupHeaderElementsCache();
    const windowFolders = getOtherWindowFolderElementsCache();

    if (otherTabElements.size === 0 && windowFolders.size === 0) {
        return null;
    }

    const hasKeywords = lowerKeywords.length > 0;
    const visibleWindowCounts = new Map();
    const visibleGroupCounts = new Map();
    const tabOps = [];
    let totalVisibleTabs = 0;

    // Phase 1: Read & Compute
    for (const [tabId, item] of otherTabElements) {
        const tab = otherTabsCache.get(tabId);
        const meta = getTabRowMeta(item, tab, true);
        const titleMatches = matchesLowerKeywords(meta.lowerTitle, lowerKeywords);
        const urlMatches = matchesLowerKeywords(meta.lowerDomain, lowerKeywords);
        const resolvedTabId = meta.parsedTabId;
        const isExempt = hasKeywords && typeof resolvedTabId === 'number' && exemptionTracker.isExempt(resolvedTabId);
        const matches = !hasKeywords || titleMatches || urlMatches || isExempt;
        const urlOnlyMatch = hasKeywords && urlMatches && !titleMatches;

        if (matches) {
            totalVisibleTabs++;
            const wId = meta.resolvedWindowId;
            if (wId !== undefined) {
                visibleWindowCounts.set(wId, (visibleWindowCounts.get(wId) || 0) + 1);
            }
            const gId = meta.parsedDomGroupId;
            if (gId !== undefined && gId > 0) {
                visibleGroupCounts.set(gId, (visibleGroupCounts.get(gId) || 0) + 1);
            }
        }

        tabOps.push({ item, meta, matches, titleMatches, urlOnlyMatch });
    }

    const groupOps = [];
    for (const [groupId, header] of groupHeaders) {
        const content = header.nextElementSibling;
        if (!content || !content.classList.contains('tab-group-content')) continue;
        const meta = getGroupHeaderMeta(header);
        const visibleTabsCount = visibleGroupCounts.get(groupId) || 0;
        const groupTitleMatches = matchesLowerKeywords(meta.lowerTitle, lowerKeywords);
        groupOps.push({ header, content, meta, visibleTabsCount, groupTitleMatches });
    }

    const windowOps = [];
    for (const [windowId, folder] of windowFolders) {
        const content = folder.nextElementSibling;
        if (!content || !content.classList.contains('folder-content')) continue;
        const meta = getWindowFolderMeta(folder);
        const windowCount = visibleWindowCounts.get(windowId) || 0;
        windowOps.push({ folder, content, meta, windowCount });
    }

    return { totalVisibleTabs, tabOps, groupOps, windowOps, hasKeywords };
}

function writeOtherWindowsPass(pass, plan, applyHighlights) {
    if (!pass) return 0;
    const { totalVisibleTabs, tabOps, groupOps, windowOps, hasKeywords } = pass;

    for (let i = 0; i < tabOps.length; i++) {
        const { item, meta, matches, titleMatches, urlOnlyMatch } = tabOps[i];
        toggleRowHiddenFast(item, meta, !matches);
        applyTabUrlMatchDataset(item, meta, urlOnlyMatch);

        if (applyHighlights) {
            applyRowHighlightAndDomainWrite(item, meta, plan, matches, titleMatches, urlOnlyMatch, meta.titleWrapper);
        }
    }

    for (let i = 0; i < groupOps.length; i++) {
        applyGroupHeaderWrite(groupOps[i], hasKeywords);
    }

    for (let i = 0; i < windowOps.length; i++) {
        const { folder, content, meta, windowCount } = windowOps[i];
        const visible = windowCount > 0 || !hasKeywords;
        toggleClassIfNeeded(folder, 'hidden', !visible);
        toggleClassIfNeeded(content, 'hidden', !visible);

        const icon = meta.iconEl;
        const audioBadge = meta.audioBadgeEl;
        if (windowCount > 0 && hasKeywords) {
            if (content.style.display !== 'block') content.style.display = 'block';
            if (icon) toggleClassIfNeeded(icon, 'is-collapsed', false);
            if (audioBadge) toggleClassIfNeeded(audioBadge, 'hidden', true);
            if (folder.getAttribute('aria-expanded') !== 'true') {
                folder.setAttribute('aria-expanded', 'true');
            }
        } else if (!hasKeywords) {
            if (content.style.display !== 'none') content.style.display = 'none';
            if (icon) toggleClassIfNeeded(icon, 'is-collapsed', true);
            if (audioBadge) {
                const hasPlaying = hasPlayingAudioState(folder);
                toggleClassIfNeeded(audioBadge, 'hidden', !hasPlaying);
            }
            if (folder.getAttribute('aria-expanded') !== 'false') {
                folder.setAttribute('aria-expanded', 'false');
            }
        }
    }

    return totalVisibleTabs;
}

function computeListSectionPass(containerId, itemClass, titleSelector, contentSelector, includeSource, lowerKeywords) {
    const container = document.getElementById(containerId);
    if (!container) return null;

    const children = container.children;
    if (children.length === 0) return null;

    const hasKeywords = lowerKeywords.length > 0;
    const rowOps = [];
    let visibleCount = 0;

    for (let i = 0; i < children.length; i++) {
        const item = children[i];
        if (!item.classList || !item.classList.contains(itemClass)) continue;

        const meta = getListRowMeta(item, titleSelector, contentSelector);
        const titleMatches = matchesLowerKeywords(meta.lowerTitle, lowerKeywords);
        const urlMatches = matchesLowerKeywords(meta.lowerDomain, lowerKeywords);
        const sourceMatches = includeSource ? matchesLowerKeywords(meta.lowerSource, lowerKeywords) : false;
        const matches = !hasKeywords || titleMatches || sourceMatches || urlMatches;
        const showDomain = Boolean(contentSelector) && hasKeywords && matches && urlMatches && !titleMatches;

        if (matches && hasKeywords) {
            visibleCount++;
        }

        rowOps.push({ item, meta, matches, titleMatches, showDomain });
    }

    if (rowOps.length === 0) return null;
    return { container, rowOps, visibleCount, hasKeywords };
}

function writeListSectionPass(pass, plan, revealMode) {
    if (!pass) return 0;
    const { container, rowOps, visibleCount, hasKeywords } = pass;

    for (let i = 0; i < rowOps.length; i++) {
        const { item, meta, matches, titleMatches, showDomain } = rowOps[i];
        toggleRowHiddenFast(item, meta, !matches);
        applyRowHighlightAndDomainWrite(item, meta, plan, matches, titleMatches, showDomain, meta.contentEl);
    }

    if (revealMode === 'reading-list') {
        const section = document.getElementById('reading-list-section');
        if (section && hasKeywords && visibleCount > 0) {
            toggleClassIfNeeded(container, 'collapsed', false);
            const toggleBtn = document.getElementById('reading-list-toggle');
            if (toggleBtn && toggleBtn.getAttribute('aria-expanded') !== 'true') {
                toggleBtn.setAttribute('aria-expanded', 'true');
            }
        }
    } else if (revealMode === 'search-reveal') {
        toggleClassIfNeeded(container, 'search-reveal', hasKeywords && visibleCount > 0);
    }

    return visibleCount;
}

/**
 * Hides all items in dynamic sections (`newswire-list` and `archive-list`) and
 * removes any lingering `search-reveal` class (PR #223 edge case).
 */
function hideDynamicSections() {
    for (const [listId, itemClass] of [['newswire-list', 'newswire-item'], ['archive-list', 'archive-item']]) {
        const list = document.getElementById(listId);
        if (!list) continue;
        const children = list.children;
        for (let i = 0; i < children.length; i++) {
            const child = children[i];
            if (child.classList && child.classList.contains(itemClass)) {
                toggleClassIfNeeded(child, 'hidden', true);
            }
        }
        toggleClassIfNeeded(list, 'search-reveal', false);
    }
}

/**
 * Called for `tag:` queries: hides tabs, groups, other windows, reading list,
 * newswire, and archive wholesale so only matching tagged bookmarks are shown.
 */
function hideNonBookmarkSections() {
    for (const item of getTabElementsCache().values()) {
        toggleClassIfNeeded(item, 'hidden', true);
    }
    for (const [, header] of getGroupHeaderElementsCache()) {
        toggleClassIfNeeded(header, 'hidden', true);
    }
    for (const item of getOtherTabElementsCache().values()) {
        toggleClassIfNeeded(item, 'hidden', true);
    }
    for (const [, header] of getOtherGroupHeaderElementsCache()) {
        toggleClassIfNeeded(header, 'hidden', true);
    }
    for (const [, folder] of getOtherWindowFolderElementsCache()) {
        toggleClassIfNeeded(folder, 'hidden', true);
        const content = folder.nextElementSibling;
        if (content && content.classList.contains('folder-content')) {
            toggleClassIfNeeded(content, 'hidden', true);
        }
    }
    const rl = document.getElementById('reading-list');
    if (rl) {
        const children = rl.children;
        for (let i = 0; i < children.length; i++) {
            const child = children[i];
            if (child.classList && child.classList.contains('reading-list-item')) {
                toggleClassIfNeeded(child, 'hidden', true);
            }
        }
    }
    hideDynamicSections();
}

// --- Bookmark Filtering & Fast Tag Resolution ---

/**
 * Resolves the exact Set of bookmark IDs matching all required lowercase tag names
 * in O(#tags + #tagged_bookmarks), avoiding 1,200 per-bookmark tag lookups.
 * Falls back to null when `requiredTags` is empty.
 *
 * @param {readonly string[]} requiredTags
 * @returns {Set<string>|null}
 */
function resolveTaggedBookmarkIdSet(requiredTags) {
    if (!requiredTags || requiredTags.length === 0) return null;

    const allTags = tagManager.getAllTags();
    if (!allTags || allTags.length === 0) return new Set();

    /** @type {Set<string>|null} */
    let intersected = null;

    for (let i = 0; i < requiredTags.length; i++) {
        const reqLower = String(requiredTags[i]).toLowerCase();
        const matchingTagIds = [];
        for (let j = 0; j < allTags.length; j++) {
            if (allTags[j].name.toLowerCase() === reqLower) {
                matchingTagIds.push(allTags[j].id);
            }
        }
        if (matchingTagIds.length === 0) {
            return new Set();
        }

        const idsForThisName = new Set();
        for (let j = 0; j < matchingTagIds.length; j++) {
            const bIds = tagManager.getBookmarkIdsForTag(matchingTagIds[j]);
            for (let k = 0; k < bIds.length; k++) {
                idsForThisName.add(String(bIds[k]));
            }
        }

        if (idsForThisName.size === 0) {
            return new Set();
        }

        if (intersected === null) {
            intersected = idsForThisName;
        } else {
            for (const id of intersected) {
                if (!idsForThisName.has(id)) {
                    intersected.delete(id);
                }
            }
            if (intersected.size === 0) {
                return intersected;
            }
        }
    }

    return intersected || new Set();
}

function setsEqual(a, b) {
    if (!a || !b || a.size !== b.size) return false;
    for (const val of a) {
        if (!b.has(val)) return false;
    }
    return true;
}

function filterTreeByIds(nodes, visibleIds) {
    const result = [];
    for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        if (!visibleIds.has(node.id)) continue;

        if (node.children) {
            const origChildren = node.children;
            const filteredChildren = filterTreeByIds(origChildren, visibleIds);
            let allUnchanged = filteredChildren.length === origChildren.length;
            if (allUnchanged) {
                for (let k = 0; k < filteredChildren.length; k++) {
                    if (filteredChildren[k] !== origChildren[k]) {
                        allUnchanged = false;
                        break;
                    }
                }
            }
            if (allUnchanged) {
                result.push(node);
            } else {
                result.push({
                    ...node,
                    children: filteredChildren,
                });
            }
        } else {
            result.push(node);
        }
    }
    return result;
}

function computeRegexSignature(regexes) {
    if (!regexes || regexes.length === 0) return '';
    if (regexes.length === 1) return regexes[0].source;
    let sig = '';
    for (let i = 0; i < regexes.length; i++) {
        sig += (i > 0 ? '\u0001' : '') + regexes[i].source;
    }
    return sig;
}

function renderFilteredBookmarkTree(tree, visibleIds, regexes, matchCount, highlightKey = null) {
    if (!tree || !tree[0] || !tree[0].children) return 0;

    const resolvedKey = highlightKey !== null ? highlightKey : computeRegexSignature(regexes);
    const sameVisibleSet = tree === lastSourceTreeRef
        && lastFilteredBookmarkTree !== null
        && setsEqual(visibleIds, lastVisibleBookmarkIds);

    const container = getBookmarkListContainer();
    const currentRenderGen = typeof ui.getBookmarkRenderGeneration === 'function'
        ? ui.getBookmarkRenderGeneration()
        : -1;

    // If the exact same bookmark node set, highlight pattern, AND render generation is already mounted, skip re-rendering
    if (
        sameVisibleSet
        && resolvedKey === lastRenderedBookmarkHighlightKey
        && currentRenderGen !== -1
        && currentRenderGen === lastFilteredRenderGen
        && container
        && container.childNodes.length > 0
    ) {
        return matchCount;
    }

    let filteredTree;
    if (sameVisibleSet) {
        filteredTree = lastFilteredBookmarkTree;
    } else {
        filteredTree = filterTreeByIds(tree[0].children, visibleIds);
        lastSourceTreeRef = tree;
        lastVisibleBookmarkIds = visibleIds;
        lastFilteredBookmarkTree = filteredTree;
    }

    lastRenderedBookmarkHighlightKey = resolvedKey;

    if (container) {
        ui.renderBookmarks(filteredTree, container, '1', () => {
            document.dispatchEvent(new CustomEvent('refreshBookmarksRequired'));
        }, { forceExpandAll: true, highlightRegexes: regexes });
        lastFilteredRenderGen = typeof ui.getBookmarkRenderGeneration === 'function'
            ? ui.getBookmarkRenderGeneration()
            : -1;
    }

    return matchCount;
}

/**
 * Core bookmark filter returning either a synchronous count (when bookmark tree is
 * already cached in memory) or a Promise<number> (only on cold `api.getBookmarkTree()`).
 */
function runFilterBookmarks(lowerKeywords, regexes, lowerTags, thisGeneration, highlightKey = null) {
    if (lowerKeywords.length === 0 && lowerTags.length === 0) {
        lastFilteredBookmarkTree = null;
        lastVisibleBookmarkIds = null;
        lastSourceTreeRef = null;
        lastRenderedBookmarkHighlightKey = null;
        lastFilteredRenderGen = -1;
        if (isFiltering) {
            isFiltering = false;
            document.dispatchEvent(new CustomEvent('refreshBookmarksRequired'));
        }
        return 0;
    }

    isFiltering = true;

    const cache = state.getBookmarkCache();
    if (!cache || cache.length === 0) {
        return 0;
    }

    if (cache !== fallbackBookmarkCacheRef) {
        fallbackBookmarkCacheRef = cache;
        fallbackBookmarkTreeCache = null;
    }

    const hasKeywords = lowerKeywords.length > 0;
    const hasTags = lowerTags.length > 0;
    const hasFastTagIndex = hasTags
        && typeof tagManager.getAllTags === 'function'
        && typeof tagManager.getBookmarkIdsForTag === 'function';
    const taggedIdSet = hasFastTagIndex ? resolveTaggedBookmarkIdSet(lowerTags) : null;

    if (taggedIdSet && taggedIdSet.size === 0) {
        const container = getBookmarkListContainer();
        if (container && thisGeneration === bookmarkSearchGeneration) {
            container.replaceChildren();
        }
        lastFilteredBookmarkTree = null;
        lastVisibleBookmarkIds = null;
        lastRenderedBookmarkHighlightKey = null;
        lastFilteredRenderGen = -1;
        return 0;
    }

    const matchingItems = [];
    for (let i = 0; i < cache.length; i++) {
        const item = cache[i];
        if (item.type !== 'bookmark') continue;

        if (taggedIdSet) {
            if (!taggedIdSet.has(String(item.id))) continue;
        } else if (hasTags) {
            const itemTagNames = tagManager.getTagsForBookmark(item.id).map((t) => t.name);
            if (!bookmarkMatchesTags(itemTagNames, lowerTags)) continue;
        }

        if (hasKeywords) {
            const meta = getBookmarkItemMeta(item);
            const kwOk = matchesLowerKeywords(meta.lowerTitle, lowerKeywords)
                || matchesLowerKeywords(meta.lowerDomain, lowerKeywords);
            if (!kwOk) continue;
        }

        matchingItems.push(item);
    }

    if (matchingItems.length === 0) {
        const container = getBookmarkListContainer();
        if (container && thisGeneration === bookmarkSearchGeneration) {
            container.replaceChildren();
        }
        lastFilteredBookmarkTree = null;
        lastVisibleBookmarkIds = null;
        lastRenderedBookmarkHighlightKey = null;
        lastFilteredRenderGen = -1;
        return 0;
    }

    const visibleIds = new Set();
    const cacheMap = getBookmarkIdMap(cache);

    for (let i = 0; i < matchingItems.length; i++) {
        const item = matchingItems[i];
        visibleIds.add(item.id);
        let parentId = item.parentId;
        while (parentId && cacheMap.has(parentId)) {
            if (visibleIds.has(parentId)) break; // Ancestor chain already collected
            visibleIds.add(parentId);
            parentId = cacheMap.get(parentId).parentId;
        }
    }

    const cachedTree = state.getBookmarkTreeFromCache() || fallbackBookmarkTreeCache;
    if (cachedTree) {
        return renderFilteredBookmarkTree(cachedTree, visibleIds, regexes, matchingItems.length, highlightKey);
    }

    return api.getBookmarkTree().then((fetchedTree) => {
        if (cache === fallbackBookmarkCacheRef) {
            fallbackBookmarkTreeCache = fetchedTree;
        }
        if (thisGeneration !== bookmarkSearchGeneration) {
            return -1; // Stale async completion sentinel
        }
        return renderFilteredBookmarkTree(fetchedTree, visibleIds, regexes, matchingItems.length, highlightKey);
    });
}

/**
 * Filters bookmarks using the in-memory cache and renders the pruned bookmark tree.
 * Exported for direct callers.
 * @param {string[]} keywords
 * @param {RegExp[]} [regexes=[]]
 * @param {string[]} [tags=[]]
 * @returns {Promise<number>}
 */
async function filterBookmarks(keywords, regexes = [], tags = []) {
    const thisGeneration = ++bookmarkSearchGeneration;
    const lowerKeywords = normalizeLowerKeywords(keywords);
    const lowerTags = normalizeLowerKeywords(tags);
    const res = runFilterBookmarks(lowerKeywords, regexes, lowerTags, thisGeneration);
    if (typeof res === 'number') {
        return res < 0 ? 0 : res;
    }
    const resolved = await res;
    return resolved < 0 ? 0 : resolved;
}

function dispatchSearchResultUpdated(totalTabSideCount, bookmarkCount, pinCandidateTabIds) {
    hasPendingLoadingUI = false;
    document.dispatchEvent(new CustomEvent('searchResultUpdated', {
        detail: {
            tabCount: totalTabSideCount,
            bookmarkCount,
            pinCandidateTabIds,
        },
    }));
}

// --- Primary Search Orchestration ---

async function handleSearch() {
    cancelScheduledInputSearch();

    const searchBox = getSearchBox();
    const rawValue = searchBox ? searchBox.value : '';
    exemptionTracker.syncQuery(rawValue);

    const plan = compileSearchQueryPlan(rawValue);

    // Fast idle short-circuit: updateTabList() and refreshBookmarks() invoke handleSearch()
    // on every browser event even when the search box is empty. When no filter, highlight,
    // or loading state is active, return immediately in O(1) without touching 1,500+ DOM nodes.
    if (plan.isEmpty) {
        const thisGen = ++bookmarkSearchGeneration;
        if (!hasActiveDomFilter && !isFiltering) {
            const resultCountEl = getSearchResultCountEl();
            const noResultsEl = getNoSearchResultsEl();
            const uiNeedsReset = hasPendingLoadingUI
                || Boolean(resultCountEl && !resultCountEl.classList.contains('hidden'))
                || Boolean(noResultsEl && !noResultsEl.classList.contains('hidden'));
            if (uiNeedsReset) {
                lastStaticCounts = {
                    tabCount: 0,
                    otherWindowsTabCount: 0,
                    readingListCount: 0,
                    bookmarkCount: 0,
                    pinCandidateTabIds: [],
                };
                lastVisibleCurrentTabIds = new Set();
                dispatchSearchResultUpdated(0, 0, []);
            }
            return;
        }

        // Transitioning from active search -> empty idle state:
        // Phase 1: Read all non-bookmark sections
        const tabsPass = computeTabsAndGroupsPass(EMPTY_ARRAY);
        const otherWinPass = computeOtherWindowsPass(EMPTY_ARRAY);
        const rlPass = computeListSectionPass('reading-list', 'reading-list-item', '.reading-list-title', '.reading-list-content', false, EMPTY_ARRAY);
        const nwPass = computeListSectionPass('newswire-list', 'newswire-item', '.newswire-item__title', null, true, EMPTY_ARRAY);
        const archPass = computeListSectionPass('archive-list', 'archive-item', '.archive-item-title', '.archive-item-content', false, EMPTY_ARRAY);

        // Phase 2: Batch write restorations
        writeTabsAndGroupsPass(tabsPass, plan, true);
        writeOtherWindowsPass(otherWinPass, plan, true);
        writeListSectionPass(rlPass, plan, 'reading-list');
        writeListSectionPass(nwPass, plan, 'search-reveal');
        writeListSectionPass(archPass, plan, 'search-reveal');
        clearDirtyHighlights();

        // Mark DOM clean BEFORE dispatching refreshBookmarksRequired so its follow-up handleSearch() short-circuits
        hasActiveDomFilter = false;
        runFilterBookmarks(EMPTY_ARRAY, EMPTY_ARRAY, EMPTY_ARRAY, thisGen);

        lastStaticCounts = {
            tabCount: tabsPass.visibleCount,
            otherWindowsTabCount: otherWinPass ? otherWinPass.totalVisibleTabs : 0,
            readingListCount: 0,
            bookmarkCount: 0,
            pinCandidateTabIds: [],
        };
        dispatchSearchResultUpdated(
            tabsPass.visibleCount + (otherWinPass ? otherWinPass.totalVisibleTabs : 0),
            0,
            []
        );
        return;
    }

    // Non-empty query (keyword and/or tag: filter)
    const thisGen = ++bookmarkSearchGeneration;
    if (!hasActiveDomFilter) {
        hasActiveDomFilter = true;
    }

    const lowerKeywords = plan.uniqueKeywords;
    let tabCount = 0;
    let otherWindowsTabCount = 0;
    let readingListCount = 0;
    let newswireCount = 0;
    let archiveCount = 0;
    let pinCandidateTabIds = [];

    if (plan.filterPanelSections) {
        // Phase 1: Pure DOM/Cache Read & Match Compute across all sections
        const tabsPass = computeTabsAndGroupsPass(lowerKeywords);
        const otherWinPass = computeOtherWindowsPass(lowerKeywords);
        const rlPass = computeListSectionPass('reading-list', 'reading-list-item', '.reading-list-title', '.reading-list-content', false, lowerKeywords);
        const nwPass = computeListSectionPass('newswire-list', 'newswire-item', '.newswire-item__title', null, true, lowerKeywords);
        const archPass = computeListSectionPass('archive-list', 'archive-item', '.archive-item-title', '.archive-item-content', false, lowerKeywords);

        // Phase 2: Batched DOM Writes (visibility + highlights in a single write sweep)
        writeTabsAndGroupsPass(tabsPass, plan, true);
        otherWindowsTabCount = writeOtherWindowsPass(otherWinPass, plan, true);
        readingListCount = writeListSectionPass(rlPass, plan, 'reading-list');
        newswireCount = writeListSectionPass(nwPass, plan, 'search-reveal');
        archiveCount = writeListSectionPass(archPass, plan, 'search-reveal');
        tabCount = tabsPass.visibleCount;

        if (plan.hasKeywords && lastVisibleCurrentTabIds.size > 0) {
            const { tabIdsToExtract, canExtract } = selectPinWorkingSetTabs(
                Array.from(getTabCache().values()),
                lastVisibleCurrentTabIds
            );
            if (canExtract) {
                pinCandidateTabIds = tabIdsToExtract;
            }
        }
    } else {
        // `tag:` query: tags apply exclusively to bookmarks; hide all other sections
        lastVisibleCurrentTabIds = new Set();
        hideNonBookmarkSections();
        clearDirtyHighlights();
    }

    const bookmarkResult = runFilterBookmarks(
        lowerKeywords,
        plan.bookmarkHighlightRegexes,
        plan.tags,
        thisGen,
        plan.highlightKey
    );

    if (typeof bookmarkResult === 'number') {
        const bookmarkCount = bookmarkResult < 0 ? 0 : bookmarkResult;
        lastStaticCounts = {
            tabCount,
            otherWindowsTabCount,
            readingListCount,
            bookmarkCount,
            pinCandidateTabIds,
        };
        dispatchSearchResultUpdated(
            tabCount + otherWindowsTabCount + readingListCount + newswireCount + archiveCount,
            bookmarkCount,
            pinCandidateTabIds
        );
        return;
    }

    const resolvedBookmarkCount = await bookmarkResult;
    if (resolvedBookmarkCount < 0 || thisGen !== bookmarkSearchGeneration) {
        return; // Superseded by a newer search while awaiting getBookmarkTree()
    }

    lastStaticCounts = {
        tabCount,
        otherWindowsTabCount,
        readingListCount,
        bookmarkCount: resolvedBookmarkCount,
        pinCandidateTabIds,
    };
    dispatchSearchResultUpdated(
        tabCount + otherWindowsTabCount + readingListCount + newswireCount + archiveCount,
        resolvedBookmarkCount,
        pinCandidateTabIds
    );
}

/**
 * Lightweight dynamic-section re-filter (BASE-025; PR #223):
 * When archive/newswire re-renders during an active search, only re-filter those
 * two sections and reuse `lastStaticCounts` without touching bookmarks or tabs.
 */
function refilterDynamicSections() {
    const searchBox = getSearchBox();
    const plan = compileSearchQueryPlan(searchBox ? searchBox.value : '');
    if (plan.isEmpty) return;

    let readingListCount = lastStaticCounts.readingListCount;
    let newswireCount = 0;
    let archiveCount = 0;
    if (plan.filterPanelSections) {
        const rlPass = computeListSectionPass('reading-list', 'reading-list-item', '.reading-list-title', '.reading-list-content', false, plan.uniqueKeywords);
        const nwPass = computeListSectionPass('newswire-list', 'newswire-item', '.newswire-item__title', null, true, plan.uniqueKeywords);
        const archPass = computeListSectionPass('archive-list', 'archive-item', '.archive-item-title', '.archive-item-content', false, plan.uniqueKeywords);
        readingListCount = writeListSectionPass(rlPass, plan, 'reading-list');
        newswireCount = writeListSectionPass(nwPass, plan, 'search-reveal');
        archiveCount = writeListSectionPass(archPass, plan, 'search-reveal');
        lastStaticCounts.readingListCount = readingListCount;
    } else {
        readingListCount = 0;
        lastStaticCounts.readingListCount = 0;
        const rl = document.getElementById('reading-list');
        if (rl) {
            const children = rl.children;
            for (let i = 0; i < children.length; i++) {
                const child = children[i];
                if (child.classList && child.classList.contains('reading-list-item')) {
                    toggleClassIfNeeded(child, 'hidden', true);
                }
            }
        }
        hideDynamicSections();
    }

    const { tabCount, otherWindowsTabCount, bookmarkCount, pinCandidateTabIds } = lastStaticCounts;
    dispatchSearchResultUpdated(
        tabCount + otherWindowsTabCount + readingListCount + newswireCount + archiveCount,
        bookmarkCount,
        pinCandidateTabIds
    );
}

function scheduleInputSearch(isCleared) {
    cancelScheduledInputSearch();
    if (isCleared) {
        if (typeof requestAnimationFrame === 'function') {
            pendingInputRaf = requestAnimationFrame(() => {
                pendingInputRaf = null;
                handleSearch();
            });
        } else {
            pendingInputTimer = setTimeout(() => {
                pendingInputTimer = null;
                handleSearch();
            }, 0);
        }
        return;
    }

    pendingInputTimer = setTimeout(() => {
        pendingInputTimer = null;
        handleSearch();
    }, SEARCH_INPUT_DEBOUNCE_MS);
}

function initialize() {
    const searchBox = getSearchBox();
    if (searchBox) {
        searchBox.addEventListener('input', () => {
            const val = searchBox.value;
            exemptionTracker.syncQuery(val);
            scheduleInputSearch(val.trim().length === 0);
        });
    }

    // Re-run an active search after a warm-start cache rebuild produces fresh data.
    document.addEventListener('bookmarkCacheReady', () => {
        fallbackBookmarkTreeCache = null;
        const box = getSearchBox();
        if (box && box.value.trim().length > 0) {
            handleSearch();
        }
    });

    // BASE-025: archive/newswire re-render DURING an active search — re-apply filter
    // only to the two dynamic sections.
    const debouncedRefilter = debounce(() => {
        const box = getSearchBox();
        if (box && box.value.trim().length > 0) {
            refilterDynamicSections();
        }
    }, 120);
    document.addEventListener('sectionContentRerendered', debouncedRefilter);
}

export { initialize, handleSearch, filterTabsAndGroups, filterBookmarks, refilterDynamicSections };

/**
 * Hover Summarize Manager
 * Core logic for the Hover Summarize feature.
 * Handles delegated hover detection, scroll-triggered cancellation,
 * content extraction, AI summarization, and caching.
 */
import * as api from '../apiManager.js';
import * as aiManager from '../aiManager.js';
import * as state from '../stateManager.js';
import * as tooltip from './hoverTooltip.js';
import { tabListContainer, contentContainer } from './elements.js';
import { extractPageContent } from '../utils/pageContentExtractor.js';

// === State ===

/** @type {Map<number, {summary: string, url: string, timestamp: number}>} tabId → cached summary */
const summaryCache = new Map();

/** Cache TTL in milliseconds (5 minutes) */
const CACHE_TTL_MS = 5 * 60 * 1000;

/** Hover debounce delay in milliseconds (FR-1.01) */
const HOVER_DELAY_MS = 2000;

/** @type {number|null} Hover debounce timer */
let hoverTimerId = null;

/** @type {AbortController|null} For cancelling in-progress AI calls */
let currentAbortController = null;

/** @type {number|null} The tab ID currently being hovered */
let currentHoveredTabId = null;

/** @type {HTMLElement|null} Cached live DOM node for fast intra-row mouseover/mouseout deduplication */
let currentHoveredItem = null;

/** @type {HTMLElement|null} Currently bound #tab-list element */
let boundTabList = null;

/** @type {HTMLElement|null} Currently bound #content-container element */
let boundContentContainer = null;

/** @type {boolean} Whether window scroll listener is attached */
let windowScrollBound = false;

const SCROLL_LISTENER_OPTS = { passive: true, capture: true };

// === Public API ===

/**
 * Initializes the Hover Summarize feature.
 * Uses event delegation on #tab-list and passive scroll cancellation on #content-container + window.
 */
export function init() {
    const resolvedTabList = (tabListContainer && tabListContainer.isConnected)
        ? tabListContainer
        : document.getElementById('tab-list');
    const resolvedContentContainer = (contentContainer && contentContainer.isConnected)
        ? contentContainer
        : document.getElementById('content-container');

    if (!resolvedTabList) {
        console.warn('Hover Summarize: tabListContainer not found');
        return;
    }

    clearHoverState();
    tooltip.hideImmediately();

    if (boundTabList && boundTabList !== resolvedTabList) {
        boundTabList.removeEventListener('mouseover', handleMouseOver);
        boundTabList.removeEventListener('mouseout', handleMouseOut);
    }
    if (boundTabList !== resolvedTabList) {
        resolvedTabList.addEventListener('mouseover', handleMouseOver);
        resolvedTabList.addEventListener('mouseout', handleMouseOut);
        boundTabList = resolvedTabList;
    }

    if (boundContentContainer && boundContentContainer !== resolvedContentContainer) {
        boundContentContainer.removeEventListener('scroll', handleScroll, SCROLL_LISTENER_OPTS);
    }
    if (resolvedContentContainer && boundContentContainer !== resolvedContentContainer) {
        resolvedContentContainer.addEventListener('scroll', handleScroll, SCROLL_LISTENER_OPTS);
        boundContentContainer = resolvedContentContainer;
    }

    if (!windowScrollBound) {
        window.addEventListener('scroll', handleScroll, { passive: true });
        document.addEventListener('scroll', handleScroll, { passive: true });
        windowScrollBound = true;
    }
}

/**
 * Invalidates the cache for a specific tab (e.g., when URL changes).
 * @param {number} tabId
 */
export function invalidateCache(tabId) {
    summaryCache.delete(tabId);
}

/**
 * Removes a tab from cache (e.g., when tab is closed).
 * @param {number} tabId
 */
export function removeFromCache(tabId) {
    summaryCache.delete(tabId);
    // If the closed tab is the one being hovered, drop the hover state and
    // hide our tooltip so we don't strand a suppressed reference to — or keep
    // a summary popup pinned over — a row that's about to be detached.
    if (tabId === currentHoveredTabId) {
        clearHoverState();
        tooltip.hideImmediately();
    }
}

// === Event Handlers ===

/**
 * Passive scroll handler: immediately cancels pending hover timers and hides any
 * visible/lingering tooltip when the document scrolls or when an ancestor scroll
 * container holding the currently hovered row scrolls. Ignores unrelated inner
 * scrollable elements (such as `#newswire-list`).
 * @param {Event} [event]
 */
function handleScroll(event) {
    if (
        hoverTimerId === null &&
        currentHoveredTabId === null &&
        currentHoveredItem === null &&
        !tooltip.isHoverTooltipActive()
    ) {
        return;
    }
    if (event && event.target instanceof Element) {
        if (!currentHoveredItem || !event.target.contains(currentHoveredItem)) {
            return;
        }
    }
    clearHoverState();
    tooltip.hideImmediately();
}

/**
 * @param {MouseEvent} event
 */
function handleMouseOver(event) {
    const target = event.target;
    if (!(target instanceof Element)) return;

    // Fast-path: pointer moved between child nodes inside the exact same live .tab-item.
    if (currentHoveredItem && currentHoveredItem.isConnected && currentHoveredItem.contains(target)) {
        return;
    }

    const tabItem = target.closest('.tab-item');
    if (!tabItem) return;

    const tabId = parseInt(tabItem.dataset.tabId, 10);
    if (Number.isNaN(tabId)) return;

    if (tabId === currentHoveredTabId) {
        // Same row still hovered, but its DOM element was replaced mid-hover:
        // update cached element ref and re-suppress native title without restarting debounce.
        currentHoveredItem = tabItem;
        if (state.isHoverSummarizeEnabled() && tabItem.dataset.hoverNativeTitle === undefined) {
            tooltip.suppressAnchorTitle(tabItem);
        }
        return;
    }

    // Clear any previous hover timer
    clearHoverState();
    currentHoveredTabId = tabId;
    currentHoveredItem = tabItem;

    // Suppress the row's native title tooltip up front — before the browser's
    // ~1s hover delay — so it never pops up to overlap/cover our summary
    // tooltip. Gated on the feature being on: when it's off no tooltip of ours
    // appears, so we must keep the native title+URL preview intact.
    if (state.isHoverSummarizeEnabled()) {
        tooltip.suppressAnchorTitle(tabItem);
    }

    // Start 2-second debounce timer (FR-1.01)
    hoverTimerId = setTimeout(() => {
        hoverTimerId = null;
        triggerSummarize(tabId, tabItem);
    }, HOVER_DELAY_MS);
}

/**
 * @param {MouseEvent} event
 */
function handleMouseOut(event) {
    const related = event.relatedTarget;
    // Fast-path: delegated mouseout fires on every descendant boundary; ignore moves
    // staying inside the currently hovered row before doing any DOM ancestor traversal.
    if (currentHoveredItem && related instanceof Node && currentHoveredItem.contains(related)) {
        return;
    }

    const target = event.target;
    if (!(target instanceof Element)) return;

    const tabItem = target.closest('.tab-item');
    if (!tabItem) return;
    if (related instanceof Node && tabItem.contains(related)) return;

    const tabId = parseInt(tabItem.dataset.tabId, 10);
    if (tabId === currentHoveredTabId) {
        clearHoverState();
        tooltip.hide();
    }
}

/**
 * Clears the hover state and cancels any in-progress operations.
 */
function clearHoverState() {
    if (hoverTimerId !== null) {
        clearTimeout(hoverTimerId);
        hoverTimerId = null;
    }
    if (currentAbortController) {
        currentAbortController.abort();
        currentAbortController = null;
    }
    // Give the row back its native title tooltip now that we no longer own it.
    tooltip.restoreAnchorTitle();
    currentHoveredTabId = null;
    currentHoveredItem = null;
}

// === Core Logic ===

/**
 * Triggers the summarize flow for a tab.
 * @param {number} tabId
 * @param {HTMLElement} anchorEl
 */
async function triggerSummarize(tabId, anchorEl) {
    if (tabId !== currentHoveredTabId || !anchorEl.isConnected) return;

    // Check if feature is enabled. If it was toggled off during the debounce,
    // give the row its native title back — we suppressed it on mouseover but
    // won't be showing a summary to replace it.
    if (!state.isHoverSummarizeEnabled()) {
        tooltip.restoreAnchorTitle();
        return;
    }

    const abortController = new AbortController();
    currentAbortController = abortController;
    const { signal } = abortController;
    const isStale = () => signal.aborted || tabId !== currentHoveredTabId || !anchorEl.isConnected;

    let tab = null;
    let domain = '';

    try {
        // Fetch tab info via apiManager wrapper (RULE_002)
        try {
            tab = await api.getTab(tabId);
        } catch {
            return; // Tab no longer exists
        }
        if (!tab || isStale()) return;

        domain = getDomain(tab.url);

        // Check cache first (FR-4.01, FR-4.02)
        const cached = getCachedSummary(tabId, tab.url);
        if (cached) {
            tooltip.showSummary(cached, domain, anchorEl);
            return;
        }

        // Check if Summarizer API is available
        const summarizeReady = await aiManager.checkSummarizerReadiness();
        if (isStale()) return;

        if (!summarizeReady) {
            // Fallback: show URL + Title (FR-3.04)
            const fallback = buildFallbackText(tab);
            tooltip.showSummary(fallback, domain, anchorEl);
            return;
        }

        // Show loading state
        tooltip.showLoading(anchorEl);

        // Extract page content (FR-2.01) — budget depends on the active provider
        const maxLen = await aiManager.getInputCharBudget();
        if (isStale()) return;

        const pageText = await extractPageContent(tabId, { maxLen });
        if (isStale()) return;

        // If extraction failed, use fallback
        if (!pageText) {
            const fallback = buildFallbackText(tab);
            tooltip.showSummary(fallback, domain, anchorEl);
            setCachedSummary(tabId, tab.url, fallback);
            return;
        }

        // Summarize via the active provider. Both builtin and cloud providers
        // stream delta chunks for progressive rendering.
        // @see https://developer.chrome.com/docs/ai/render-llm-responses
        const fullSummary = await aiManager.summarizePageStreaming(pageText, domain, {
            onChunk: (chunk) => {
                if (!isStale()) tooltip.updateStreamChunk(chunk);
            },
            signal,
        });
        if (isStale()) return;

        if (fullSummary) {
            setCachedSummary(tabId, tab.url, fullSummary);
            tooltip.showSummary(fullSummary, domain, anchorEl);
        } else {
            const fallback = buildFallbackText(tab);
            tooltip.showSummary(fallback, domain, anchorEl);
        }
    } catch (err) {
        if (isStale() || err?.name === 'AbortError') return;
        console.warn('Hover Summarize error:', err);

        // Model may have been purged or updated mid-session.
        // Destroy the cached session so it's rebuilt on next hover.
        // @see https://developer.chrome.com/docs/ai/understand-built-in-model-management
        aiManager.destroySummarizerSession();

        if (tab) {
            const fallback = buildFallbackText(tab);
            tooltip.showSummary(fallback, domain, anchorEl);
        }
    } finally {
        if (currentAbortController === abortController) {
            currentAbortController = null;
        }
    }
}

// === Cache Management ===

/**
 * @param {number} tabId
 * @param {string} currentUrl
 * @returns {string|null}
 */
function getCachedSummary(tabId, currentUrl) {
    const cached = summaryCache.get(tabId);
    if (!cached) return null;

    // URL changed → clear stale cache (FR-4.03)
    if (cached.url !== currentUrl) {
        summaryCache.delete(tabId);
        return null;
    }

    // TTL expired → clear and return null to trigger re-summarization
    if (Date.now() - cached.timestamp > CACHE_TTL_MS) {
        summaryCache.delete(tabId);
        return null;
    }

    return cached.summary;
}

/**
 * @param {number} tabId
 * @param {string} url
 * @param {string} summary
 */
function setCachedSummary(tabId, url, summary) {
    summaryCache.set(tabId, { summary, url, timestamp: Date.now() });
}

// === Helpers ===

/**
 * Extracts domain from a URL.
 * @param {string} url
 * @returns {string}
 */
function getDomain(url) {
    try {
        return new URL(url).hostname;
    } catch {
        return url || '';
    }
}

/**
 * Builds fallback text when AI is not available.
 * @param {chrome.tabs.Tab} tab
 * @returns {string}
 */
function buildFallbackText(tab) {
    const domain = getDomain(tab.url);
    const title = tab.title || '';
    return `${domain}\n${title}`;
}

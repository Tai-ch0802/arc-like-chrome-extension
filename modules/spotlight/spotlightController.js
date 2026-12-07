/**
 * Spotlight controller — renders dataProvider results into the popup window,
 * provides O(1) keyboard navigation, instant frame-aligned filtering, keyed DOM
 * row reuse (zero favicon flicker), and Enter / Quick-Shortcut execution.
 */
import * as api from '../apiManager.js';
import { searchAll, invalidateSpotlightCorpus } from '../commandPalette/dataProvider.js';
import { isImageSrc } from '../utils/iconUtils.js';
import { renderIconEl, hasIcon } from '../icons.js';
import { recordSearchQuery } from '../searchHistoryStore.js';
import { initSearchHistoryBar } from '../ui/searchHistoryUI.js';

export function isMacPlatform(nav = globalThis.navigator) {
    if (!nav) return false;
    const platform = nav.userAgentData?.platform || nav.platform || '';
    if (platform) {
        return /Mac|iPhone|iPad|iPod/i.test(platform);
    }
    return /Mac|iPhone|iPad|iPod|darwin/i.test(nav.userAgent || '');
}

const SHORTCUT_PREFIX = isMacPlatform() ? '⌘' : 'Alt+';

let inputEl = null;
let resultsEl = null;

/**
 * @typedef {Object} ActiveResultEntry
 * @property {object} item
 * @property {HTMLElement} row
 * @property {HTMLElement|null} shortcutEl
 * @property {string} baseShortcut
 */

/** @type {ActiveResultEntry[]} */
let currentResults = [];
let activeIndex = 0;
let appliedActiveIndex = -1;

/** Monotonic request id so late-arriving stale `refresh()` calls never overwrite newer ones. */
let currentRequestId = 0;

/** Frame-coalesced input refresh & scroll handles. */
let pendingRefreshRaf = null;
let pendingRefreshTimer = null;
let pendingScrollRaf = null;
let pendingScrollTarget = null;

/** AbortController for clean re-initialization in tests. */
let controllerAbort = null;

/** Keyed DOM pools for zero-flicker row & header reuse across keystrokes. */
/** @type {Map<string, {row: HTMLElement, iconEl: HTMLElement, titleEl: HTMLElement, subtitleEl: HTMLElement|null, metaEl: HTMLElement, shortcutEl: HTMLElement, iconSig: string, titleText: string, subtitleText: string}>} */
const rowPool = new Map();
/** @type {Map<string, HTMLElement>} */
const headerPool = new Map();
let emptyStateEl = null;

function cancelScheduledRefresh() {
    if (pendingRefreshRaf !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(pendingRefreshRaf);
        pendingRefreshRaf = null;
    }
    if (pendingRefreshTimer !== null) {
        clearTimeout(pendingRefreshTimer);
        pendingRefreshTimer = null;
    }
}

function cancelScheduledScroll() {
    if (pendingScrollRaf !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(pendingScrollRaf);
        pendingScrollRaf = null;
    }
    pendingScrollTarget = null;
}

function scheduleRefresh() {
    if (pendingRefreshRaf !== null || pendingRefreshTimer !== null) return;
    if (typeof requestAnimationFrame === 'function') {
        pendingRefreshRaf = requestAnimationFrame(() => {
            pendingRefreshRaf = null;
            refresh();
        });
    } else {
        pendingRefreshTimer = setTimeout(() => {
            pendingRefreshTimer = null;
            refresh();
        }, 16);
    }
}

function scheduleScrollIntoView(rowEl) {
    pendingScrollTarget = rowEl;
    if (pendingScrollRaf !== null) return;
    if (typeof requestAnimationFrame === 'function') {
        pendingScrollRaf = requestAnimationFrame(() => {
            pendingScrollRaf = null;
            const target = pendingScrollTarget;
            pendingScrollTarget = null;
            if (target && target.isConnected && typeof target.scrollIntoView === 'function') {
                target.scrollIntoView({ block: 'nearest' });
            }
        });
    } else if (rowEl && typeof rowEl.scrollIntoView === 'function') {
        pendingScrollTarget = null;
        rowEl.scrollIntoView({ block: 'nearest' });
    }
}

export function initSpotlight() {
    if (controllerAbort) {
        controllerAbort.abort();
    }
    cancelScheduledRefresh();
    cancelScheduledScroll();

    const nextInput = document.getElementById('spotlight-input');
    const nextResults = document.getElementById('spotlight-results');
    const historyBarEl = document.getElementById('spotlight-history-bar');
    if (!nextInput || !nextResults) return;

    if (nextResults !== resultsEl) {
        rowPool.clear();
        headerPool.clear();
        emptyStateEl = null;
    }

    inputEl = nextInput;
    resultsEl = nextResults;
    currentResults = [];
    activeIndex = 0;
    appliedActiveIndex = -1;

    controllerAbort = new AbortController();
    const { signal } = controllerAbort;

    // Ensure fresh candidate snapshot at the start of a popup session
    invalidateSpotlightCorpus('all');

    inputEl.setAttribute('aria-label', api.getMessage('cmdPaletteAriaLabel') || 'Search');
    inputEl.addEventListener('input', scheduleRefresh, { signal });
    inputEl.addEventListener('keydown', handleInputKeydown, { signal });
    document.addEventListener('keydown', handleEscapeKeydown, { signal });

    // Single delegated click listener on results container instead of per-row closures
    resultsEl.addEventListener('click', (e) => {
        const row = e.target && typeof e.target.closest === 'function'
            ? e.target.closest('.cmd-palette-row')
            : null;
        if (!row) return;
        const idx = parseInt(row.dataset.index, 10);
        if (!Number.isNaN(idx) && idx >= 0 && idx < currentResults.length) {
            setActive(idx);
            executeActive();
        }
    }, { signal });

    initSearchHistoryBar({
        container: historyBarEl,
        inputEl,
        alwaysVisibleWhenEmpty: true,
        onSelectQuery: (query) => {
            inputEl.value = query;
            inputEl.focus();
            refresh();
        },
    });

    inputEl.focus();
    return refresh(); // Initial empty query -> guided defaults
}

function handleEscapeKeydown(e) {
    if (e.key === 'Escape') {
        e.preventDefault();
        window.close();
    }
}

function handleInputKeydown(e) {
    const isMacCtrlNav = e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && isMacPlatform();
    if (e.key === 'ArrowDown' || (isMacCtrlNav && e.key === 'n')) {
        e.preventDefault();
        moveActive(1);
        return;
    }
    if (e.key === 'ArrowUp' || (isMacCtrlNav && e.key === 'p')) {
        e.preventDefault();
        moveActive(-1);
        return;
    }
    if (e.key === 'PageDown') {
        e.preventDefault();
        moveActive(5);
        return;
    }
    if (e.key === 'PageUp') {
        e.preventDefault();
        moveActive(-5);
        return;
    }
    if (e.key === 'Enter') {
        e.preventDefault();
        executeActive();
        return;
    }
    // Quick-jump shortcut: Cmd+1..9 (macOS) or Alt+1..9 -> select & execute item 1..9
    if ((e.metaKey || e.altKey) && !e.ctrlKey && !e.shiftKey && e.key >= '1' && e.key <= '9') {
        const targetIdx = e.key.charCodeAt(0) - 49; // '1' -> 0
        if (targetIdx >= 0 && targetIdx < currentResults.length) {
            e.preventDefault();
            setActive(targetIdx);
            executeActive();
        }
    }
}

export async function refresh() {
    cancelScheduledRefresh();
    if (!inputEl || !resultsEl) return;
    const myId = ++currentRequestId;
    const query = inputEl.value;
    const groups = await searchAll(query);
    if (myId !== currentRequestId) return; // Discard superseded query result
    renderGroups(groups);
}

/**
 * Minimal in-place child reconciliation so unchanged rows remain attached
 * (avoiding layout thrash and favicon `<img>` re-decoding while typing).
 * @param {HTMLElement} container
 * @param {HTMLElement[]} desired
 */
function reconcileResultsDOM(container, desired) {
    if (container.childNodes.length === 0) {
        if (desired.length === 0) return;
        const frag = document.createDocumentFragment();
        for (let i = 0; i < desired.length; i++) {
            frag.appendChild(desired[i]);
        }
        container.appendChild(frag);
        return;
    }

    let cursor = container.firstChild;
    for (let i = 0; i < desired.length; i++) {
        const node = desired[i];
        if (node === cursor) {
            cursor = cursor.nextSibling;
        } else {
            container.insertBefore(node, cursor);
        }
    }
    while (cursor) {
        const next = cursor.nextSibling;
        container.removeChild(cursor);
        cursor = next;
    }
}

function getOrCreateGroupHeader(group) {
    const key = group.type || group.titleKey;
    let header = headerPool.get(key);
    const label = api.getMessage(group.titleKey) || group.titleKey;
    if (!header) {
        header = document.createElement('div');
        header.className = 'cmd-palette-group-header';
        header.textContent = label;
        headerPool.set(key, header);
    } else if (header.textContent !== label) {
        header.textContent = label;
    }
    return header;
}

function populateIconElement(iconEl, iconStr) {
    if (isImageSrc(iconStr)) {
        const img = document.createElement('img');
        img.src = iconStr;
        img.alt = '';
        img.onerror = () => {
            img.replaceWith(renderIconEl('language', { size: 16 }));
        };
        iconEl.replaceChildren(img);
    } else if (hasIcon(iconStr)) {
        iconEl.replaceChildren(renderIconEl(iconStr, { size: 16 }));
    } else {
        iconEl.textContent = iconStr || '•';
    }
}

function getOrUpdateRow(item, index) {
    const key = item.id || `${item.type}-${index}`;
    const iconStr = typeof item.icon === 'string' ? item.icon : '';
    const resolvedTitle = item.titleKey
        ? (api.getMessage(item.titleKey) || item.titleKey)
        : (item.title || '');
    const resolvedSubtitle = item.subtitle || '';
    const baseShortcut = index < 9 ? `${SHORTCUT_PREFIX}${index + 1}` : '';
    const rowId = `spotlight-row-${index}`;
    const indexStr = String(index);

    let rec = rowPool.get(key);
    if (!rec) {
        const row = document.createElement('div');
        row.className = 'cmd-palette-row';
        row.dataset.index = indexStr;
        row.id = rowId;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', 'false');

        const iconEl = document.createElement('span');
        iconEl.className = 'cmd-palette-icon';
        populateIconElement(iconEl, iconStr);

        const metaEl = document.createElement('div');
        metaEl.className = 'cmd-palette-meta';

        const titleEl = document.createElement('div');
        titleEl.className = 'cmd-palette-title';
        titleEl.textContent = resolvedTitle;
        metaEl.appendChild(titleEl);

        let subtitleEl = null;
        if (resolvedSubtitle) {
            subtitleEl = document.createElement('div');
            subtitleEl.className = 'cmd-palette-subtitle';
            subtitleEl.textContent = resolvedSubtitle;
            metaEl.appendChild(subtitleEl);
        }

        const shortcutEl = document.createElement('span');
        shortcutEl.className = 'cmd-palette-shortcut cmd-palette-subtitle';
        shortcutEl.setAttribute('aria-hidden', 'true');
        shortcutEl.textContent = baseShortcut;

        row.appendChild(iconEl);
        row.appendChild(metaEl);
        row.appendChild(shortcutEl);

        rec = {
            row,
            iconEl,
            titleEl,
            subtitleEl,
            metaEl,
            shortcutEl,
            iconSig: iconStr,
            titleText: resolvedTitle,
            subtitleText: resolvedSubtitle,
        };
        rowPool.set(key, rec);
    } else {
        const { row } = rec;
        if (row.classList.contains('active')) {
            row.classList.remove('active');
        }
        if (row.getAttribute('aria-selected') !== 'false') {
            row.setAttribute('aria-selected', 'false');
        }
        if (row.dataset.index !== indexStr) {
            row.dataset.index = indexStr;
        }
        if (row.id !== rowId) {
            row.id = rowId;
        }
        if (rec.iconSig !== iconStr) {
            populateIconElement(rec.iconEl, iconStr);
            rec.iconSig = iconStr;
        }
        if (rec.titleText !== resolvedTitle) {
            rec.titleEl.textContent = resolvedTitle;
            rec.titleText = resolvedTitle;
        }
        if (rec.subtitleText !== resolvedSubtitle) {
            if (resolvedSubtitle) {
                if (!rec.subtitleEl) {
                    rec.subtitleEl = document.createElement('div');
                    rec.subtitleEl.className = 'cmd-palette-subtitle';
                }
                rec.subtitleEl.textContent = resolvedSubtitle;
                if (rec.subtitleEl.parentNode !== rec.metaEl) {
                    rec.metaEl.appendChild(rec.subtitleEl);
                }
            } else if (rec.subtitleEl && rec.subtitleEl.parentNode) {
                rec.subtitleEl.remove();
            }
            rec.subtitleText = resolvedSubtitle;
        } else if (resolvedSubtitle && rec.subtitleEl && rec.subtitleEl.parentNode !== rec.metaEl) {
            rec.metaEl.appendChild(rec.subtitleEl);
        }
        if (rec.shortcutEl.textContent !== baseShortcut) {
            rec.shortcutEl.textContent = baseShortcut;
        }
    }

    return {
        item,
        row: rec.row,
        shortcutEl: rec.shortcutEl,
        baseShortcut,
    };
}

function renderGroups(groups) {
    // Deactivate previously highlighted row before rebuilding list view
    if (appliedActiveIndex >= 0 && appliedActiveIndex < currentResults.length) {
        const prev = currentResults[appliedActiveIndex];
        prev.row.classList.remove('active');
        prev.row.setAttribute('aria-selected', 'false');
        if (prev.shortcutEl) prev.shortcutEl.textContent = prev.baseShortcut;
    }

    currentResults = [];
    activeIndex = 0;
    appliedActiveIndex = -1;

    if (groups.length === 0) {
        inputEl.removeAttribute('aria-activedescendant');
        if (!emptyStateEl) {
            emptyStateEl = document.createElement('div');
            emptyStateEl.className = 'cmd-palette-empty';
        }
        const emptyMsg = api.getMessage('cmdPaletteEmpty') || 'No results';
        if (emptyStateEl.textContent !== emptyMsg) {
            emptyStateEl.textContent = emptyMsg;
        }
        reconcileResultsDOM(resultsEl, [emptyStateEl]);
        return;
    }

    const desiredChildren = [];
    for (let g = 0; g < groups.length; g++) {
        const group = groups[g];
        desiredChildren.push(getOrCreateGroupHeader(group));
        const items = group.items;
        for (let i = 0; i < items.length; i++) {
            const entry = getOrUpdateRow(items[i], currentResults.length);
            currentResults.push(entry);
            desiredChildren.push(entry.row);
        }
    }

    // Prune unbounded pool growth if corpus had thousands of transient unique items
    if (rowPool.size > 512) {
        const activeKeys = new Set(currentResults.map((r) => r.item.id));
        for (const k of rowPool.keys()) {
            if (!activeKeys.has(k)) rowPool.delete(k);
            if (rowPool.size <= 256) break;
        }
    }

    reconcileResultsDOM(resultsEl, desiredChildren);
    setActive(0);
}

/**
 * O(1) active selection update: mutates ONLY the outgoing active row and incoming
 * active row rather than looping across all rendered results, and coalesces
 * `scrollIntoView({ block: 'nearest' })` to at most once per animation frame.
 *
 * @param {number} index
 */
export function setActive(index) {
    const total = currentResults.length;
    if (total === 0) return;

    const nextIndex = Math.max(0, Math.min(total - 1, index));
    if (nextIndex === appliedActiveIndex) {
        activeIndex = nextIndex;
        return;
    }

    if (appliedActiveIndex >= 0 && appliedActiveIndex < total) {
        const prev = currentResults[appliedActiveIndex];
        prev.row.classList.remove('active');
        prev.row.setAttribute('aria-selected', 'false');
        if (prev.shortcutEl) {
            prev.shortcutEl.textContent = prev.baseShortcut;
        }
    }

    activeIndex = nextIndex;
    appliedActiveIndex = nextIndex;

    const active = currentResults[nextIndex];
    if (active) {
        active.row.classList.add('active');
        active.row.setAttribute('aria-selected', 'true');
        if (active.shortcutEl) {
            active.shortcutEl.textContent = '↵';
        }
        if (inputEl) {
            inputEl.setAttribute('aria-activedescendant', active.row.id);
        }
        scheduleScrollIntoView(active.row);
    }
}

export function moveActive(delta) {
    setActive(activeIndex + delta);
}

async function executeActive() {
    const current = currentResults[activeIndex];
    if (!current) return;
    try {
        if (inputEl && inputEl.value.trim().length > 0) {
            await recordSearchQuery(inputEl.value);
        }
        await current.item.handler();
    } catch (err) {
        console.error('Spotlight action failed:', err);
    } finally {
        window.close();
    }
}

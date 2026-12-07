// --- Reading List Renderer Module ---
// UI rendering for Reading List items with keyed O(N) DOM reconciliation

import * as api from '../apiManager.js';
import * as prefs from '../prefs/prefsStore.js';
import * as readingListManager from '../readingListManager.js';
import * as modalManager from '../modalManager.js';
import { CHECK_ICON_SVG, CLOCK_ICON_SVG, PLUS_ICON_SVG } from '../icons.js';
import { getSummary as readSummary } from '../readingList/summaryStore.js';

/**
 * O(N) pointer-based child reconciler using `firstElementChild` / `nextElementSibling`.
 * Avoids O(N^2) live `HTMLCollection` indexing, batches initial renders via `DocumentFragment`,
 * and never detaches unchanged rows (preserving focus, scroll position, and hover state).
 *
 * @param {HTMLElement} containerEl
 * @param {HTMLElement[]} desiredNodes
 */
function reconcileChildren(containerEl, desiredNodes) {
    const len = desiredNodes.length;
    if (len === 0) {
        if (containerEl.firstChild) containerEl.replaceChildren();
        return;
    }

    if (!containerEl.firstElementChild) {
        if (containerEl.firstChild) containerEl.replaceChildren();
        if (len === 1) {
            containerEl.appendChild(desiredNodes[0]);
            return;
        }
        const fragment = document.createDocumentFragment();
        for (let i = 0; i < len; i++) {
            fragment.appendChild(desiredNodes[i]);
        }
        containerEl.appendChild(fragment);
        return;
    }

    let cursor = containerEl.firstElementChild;
    for (let i = 0; i < len; i++) {
        const desired = desiredNodes[i];
        if (cursor === desired) {
            cursor = cursor.nextElementSibling;
        } else {
            containerEl.insertBefore(desired, cursor);
        }
    }

    while (cursor) {
        const next = cursor.nextElementSibling;
        containerEl.removeChild(cursor);
        cursor = next;
    }
}

/**
 * Extracts hostname from an http(s) URL without `new URL()` overhead on standard URLs.
 * @param {string} url
 * @returns {string}
 */
function extractFastHostname(url) {
    if (!url) return '';
    let start = -1;
    if (url.startsWith('https://')) start = 8;
    else if (url.startsWith('http://')) start = 7;

    if (start !== -1) {
        let end = url.length;
        for (let i = start; i < end; i++) {
            const c = url.charCodeAt(i);
            if (c === 47 || c === 63 || c === 35) {
                end = i;
                break;
            }
        }
        const hostPort = url.slice(start, end);
        if (hostPort && !hostPort.includes('@') && !hostPort.includes('[') && !hostPort.includes(' ')) {
            const colon = hostPort.indexOf(':');
            const host = colon === -1 ? hostPort : hostPort.slice(0, colon);
            if (host) return host.toLowerCase();
        }
    }

    try {
        return new URL(url).hostname;
    } catch {
        return '';
    }
}

/**
 * Creates a reusable empty state element for the reading list.
 * Uses DOM API to avoid innerHTML with user-facing text (security).
 * @returns {HTMLElement} The empty state container
 */
function createReadingListEmptyState() {
    const emptyMsg = document.createElement('div');
    emptyMsg.className = 'reading-list-empty';

    const guidanceSpan = document.createElement('span');
    guidanceSpan.textContent = api.getMessage('readingListEmptyGuidance') || 'Right-click a link to add it here';
    emptyMsg.appendChild(guidanceSpan);

    const ctaBtn = document.createElement('button');
    ctaBtn.className = 'empty-state-action-btn';
    ctaBtn.dataset.action = 'add-current-tab-reading-list';
    const ctaLabel = api.getMessage('addCurrentTab') || 'Add Current Tab';
    ctaBtn.setAttribute('aria-label', ctaLabel);
    ctaBtn.title = ctaLabel;
    ctaBtn.innerHTML = PLUS_ICON_SVG;

    const btnTextSpan = document.createElement('span');
    btnTextSpan.textContent = ctaLabel;
    ctaBtn.appendChild(btnTextSpan);

    emptyMsg.appendChild(ctaBtn);

    return emptyMsg;
}

/**
 * Event delegation & keyed DOM cache state
 */
let listenersInitialized = false;
let toggleInitialized = false;
let listenerAbortController = null;
let container = null;
let currentRefreshCallback = null;
let readingListSearchGeneration = 0;
let cachedEmptyState = null;

/** @type {Map<string, Object>} Keyed DOM node pool mapped by entry `url` */
let readingListNodeCache = new Map();

/** Cached sort preference to eliminate per-render storage IPC round-trips */
const VALID_SORT_ORDERS = new Set(['date-newest', 'date-oldest', 'title']);
const SORT_PREF_STORAGE_KEY = prefs.prefStorageKey('readingListSortOrder');

let cachedSortOrder = 'date-newest';
let sortOrderHydrated = false;
let sortOrderHydratingPromise = null;
let sortOrderVersion = 0;
let boundStorageOnChanged = null;
let lastRenderedEntries = null;
let lastRenderedContainer = null;

function normalizeSortOrder(val) {
    return typeof val === 'string' && VALID_SORT_ORDERS.has(val) ? val : 'date-newest';
}

function syncSortSelectValue(sortOrder) {
    const sortSelect = document.getElementById('reading-list-sort');
    if (sortSelect && sortSelect.value !== sortOrder) {
        sortSelect.value = sortOrder;
    }
}

function extractSortOrderFromStorageChanges(changes, areaName) {
    if (!changes || typeof changes !== 'object') return null;
    if (areaName === 'local' && SORT_PREF_STORAGE_KEY in changes) {
        const rec = changes[SORT_PREF_STORAGE_KEY]?.newValue;
        const raw = (rec && typeof rec === 'object' && 'v' in rec) ? rec.v : rec;
        return normalizeSortOrder(raw);
    }
    if ((areaName === 'local' || areaName === 'sync') && 'readingListSortOrder' in changes) {
        const rec = changes.readingListSortOrder?.newValue;
        const raw = (rec && typeof rec === 'object' && 'v' in rec) ? rec.v : rec;
        return normalizeSortOrder(raw);
    }
    return null;
}

function handleSortOrderStorageChanged(changes, areaName) {
    const nextSort = extractSortOrderFromStorageChanges(changes, areaName);
    if (nextSort === null) return;

    sortOrderVersion++;
    sortOrderHydrated = true;
    const changed = nextSort !== cachedSortOrder;
    cachedSortOrder = nextSort;
    syncSortSelectValue(nextSort);

    if (!changed) return;

    if (
        lastRenderedContainer
        && lastRenderedContainer.isConnected
        && Array.isArray(lastRenderedEntries)
        && lastRenderedEntries.length > 0
    ) {
        reconcileReadingListEntries(lastRenderedEntries, lastRenderedContainer, cachedSortOrder);
    }
}

function ensureSortOrderStorageSubscription() {
    const onChanged = typeof chrome !== 'undefined' ? chrome?.storage?.onChanged : null;
    if (!onChanged || typeof onChanged.addListener !== 'function') return;
    if (boundStorageOnChanged === onChanged) return;
    if (boundStorageOnChanged && typeof boundStorageOnChanged.removeListener === 'function') {
        try {
            boundStorageOnChanged.removeListener(handleSortOrderStorageChanged);
        } catch (_err) {
            // Ignore detached mock errors during test teardown
        }
    }
    boundStorageOnChanged = onChanged;
    onChanged.addListener(handleSortOrderStorageChanged);
}

/** @type {HTMLElement|null} Tracks focused element inside reading list */
let lastFocusedReadingListItem = null;

/**
 * Returns a cached empty state element.
 * @returns {HTMLElement}
 */
function getReadingListEmptyState() {
    if (!cachedEmptyState) {
        cachedEmptyState = createReadingListEmptyState();
    }
    return cachedEmptyState;
}

/**
 * Resets keyed DOM cache for Reading List items.
 */
export function resetReadingListCache() {
    readingListNodeCache = new Map();
    cachedEmptyState = null;
    readingListItemTemplate = null;
    cachedSortOrder = 'date-newest';
    sortOrderHydrated = false;
    sortOrderHydratingPromise = null;
    sortOrderVersion++;
    lastRenderedEntries = null;
    lastRenderedContainer = null;
}

/**
 * Returns the number of cached Reading List item DOM nodes.
 * @returns {number}
 */
export function getReadingListNodeCacheSize() {
    return readingListNodeCache.size;
}

/**
 * Resets reading list listeners. Useful for re-initialization or cleanup.
 */
export function resetReadingListListeners() {
    if (listenerAbortController) {
        listenerAbortController.abort();
        listenerAbortController = null;
    }
    if (boundStorageOnChanged && typeof boundStorageOnChanged.removeListener === 'function') {
        try {
            boundStorageOnChanged.removeListener(handleSortOrderStorageChanged);
        } catch (_err) {
            // Ignore detached mock errors during test teardown
        }
    }
    boundStorageOnChanged = null;
    listenersInitialized = false;
    toggleInitialized = false;
    currentRefreshCallback = null;
    container = null;
    lastFocusedReadingListItem = null;
    lastRenderedEntries = null;
    lastRenderedContainer = null;
}

/**
 * Initializes event listeners on the container using delegation.
 */
function initReadingListListeners(containerElement) {
    if (listenersInitialized && container === containerElement) return;
    if (listenerAbortController) {
        listenerAbortController.abort();
    }
    listenersInitialized = true;
    container = containerElement;
    listenerAbortController = new AbortController();
    const { signal } = listenerAbortController;

    const handleRefresh = () => {
        if (currentRefreshCallback) currentRefreshCallback();
    };

    container.addEventListener('focusin', (e) => {
        if (e.target && e.target !== container) {
            lastFocusedReadingListItem = e.target;
        }
    }, { signal });

    container.addEventListener('focusout', (e) => {
        if (e.target && e.target.isConnected) {
            if (!e.relatedTarget || !container.contains(e.relatedTarget)) {
                lastFocusedReadingListItem = null;
            }
        }
    }, { signal });

    // Handle header clear-all-read button (outside container)
    const headerClearBtn = document.getElementById('clear-all-read-btn');
    if (headerClearBtn) {
        headerClearBtn.addEventListener('click', async () => {
            const confirmed = await modalManager.showConfirm({
                title: api.getMessage('confirmClearAllRead') || 'Remove all read items?',
                confirmButtonText: api.getMessage('deleteButton') || 'Delete',
                confirmButtonClass: 'danger'
            });

            if (!confirmed) return;

            await readingListManager.deleteAllRead();
            handleRefresh();
        }, { signal });
    }

    container.addEventListener('click', async (e) => {
        const target = e.target;

        // Handle action buttons
        const btn = target.closest('button[data-action]');
        if (btn) {
            e.preventDefault();
            e.stopPropagation();
            const action = btn.dataset.action;

            if (action === 'add-current-tab-reading-list') {
                try {
                    const tab = await api.getActiveTab();
                    if (tab && tab.url && tab.url.startsWith('http')) {
                        await api.addReadingListEntry({
                            url: tab.url,
                            title: tab.title || tab.url,
                            hasBeenRead: false
                        });
                        handleRefresh();
                    }
                } catch (err) {
                    console.error('Failed to add current tab to reading list:', err);
                }
                return;
            }

            const item = btn.closest('.reading-list-item');
            const url = item?.dataset.url;

            if (!url) return;

            if (action === 'toggle-read') {
                const hasBeenRead = item.dataset.hasBeenRead === 'true';
                const newReadState = !hasBeenRead;
                await readingListManager.toggleReadStatus(url, newReadState);

                // Update DOM element directly in place and invalidate cached signature
                item.dataset.hasBeenRead = newReadState.toString();
                item.classList.toggle('is-read', newReadState);

                const record = readingListNodeCache.get(url);
                const toggleBtn = record?.refs?.toggleReadBtn || item.querySelector('[data-action="toggle-read"]');
                if (toggleBtn) {
                    const label = newReadState
                        ? api.getMessage('markAsUnread')
                        : api.getMessage('markAsRead');
                    toggleBtn.setAttribute('aria-label', label);
                    toggleBtn.title = label;
                }
                if (record) {
                    record.hasBeenRead = newReadState;
                    record.sig = '';
                }
                if (Array.isArray(lastRenderedEntries)) {
                    lastRenderedEntries = lastRenderedEntries.map((entry) =>
                        entry.url === url ? { ...entry, hasBeenRead: newReadState } : entry
                    );
                }
            } else if (action === 'delete') {
                const confirmed = await modalManager.showConfirm({
                    title: api.getMessage('confirmDeleteReadingListItem') || 'Delete this item?',
                    confirmButtonText: api.getMessage('deleteButton') || 'Delete',
                    confirmButtonClass: 'danger'
                });

                if (!confirmed) return;

                await readingListManager.deleteEntry(url);
                readingListNodeCache.delete(url);
                if (Array.isArray(lastRenderedEntries)) {
                    lastRenderedEntries = lastRenderedEntries.filter((entry) => entry.url !== url);
                }

                item.style.transition = 'opacity 0.15s ease-out';
                item.style.opacity = '0';
                setTimeout(() => {
                    item.remove();
                    if (container && !container.querySelector('.reading-list-item')) {
                        reconcileChildren(container, [getReadingListEmptyState()]);
                        updateClearAllReadButton(false);
                    }
                }, 150);
            } else if (action === 'clear-all-read') {
                const confirmed = await modalManager.showConfirm({
                    title: api.getMessage('confirmClearAllRead') || 'Remove all read items?',
                    confirmButtonText: api.getMessage('deleteButton') || 'Delete',
                    confirmButtonClass: 'danger'
                });

                if (!confirmed) return;

                await readingListManager.deleteAllRead();
                handleRefresh();
            }
            return;
        }

        // Handle item click (open in tab)
        const readingListItem = target.closest('.reading-list-item');
        if (readingListItem) {
            e.preventDefault();
            const url = readingListItem.dataset.url;
            const title = readingListItem.dataset.title;
            await readingListManager.openReadingListItem({ url, title });
            handleRefresh();
        }
    }, { signal });

    // Handle sort change
    const sortSelect = document.getElementById('reading-list-sort');
    if (sortSelect) {
        sortSelect.addEventListener('change', async (e) => {
            const sortOrder = normalizeSortOrder(e.target.value);
            sortOrderVersion++;
            cachedSortOrder = sortOrder;
            sortOrderHydrated = true;
            if (
                lastRenderedContainer === container
                && Array.isArray(lastRenderedEntries)
                && lastRenderedEntries.length > 0
            ) {
                reconcileReadingListEntries(lastRenderedEntries, container, cachedSortOrder);
            }
            await prefs.setPrefsFromObject({ readingListSortOrder: sortOrder });
            handleRefresh();
        }, { signal });
    }

    // Keyboard support
    container.addEventListener('keydown', async (e) => {
        const item = e.target.closest('.reading-list-item');
        if (!item) return;

        // Enter/Space: Open item
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            item.click();
            return;
        }

        // Delete key: Trigger delete action
        if (e.key === 'Delete' || e.key === 'Backspace') {
            e.preventDefault();
            const deleteBtn = item.querySelector('[data-action="delete"]');
            if (deleteBtn) {
                deleteBtn.click();
            }
        }
    }, { signal });
}

function sortReadingListEntries(entries, sortOrder) {
    return [...entries].sort((a, b) => {
        if (a.hasBeenRead !== b.hasBeenRead) {
            return a.hasBeenRead ? 1 : -1;
        }
        if (sortOrder === 'title') {
            return (a.title || '').localeCompare(b.title || '');
        }
        if (sortOrder === 'date-oldest') {
            return (a.creationTime || 0) - (b.creationTime || 0);
        }
        return (b.creationTime || 0) - (a.creationTime || 0);
    });
}

let readingListItemTemplate = null;

function getReadingListItemTemplate() {
    if (!readingListItemTemplate) {
        const item = document.createElement('div');
        item.className = 'reading-list-item';
        item.tabIndex = 0;
        item.setAttribute('role', 'button');

        const favicon = document.createElement('img');
        favicon.className = 'reading-list-favicon';
        favicon.alt = '';

        const contentWrapper = document.createElement('div');
        contentWrapper.className = 'reading-list-content';

        const titleRow = document.createElement('div');
        titleRow.className = 'reading-list-title-row';

        const titleEl = document.createElement('span');
        titleEl.className = 'reading-list-title';
        titleRow.appendChild(titleEl);
        contentWrapper.appendChild(titleRow);

        const actionsContainer = document.createElement('div');
        actionsContainer.className = 'reading-list-actions';

        const toggleReadBtn = document.createElement('button');
        toggleReadBtn.className = 'reading-list-toggle-read';
        toggleReadBtn.innerHTML = CHECK_ICON_SVG;
        toggleReadBtn.dataset.action = 'toggle-read';
        toggleReadBtn.tabIndex = -1;

        const deleteLabel = api.getMessage('deleteReadingListItem');
        const deleteBtn = document.createElement('button');
        deleteBtn.className = 'reading-list-delete';
        deleteBtn.textContent = '×';
        deleteBtn.dataset.action = 'delete';
        deleteBtn.tabIndex = -1;
        deleteBtn.setAttribute('aria-label', deleteLabel);
        deleteBtn.title = deleteLabel;

        actionsContainer.appendChild(toggleReadBtn);
        actionsContainer.appendChild(deleteBtn);

        item.appendChild(favicon);
        item.appendChild(contentWrapper);
        item.appendChild(actionsContainer);

        readingListItemTemplate = item;
    }
    return readingListItemTemplate;
}

function createReadingListCacheRecord(url) {
    const item = getReadingListItemTemplate().cloneNode(true);
    item.dataset.url = url;

    const favicon = item.firstChild;
    const domain = extractFastHostname(url);
    favicon.src = domain
        ? `https://www.google.com/s2/favicons?sz=16&domain_url=${domain}`
        : 'icons/fallback-favicon.svg';
    favicon.onerror = () => { favicon.src = 'icons/fallback-favicon.svg'; };

    const contentWrapper = favicon.nextSibling;
    const titleRow = contentWrapper.firstChild;
    const titleEl = titleRow.firstChild;
    const actionsContainer = contentWrapper.nextSibling;
    const toggleReadBtn = actionsContainer.firstChild;
    const deleteBtn = toggleReadBtn.nextSibling;

    return {
        url,
        item,
        sig: '',
        title: null,
        hasBeenRead: null,
        isNew: false,
        daysAgo: -1,
        summaryText: null,
        refs: {
            favicon,
            contentWrapper,
            titleRow,
            titleEl,
            newBadge: null,
            viewedLabel: null,
            toggleReadBtn,
            deleteBtn,
        }
    };
}

function getOrCreateReadingListItem(entry, isNew) {
    const url = entry.url || '';
    let record = readingListNodeCache.get(url);
    if (!record) {
        record = createReadingListCacheRecord(url);
        readingListNodeCache.set(url, record);
    }

    const title = entry.title || '';
    const hasBeenRead = Boolean(entry.hasBeenRead);
    const showViewed = readingListManager.shouldShowViewedLabel(entry);
    const daysAgo = showViewed ? readingListManager.getDaysSinceViewed(entry.lastUpdateTime) : -1;
    const summaryEntry = readSummary(url);
    const summaryText = summaryEntry ? (summaryEntry.summary || '') : '';

    const sig = `${title}\x1e${hasBeenRead ? 1 : 0}\x1e${isNew ? 1 : 0}\x1e${daysAgo}\x1e${summaryText}`;
    if (record.sig === sig && !record.refs.titleEl.dataset.originalText) {
        return record.item;
    }

    const { item, refs } = record;

    if (record.hasBeenRead !== hasBeenRead) {
        item.dataset.hasBeenRead = hasBeenRead ? 'true' : 'false';
        item.classList.toggle('is-read', hasBeenRead);
        const toggleLabel = hasBeenRead
            ? api.getMessage('markAsUnread')
            : api.getMessage('markAsRead');
        refs.toggleReadBtn.setAttribute('aria-label', toggleLabel);
        refs.toggleReadBtn.title = toggleLabel;
    }

    if (record.title !== title || record.summaryText !== summaryText || refs.titleEl.dataset.originalText) {
        item.dataset.title = title;
        item.title = summaryText
            ? `${title}\n${url}\n\n${summaryText}`
            : `${title}\n${url}`;
        item.classList.toggle('has-summary', Boolean(summaryText));
        refs.titleEl.textContent = title;
        if (refs.titleEl.dataset.originalText !== undefined) {
            delete refs.titleEl.dataset.originalText;
        }
    }

    if (record.isNew !== isNew) {
        if (isNew) {
            if (!refs.newBadge) {
                const newBadge = document.createElement('span');
                newBadge.className = 'reading-list-new-badge';
                newBadge.textContent = api.getMessage('newItemBadge') || 'NEW';
                refs.titleRow.insertBefore(newBadge, refs.titleEl);
                refs.newBadge = newBadge;
            }
        } else if (refs.newBadge) {
            refs.newBadge.remove();
            refs.newBadge = null;
        }
    }

    if (record.daysAgo !== daysAgo) {
        if (daysAgo >= 0) {
            if (!refs.viewedLabel) {
                const labelEl = document.createElement('span');
                labelEl.className = 'reading-list-viewed-label';
                refs.contentWrapper.appendChild(labelEl);
                refs.viewedLabel = labelEl;
            }
            refs.viewedLabel.innerHTML = `${CLOCK_ICON_SVG}`;
            refs.viewedLabel.appendChild(
                document.createTextNode(` ${api.getMessage('viewedDaysAgo', daysAgo.toString())}`)
            );
        } else if (refs.viewedLabel) {
            refs.viewedLabel.remove();
            refs.viewedLabel = null;
        }
    }

    record.sig = sig;
    record.title = title;
    record.hasBeenRead = hasBeenRead;
    record.isNew = isNew;
    record.daysAgo = daysAgo;
    record.summaryText = summaryText;

    return item;
}

function reconcileReadingListEntries(entries, containerElement, sortOrder) {
    syncSortSelectValue(sortOrder);

    const sortedEntries = sortReadingListEntries(entries, sortOrder);
    const newItemThreshold = Date.now() - (60 * 60 * 1000);
    const children = new Array(sortedEntries.length);
    const aliveUrls = new Set();

    // Capture keyboard focus inside container prior to reconciliation
    let prevFocusedIndex = -1;
    const focusCandidate = lastFocusedReadingListItem;
    const hadContainerFocus = Boolean(
        document.activeElement &&
        document.activeElement !== document.body &&
        containerElement.contains(document.activeElement)
    );
    if (hadContainerFocus) {
        const focusedRow = document.activeElement.closest('.reading-list-item');
        if (focusedRow) {
            let idx = 0;
            for (let cur = containerElement.firstElementChild; cur; cur = cur.nextElementSibling) {
                if (cur === focusedRow) {
                    prevFocusedIndex = idx;
                    break;
                }
                idx++;
            }
        }
    }

    for (let i = 0; i < sortedEntries.length; i++) {
        const entry = sortedEntries[i];
        const url = entry.url || '';
        aliveUrls.add(url);
        const isNew = Boolean(entry.creationTime && entry.creationTime > newItemThreshold && !entry.hasBeenRead);
        children[i] = getOrCreateReadingListItem(entry, isNew);
    }

    reconcileChildren(containerElement, children);

    // Prune deleted entries from cache
    if (readingListNodeCache.size > aliveUrls.size) {
        for (const cachedUrl of readingListNodeCache.keys()) {
            if (!aliveUrls.has(cachedUrl)) {
                readingListNodeCache.delete(cachedUrl);
            }
        }
    }

    // Restore focus if caller wiped container or if the focused item was deleted
    if (document.activeElement === document.body) {
        if (focusCandidate && focusCandidate.isConnected && containerElement.contains(focusCandidate)) {
            focusCandidate.focus({ preventScroll: true });
        } else if (hadContainerFocus && children.length > 0 && prevFocusedIndex >= 0) {
            const nextFocus = children[Math.min(prevFocusedIndex, children.length - 1)];
            nextFocus.focus({ preventScroll: true });
        }
    }

    document.dispatchEvent(new CustomEvent('sectionContentRerendered', { detail: { section: 'readingList' } }));
}

function ensureSortOrderHydrated() {
    if (sortOrderHydrated || sortOrderHydratingPromise) return;
    const hydrationVersion = sortOrderVersion;
    sortOrderHydratingPromise = prefs.getPrefsLike({ readingListSortOrder: 'date-newest' })
        .then(result => {
            sortOrderHydratingPromise = null;
            if (hydrationVersion !== sortOrderVersion) {
                sortOrderHydrated = true;
                return;
            }
            sortOrderHydrated = true;
            const persistedSort = normalizeSortOrder(result && result.readingListSortOrder);
            if (persistedSort !== cachedSortOrder) {
                cachedSortOrder = persistedSort;
                syncSortSelectValue(cachedSortOrder);
                if (
                    lastRenderedContainer
                    && lastRenderedContainer.isConnected
                    && Array.isArray(lastRenderedEntries)
                    && lastRenderedEntries.length > 0
                ) {
                    reconcileReadingListEntries(lastRenderedEntries, lastRenderedContainer, cachedSortOrder);
                }
            } else {
                syncSortSelectValue(cachedSortOrder);
            }
        })
        .catch(err => {
            sortOrderHydratingPromise = null;
            console.warn('Failed to load reading list sort preference:', err);
        });
}

/**
 * Renders reading list entries into a container using keyed O(N) DOM reconciliation.
 * @param {Array} entries - Reading list entries from chrome.readingList.query()
 * @param {HTMLElement} containerElement - The container to render into
 * @param {Function} refreshCallback - Callback to refresh the list after changes
 */
export function renderReadingList(entries, containerElement, refreshCallback) {
    ensureSortOrderStorageSubscription();
    if (containerElement.id === 'reading-list' && (!listenersInitialized || container !== containerElement)) {
        initReadingListListeners(containerElement);
    }

    // Initialize toggle button (separate from list listeners)
    initToggleButton();

    currentRefreshCallback = refreshCallback;
    lastRenderedContainer = containerElement;
    lastRenderedEntries = Array.isArray(entries) ? entries : [];

    // Increment generation counter for race condition prevention
    ++readingListSearchGeneration;

    if (!entries || entries.length === 0) {
        readingListNodeCache.clear();
        syncSortSelectValue(cachedSortOrder);
        reconcileChildren(containerElement, [getReadingListEmptyState()]);
        updateClearAllReadButton(false);
        document.dispatchEvent(new CustomEvent('sectionContentRerendered', { detail: { section: 'readingList' } }));
        ensureSortOrderHydrated();
        return;
    }

    // Show/hide header clear button based on whether there are read items
    let hasReadItems = false;
    for (let i = 0; i < entries.length; i++) {
        if (entries[i].hasBeenRead) {
            hasReadItems = true;
            break;
        }
    }
    updateClearAllReadButton(hasReadItems);

    // Reconcile immediately using cached sort preference (zero async IPC delay on warm renders!)
    reconcileReadingListEntries(entries, containerElement, cachedSortOrder);

    // One-time async hydration of persisted sort preference on first render,
    // guarded by sortOrderVersion so user/storage updates during flight are never clobbered.
    ensureSortOrderHydrated();
}

/**
 * Updates the visibility of the clear all read button in the section header.
 * @param {boolean} show - Whether to show the button
 */
function updateClearAllReadButton(show) {
    const btn = document.getElementById('clear-all-read-btn');
    if (btn) {
        btn.classList.toggle('hidden', !show);
    }
}

/**
 * Initializes the toggle button for collapsing/expanding the reading list.
 * Has its own flag to ensure single initialization.
 */
function initToggleButton() {
    if (toggleInitialized) return;

    const toggleBtn = document.getElementById('reading-list-toggle');
    if (!toggleBtn) return;

    toggleInitialized = true;

    // Initialize state from storage
    api.getStorage('local', ['readingListCollapsed']).then(result => {
        const isCollapsed = result.readingListCollapsed === true;
        setCollapsedState(isCollapsed);
    }).catch(err => {
        console.warn('Failed to load reading list collapsed state:', err);
    });

    toggleBtn.addEventListener('click', () => {
        const isExpanded = toggleBtn.getAttribute('aria-expanded') === 'true';
        const newCollapsedState = isExpanded;
        setCollapsedState(newCollapsedState);
        api.setStorage('local', { readingListCollapsed: newCollapsedState });
    });
}

/**
 * Sets the collapsed state of the reading list section.
 * @param {boolean} collapsed - Whether to collapse the section
 */
function setCollapsedState(collapsed) {
    const toggleBtn = document.getElementById('reading-list-toggle');
    const content = document.getElementById('reading-list');

    if (toggleBtn) {
        toggleBtn.setAttribute('aria-expanded', (!collapsed).toString());
    }
    if (content) {
        content.classList.toggle('collapsed', collapsed);
    }
}

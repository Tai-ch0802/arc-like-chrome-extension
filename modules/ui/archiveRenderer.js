// --- Archive Section Renderer (BASE-024 P2 / Keyed DOM Reconciliation) ---
// The sidebar「封存」section: snoozed items on top (wake-time badge, click =
// wake now, delete = cancel-to-archive), archived items below (relative time,
// click = restore, hover delete). Uses keyed O(N) DOM reconciliation so unchanged
// items keep their DOM nodes, focus, and hover states across refreshes.
// ALL store WRITES go through SW messages (SA v1.2 single-writer); this module only reads.

import * as api from '../apiManager.js';
import * as prefs from '../prefs/prefsStore.js';
import { getArchived, getSnoozed } from '../lifecycle/archiveStore.js';
import { formatRelativeTime, formatWakeTime } from '../utils/timeUtils.js';
import { debounce } from '../utils/functionUtils.js';
import * as modal from '../modalManager.js';
import { renderIcon, CLOCK_ICON_SVG } from '../icons.js';
import { showToast, hideToast, claimUndo } from './toast.js';
import { resolveSnoozeSlots } from '../lifecycle/lifecycleLogic.js';

let initialized = false;
let toggleInitialized = false;
let boundListElement = null;

/** @type {Map<string, Object>} Keyed DOM node pool mapped by `String(item.id)` */
let archiveNodeCache = new Map();
/** @type {HTMLElement|null} Reusable empty state element */
let cachedArchiveEmptyState = null;

let cachedDeleteIconSvg = null;
function getDeleteIconSvg() {
    if (!cachedDeleteIconSvg) {
        cachedDeleteIconSvg = renderIcon('delete', { size: 14 });
    }
    return cachedDeleteIconSvg;
}

const el = {
    section: () => document.getElementById('archive-section'),
    list: () => document.getElementById('archive-list'),
    toggle: () => document.getElementById('archive-toggle'),
    badge: () => document.getElementById('archive-count-badge'),
    clearBtn: () => document.getElementById('archive-clear-btn'),
};

/**
 * Resets keyed DOM cache for Archive items.
 */
export function resetArchiveCache() {
    archiveNodeCache = new Map();
    cachedArchiveEmptyState = null;
    archiveRowTemplate = null;
    clockMetaTemplate = null;
}

/**
 * Returns the number of cached Archive item DOM nodes.
 * @returns {number}
 */
export function getArchiveNodeCacheSize() {
    return archiveNodeCache.size;
}

/**
 * O(N) pointer-based child reconciler using `firstElementChild` / `nextElementSibling`.
 * Batches empty-container population via a single `DocumentFragment` and never detaches
 * unchanged sibling rows.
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

function getSafeUILanguage() {
    try {
        return api.getResolvedUILanguage() || 'en';
    } catch {
        return 'en';
    }
}

function getArchiveEmptyState() {
    if (!cachedArchiveEmptyState) {
        const empty = document.createElement('div');
        empty.className = 'archive-empty-state';
        empty.textContent = api.getMessage('archiveEmptyState')
            || 'Idle tabs will be tucked away here — restore them anytime.';
        cachedArchiveEmptyState = empty;
    }
    return cachedArchiveEmptyState;
}

function sendLifecycle(action, payload = {}) {
    return api.sendRuntimeMessage({ action, ...payload })
        .catch(err => console.warn('[archive] lifecycle op failed', err));
}

async function restoreArchived(item) {
    // Open first, remove after — the URL always exists somewhere.
    await api.createTab({ url: item.url, active: true });
    await sendLifecycle('lifecycle:removeArchived', { ids: [item.id] });
}

let archiveRowTemplate = null;
let clockMetaTemplate = null;

function getClockMetaTemplate() {
    if (!clockMetaTemplate) {
        const holder = document.createElement('span');
        holder.innerHTML = CLOCK_ICON_SVG;
        holder.appendChild(document.createElement('span'));
        clockMetaTemplate = holder;
    }
    return clockMetaTemplate;
}

function getArchiveRowTemplate() {
    if (!archiveRowTemplate) {
        const row = document.createElement('div');
        row.className = 'archive-item';
        row.tabIndex = 0;
        row.setAttribute('role', 'button');

        const favicon = document.createElement('img');
        favicon.className = 'archive-item-favicon';
        favicon.alt = '';
        row.appendChild(favicon);

        const content = document.createElement('div');
        content.className = 'archive-item-content';

        const titleEl = document.createElement('span');
        titleEl.className = 'archive-item-title';
        content.appendChild(titleEl);

        const metaEl = document.createElement('span');
        metaEl.className = 'archive-item-meta';
        content.appendChild(metaEl);

        row.appendChild(content);

        const actions = document.createElement('div');
        actions.className = 'archive-item-actions';

        const deleteBtn = document.createElement('button');
        deleteBtn.className = 'archive-item-btn';
        deleteBtn.tabIndex = -1;
        deleteBtn.innerHTML = getDeleteIconSvg();
        actions.appendChild(deleteBtn);
        row.appendChild(actions);

        archiveRowTemplate = row;
    }
    return archiveRowTemplate;
}

function createArchiveCacheRecord(idStr) {
    const row = getArchiveRowTemplate().cloneNode(true);
    row.dataset.itemId = idStr;

    const favicon = row.firstChild;
    favicon.addEventListener('error', () => { favicon.style.visibility = 'hidden'; });

    const content = favicon.nextSibling;
    const titleEl = content.firstChild;
    const metaEl = titleEl.nextSibling;
    const actions = content.nextSibling;
    const deleteBtn = actions.firstChild;

    return {
        id: idStr,
        row,
        sig: '',
        kind: null,
        title: null,
        url: null,
        favIconUrl: null,
        metaText: null,
        refs: {
            favicon,
            content,
            titleEl,
            metaEl,
            metaTextEl: null,
            deleteBtn,
        }
    };
}

function getOrCreateArchiveItem(item, snoozed, now, resolvedLang) {
    const idStr = String(item.id);
    let record = archiveNodeCache.get(idStr);
    if (!record) {
        record = createArchiveCacheRecord(idStr);
        archiveNodeCache.set(idStr, record);
    }

    const kind = snoozed ? 'snoozed' : 'archived';
    const title = item.title || '';
    const url = item.url || '';
    const favIconUrl = item.favIconUrl || '';
    const metaText = snoozed
        ? formatWakeTime(item.wakeAt, now, api.getMessage, resolvedLang)
        : formatRelativeTime(item.archivedAt, now, api.getMessage);

    const sig = `${kind}\x1e${title}\x1e${url}\x1e${favIconUrl}\x1e${metaText}`;
    if (record.sig === sig && !record.refs.titleEl.dataset.originalText) {
        return record.row;
    }

    const { row, refs } = record;
    const kindChanged = record.kind !== kind;

    if (kindChanged) {
        row.classList.add('archive-item');
        row.classList.toggle('archive-item--snoozed', snoozed);
        row.dataset.kind = kind;
        refs.deleteBtn.dataset.action = snoozed ? 'cancel-snooze' : 'delete';
        const btnTitle = snoozed
            ? (api.getMessage('archiveCancelSnoozeTitle') || 'Cancel — keep in archive')
            : (api.getMessage('archiveDeleteTitle') || 'Remove from archive');
        refs.deleteBtn.title = btnTitle;
        refs.deleteBtn.setAttribute('aria-label', btnTitle);

        if (snoozed) {
            const clonedMeta = getClockMetaTemplate().cloneNode(true);
            const span = clonedMeta.lastChild;
            span.textContent = metaText;
            refs.metaEl.replaceChildren(...clonedMeta.childNodes);
            refs.metaTextEl = span;
            refs.metaEl.title = api.getMessage('archiveWakeNowTitle') || 'Click to wake now';
        } else {
            refs.metaTextEl = null;
            refs.metaEl.removeAttribute('title');
            refs.metaEl.textContent = metaText;
        }
    } else if (record.metaText !== metaText) {
        if (snoozed && refs.metaTextEl) {
            refs.metaTextEl.textContent = metaText;
        } else {
            refs.metaEl.textContent = metaText;
        }
    }

    if (record.title !== title || record.url !== url || refs.titleEl.dataset.originalText) {
        // BASE-025: searchManager filters/highlights off these datasets.
        row.dataset.title = title;
        row.dataset.url = url;
        row.title = url;
        refs.titleEl.textContent = title || url;
        if (refs.titleEl.dataset.originalText !== undefined) {
            delete refs.titleEl.dataset.originalText;
        }
    }

    if (record.favIconUrl !== favIconUrl || record.url !== url) {
        refs.favicon.style.visibility = '';
        refs.favicon.src = favIconUrl || `https://www.google.com/s2/favicons?domain=${encodeURIComponent(url)}&sz=16`;
    }

    record.sig = sig;
    record.kind = kind;
    record.title = title;
    record.url = url;
    record.favIconUrl = favIconUrl;
    record.metaText = metaText;

    return row;
}

/** Section-level visibility (SA D1): hidden only when there is nothing to
 *  show AND auto-archive is off. */
async function resolveHidden(archivedCount, snoozedCount) {
    if (archivedCount || snoozedCount) return false;
    const res = await prefs.getPrefsLike({ autoArchiveEnabled: false });
    return res.autoArchiveEnabled !== true;
}

export async function refreshArchiveSection() {
    const section = el.section();
    const list = el.list();
    if (!section || !list) return;

    const [archived, snoozed] = await Promise.all([getArchived(), getSnoozed()]);
    const archivedItems = archived.items || [];
    const snoozedItems = snoozed.items || [];
    const total = archivedItems.length + snoozedItems.length;

    section.classList.toggle('hidden', await resolveHidden(archivedItems.length, snoozedItems.length));

    const badge = el.badge();
    if (badge) {
        const badgeText = total > 99 ? '99+' : String(total);
        if (badge.textContent !== badgeText) badge.textContent = badgeText;
        badge.classList.toggle('hidden', total === 0);
    }
    const clearBtn = el.clearBtn();
    if (clearBtn) clearBtn.classList.toggle('hidden', archivedItems.length === 0);

    if (total === 0) {
        archiveNodeCache.clear();
        reconcileChildren(list, [getArchiveEmptyState()]);
        return;
    }

    // Track keyboard focus position inside `#archive-list` before reconciling
    let prevFocusedIndex = -1;
    const hadListFocus = Boolean(
        document.activeElement &&
        document.activeElement !== document.body &&
        list.contains(document.activeElement)
    );
    if (hadListFocus) {
        const focusedRow = document.activeElement.closest('.archive-item');
        if (focusedRow) {
            let idx = 0;
            for (let cur = list.firstElementChild; cur; cur = cur.nextElementSibling) {
                if (cur === focusedRow) {
                    prevFocusedIndex = idx;
                    break;
                }
                idx++;
            }
        }
    }

    const now = Date.now();
    const resolvedLang = snoozedItems.length > 0 ? getSafeUILanguage() : 'en';
    const children = new Array(total);
    const aliveIds = new Set();
    let outIdx = 0;

    for (let i = 0; i < snoozedItems.length; i++) {
        const item = snoozedItems[i];
        aliveIds.add(String(item.id));
        children[outIdx++] = getOrCreateArchiveItem(item, true, now, resolvedLang);
    }
    for (let i = 0; i < archivedItems.length; i++) {
        const item = archivedItems[i];
        aliveIds.add(String(item.id));
        children[outIdx++] = getOrCreateArchiveItem(item, false, now, resolvedLang);
    }

    reconcileChildren(list, children);

    // Prune deleted/restored item nodes from cache
    if (archiveNodeCache.size > aliveIds.size) {
        for (const cachedId of archiveNodeCache.keys()) {
            if (!aliveIds.has(cachedId)) {
                archiveNodeCache.delete(cachedId);
            }
        }
    }

    // Smooth keyboard focus continuity if the focused archive row was just removed/restored
    if (hadListFocus && document.activeElement === document.body && children.length > 0 && prevFocusedIndex >= 0) {
        const nextRow = children[Math.min(prevFocusedIndex, children.length - 1)];
        nextRow.focus({ preventScroll: true });
    }

    // BASE-025: fresh rows must respect an active search query.
    document.dispatchEvent(new CustomEvent('sectionContentRerendered', { detail: { section: 'archive' } }));
}

function initToggle() {
    if (toggleInitialized) return;
    const toggleBtn = el.toggle();
    if (!toggleBtn) return;
    toggleInitialized = true;

    const setCollapsed = (collapsed) => {
        toggleBtn.setAttribute('aria-expanded', (!collapsed).toString());
        const list = el.list();
        if (list) list.classList.toggle('collapsed', collapsed);
    };
    api.getStorage('local', ['archiveCollapsed'])
        .then(r => setCollapsed(r.archiveCollapsed === true))
        .catch(() => {});
    toggleBtn.addEventListener('click', (e) => {
        if (e.target.closest('#archive-count-badge')) return;
        const collapsed = toggleBtn.getAttribute('aria-expanded') === 'true';
        setCollapsed(collapsed);
        api.setStorage('local', { archiveCollapsed: collapsed });
    });
}

async function handleListClick(e) {
    const btn = e.target.closest('button[data-action]');
    const row = e.target.closest('.archive-item');
    if (!row) return;
    const id = row.dataset.itemId;
    const snoozedRow = row.dataset.kind === 'snoozed';

    if (btn && btn.dataset.action === 'delete') {
        await sendLifecycle('lifecycle:removeArchived', { ids: [id] });
        return;
    }
    if (btn && btn.dataset.action === 'cancel-snooze') {
        await sendLifecycle('lifecycle:cancelSnooze', { id });
        return;
    }
    if (snoozedRow) {
        await sendLifecycle('lifecycle:wakeNow', { id }); // FR-3.04 early wake
        return;
    }
    const state = await getArchived();
    const item = state.items.find(i => i.id === id);
    if (item) await restoreArchived(item); // FR-2.02
}

/**
 * "Snooze this tab…" flow from the tab context menu (BASE-024 P3,
 * FR-4.01/4.02): slot dialog → persist via the SW single-writer (ack gates
 * the close — fail-CLOSED, unlike routing claims: an unpersisted close is
 * exactly the data loss this feature exists to prevent).
 * @param {{id:number, url:string, title?:string, favIconUrl?:string}} tab
 */
export async function promptSnoozeTab(tab) {
    const slot = await modal.showSnoozeDialog(resolveSnoozeSlots(Date.now()));
    if (!slot) return;
    const item = {
        id: crypto.randomUUID(),
        url: tab.url,
        title: tab.title || tab.url,
        favIconUrl: tab.favIconUrl || '',
        snoozedAt: Date.now(),
        wakeAt: slot.at,
    };
    const ack = await api.sendRuntimeMessage({ action: 'lifecycle:snooze', item }).catch(() => null);
    if (!ack || ack.ok !== true) {
        showToast(api.getMessage('snoozeFailedToast') || 'Could not snooze this tab — it stays open.');
        return;
    }
    await api.removeTab(tab.id);
}

/** Toast for a completed auto-archive round (FR-3.05): whole-round undo. */
function initArchivedToast() {
    api.addRuntimeMessageListener((message) => {
        if (!message || message.type !== 'lifecycle:archived') return;
        const items = message.items || [];
        if (!items.length) return;
        showToast(api.getMessage('archivedToast', [String(items.length)])
            || `Archived ${items.length} idle tab(s).`, true);
        claimUndo(async () => {
            for (const item of items) {
                try { await api.createTab({ url: item.url, active: false }); } catch { /* keep going */ }
            }
            await sendLifecycle('lifecycle:removeArchived', { ids: items.map(i => i.id) });
            hideToast();
        });
    });
}

export function initArchiveSection() {
    const list = el.list();
    if (!list) return;
    if (initialized && boundListElement === list) return;
    const firstInit = !initialized;
    initialized = true;
    boundListElement = list;

    initToggle();
    if (firstInit) {
        initArchivedToast();
    }

    list.addEventListener('click', (e) => {
        handleListClick(e).catch(err => console.warn('[archive] action failed', err));
    });
    list.addEventListener('keydown', (e) => {
        const row = e.target.closest('.archive-item');
        if (!row) return;
        if (e.key === 'Enter' || (e.key === ' ' && e.target === row)) {
            e.preventDefault();
            handleListClick(e).catch(err => console.warn('[archive] action failed', err));
        }
    });

    const clearBtn = el.clearBtn();
    if (clearBtn && firstInit) {
        clearBtn.addEventListener('click', async () => {
            const ok = await modal.showConfirm({
                title: api.getMessage('archiveClearAll') || 'Clear archive',
                message: api.getMessage('archiveClearConfirm')
                    || 'Clear all archived tabs? This cannot be undone.',
            });
            if (ok) await sendLifecycle('lifecycle:clearArchived');
        });
    }

    if (firstInit) {
        const refresh = debounce(() => {
            refreshArchiveSection().catch(err => console.warn('[archive] refresh failed', err));
        }, 150);
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area === 'local' && (changes.archivedTabs || changes.snoozedTabs)) refresh();
            if (area === 'local' && changes.pref_autoArchiveEnabled) refresh();
        });
    }

    refreshArchiveSection().catch(err => console.warn('[archive] initial render failed', err));
}

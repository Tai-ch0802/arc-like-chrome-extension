/**
 * Pure decision logic for Pinned Search Windows & Window Merging (BASE-031).
 * Zero DOM / chrome.* / Date.now dependencies — directly unit-testable in Node.
 */

export const MAX_PINNED_QUERY_LEN = 100;
export const MAX_GROUP_TITLE_LEN = 60;

/**
 * Computes which tabs in the current window belong to the extractable search
 * working set and whether extracting them into a new window is meaningful.
 *
 * Invariants:
 * - FR-1.02: Native Chrome pinned tabs (`tab.pinned === true`) are NEVER extracted.
 * - FR-1.03: If a selected tab belongs to a Chrome Split View (`splitViewId > 0`),
 *   its non-pinned split peer(s) in the same window are included automatically.
 * - FR-1.01: Extraction is enabled iff `tabIdsToExtract.length >= 1` AND at least
 *   1 tab remains in the origin window (`remainingCount >= 1`).
 *
 * @param {Array<{id:number, index?:number, pinned?:boolean, splitViewId?:number}>} tabs
 * @param {Set<number>|Iterable<number>} visibleTabIds
 * @returns {{ tabIdsToExtract: number[], canExtract: boolean, remainingCount: number }}
 */
export function selectPinWorkingSetTabs(tabs, visibleTabIds) {
    if (!Array.isArray(tabs) || tabs.length === 0 || !visibleTabIds) {
        return { tabIdsToExtract: [], canExtract: false, remainingCount: Array.isArray(tabs) ? tabs.length : 0 };
    }

    const visibleSet = visibleTabIds instanceof Set ? visibleTabIds : new Set(visibleTabIds);
    const ordered = [...tabs].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));

    // Step 1: Collect splitViewIds touched by any non-pinned visible tab
    const activeSplitIds = new Set();
    for (const tab of ordered) {
        if (!tab || typeof tab.id !== 'number' || tab.pinned) continue;
        if (visibleSet.has(tab.id) && typeof tab.splitViewId === 'number' && tab.splitViewId > 0) {
            activeSplitIds.add(tab.splitViewId);
        }
    }

    // Step 2: Select non-pinned visible tabs + non-pinned split peers in index order
    const tabIdsToExtract = [];
    for (const tab of ordered) {
        if (!tab || typeof tab.id !== 'number' || tab.pinned) continue;
        const inSplit = typeof tab.splitViewId === 'number' && tab.splitViewId > 0 && activeSplitIds.has(tab.splitViewId);
        if (visibleSet.has(tab.id) || inSplit) {
            tabIdsToExtract.push(tab.id);
        }
    }

    const remainingCount = ordered.length - tabIdsToExtract.length;
    const canExtract = tabIdsToExtract.length >= 1 && remainingCount >= 1;
    return { tabIdsToExtract, canExtract, remainingCount };
}

/**
 * Determines where a window should merge when the user clicks the primary
 * "Merge back" button on a Pinned Search Window (FR-2.02).
 *
 * Never crosses the incognito boundary (Chrome rejects `tabs.move` between
 * normal and incognito windows).
 *
 * @param {{query?:string, originWindowId?:number}|null|undefined} pinnedEntry
 * @param {number} currentWindowId
 * @param {Array<{id:number, type?:string, incognito?:boolean, tabs?:Array}>} openWindows
 * @param {boolean} [sourceIncognito=false]
 * @returns {{ mode: 'direct', targetWindowId: number } | { mode: 'pick', candidates: Array } | { mode: 'none' }}
 */
export function resolveMergeTarget(pinnedEntry, currentWindowId, openWindows, sourceIncognito = false) {
    if (!Array.isArray(openWindows)) return { mode: 'none' };

    const candidates = openWindows.filter(w =>
        w
        && typeof w.id === 'number'
        && w.id !== currentWindowId
        && (!w.type || w.type === 'normal')
        && Boolean(w.incognito) === Boolean(sourceIncognito)
    );

    if (candidates.length === 0) {
        return { mode: 'none' };
    }

    if (pinnedEntry && typeof pinnedEntry.originWindowId === 'number') {
        const originAlive = candidates.find(w => w.id === pinnedEntry.originWindowId);
        if (originAlive) {
            return { mode: 'direct', targetWindowId: originAlive.id };
        }
    }

    if (candidates.length === 1) {
        return { mode: 'direct', targetWindowId: candidates[0].id };
    }

    return { mode: 'pick', candidates };
}

/**
 * Normalizes a pinned search query into a clean Chrome Tab Group title.
 * @param {string} rawQuery
 * @returns {string}
 */
export function sanitizePinnedGroupTitle(rawQuery) {
    if (typeof rawQuery !== 'string') return '';
    return rawQuery.trim().slice(0, MAX_GROUP_TITLE_LEN);
}

/**
 * Builds a human-readable label for a window in picker dialogs / context menus.
 * Precedence: custom window name > pinned query > bound workspace name > fallback "Window N".
 *
 * @param {{id:number, tabs?:Array}} win
 * @param {number} index - 0-based index among displayed windows
 * @param {{customName?:string, pinnedQuery?:string, workspaceName?:string, fallbackPrefix?:string}} [meta]
 * @returns {string}
 */
export function formatWindowPickerLabel(win, index, meta = {}) {
    const tabCount = Array.isArray(win?.tabs) ? win.tabs.length : 0;
    const prefix = meta.fallbackPrefix || 'Window';
    const baseName = (meta.customName && meta.customName.trim())
        || (meta.pinnedQuery && `📌 ${meta.pinnedQuery.trim()}`)
        || (meta.workspaceName && meta.workspaceName.trim())
        || `${prefix} ${index + 1}`;
    return `${baseName} (${tabCount})`;
}

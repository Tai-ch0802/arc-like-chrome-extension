/**
 * Pure search-history & search-session exemption helpers (BASE-030).
 * Zero DOM / chrome.* dependencies so unit tests run directly in Node.
 */

export const MAX_SEARCH_HISTORY = 8;
export const MAX_SEARCH_QUERY_LENGTH = 100;

// CJK Unified Ideographs, Hiragana, Katakana, Hangul
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/;

/**
 * Checks whether a raw search string represents a meaningful query worth saving.
 * Rejects empty strings and single non-CJK characters (e.g. half-typed "g"),
 * while allowing single CJK characters (e.g. "股", "書") and 2+ char queries.
 *
 * @param {string} rawQuery
 * @returns {boolean}
 */
export function isRecordableQuery(rawQuery) {
    if (typeof rawQuery !== 'string') return false;
    const trimmed = rawQuery.trim();
    if (!trimmed) return false;
    if (trimmed.length >= 2) return true;
    return CJK_CHAR_RE.test(trimmed);
}

/**
 * Pure LRU insert for search history:
 * - Ignores non-recordable queries (returns shallow copy of existing list)
 * - Deduplicates case-insensitively while preserving latest casing
 * - Prepends newest entry at index 0 and caps at `maxItems`
 *
 * @param {string[]} history
 * @param {string} rawQuery
 * @param {number} [maxItems=MAX_SEARCH_HISTORY]
 * @returns {string[]}
 */
export function commitQueryToHistory(history, rawQuery, maxItems = MAX_SEARCH_HISTORY) {
    const safeList = Array.isArray(history) ? history.filter(x => typeof x === 'string') : [];
    if (!isRecordableQuery(rawQuery)) return [...safeList];

    const clean = rawQuery.trim().slice(0, MAX_SEARCH_QUERY_LENGTH);
    const needle = clean.toLowerCase();
    const filtered = safeList.filter(item => item.toLowerCase() !== needle);
    return [clean, ...filtered].slice(0, Math.max(1, maxItems));
}

/**
 * Pure removal of a query from history (case-insensitive match).
 *
 * @param {string[]} history
 * @param {string} targetQuery
 * @returns {string[]}
 */
export function removeQueryFromHistory(history, targetQuery) {
    const safeList = Array.isArray(history) ? history.filter(x => typeof x === 'string') : [];
    if (typeof targetQuery !== 'string' || !targetQuery.trim()) return [...safeList];
    const needle = targetQuery.trim().toLowerCase();
    return safeList.filter(item => item.toLowerCase() !== needle);
}

/**
 * Tracks tab IDs created while a specific search query is active so newly opened
 * tabs remain visible in the filtered list until the user clears or edits the query.
 */
export function createSearchExemptionTracker() {
    let activeQuery = '';
    const exemptIds = new Set();

    return {
        /**
         * Syncs with the current search input text. Any change (including clearing
         * to empty) invalidates previously exempted tabs.
         * @param {string} rawQuery
         */
        syncQuery(rawQuery) {
            const trimmed = typeof rawQuery === 'string' ? rawQuery.trim() : '';
            if (trimmed !== activeQuery) {
                exemptIds.clear();
                activeQuery = trimmed;
            }
        },

        /**
         * Records a newly created tab if a non-empty search query is currently active.
         * @param {number} tabId
         * @param {string} rawQuery
         * @returns {boolean} true if the tab was exempted
         */
        onTabCreated(tabId, rawQuery) {
            if (typeof tabId !== 'number' || Number.isNaN(tabId)) return false;
            const trimmed = typeof rawQuery === 'string' ? rawQuery.trim() : '';
            if (!trimmed) {
                if (activeQuery !== '') {
                    exemptIds.clear();
                    activeQuery = '';
                }
                return false;
            }
            if (trimmed !== activeQuery) {
                exemptIds.clear();
                activeQuery = trimmed;
            }
            exemptIds.add(tabId);
            return true;
        },

        /**
         * Cleans up a closed tab ID.
         * @param {number} tabId
         */
        onTabRemoved(tabId) {
            exemptIds.delete(tabId);
        },

        /**
         * Returns true if `tabId` is currently exempt under an active search query.
         * @param {number} tabId
         * @returns {boolean}
         */
        isExempt(tabId) {
            return activeQuery.length > 0 && exemptIds.has(tabId);
        },

        /**
         * Snapshot of currently exempted tab IDs (used by BASE-031 pin-search-window).
         * @returns {Set<number>}
         */
        getExemptTabIds() {
            return new Set(exemptIds);
        },

        reset() {
            activeQuery = '';
            exemptIds.clear();
        },
    };
}

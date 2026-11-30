/**
 * Shared Search History Store (BASE-030)
 *
 * Persists recent search keywords in `chrome.storage.local.searchHistory` and
 * keeps Sidepanel + Spotlight popup contexts synchronized via `storage.onChanged`.
 * Respects incognito privacy: incognito contexts read existing history (or empty)
 * in read-only mode and never persist new queries.
 */
import * as api from './apiManager.js';
import {
    MAX_SEARCH_HISTORY,
    commitQueryToHistory,
    removeQueryFromHistory,
} from './utils/searchHistory.js';

export const SEARCH_HISTORY_KEY = 'searchHistory';

/** @type {string[]} */
let cachedHistory = [];
let readOnlyIncognito = false;
let storageListenerBound = false;
/** @type {Set<() => void>} */
const subscribers = new Set();

function notifySubscribers() {
    for (const fn of subscribers) {
        try {
            fn();
        } catch (err) {
            console.warn('[searchHistory] subscriber error:', err);
        }
    }
}

async function detectIncognito(explicitFlag) {
    if (typeof explicitFlag === 'boolean') return explicitFlag;
    try {
        if (chrome?.extension?.inIncognitoContext) return true;
        const win = await api.getCurrentWindow();
        if (win && win.incognito === true) return true;
    } catch {
        // Ignore in headless/unit environments without windows API
    }
    return false;
}

/**
 * Loads search history into memory and binds cross-context change listener.
 * @param {{isIncognito?: boolean}} [opts]
 * @returns {Promise<string[]>}
 */
export async function initSearchHistory(opts = {}) {
    readOnlyIncognito = await detectIncognito(opts.isIncognito);
    try {
        const res = await api.getStorage('local', [SEARCH_HISTORY_KEY]);
        const raw = res && Array.isArray(res[SEARCH_HISTORY_KEY]) ? res[SEARCH_HISTORY_KEY] : [];
        cachedHistory = raw
            .filter(x => typeof x === 'string' && x.trim().length > 0)
            .slice(0, MAX_SEARCH_HISTORY);
    } catch (err) {
        console.warn('[searchHistory] failed to load:', err);
        cachedHistory = [];
    }

    if (!storageListenerBound && chrome?.storage?.onChanged) {
        storageListenerBound = true;
        chrome.storage.onChanged.addListener((changes, areaName) => {
            if (areaName !== 'local' || !changes[SEARCH_HISTORY_KEY]) return;
            const next = changes[SEARCH_HISTORY_KEY].newValue;
            cachedHistory = Array.isArray(next)
                ? next.filter(x => typeof x === 'string' && x.trim().length > 0).slice(0, MAX_SEARCH_HISTORY)
                : [];
            notifySubscribers();
        });
    }

    notifySubscribers();
    return getSearchHistory();
}

/** @returns {string[]} */
export function getSearchHistory() {
    return [...cachedHistory];
}

/**
 * Commits a confirmed search query into history (no-op in incognito or for
 * non-recordable queries).
 * @param {string} rawQuery
 * @returns {Promise<string[]>}
 */
export async function recordSearchQuery(rawQuery) {
    if (readOnlyIncognito) return getSearchHistory();
    const next = commitQueryToHistory(cachedHistory, rawQuery, MAX_SEARCH_HISTORY);
    if (next.length === cachedHistory.length && next.every((v, i) => v === cachedHistory[i])) {
        return getSearchHistory();
    }
    cachedHistory = next;
    notifySubscribers();
    try {
        await api.setStorage('local', { [SEARCH_HISTORY_KEY]: next });
    } catch (err) {
        console.warn('[searchHistory] failed to save:', err);
    }
    return getSearchHistory();
}

/**
 * Removes a single query from history.
 * @param {string} query
 * @returns {Promise<string[]>}
 */
export async function deleteSearchQuery(query) {
    const next = removeQueryFromHistory(cachedHistory, query);
    if (next.length === cachedHistory.length) return getSearchHistory();
    cachedHistory = next;
    notifySubscribers();
    try {
        await api.setStorage('local', { [SEARCH_HISTORY_KEY]: next });
    } catch (err) {
        console.warn('[searchHistory] failed to delete entry:', err);
    }
    return getSearchHistory();
}

/**
 * Clears all stored search history.
 * @returns {Promise<void>}
 */
export async function clearSearchHistory() {
    if (cachedHistory.length === 0) return;
    cachedHistory = [];
    notifySubscribers();
    try {
        await api.setStorage('local', { [SEARCH_HISTORY_KEY]: [] });
    } catch (err) {
        console.warn('[searchHistory] failed to clear:', err);
    }
}

/**
 * Subscribe to history changes (local mutations + cross-context storage sync).
 * @param {() => void} listener
 * @returns {() => void} unsubscribe function
 */
export function subscribeSearchHistory(listener) {
    subscribers.add(listener);
    return () => subscribers.delete(listener);
}

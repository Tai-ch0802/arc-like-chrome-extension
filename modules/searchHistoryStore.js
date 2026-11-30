/**
 * Shared Search History Store (BASE-030)
 *
 * Persists recent search keywords in `chrome.storage.local.searchHistory` and
 * keeps Sidepanel + Spotlight popup contexts synchronized via `storage.onChanged`.
 * Respects incognito privacy: incognito contexts read existing history in
 * read-only mode (never persisting new queries), while still allowing explicit
 * user deletion/clearing of existing history items.
 */
import * as api from './apiManager.js';
import {
    MAX_SEARCH_HISTORY,
    commitQueryToHistory,
    removeQueryFromHistory,
} from './utils/searchHistory.js';

export const SEARCH_HISTORY_KEY = 'searchHistory';

/**
 * Factory for DI unit tests (defaults to `chrome.storage.local` via apiManager).
 */
export function createSearchHistoryStore(deps = {}) {
    const readStorage = deps.getStorage || ((keys) => api.getStorage('local', keys));
    const writeStorage = deps.setStorage || ((items) => api.setStorage('local', items));
    const getCurrentWin = deps.getCurrentWindow || api.getCurrentWindow;
    const onChangedTarget = deps.onChanged !== undefined ? deps.onChanged : globalThis.chrome?.storage?.onChanged;

    /** @type {string[]} */
    let cachedHistory = [];
    let readOnlyIncognito = false;
    /** @type {Promise<boolean>|null} Fail-closed in-flight incognito check (e.g. Spotlight re-focus) */
    let pendingIncognitoCheck = null;
    let checkGeneration = 0;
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

    /**
     * Updates incognito read-only state synchronously or via an async Promise
     * (e.g. when Spotlight switches `spotlightOriginWindowId` without reloading).
     * While a Promise is pending, `recordSearchQuery` awaits it before writing
     * (fail-closed on error).
     * @param {boolean|Promise<boolean>} flagOrPromise
     */
    function setSearchHistoryIncognito(flagOrPromise) {
        const gen = ++checkGeneration;
        if (flagOrPromise && typeof flagOrPromise.then === 'function') {
            readOnlyIncognito = true; // fail-closed while resolving
            const wrapped = Promise.resolve(flagOrPromise)
                .then((val) => {
                    const resolved = Boolean(val);
                    if (gen === checkGeneration) {
                        readOnlyIncognito = resolved;
                        pendingIncognitoCheck = null;
                    }
                    return resolved;
                })
                .catch(() => {
                    if (gen === checkGeneration) {
                        readOnlyIncognito = true;
                        pendingIncognitoCheck = null;
                    }
                    return true;
                });
            pendingIncognitoCheck = wrapped;
            return wrapped;
        }
        pendingIncognitoCheck = null;
        readOnlyIncognito = Boolean(flagOrPromise);
        return Promise.resolve(readOnlyIncognito);
    }

    async function detectIncognito(explicitFlag) {
        if (typeof explicitFlag === 'boolean' || (explicitFlag && typeof explicitFlag.then === 'function')) {
            return setSearchHistoryIncognito(explicitFlag);
        }
        try {
            if (globalThis.chrome?.extension?.inIncognitoContext) {
                return setSearchHistoryIncognito(true);
            }
            const win = await getCurrentWin();
            if (win && win.incognito === true) {
                return setSearchHistoryIncognito(true);
            }
        } catch {
            // Ignore in headless/unit environments without windows API
        }
        return setSearchHistoryIncognito(false);
    }

    async function initSearchHistory(opts = {}) {
        await detectIncognito(opts.isIncognito);
        try {
            const res = await readStorage([SEARCH_HISTORY_KEY]);
            const raw = res && Array.isArray(res[SEARCH_HISTORY_KEY]) ? res[SEARCH_HISTORY_KEY] : [];
            cachedHistory = raw
                .filter(x => typeof x === 'string' && x.trim().length > 0)
                .slice(0, MAX_SEARCH_HISTORY);
        } catch (err) {
            console.warn('[searchHistory] failed to load:', err);
            cachedHistory = [];
        }

        if (!storageListenerBound && onChangedTarget && typeof onChangedTarget.addListener === 'function') {
            storageListenerBound = true;
            onChangedTarget.addListener((changes, areaName) => {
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

    function getSearchHistory() {
        return [...cachedHistory];
    }

    function isSearchHistoryReadOnly() {
        return readOnlyIncognito;
    }

    async function recordSearchQuery(rawQuery) {
        if (pendingIncognitoCheck) {
            await pendingIncognitoCheck;
        }
        if (readOnlyIncognito) return getSearchHistory();
        const next = commitQueryToHistory(cachedHistory, rawQuery, MAX_SEARCH_HISTORY);
        if (next.length === cachedHistory.length && next.every((v, i) => v === cachedHistory[i])) {
            return getSearchHistory();
        }
        cachedHistory = next;
        notifySubscribers();
        try {
            await writeStorage({ [SEARCH_HISTORY_KEY]: next });
        } catch (err) {
            console.warn('[searchHistory] failed to save:', err);
        }
        return getSearchHistory();
    }

    async function deleteSearchQuery(query) {
        const next = removeQueryFromHistory(cachedHistory, query);
        if (next.length === cachedHistory.length) return getSearchHistory();
        cachedHistory = next;
        notifySubscribers();
        try {
            await writeStorage({ [SEARCH_HISTORY_KEY]: next });
        } catch (err) {
            console.warn('[searchHistory] failed to delete entry:', err);
        }
        return getSearchHistory();
    }

    async function clearSearchHistory() {
        if (cachedHistory.length === 0) return;
        cachedHistory = [];
        notifySubscribers();
        try {
            await writeStorage({ [SEARCH_HISTORY_KEY]: [] });
        } catch (err) {
            console.warn('[searchHistory] failed to clear:', err);
        }
    }

    function subscribeSearchHistory(listener) {
        subscribers.add(listener);
        return () => subscribers.delete(listener);
    }

    return {
        initSearchHistory,
        setSearchHistoryIncognito,
        isSearchHistoryReadOnly,
        getSearchHistory,
        recordSearchQuery,
        deleteSearchQuery,
        clearSearchHistory,
        subscribeSearchHistory,
    };
}

const defaultHistoryStore = createSearchHistoryStore();

export const initSearchHistory = defaultHistoryStore.initSearchHistory;
export const setSearchHistoryIncognito = defaultHistoryStore.setSearchHistoryIncognito;
export const isSearchHistoryReadOnly = defaultHistoryStore.isSearchHistoryReadOnly;
export const getSearchHistory = defaultHistoryStore.getSearchHistory;
export const recordSearchQuery = defaultHistoryStore.recordSearchQuery;
export const deleteSearchQuery = defaultHistoryStore.deleteSearchQuery;
export const clearSearchHistory = defaultHistoryStore.clearSearchHistory;
export const subscribeSearchHistory = defaultHistoryStore.subscribeSearchHistory;

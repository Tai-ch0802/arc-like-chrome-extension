/**
 * Pinned Search Windows Storage Layer (BASE-031)
 *
 * Persists ephemeral `windowId -> { query, originWindowId, createdAt }` metadata
 * in `chrome.storage.session.pinnedSearchWindows`.
 *
 * Why `chrome.storage.session` (PR #266 review #1):
 * - Chrome `windowId` values only exist within a single browser session and are
 *   recycled from small integers on browser restart.
 * - On full browser quit, `windows.onRemoved` is not guaranteed to run before
 *   the SW terminates, so `storage.local` could retain dead windowIds that
 *   collide with newly opened/restored windows on the next launch (blocking
 *   workspace auto-rebind or showing false pinned banners).
 * - `chrome.storage.session` survives MV3 SW idle/restart cycles within the
 *   browser session and clears automatically on browser restart.
 *
 * Concurrency invariant: multiple contexts (origin sidepanel, pinned sidepanel,
 * background SW) may mutate this map. Every write goes through
 * `mutatePinnedWindows` (read -> mutate -> write) serialized on a promise chain.
 */
import { getStorage, setStorage, getAllWindows } from '../apiManager.js';
import { MAX_PINNED_QUERY_LEN } from './pinnedWindowLogic.js';

export const PINNED_WINDOWS_KEY = 'pinnedSearchWindows';
export const PINNED_WINDOWS_AREA = 'session';

function sanitizeMap(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const [wid, entry] of Object.entries(raw)) {
        if (!entry || typeof entry !== 'object') continue;
        const query = typeof entry.query === 'string' ? entry.query.trim().slice(0, MAX_PINNED_QUERY_LEN) : '';
        if (!query) continue;
        out[String(wid)] = {
            query,
            originWindowId: typeof entry.originWindowId === 'number' ? entry.originWindowId : -1,
            createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : 0,
        };
    }
    return out;
}

/**
 * Factory for DI unit tests (defaults to `chrome.storage.session` via apiManager).
 */
export function createPinnedWindowStore(deps = {}) {
    const readArea = deps.getStorage || ((keys) => getStorage(PINNED_WINDOWS_AREA, keys));
    const writeArea = deps.setStorage || ((items) => setStorage(PINNED_WINDOWS_AREA, items));
    const listWindows = deps.getAllWindows || getAllWindows;
    const onChangedTarget = deps.onChanged !== undefined ? deps.onChanged : globalThis.chrome?.storage?.onChanged;

    /** @type {Record<string, {query:string, originWindowId:number, createdAt:number}>} */
    let mirror = {};
    let listenerBound = false;
    /** @type {Set<() => void>} */
    const subscribers = new Set();
    let writeChain = Promise.resolve();

    function notifySubscribers() {
        for (const fn of subscribers) {
            try {
                fn();
            } catch (err) {
                console.warn('[pinnedWindows] subscriber error:', err);
            }
        }
    }

    async function readPinnedWindowsFromStorage() {
        try {
            const res = await readArea([PINNED_WINDOWS_KEY]);
            return sanitizeMap(res && res[PINNED_WINDOWS_KEY]);
        } catch (err) {
            console.warn('[pinnedWindows] read failed:', err);
            return {};
        }
    }

    async function mutatePinnedWindows(mutator) {
        const run = async () => {
            const current = await readPinnedWindowsFromStorage();
            const result = mutator(current);
            if (!result || result.changed !== true) {
                mirror = current;
                return result ? result.value : undefined;
            }
            mirror = current;
            await writeArea({ [PINNED_WINDOWS_KEY]: current });
            notifySubscribers();
            return result.value;
        };
        const next = writeChain.then(run, run);
        writeChain = next.catch(() => {});
        return next;
    }

    async function prunePinnedWindows(knownAliveIds) {
        let aliveSet;
        if (Array.isArray(knownAliveIds)) {
            aliveSet = new Set(knownAliveIds.map(id => String(id)));
        } else {
            const wins = await listWindows().catch(() => []);
            if (!Array.isArray(wins) || wins.length === 0) return;
            aliveSet = new Set(wins.map(w => String(w.id)));
        }

        await mutatePinnedWindows((map) => {
            let changed = false;
            for (const wid of Object.keys(map)) {
                if (!aliveSet.has(wid)) {
                    delete map[wid];
                    changed = true;
                }
            }
            return { changed, value: null };
        });
    }

    async function initPinnedWindows() {
        mirror = await readPinnedWindowsFromStorage();
        if (!listenerBound && onChangedTarget && typeof onChangedTarget.addListener === 'function') {
            listenerBound = true;
            onChangedTarget.addListener((changes, area) => {
                if (area !== PINNED_WINDOWS_AREA || !changes[PINNED_WINDOWS_KEY]) return;
                mirror = sanitizeMap(changes[PINNED_WINDOWS_KEY].newValue);
                notifySubscribers();
            });
        }
        prunePinnedWindows().catch(err => console.warn('[pinnedWindows] prune failed:', err));
        notifySubscribers();
        return { ...mirror };
    }

    function getPinnedWindow(windowId) {
        return mirror[String(windowId)] || null;
    }

    function isPinnedWindow(windowId) {
        return Boolean(mirror[String(windowId)]);
    }

    function getAllPinnedWindows() {
        return { ...mirror };
    }

    async function setPinnedWindow(windowId, { query, originWindowId, createdAt = Date.now() }) {
        const cleanQuery = typeof query === 'string' ? query.trim().slice(0, MAX_PINNED_QUERY_LEN) : '';
        if (!cleanQuery || typeof windowId !== 'number') return null;
        const entry = {
            query: cleanQuery,
            originWindowId: typeof originWindowId === 'number' ? originWindowId : -1,
            createdAt,
        };
        await mutatePinnedWindows((map) => {
            map[String(windowId)] = entry;
            return { changed: true, value: entry };
        });
        return entry;
    }

    async function removePinnedWindow(windowId) {
        return mutatePinnedWindows((map) => {
            const key = String(windowId);
            const existing = map[key] || null;
            if (!existing) return { changed: false, value: null };
            delete map[key];
            return { changed: true, value: existing };
        });
    }

    function subscribePinnedWindows(fn) {
        subscribers.add(fn);
        return () => subscribers.delete(fn);
    }

    return {
        initPinnedWindows,
        readPinnedWindowsFromStorage,
        getPinnedWindow,
        isPinnedWindow,
        getAllPinnedWindows,
        setPinnedWindow,
        removePinnedWindow,
        prunePinnedWindows,
        subscribePinnedWindows,
    };
}

const defaultStore = createPinnedWindowStore();

export const initPinnedWindows = defaultStore.initPinnedWindows;
export const readPinnedWindowsFromStorage = defaultStore.readPinnedWindowsFromStorage;
export const getPinnedWindow = defaultStore.getPinnedWindow;
export const isPinnedWindow = defaultStore.isPinnedWindow;
export const getAllPinnedWindows = defaultStore.getAllPinnedWindows;
export const setPinnedWindow = defaultStore.setPinnedWindow;
export const removePinnedWindow = defaultStore.removePinnedWindow;
export const prunePinnedWindows = defaultStore.prunePinnedWindows;
export const subscribePinnedWindows = defaultStore.subscribePinnedWindows;

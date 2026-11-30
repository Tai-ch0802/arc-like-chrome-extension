/**
 * Pinned Search Windows Storage Layer (BASE-031)
 *
 * Persists ephemeral `windowId -> { query, originWindowId, createdAt }` metadata
 * in `chrome.storage.local.pinnedSearchWindows`.
 *
 * Concurrency invariant: multiple contexts (origin sidepanel, pinned sidepanel,
 * background SW) may mutate this map. Every write MUST go through
 * `mutatePinnedWindows` (read -> mutate -> write) so no context ever clobbers
 * another context's entry with a stale in-memory mirror.
 */
import { getStorage, setStorage, getAllWindows } from '../apiManager.js';
import { MAX_PINNED_QUERY_LEN } from './pinnedWindowLogic.js';

export const PINNED_WINDOWS_KEY = 'pinnedSearchWindows';

/** @type {Record<string, {query:string, originWindowId:number, createdAt:number}>} */
let mirror = {};
let listenerBound = false;
/** @type {Set<() => void>} */
const subscribers = new Set();

/** Serialize read-modify-write operations within the same JS context. */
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
 * Direct storage read (used by background SW entry points where the in-memory
 * mirror may be stale across SW wakeups).
 * @returns {Promise<Record<string, {query:string, originWindowId:number, createdAt:number}>>}
 */
export async function readPinnedWindowsFromStorage() {
    try {
        const res = await getStorage('local', [PINNED_WINDOWS_KEY]);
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
        await setStorage('local', { [PINNED_WINDOWS_KEY]: current });
        notifySubscribers();
        return result.value;
    };
    const next = writeChain.then(run, run);
    writeChain = next.catch(() => {});
    return next;
}

/**
 * Hydrates in-memory mirror, prunes dead window IDs, and subscribes to storage changes.
 */
export async function initPinnedWindows() {
    mirror = await readPinnedWindowsFromStorage();
    if (!listenerBound && chrome?.storage?.onChanged) {
        listenerBound = true;
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area !== 'local' || !changes[PINNED_WINDOWS_KEY]) return;
            mirror = sanitizeMap(changes[PINNED_WINDOWS_KEY].newValue);
            notifySubscribers();
        });
    }
    prunePinnedWindows().catch(err => console.warn('[pinnedWindows] prune failed:', err));
    notifySubscribers();
    return getAllPinnedWindows();
}

/** @param {number|string} windowId */
export function getPinnedWindow(windowId) {
    return mirror[String(windowId)] || null;
}

/** @param {number|string} windowId */
export function isPinnedWindow(windowId) {
    return Boolean(mirror[String(windowId)]);
}

export function getAllPinnedWindows() {
    return { ...mirror };
}

/**
 * Records a window as a Pinned Search Window.
 * @param {number} windowId
 * @param {{query:string, originWindowId:number, createdAt?:number}} info
 */
export async function setPinnedWindow(windowId, { query, originWindowId, createdAt = Date.now() }) {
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

/**
 * Removes a window's pinned metadata and returns the removed entry (if any).
 * @param {number} windowId
 * @returns {Promise<{query:string, originWindowId:number, createdAt:number}|null>}
 */
export async function removePinnedWindow(windowId) {
    return mutatePinnedWindows((map) => {
        const key = String(windowId);
        const existing = map[key] || null;
        if (!existing) return { changed: false, value: null };
        delete map[key];
        return { changed: true, value: existing };
    });
}

/**
 * Drops entries whose windowId no longer exists in the browser.
 * @param {number[]} [knownAliveIds]
 */
export async function prunePinnedWindows(knownAliveIds) {
    let aliveSet;
    if (Array.isArray(knownAliveIds)) {
        aliveSet = new Set(knownAliveIds.map(id => String(id)));
    } else {
        const wins = await getAllWindows().catch(() => []);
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

/**
 * Subscribe to pinned window state updates.
 * @param {() => void} fn
 * @returns {() => void}
 */
export function subscribePinnedWindows(fn) {
    subscribers.add(fn);
    return () => subscribers.delete(fn);
}

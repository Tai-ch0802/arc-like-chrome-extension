import {
    PINNED_WINDOWS_KEY,
    PINNED_WINDOWS_AREA,
    createPinnedWindowStore,
} from '../../modules/window/pinnedWindowStore.js';

function createFakeSessionEnv(initial = {}, aliveWindowIds = [101, 202, 303]) {
    let sessionBag = structuredClone(initial);
    const listeners = new Set();

    return {
        getSessionSnapshot: () => structuredClone(sessionBag),
        resetSessionForRestart: () => {
            sessionBag = {};
        },
        emitStorageChange: (changes, area) => {
            for (const fn of listeners) fn(changes, area);
        },
        deps: {
            getStorage: async (keys) => {
                const out = {};
                for (const k of keys) {
                    if (k in sessionBag) out[k] = structuredClone(sessionBag[k]);
                }
                return out;
            },
            setStorage: async (items) => {
                const changes = {};
                for (const [k, v] of Object.entries(items)) {
                    const oldValue = sessionBag[k];
                    sessionBag[k] = structuredClone(v);
                    changes[k] = { oldValue, newValue: structuredClone(v) };
                }
                for (const fn of listeners) fn(changes, 'session');
            },
            getAllWindows: async () => aliveWindowIds.map(id => ({ id })),
            onChanged: {
                addListener: (fn) => listeners.add(fn),
            },
        },
    };
}

describe('pinnedWindowStore (session-scoped lifecycle)', () => {
    it('targets chrome.storage.session so recycled windowIds never survive browser restart', async () => {
        expect(PINNED_WINDOWS_AREA).toBe('session');

        const env = createFakeSessionEnv({}, [1, 2]);
        const storeA = createPinnedWindowStore(env.deps);
        await storeA.initPinnedWindows();
        await storeA.setPinnedWindow(1, { query: 'react', originWindowId: 2, createdAt: 100 });
        expect(storeA.isPinnedWindow(1)).toBe(true);
        expect(env.getSessionSnapshot()[PINNED_WINDOWS_KEY]['1'].query).toBe('react');

        // Simulate full browser quit & restart where `windows.onRemoved` never ran
        // and Chrome recycles `windowId = 1` for a brand-new regular window:
        env.resetSessionForRestart();
        const storeAfterRestart = createPinnedWindowStore(env.deps);
        await storeAfterRestart.initPinnedWindows();
        expect(storeAfterRestart.isPinnedWindow(1)).toBe(false);
        expect(storeAfterRestart.getAllPinnedWindows()).toEqual({});
    });

    it('serializes concurrent setPinnedWindow / removePinnedWindow calls without clobbering', async () => {
        const env = createFakeSessionEnv({}, [101, 202, 303]);
        const store = createPinnedWindowStore(env.deps);
        await store.initPinnedWindows();

        await Promise.all([
            store.setPinnedWindow(101, { query: 'alpha', originWindowId: 1 }),
            store.setPinnedWindow(202, { query: 'beta', originWindowId: 1 }),
            store.setPinnedWindow(303, { query: 'gamma', originWindowId: 1 }),
        ]);

        expect(Object.keys(store.getAllPinnedWindows()).sort()).toEqual(['101', '202', '303']);

        const [removed202] = await Promise.all([
            store.removePinnedWindow(202),
            store.setPinnedWindow(101, { query: 'alpha-updated', originWindowId: 1 }),
        ]);

        expect(removed202.query).toBe('beta');
        expect(store.getPinnedWindow(202)).toBeNull();
        expect(store.getPinnedWindow(101).query).toBe('alpha-updated');
        expect(store.getPinnedWindow(303).query).toBe('gamma');
    });

    it('reacts only to session storage.onChanged and ignores local/sync events', async () => {
        const env = createFakeSessionEnv({}, [101]);
        const store = createPinnedWindowStore(env.deps);
        await store.initPinnedWindows();

        // Unrelated area must be ignored
        env.emitStorageChange({
            [PINNED_WINDOWS_KEY]: { newValue: { '101': { query: 'wrong-area', originWindowId: 1, createdAt: 1 } } },
        }, 'local');
        expect(store.isPinnedWindow(101)).toBe(false);

        // Session area updates in-memory mirror and notifies subscribers
        let notifications = 0;
        store.subscribePinnedWindows(() => { notifications += 1; });
        env.emitStorageChange({
            [PINNED_WINDOWS_KEY]: { newValue: { '101': { query: 'from-sw', originWindowId: 1, createdAt: 2 } } },
        }, 'session');
        expect(store.getPinnedWindow(101)?.query).toBe('from-sw');
        expect(notifications).toBe(1);
    });

    it('prunes closed window IDs against alive windows', async () => {
        const env = createFakeSessionEnv({
            [PINNED_WINDOWS_KEY]: {
                '101': { query: 'alive', originWindowId: 1, createdAt: 1 },
                '999': { query: 'closed', originWindowId: 1, createdAt: 2 },
            },
        }, [101]);
        const store = createPinnedWindowStore(env.deps);
        await store.initPinnedWindows();
        // Wait a tick for non-blocking prunePinnedWindows inside initPinnedWindows
        await store.prunePinnedWindows([101]);
        expect(store.isPinnedWindow(101)).toBe(true);
        expect(store.isPinnedWindow(999)).toBe(false);
    });
});

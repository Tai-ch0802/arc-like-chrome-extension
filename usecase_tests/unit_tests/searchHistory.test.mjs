import {
    MAX_SEARCH_HISTORY,
    MAX_SEARCH_QUERY_LENGTH,
    isRecordableQuery,
    commitQueryToHistory,
    removeQueryFromHistory,
    createSearchExemptionTracker,
} from '../../modules/utils/searchHistory.js';
import {
    SEARCH_HISTORY_KEY,
    createSearchHistoryStore,
} from '../../modules/searchHistoryStore.js';

describe('searchHistory.isRecordableQuery', () => {
    it('rejects non-strings, empty strings, and single ASCII characters', () => {
        expect(isRecordableQuery(null)).toBe(false);
        expect(isRecordableQuery(undefined)).toBe(false);
        expect(isRecordableQuery('')).toBe(false);
        expect(isRecordableQuery('   ')).toBe(false);
        expect(isRecordableQuery('g')).toBe(false);
        expect(isRecordableQuery(' a ')).toBe(false);
        expect(isRecordableQuery('9')).toBe(false);
    });

    it('accepts 2+ character queries and tag: syntax', () => {
        expect(isRecordableQuery('ai')).toBe(true);
        expect(isRecordableQuery('  react hooks  ')).toBe(true);
        expect(isRecordableQuery('tag:work')).toBe(true);
    });

    it('accepts single CJK characters (Chinese, Japanese, Korean)', () => {
        expect(isRecordableQuery('股')).toBe(true);
        expect(isRecordableQuery('あ')).toBe(true);
        expect(isRecordableQuery('ア')).toBe(true);
        expect(isRecordableQuery('가')).toBe(true);
    });
});

describe('searchHistory.commitQueryToHistory', () => {
    it('ignores non-recordable queries without mutating input', () => {
        const prev = ['react', 'github'];
        const res = commitQueryToHistory(prev, 'g');
        expect(res).toEqual(['react', 'github']);
        expect(res).not.toBe(prev);
    });

    it('prepends newest query and deduplicates case-insensitively keeping latest casing', () => {
        const step1 = commitQueryToHistory(['github', 'react'], 'React');
        expect(step1).toEqual(['React', 'github']);

        const step2 = commitQueryToHistory(step1, '  GITHUB  ');
        expect(step2).toEqual(['GITHUB', 'React']);
    });

    it('enforces MAX_SEARCH_HISTORY cap and truncates overly long queries', () => {
        let list = [];
        for (let i = 1; i <= 12; i++) {
            list = commitQueryToHistory(list, `query-${i}`);
        }
        expect(list).toHaveLength(MAX_SEARCH_HISTORY);
        expect(list[0]).toBe('query-12');
        expect(list[MAX_SEARCH_HISTORY - 1]).toBe(`query-${12 - MAX_SEARCH_HISTORY + 1}`);

        const longQuery = 'x'.repeat(MAX_SEARCH_QUERY_LENGTH + 50);
        const withLong = commitQueryToHistory([], longQuery);
        expect(withLong[0]).toHaveLength(MAX_SEARCH_QUERY_LENGTH);
    });
});

describe('searchHistory.removeQueryFromHistory', () => {
    it('removes matching query case-insensitively and preserves order of remaining items', () => {
        const list = ['React', 'tag:work', 'GitHub'];
        expect(removeQueryFromHistory(list, 'TAG:WORK')).toEqual(['React', 'GitHub']);
        expect(removeQueryFromHistory(list, '')).toEqual(list);
    });
});

describe('searchHistory.createSearchExemptionTracker', () => {
    it('does not exempt tabs created when search query is empty', () => {
        const tracker = createSearchExemptionTracker();
        expect(tracker.onTabCreated(101, '')).toBe(false);
        expect(tracker.isExempt(101)).toBe(false);
    });

    it('exempts newly created tabs while a search query stays unchanged', () => {
        const tracker = createSearchExemptionTracker();
        tracker.syncQuery('react');
        expect(tracker.onTabCreated(201, 'react')).toBe(true);
        expect(tracker.onTabCreated(202, '  react  ')).toBe(true);

        // Re-running handleSearch with the same trimmed query keeps exemptions intact
        tracker.syncQuery('react');
        expect(tracker.isExempt(201)).toBe(true);
        expect(tracker.isExempt(202)).toBe(true);
        expect([...tracker.getExemptTabIds()]).toEqual([201, 202]);
    });

    it('clears exemptions immediately when query text changes or is cleared', () => {
        const tracker = createSearchExemptionTracker();
        tracker.syncQuery('react');
        tracker.onTabCreated(301, 'react');
        expect(tracker.isExempt(301)).toBe(true);

        // Editing query revokes previous session exemptions
        tracker.syncQuery('react router');
        expect(tracker.isExempt(301)).toBe(false);

        // New tab under new query is exempted until cleared
        tracker.onTabCreated(302, 'react router');
        expect(tracker.isExempt(302)).toBe(true);

        tracker.syncQuery('');
        expect(tracker.isExempt(302)).toBe(false);
        expect(tracker.getExemptTabIds().size).toBe(0);
    });

    it('removes closed tab IDs via onTabRemoved', () => {
        const tracker = createSearchExemptionTracker();
        tracker.syncQuery('docs');
        tracker.onTabCreated(401, 'docs');
        expect(tracker.isExempt(401)).toBe(true);

        tracker.onTabRemoved(401);
        expect(tracker.isExempt(401)).toBe(false);
    });
});

describe('createSearchHistoryStore (dynamic Spotlight incognito guard)', () => {
    function createFakeStoreEnv(initial = []) {
        let persisted = [...initial];
        return {
            getPersisted: () => [...persisted],
            deps: {
                getStorage: async () => ({ [SEARCH_HISTORY_KEY]: [...persisted] }),
                setStorage: async (items) => {
                    if (SEARCH_HISTORY_KEY in items) {
                        persisted = [...items[SEARCH_HISTORY_KEY]];
                    }
                },
                getCurrentWindow: async () => ({ id: 1, incognito: false }),
                onChanged: null,
            },
        };
    }

    it('blocks recording when Spotlight dynamically switches origin to an incognito window (including pending async check)', async () => {
        const env = createFakeStoreEnv(['initial-term']);
        const store = createSearchHistoryStore(env.deps);
        await store.initSearchHistory({ isIncognito: false });
        expect(store.isSearchHistoryReadOnly()).toBe(false);

        await store.recordSearchQuery('normal-query');
        expect(env.getPersisted()).toEqual(['normal-query', 'initial-term']);

        // Simulate Spotlight re-focused from an incognito window: async windows.get is still in-flight!
        let resolveIncognitoLookup;
        const pendingLookup = new Promise((resolve) => {
            resolveIncognitoLookup = resolve;
        });
        store.setSearchHistoryIncognito(pendingLookup);
        // Immediately fail-closed while lookup is in flight
        expect(store.isSearchHistoryReadOnly()).toBe(true);

        const writeAttemptPromise = store.recordSearchQuery('secret-incognito-query');
        resolveIncognitoLookup(true);
        await writeAttemptPromise;

        // Must NOT have leaked into persisted history
        expect(env.getPersisted()).toEqual(['normal-query', 'initial-term']);

        // Explicit user deletion/clearing remains permitted in incognito read-only mode
        await store.deleteSearchQuery('initial-term');
        expect(env.getPersisted()).toEqual(['normal-query']);

        // Switching Spotlight back to a normal window resumes recording
        await store.setSearchHistoryIncognito(Promise.resolve(false));
        expect(store.isSearchHistoryReadOnly()).toBe(false);
        await store.recordSearchQuery('back-to-normal');
        expect(env.getPersisted()).toEqual(['back-to-normal', 'normal-query']);
    });
});

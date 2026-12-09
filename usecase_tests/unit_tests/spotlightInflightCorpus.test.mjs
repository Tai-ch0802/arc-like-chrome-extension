/**
 * @jest-environment jsdom
 *
 * PR #270 round 3: Spotlight session corpus must not answer a keystroke issued AFTER a
 * chrome.tabs / chrome.readingList event with a snapshot whose IPC was sent BEFORE that event.
 * BASE queried on every keystroke, so this is a parity regression guard for the shared
 * in-flight corpus promise in modules/commandPalette/dataProvider.js.
 */
function createChromeEvent() {
    const listeners = new Set();
    return {
        addListener: (fn) => listeners.add(fn),
        removeListener: (fn) => listeners.delete(fn),
        emit: (...args) => { for (const fn of Array.from(listeners)) fn(...args); },
    };
}
const clone = (x) => JSON.parse(JSON.stringify(x));
const flush = () => new Promise((r) => setTimeout(r, 0));

const tabsEv = {};
for (const n of ['onCreated', 'onRemoved', 'onUpdated', 'onActivated', 'onAttached', 'onDetached', 'onMoved', 'onReplaced']) {
    tabsEv[n] = createChromeEvent();
}
const readingListEv = {
    onEntryAdded: createChromeEvent(),
    onEntryRemoved: createChromeEvent(),
    onEntryUpdated: createChromeEvent(),
};

let tabsNow = [];
let readingNow = [];
let tabsQueryCalls = 0;
let readingQueryCalls = 0;
const pendingIpc = [];
// Real Chrome answers query() from the browser model at the moment the IPC is served:
// capture the snapshot now, deliver it later.
const deferredSnapshot = (getNow) => {
    const snapshot = clone(getNow());
    return new Promise((resolve) => pendingIpc.push(() => resolve(snapshot)));
};
const settleIpc = () => { while (pendingIpc.length) pendingIpc.shift()(); };

const store = {};
const area = {
    get: (keys, cb) => { const r = {}; for (const k of [].concat(keys || [])) if (k in store) r[k] = clone(store[k]); if (cb) cb(r); return Promise.resolve(r); },
    set: (items, cb) => { Object.assign(store, items); if (cb) cb(); return Promise.resolve(); },
    remove: (k, cb) => { if (cb) cb(); return Promise.resolve(); },
};
globalThis.chrome = {
    i18n: { getMessage: () => '', getUILanguage: () => 'en' },
    runtime: { getURL: (p) => `chrome-extension://test-ext-id/${p}`, lastError: undefined },
    storage: { onChanged: createChromeEvent(), local: area, sync: area, session: { ...area, onChanged: createChromeEvent() } },
    tabs: {
        ...tabsEv,
        query: () => { tabsQueryCalls++; return deferredSnapshot(() => tabsNow); },
        update: jest.fn(async () => ({})),
    },
    windows: { update: jest.fn(async () => ({})), getLastFocused: async () => ({ id: 1 }) },
    bookmarks: { onCreated: createChromeEvent(), onRemoved: createChromeEvent(), onChanged: createChromeEvent(), onMoved: createChromeEvent(), onImportEnded: createChromeEvent() },
    readingList: {
        ...readingListEv,
        query: () => { readingQueryCalls++; return deferredSnapshot(() => readingNow); },
    },
};

const dataProvider = require('../../modules/commandPalette/dataProvider.js');

const titlesOf = (groups, type) => groups.flatMap((g) => g.items).filter((i) => i.type === type).map((i) => i.title);

describe('Spotlight in-flight corpus never outlives a later Chrome event', () => {
    beforeEach(() => {
        settleIpc();
        dataProvider.invalidateSpotlightCorpus('all');
        tabsNow = [];
        readingNow = [];
        tabsQueryCalls = 0;
        readingQueryCalls = 0;
    });

    it('a keystroke issued after tabs.onUpdated reflects the renamed tab', async () => {
        tabsNow = [{ id: 1, windowId: 1, title: 'Alpha Old Title', url: 'https://alpha.example.com/' }];

        const pA = dataProvider.searchAll('alpha'); // cold corpus: tabs.query in flight (old title)
        await flush();

        tabsNow = [{ id: 1, windowId: 1, title: 'Alpha New Title', url: 'https://alpha.example.com/' }];
        tabsEv.onUpdated.emit(1, { title: 'Alpha New Title' }, clone(tabsNow[0]));

        const pB = dataProvider.searchAll('alph'); // typed after the event: this result stays on screen
        await flush();
        settleIpc();
        const [a, b] = await Promise.all([pA, pB]);

        expect(titlesOf(a, 'tab')).toEqual(['Alpha Old Title']); // A legitimately predates the event
        expect(titlesOf(b, 'tab')).toEqual(['Alpha New Title']);
    });

    it('a keystroke issued after a reading-list event reflects the updated entry', async () => {
        readingNow = [{ title: 'Alpha Old Article', url: 'https://alpha.example.com/article', hasBeenRead: false, creationTime: 1, lastUpdateTime: 1 }];

        const pA = dataProvider.searchAll('alpha');
        await flush();

        readingNow = [{ title: 'Alpha New Article', url: 'https://alpha.example.com/article', hasBeenRead: false, creationTime: 1, lastUpdateTime: 2 }];
        readingListEv.onEntryUpdated.emit(clone(readingNow[0]));

        const pB = dataProvider.searchAll('alph');
        await flush();
        settleIpc();
        const [a, b] = await Promise.all([pA, pB]);

        expect(titlesOf(a, 'reading-list')).toEqual(['Alpha Old Article']);
        expect(titlesOf(b, 'reading-list')).toEqual(['Alpha New Article']);
    });

    it('still shares one in-flight IPC between keystrokes when no event intervened', async () => {
        tabsNow = [{ id: 1, windowId: 1, title: 'Alpha', url: 'https://alpha.example.com/' }];
        readingNow = [{ title: 'Alpha Article', url: 'https://alpha.example.com/article', hasBeenRead: false, creationTime: 1, lastUpdateTime: 1 }];

        const pA = dataProvider.searchAll('a');
        await flush();
        const pB = dataProvider.searchAll('al');
        await flush();
        settleIpc();
        const [a, b] = await Promise.all([pA, pB]);

        expect(tabsQueryCalls).toBe(1);
        expect(readingQueryCalls).toBe(1);
        expect(titlesOf(a, 'tab')).toEqual(['Alpha']);
        expect(titlesOf(b, 'tab')).toEqual(['Alpha']);
        expect(titlesOf(b, 'reading-list')).toEqual(['Alpha Article']);
    });
});

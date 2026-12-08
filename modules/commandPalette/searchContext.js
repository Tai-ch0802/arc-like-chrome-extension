/**
 * Spotlight launch context & session-level cache invalidation coordinator.
 * Spotlight runs inside a standalone popup window, so item handlers target
 * the user's normal browser window (`originWindowId`) rather than the popup,
 * and candidate corpora remain cached in memory across keystrokes until
 * invalidated by Chrome tab/bookmark/readingList/storage events.
 */

let originWindowId = null;
let listenersAttached = false;

const sessionVersions = {
    tabs: 1,
    bookmarks: 1,
    readingList: 1,
    workspaces: 1,
    actions: 1,
    tags: 1,
};

/** @param {number|null|undefined} id */
export function setOriginWindowId(id) {
    originWindowId = (typeof id === 'number') ? id : null;
}

/** @returns {number|null} */
export function getOriginWindowId() {
    return originWindowId;
}

/**
 * Bumps invalidation version(s) for the Spotlight session candidate corpus.
 * @param {'all'|'tabs'|'bookmarks'|'readingList'|'workspaces'|'actions'|'tags'} [domain='all']
 */
export function invalidateSpotlightSession(domain = 'all') {
    if (domain === 'all') {
        sessionVersions.tabs++;
        sessionVersions.bookmarks++;
        sessionVersions.readingList++;
        sessionVersions.workspaces++;
        sessionVersions.actions++;
        sessionVersions.tags++;
        return;
    }
    if (Object.prototype.hasOwnProperty.call(sessionVersions, domain)) {
        sessionVersions[domain]++;
    }
}

/**
 * Returns a snapshot reference to the monotonic per-domain version counters.
 * @returns {Readonly<typeof sessionVersions>}
 */
export function getSpotlightSessionVersions() {
    return sessionVersions;
}

function safeAddListener(eventObj, fn) {
    try {
        if (eventObj && typeof eventObj.addListener === 'function') {
            eventObj.addListener(fn);
        }
    } catch {
        /* Ignore unavailable Chrome API events in unit-test stubs */
    }
}

/**
 * Idempotently wires Chrome event listeners to invalidate only the affected
 * slice of the Spotlight session corpus when underlying browser data changes.
 */
export function ensureSpotlightSessionListeners() {
    if (listenersAttached) return;
    if (typeof chrome === 'undefined' || !chrome) return;
    listenersAttached = true;

    const bumpTabs = () => { sessionVersions.tabs++; };
    const bumpBookmarks = () => { sessionVersions.bookmarks++; };
    const bumpReadingList = () => { sessionVersions.readingList++; };

    if (chrome.tabs) {
        safeAddListener(chrome.tabs.onCreated, bumpTabs);
        safeAddListener(chrome.tabs.onRemoved, bumpTabs);
        safeAddListener(chrome.tabs.onUpdated, bumpTabs);
        safeAddListener(chrome.tabs.onActivated, bumpTabs);
        safeAddListener(chrome.tabs.onAttached, bumpTabs);
        safeAddListener(chrome.tabs.onDetached, bumpTabs);
        safeAddListener(chrome.tabs.onMoved, bumpTabs);
        safeAddListener(chrome.tabs.onReplaced, bumpTabs);
    }

    if (chrome.bookmarks) {
        safeAddListener(chrome.bookmarks.onCreated, bumpBookmarks);
        safeAddListener(chrome.bookmarks.onRemoved, bumpBookmarks);
        safeAddListener(chrome.bookmarks.onChanged, bumpBookmarks);
        safeAddListener(chrome.bookmarks.onMoved, bumpBookmarks);
        safeAddListener(chrome.bookmarks.onImportEnded, bumpBookmarks);
    }

    if (chrome.readingList) {
        safeAddListener(chrome.readingList.onEntryAdded, bumpReadingList);
        safeAddListener(chrome.readingList.onEntryRemoved, bumpReadingList);
        safeAddListener(chrome.readingList.onEntryUpdated, bumpReadingList);
    }

    if (chrome.storage && chrome.storage.onChanged) {
        safeAddListener(chrome.storage.onChanged, (changes, area) => {
            if (!changes) return;
            if (area === 'local') {
                if (changes.arc_sidebar_bookmark_cache) {
                    sessionVersions.bookmarks++;
                }
                if (changes.tags || changes.bookmarkTags) {
                    sessionVersions.tags++;
                }
                if (changes.windowWorkspaceMap || changes.workspaces) {
                    sessionVersions.workspaces++;
                }
            }
            for (const key of Object.keys(changes)) {
                if (key.startsWith('wsMeta_') || key.startsWith('wsSnap_')) {
                    sessionVersions.workspaces++;
                } else if (key.startsWith('pref_') || key.endsWith('Visible') || key.endsWith('Unsupported')) {
                    sessionVersions.actions++;
                }
            }
        });
    }
}

/**
 * Aggregates and ranks searchable items for the Spotlight Command Palette from five sources:
 * actions, workspaces, tabs (all windows), bookmarks (+ `tag:` scoping), and reading list.
 *
 * Maintains a session-level in-memory candidate corpus with pre-computed lowercase haystacks
 * (`_lowerSearchText`) and event-driven invalidation hooks so consecutive keystrokes perform
 * zero redundant Chrome IPC round-trips while preserving 100% BASE matching and ranking parity.
 */
import * as state from '../stateManager.js';
import * as api from '../apiManager.js';
import * as readingListManager from '../readingListManager.js';
import * as wsManager from '../workspace/workspaceManager.js';
import * as tagManager from '../bookmark/tagManager.js';
import { parseSearchQuery, bookmarkMatchesTags } from '../utils/searchUtils.js';
import { buildActions } from './actions.js';
import { openUrlInOrigin } from './panelBridge.js';
import {
    getOriginWindowId,
    invalidateSpotlightSession,
    getSpotlightSessionVersions,
    ensureSpotlightSessionListeners,
} from './searchContext.js';

const MAX_RESULTS_PER_GROUP = 8;
const SESSION_CORPUS_TTL_MS = 10_000;
const EMPTY_ARRAY = Object.freeze([]);

/**
 * @typedef {Object} PaletteItem
 * @property {string} id
 * @property {'tab'|'bookmark'|'reading-list'|'action'|'workspace'} type
 * @property {string} [icon] - URL, Material icon id, or short string (emoji)
 * @property {string} [title] - Already-resolved display text
 * @property {string} [titleKey] - i18n key (for actions; resolved by the renderer)
 * @property {string} [subtitle]
 * @property {() => (any|Promise<any>)} handler
 */

// --- Session-Level Candidate Corpus State ---

/**
 * Monotonically incremented whenever any corpus slice is built, rebuilt (including TTL expiry),
 * or explicitly invalidated. Included in `sessionQueryCacheStateSig` so stale memoized results
 * are never served after a corpus rebuild.
 */
let corpusBuildEpoch = 0;

let tabsCorpus = null;
let tabsCorpusVersion = -1;
let tabsCorpusAt = 0;
let tabsInFlightPromise = null;
let tabsInFlightVersion = -1;

let rlCorpus = null;
let rlCorpusVersion = -1;
let rlCorpusAt = 0;
let rlInFlightPromise = null;
let rlInFlightVersion = -1;

let bookmarksCorpus = null;
let bookmarksByIdMap = null;
let bookmarksCorpusVersion = -1;
let bookmarksSourceRef = null;
let bookmarksSourceLen = -1;

let workspacesCorpus = null;
let workspacesCorpusVersion = -1;
let workspacesSignature = '';

let actionsCorpus = null;
let actionsCorpusVersion = -1;
let actionsSignature = '';

const SESSION_QUERY_CACHE_MAX = 64;
/** @type {Map<string, Array<{type: string, titleKey: string, items: PaletteItem[]}>>} */
const sessionQueryCache = new Map();
let sessionQueryCacheStateSig = '';

/** Incremental prefix candidate cache per corpus slice (`entries` ref -> `{ prefix, subset }`). */
const prefixNarrowCache = new WeakMap();

/**
 * Explicitly invalidates cached Spotlight candidate corpus slice(s).
 * Called on Spotlight session initialization or when underlying data is reset.
 * @param {'all'|'tabs'|'bookmarks'|'readingList'|'workspaces'|'actions'|'tags'} [domain='all']
 */
export function invalidateSpotlightCorpus(domain = 'all') {
    invalidateSpotlightSession(domain);
    corpusBuildEpoch++;
    sessionQueryCache.clear();
    if (domain === 'all' || domain === 'tabs') {
        tabsCorpus = null;
        tabsInFlightPromise = null;
    }
    if (domain === 'all' || domain === 'readingList') {
        rlCorpus = null;
        rlInFlightPromise = null;
    }
    if (domain === 'all' || domain === 'bookmarks') {
        bookmarksCorpus = null;
        bookmarksByIdMap = null;
    }
    if (domain === 'all' || domain === 'workspaces') {
        workspacesCorpus = null;
    }
    if (domain === 'all' || domain === 'actions') {
        actionsCorpus = null;
    }
}

// --- Corpus Builders ---

async function ensureTabsCorpus(now) {
    const versions = getSpotlightSessionVersions();

    if (
        tabsCorpus !== null
        && tabsCorpusVersion === versions.tabs
        && (now - tabsCorpusAt) < SESSION_CORPUS_TTL_MS
    ) {
        return tabsCorpus;
    }

    // Share an in-flight build only for the same version. A keystroke issued after a tabs event
    // bumped the version must query again instead of reusing the pre-event IPC snapshot
    // (BASE queried on every keystroke, so it never showed stale tabs).
    if (tabsInFlightPromise && tabsInFlightVersion === versions.tabs) {
        return tabsInFlightPromise;
    }

    const targetVersion = versions.tabs;

    const build = (async () => {
        const queryFn = typeof chrome !== 'undefined' ? chrome.tabs?.query : null;
        const allTabs = typeof queryFn === 'function'
            ? await Promise.resolve(queryFn.call(chrome.tabs, {})).catch(() => [])
            : [];
        const selfUrl = (typeof chrome !== 'undefined' && typeof chrome.runtime?.getURL === 'function')
            ? chrome.runtime.getURL('spotlight.html')
            : '';

        const indexed = [];
        for (let i = 0; i < allTabs.length; i++) {
            const t = allTabs[i];
            const rawUrl = t.url || '';
            if (selfUrl && rawUrl.startsWith(selfUrl)) continue;
            const rawTitle = t.title || '';

            indexed.push({
                order: indexed.length,
                _lowerSearchText: `${rawTitle} ${rawUrl}`.toLowerCase(),
                paletteItem: {
                    id: 'tab-' + t.id,
                    type: 'tab',
                    icon: t.favIconUrl || 'language',
                    title: rawTitle || '(untitled)',
                    subtitle: t.url,
                    handler: async () => {
                        await api.updateTab(t.id, { active: true });
                        await api.updateWindow(t.windowId, { focused: true });
                    },
                },
            });
        }

        corpusBuildEpoch++;
        // Only commit if not invalidated while IPC was in flight
        if (getSpotlightSessionVersions().tabs === targetVersion) {
            tabsCorpus = indexed;
            tabsCorpusVersion = targetVersion;
            tabsCorpusAt = Date.now();
        }
        if (tabsInFlightPromise === build) tabsInFlightPromise = null;
        return indexed;
    })();

    tabsInFlightPromise = build;
    tabsInFlightVersion = targetVersion;
    return build;
}

async function ensureReadingListCorpus(now) {
    const versions = getSpotlightSessionVersions();

    if (
        rlCorpus !== null
        && rlCorpusVersion === versions.readingList
        && (now - rlCorpusAt) < SESSION_CORPUS_TTL_MS
    ) {
        return rlCorpus;
    }

    // Same rule as tabs: never hand a post-event keystroke a pre-event in-flight snapshot.
    if (rlInFlightPromise && rlInFlightVersion === versions.readingList) {
        return rlInFlightPromise;
    }

    const targetVersion = versions.readingList;

    const build = (async () => {
        const entries = await readingListManager.getAllEntries().catch(() => []);
        const indexed = new Array(entries.length);
        for (let i = 0; i < entries.length; i++) {
            const e = entries[i];
            const rawTitle = e.title || '';
            const rawUrl = e.url || '';
            indexed[i] = {
                order: i,
                _lowerSearchText: `${rawTitle} ${rawUrl}`.toLowerCase(),
                paletteItem: {
                    id: 'reading-' + rawUrl,
                    type: 'reading-list',
                    icon: 'menu_book',
                    title: rawTitle || '(untitled)',
                    subtitle: e.url,
                    handler: () => openUrlInOrigin(e.url),
                },
            };
        }

        corpusBuildEpoch++;
        if (getSpotlightSessionVersions().readingList === targetVersion) {
            rlCorpus = indexed;
            rlCorpusVersion = targetVersion;
            rlCorpusAt = Date.now();
        }
        if (rlInFlightPromise === build) rlInFlightPromise = null;
        return indexed;
    })();

    rlInFlightPromise = build;
    rlInFlightVersion = targetVersion;
    return build;
}

function ensureBookmarksCorpus() {
    const versions = getSpotlightSessionVersions();
    const rawCache = state.getBookmarkCache() || EMPTY_ARRAY;

    if (
        bookmarksCorpus !== null
        && bookmarksCorpusVersion === versions.bookmarks
        && bookmarksSourceRef === rawCache
        && bookmarksSourceLen === rawCache.length
    ) {
        return { list: bookmarksCorpus, byId: bookmarksByIdMap };
    }

    const indexed = [];
    const byId = new Map();

    for (let i = 0; i < rawCache.length; i++) {
        const b = rawCache[i];
        if (!b || b.type !== 'bookmark') continue;

        const rawTitle = b.title || '';
        const rawUrl = b.url || '';
        const lowerSearchText = (typeof b._lowerTitle === 'string' && typeof b._lowerUrl === 'string')
            ? `${b._lowerTitle} ${b._lowerUrl}`
            : `${rawTitle} ${rawUrl}`.toLowerCase();
        const strId = String(b.id);

        const entry = {
            id: strId,
            order: indexed.length,
            _lowerSearchText: lowerSearchText,
            paletteItem: {
                id: 'bookmark-' + b.id,
                type: 'bookmark',
                icon: 'bookmark',
                title: rawTitle || '(untitled)',
                subtitle: b.url,
                handler: () => openUrlInOrigin(b.url),
            },
        };
        indexed.push(entry);
        byId.set(strId, entry);
    }

    corpusBuildEpoch++;
    bookmarksCorpus = indexed;
    bookmarksByIdMap = byId;
    bookmarksCorpusVersion = versions.bookmarks;
    bookmarksSourceRef = rawCache;
    bookmarksSourceLen = rawCache.length;

    return { list: indexed, byId };
}

function computeWorkspacesSignature(workspaces) {
    if (!workspaces || workspaces.length === 0) return '0';
    let sig = `${workspaces.length}:`;
    for (let i = 0; i < workspaces.length; i++) {
        const w = workspaces[i];
        const snapLen = Array.isArray(w.tabSnapshot) ? w.tabSnapshot.length : 0;
        sig += `${w.id}|${w.name || ''}|${w.icon || ''}|${snapLen};`;
    }
    return sig;
}

function ensureWorkspacesCorpus() {
    const versions = getSpotlightSessionVersions();
    const workspaces = wsManager.getAllWorkspaces() || EMPTY_ARRAY;
    const sig = computeWorkspacesSignature(workspaces);

    if (
        workspacesCorpus !== null
        && workspacesCorpusVersion === versions.workspaces
        && workspacesSignature === sig
    ) {
        return workspacesCorpus;
    }

    const indexed = new Array(workspaces.length);
    for (let i = 0; i < workspaces.length; i++) {
        const w = workspaces[i];
        const rawName = w.name || '';
        const tabCount = (w.tabSnapshot || []).length;
        indexed[i] = {
            order: i,
            _lowerSearchText: rawName.toLowerCase(),
            paletteItem: {
                id: 'workspace-' + w.id,
                type: 'workspace',
                icon: w.icon,
                title: w.name,
                subtitle: api.getMessage('cmdPaletteWorkspaceTabs', [String(tabCount)])
                    || `${tabCount} tab(s)`,
                handler: () => wsManager.switchWorkspace(w.id, getOriginWindowId()),
            },
        };
    }

    corpusBuildEpoch++;
    workspacesCorpus = indexed;
    workspacesCorpusVersion = versions.workspaces;
    workspacesSignature = sig;
    return indexed;
}

function ensureActionsCorpus() {
    const versions = getSpotlightSessionVersions();
    const visMask = (state.isAiGroupingVisible() ? 1 : 0)
        | (state.isTabGroupingAvailable() ? 2 : 0)
        | (state.isAiCleanupVisible() ? 4 : 0)
        | (state.isPageReaderVisible() ? 8 : 0);
    const sampleI18n = api.getMessage('cmdPaletteActionSettings') || '';
    const sig = `${visMask}:${sampleI18n}`;

    if (
        actionsCorpus !== null
        && actionsCorpusVersion === versions.actions
        && actionsSignature === sig
    ) {
        return actionsCorpus;
    }

    const visibleActions = buildActions().filter((a) => !a.isVisible || a.isVisible());
    const indexed = new Array(visibleActions.length);
    for (let i = 0; i < visibleActions.length; i++) {
        const a = visibleActions[i];
        const label = api.getMessage(a.titleKey) || a.titleKey || '';
        indexed[i] = {
            order: i,
            _lowerSearchText: label.toLowerCase(),
            paletteItem: a,
        };
    }

    corpusBuildEpoch++;
    actionsCorpus = indexed;
    actionsCorpusVersion = versions.actions;
    actionsSignature = sig;
    return indexed;
}

// --- BASE-Parity Substring Matching & Match-Position Ranking ---

/**
 * Maintains top `maxK` matches ordered by `(idx ASC, order ASC)`, producing
 * 100% identical ordering and tie-breaking to BASE's stable `scored.sort((a, b) => a.score - b.score)`.
 */
function insertTopKByPosition(top, maxK, paletteItem, idx, order) {
    const len = top.length;
    // Candidates arrive in strictly ascending `order`, so `idx >= top[len - 1].idx`
    // can never beat or tie-break ahead of the current K-th entry.
    if (len === maxK && idx >= top[len - 1].idx) {
        return;
    }
    let pos = len;
    while (pos > 0) {
        const prev = top[pos - 1];
        if (idx < prev.idx || (idx === prev.idx && order < prev.order)) {
            pos--;
        } else {
            break;
        }
    }
    if (len < maxK) {
        top.splice(pos, 0, { paletteItem, idx, order });
    } else if (pos < maxK) {
        top.pop();
        top.splice(pos, 0, { paletteItem, idx, order });
    }
}

function filterAndRankByPosition(entries, q, { capWhenEmpty = true } = {}) {
    if (!q) {
        const count = capWhenEmpty ? Math.min(entries.length, MAX_RESULTS_PER_GROUP) : entries.length;
        const out = new Array(count);
        for (let i = 0; i < count; i++) out[i] = entries[i].paletteItem;
        return out;
    }

    let candidatePool = entries;
    const prevNarrow = prefixNarrowCache.get(entries);
    if (prevNarrow && q.length > prevNarrow.prefix.length && q.startsWith(prevNarrow.prefix)) {
        candidatePool = prevNarrow.subset;
    }

    const matchedSubset = entries.length >= 32 ? [] : null;
    const top = [];

    for (let i = 0; i < candidatePool.length; i++) {
        const entry = candidatePool[i];
        const idx = entry._lowerSearchText.indexOf(q);
        if (idx < 0) continue;
        if (matchedSubset) matchedSubset.push(entry);

        insertTopKByPosition(top, MAX_RESULTS_PER_GROUP, entry.paletteItem, idx, entry.order);
    }

    if (matchedSubset) {
        prefixNarrowCache.set(entries, { prefix: q, subset: matchedSubset });
    }

    const out = new Array(top.length);
    for (let i = 0; i < top.length; i++) out[i] = top[i].paletteItem;
    return out;
}

/**
 * `tag:` query bookmark results (AND semantics: all required tags + all keywords,
 * preserving original bookmark cache order capped at `MAX_RESULTS_PER_GROUP` as in BASE).
 */
function getTaggedBookmarkResults(keywords, tags) {
    const { list, byId } = ensureBookmarksCorpus();
    if (list.length === 0) return [];

    if (typeof tagManager.getAllTags === 'function' && typeof tagManager.getBookmarkIdsForTag === 'function') {
        const allTags = tagManager.getAllTags();
        if (!allTags || allTags.length === 0) return [];

        /** @type {Set<string>|null} */
        let candidateIds = null;
        for (let i = 0; i < tags.length; i++) {
            const reqTag = tags[i];
            const idsForTag = new Set();
            for (let j = 0; j < allTags.length; j++) {
                if ((allTags[j].name || '').toLowerCase() === reqTag) {
                    const bIds = tagManager.getBookmarkIdsForTag(allTags[j].id);
                    for (let k = 0; k < bIds.length; k++) {
                        idsForTag.add(String(bIds[k]));
                    }
                }
            }
            if (idsForTag.size === 0) return [];
            if (candidateIds === null) {
                candidateIds = idsForTag;
            } else {
                for (const id of candidateIds) {
                    if (!idsForTag.has(id)) candidateIds.delete(id);
                }
                if (candidateIds.size === 0) return [];
            }
        }

        if (!candidateIds || candidateIds.size === 0) return [];

        const matchedEntries = [];
        for (const id of candidateIds) {
            const entry = byId.get(id);
            if (!entry) continue;
            if (keywords.length > 0) {
                let allMatch = true;
                for (let k = 0; k < keywords.length; k++) {
                    if (!entry._lowerSearchText.includes(keywords[k])) {
                        allMatch = false;
                        break;
                    }
                }
                if (!allMatch) continue;
            }
            matchedEntries.push(entry);
        }

        matchedEntries.sort((a, b) => a.order - b.order);
        const count = Math.min(matchedEntries.length, MAX_RESULTS_PER_GROUP);
        const out = new Array(count);
        for (let i = 0; i < count; i++) out[i] = matchedEntries[i].paletteItem;
        return out;
    }

    // Fallback when only getTagsForBookmark is mocked
    const out = [];
    for (let i = 0; i < list.length; i++) {
        const entry = list[i];
        const tagNames = tagManager.getTagsForBookmark(entry.id).map((t) => t.name);
        if (!bookmarkMatchesTags(tagNames, tags)) continue;
        if (keywords.length > 0) {
            let allMatch = true;
            for (let k = 0; k < keywords.length; k++) {
                if (!entry._lowerSearchText.includes(keywords[k])) {
                    allMatch = false;
                    break;
                }
            }
            if (!allMatch) continue;
        }
        out.push(entry.paletteItem);
        if (out.length >= MAX_RESULTS_PER_GROUP) break;
    }
    return out;
}

/**
 * Searches all Spotlight sources for the given query using the session-cached corpus.
 * Empty query returns top items from each source in natural source order (all visible
 * actions + capped groups).
 *
 * @param {string} query
 * @returns {Promise<Array<{type: string, titleKey: string, items: PaletteItem[]}>>}
 */
export async function searchAll(query) {
    ensureSpotlightSessionListeners();

    const raw = typeof query === 'string' ? query.trim() : '';

    if (raw.includes(':') || raw.includes('：')) {
        const parsed = parseSearchQuery(raw);
        if (parsed.tags.length > 0) {
            const items = getTaggedBookmarkResults(parsed.keywords, parsed.tags);
            return items.length > 0
                ? [{ type: 'bookmark', titleKey: 'cmdPaletteGroupBookmarks', items }]
                : [];
        }
    }

    const q = raw.toLowerCase();
    const now = Date.now();
    const versions = getSpotlightSessionVersions();

    let tabEntries;
    let rlEntries;

    // Fast path when both async corpora are already warm in memory: avoid Promise.all allocation
    const tabsWarm = tabsCorpus !== null
        && tabsCorpusVersion === versions.tabs
        && (now - tabsCorpusAt) < SESSION_CORPUS_TTL_MS;
    const rlWarm = rlCorpus !== null
        && rlCorpusVersion === versions.readingList
        && (now - rlCorpusAt) < SESSION_CORPUS_TTL_MS;

    if (tabsWarm && rlWarm) {
        tabEntries = tabsCorpus;
        rlEntries = rlCorpus;
    } else {
        [tabEntries, rlEntries] = await Promise.all([
            ensureTabsCorpus(now),
            ensureReadingListCorpus(now),
        ]);
    }

    const { list: bookmarkEntries } = ensureBookmarksCorpus();
    const actionEntries = ensureActionsCorpus();
    const workspaceEntries = ensureWorkspacesCorpus();

    const stateSig = `${corpusBuildEpoch}:${versions.tabs}:${versions.bookmarks}:${versions.readingList}:${versions.workspaces}:${versions.actions}:${versions.tags}`;
    if (stateSig !== sessionQueryCacheStateSig) {
        sessionQueryCache.clear();
        sessionQueryCacheStateSig = stateSig;
    } else {
        const memoGroups = sessionQueryCache.get(q);
        if (memoGroups !== undefined) {
            return memoGroups;
        }
    }

    const actions = filterAndRankByPosition(actionEntries, q, { capWhenEmpty: false });
    const workspaces = filterAndRankByPosition(workspaceEntries, q);
    const tabs = filterAndRankByPosition(tabEntries, q);
    const bookmarks = filterAndRankByPosition(bookmarkEntries, q);
    const readingList = filterAndRankByPosition(rlEntries, q);

    const groups = [];
    if (actions.length > 0) {
        groups.push({ type: 'action', titleKey: 'cmdPaletteGroupActions', items: actions });
    }
    if (workspaces.length > 0) {
        groups.push({ type: 'workspace', titleKey: 'cmdPaletteGroupWorkspaces', items: workspaces });
    }
    if (tabs.length > 0) {
        groups.push({ type: 'tab', titleKey: 'cmdPaletteGroupTabs', items: tabs });
    }
    if (bookmarks.length > 0) {
        groups.push({ type: 'bookmark', titleKey: 'cmdPaletteGroupBookmarks', items: bookmarks });
    }
    if (readingList.length > 0) {
        groups.push({ type: 'reading-list', titleKey: 'cmdPaletteGroupReadingList', items: readingList });
    }

    if (sessionQueryCache.size >= SESSION_QUERY_CACHE_MAX) {
        const oldest = sessionQueryCache.keys().next().value;
        sessionQueryCache.delete(oldest);
    }
    sessionQueryCache.set(q, groups);
    return groups;
}

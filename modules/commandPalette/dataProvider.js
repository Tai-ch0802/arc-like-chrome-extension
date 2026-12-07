/**
 * Aggregates and ranks searchable items for the Spotlight Command Palette from five sources:
 * actions, workspaces, tabs (all windows), bookmarks (+ `tag:` scoping), and reading list.
 *
 * Maintains a session-level in-memory candidate corpus with pre-normalized lowercase fields
 * (`_lowerTitle`, `_lowerUrl`, `_domain`, `_tags`) and event-driven invalidation hooks so
 * typing consecutive characters performs zero redundant Chrome IPC round-trips.
 */
import * as state from '../stateManager.js';
import * as api from '../apiManager.js';
import * as readingListManager from '../readingListManager.js';
import * as wsManager from '../workspace/workspaceManager.js';
import * as tagManager from '../bookmark/tagManager.js';
import {
    compileSearchQueryPlan,
    extractDomain,
    bookmarkMatchesTags,
    scoreNormalizedCandidate,
    matchesAllLowerKeywords,
} from '../utils/searchUtils.js';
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

let tabsCorpus = null;
let tabsCorpusVersion = -1;
let tabsCorpusAt = 0;
let tabsQueryFnRef = null;
let tabsInFlightPromise = null;

let rlCorpus = null;
let rlCorpusVersion = -1;
let rlCorpusAt = 0;
let rlQueryFnRef = null;
let rlInFlightPromise = null;

let bookmarksCorpus = null;
let bookmarksByIdMap = null;
let bookmarksCorpusVersion = -1;
let bookmarksTagsAppliedVersion = -1;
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
 * Called on Spotlight session initialization or from unit tests.
 * @param {'all'|'tabs'|'bookmarks'|'readingList'|'workspaces'|'actions'|'tags'} [domain='all']
 */
export function invalidateSpotlightCorpus(domain = 'all') {
    invalidateSpotlightSession(domain);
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
    if (domain === 'all' || domain === 'tags') {
        bookmarksTagsAppliedVersion = -1;
    }
    if (domain === 'all' || domain === 'workspaces') {
        workspacesCorpus = null;
    }
    if (domain === 'all' || domain === 'actions') {
        actionsCorpus = null;
    }
}

/**
 * Exposes a read-only view of the indexed Spotlight corpus for unit test assertions.
 */
export function getSpotlightCorpusSnapshot() {
    return {
        tabs: tabsCorpus,
        bookmarks: bookmarksCorpus,
        readingList: rlCorpus,
        workspaces: workspacesCorpus,
        actions: actionsCorpus,
    };
}

// --- Corpus Builders ---

async function ensureTabsCorpus(now) {
    const versions = getSpotlightSessionVersions();
    const currentQueryFn = typeof chrome !== 'undefined' ? (chrome.tabs?.query || null) : null;

    if (
        tabsCorpus !== null
        && tabsCorpusVersion === versions.tabs
        && tabsQueryFnRef === currentQueryFn
        && (now - tabsCorpusAt) < SESSION_CORPUS_TTL_MS
    ) {
        return tabsCorpus;
    }

    if (tabsInFlightPromise && tabsQueryFnRef === currentQueryFn) {
        return tabsInFlightPromise;
    }

    const targetVersion = versions.tabs;
    tabsQueryFnRef = currentQueryFn;

    tabsInFlightPromise = (async () => {
        const allTabs = currentQueryFn
            ? await Promise.resolve(currentQueryFn.call(chrome.tabs, {})).catch(() => [])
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
            const domain = extractDomain(rawUrl).toLowerCase();

            indexed.push({
                id: t.id,
                order: indexed.length,
                _lowerTitle: rawTitle.toLowerCase(),
                _lowerUrl: rawUrl.toLowerCase(),
                _domain: domain,
                _tags: EMPTY_ARRAY,
                _active: Boolean(t.active),
                _windowId: t.windowId,
                _lastAccessed: typeof t.lastAccessed === 'number' ? t.lastAccessed : 0,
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

        // Only commit if not invalidated while IPC was in flight
        if (getSpotlightSessionVersions().tabs === targetVersion) {
            tabsCorpus = indexed;
            tabsCorpusVersion = targetVersion;
            tabsCorpusAt = Date.now();
        }
        tabsInFlightPromise = null;
        return indexed;
    })();

    return tabsInFlightPromise;
}

async function ensureReadingListCorpus(now) {
    const versions = getSpotlightSessionVersions();
    const currentRlFn = typeof chrome !== 'undefined' ? (chrome.readingList?.query || null) : null;

    if (
        rlCorpus !== null
        && rlCorpusVersion === versions.readingList
        && rlQueryFnRef === currentRlFn
        && (now - rlCorpusAt) < SESSION_CORPUS_TTL_MS
    ) {
        return rlCorpus;
    }

    if (rlInFlightPromise && rlQueryFnRef === currentRlFn) {
        return rlInFlightPromise;
    }

    const targetVersion = versions.readingList;
    rlQueryFnRef = currentRlFn;

    rlInFlightPromise = (async () => {
        const entries = await readingListManager.getAllEntries().catch(() => []);
        const indexed = new Array(entries.length);
        for (let i = 0; i < entries.length; i++) {
            const e = entries[i];
            const rawTitle = e.title || '';
            const rawUrl = e.url || '';
            indexed[i] = {
                order: i,
                _lowerTitle: rawTitle.toLowerCase(),
                _lowerUrl: rawUrl.toLowerCase(),
                _domain: extractDomain(rawUrl).toLowerCase(),
                _tags: EMPTY_ARRAY,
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

        if (getSpotlightSessionVersions().readingList === targetVersion) {
            rlCorpus = indexed;
            rlCorpusVersion = targetVersion;
            rlCorpusAt = Date.now();
        }
        rlInFlightPromise = null;
        return indexed;
    })();

    return rlInFlightPromise;
}

function hydrateBookmarkTagsOnCorpus(entries, byIdMap, tagVer) {
    for (let i = 0; i < entries.length; i++) {
        entries[i]._tags = EMPTY_ARRAY;
    }
    if (typeof tagManager.getAllTags === 'function' && typeof tagManager.getBookmarkIdsForTag === 'function') {
        const allTags = tagManager.getAllTags();
        if (allTags && allTags.length > 0) {
            for (let i = 0; i < allTags.length; i++) {
                const tag = allTags[i];
                const lowerTagName = (tag.name || '').toLowerCase();
                if (!lowerTagName) continue;
                const bIds = tagManager.getBookmarkIdsForTag(tag.id);
                for (let j = 0; j < bIds.length; j++) {
                    const entry = byIdMap.get(String(bIds[j]));
                    if (!entry) continue;
                    if (entry._tags === EMPTY_ARRAY) {
                        entry._tags = [lowerTagName];
                    } else if (!entry._tags.includes(lowerTagName)) {
                        entry._tags.push(lowerTagName);
                    }
                }
            }
        }
    }
    bookmarksTagsAppliedVersion = tagVer;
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
        if (bookmarksTagsAppliedVersion !== versions.tags && bookmarksByIdMap) {
            hydrateBookmarkTagsOnCorpus(bookmarksCorpus, bookmarksByIdMap, versions.tags);
        }
        return { list: bookmarksCorpus, byId: bookmarksByIdMap };
    }

    const indexed = [];
    const byId = new Map();

    for (let i = 0; i < rawCache.length; i++) {
        const b = rawCache[i];
        if (!b || b.type !== 'bookmark') continue;

        const rawTitle = b.title || '';
        const rawUrl = b.url || '';
        const lowerTitle = typeof b._lowerTitle === 'string' ? b._lowerTitle : rawTitle.toLowerCase();
        const lowerUrl = typeof b._lowerUrl === 'string' ? b._lowerUrl : rawUrl.toLowerCase();
        const lowerDomain = typeof b._domain === 'string'
            ? b._domain.toLowerCase()
            : extractDomain(rawUrl).toLowerCase();
        const strId = String(b.id);

        const entry = {
            id: strId,
            raw: b,
            order: indexed.length,
            _lowerTitle: lowerTitle,
            _lowerUrl: lowerUrl,
            _domain: lowerDomain,
            _tags: EMPTY_ARRAY,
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

    hydrateBookmarkTagsOnCorpus(indexed, byId, versions.tags);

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
            _lowerTitle: rawName.toLowerCase(),
            _lowerUrl: '',
            _domain: '',
            _tags: EMPTY_ARRAY,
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
            _lowerTitle: label.toLowerCase(),
            _lowerUrl: '',
            _domain: '',
            _tags: EMPTY_ARRAY,
            paletteItem: a,
        };
    }

    actionsCorpus = indexed;
    actionsCorpusVersion = versions.actions;
    actionsSignature = sig;
    return indexed;
}

// --- Bounded Top-K Ranking & Filtering ---

function insertTopK(top, maxK, paletteItem, score, order) {
    const len = top.length;
    if (len === maxK && score <= top[len - 1].score) {
        return;
    }
    let pos = len;
    while (pos > 0) {
        const prev = top[pos - 1];
        if (score > prev.score || (score === prev.score && order < prev.order)) {
            pos--;
        } else {
            break;
        }
    }
    if (len < maxK) {
        top.splice(pos, 0, { paletteItem, score, order });
    } else if (pos < maxK) {
        top.pop();
        top.splice(pos, 0, { paletteItem, score, order });
    }
}

function entryContainsTokens(entry, q, tokens) {
    if (tokens.length <= 1) {
        return entry._lowerTitle.includes(q) || (entry._lowerUrl.length > 0 && entry._lowerUrl.includes(q));
    }
    for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        if (!entry._lowerTitle.includes(tok) && !entry._lowerUrl.includes(tok)) {
            return false;
        }
    }
    return true;
}

function rankCorpusEntries(entries, q, tokens, { isTabGroup = false, capWhenEmpty = true, originWinId = null, now = 0 } = {}) {
    if (!q) {
        if (!capWhenEmpty) {
            const all = new Array(entries.length);
            for (let i = 0; i < entries.length; i++) all[i] = entries[i].paletteItem;
            return all;
        }

        if (isTabGroup && entries.length > 1) {
            // Check whether any tab carries active / origin-window / recency signal
            let hasContextSignal = false;
            for (let i = 0; i < entries.length; i++) {
                const e = entries[i];
                if (e._active || e._lastAccessed > 0 || (originWinId !== null && e._windowId === originWinId)) {
                    hasContextSignal = true;
                    break;
                }
            }
            if (hasContextSignal) {
                const top = [];
                for (let i = 0; i < entries.length; i++) {
                    const e = entries[i];
                    let ctxScore = 1;
                    if (originWinId !== null && e._windowId === originWinId) ctxScore += 100;
                    if (e._active) ctxScore += 200;
                    if (e._lastAccessed > 0) {
                        const ageMs = Math.max(0, now - e._lastAccessed);
                        if (ageMs <= 5 * 60 * 1000) ctxScore += 50;
                        else if (ageMs <= 60 * 60 * 1000) ctxScore += 20;
                    }
                    insertTopK(top, MAX_RESULTS_PER_GROUP, e.paletteItem, ctxScore, i);
                }
                return top.map((x) => x.paletteItem);
            }
        }

        const count = Math.min(entries.length, MAX_RESULTS_PER_GROUP);
        const out = new Array(count);
        for (let i = 0; i < count; i++) out[i] = entries[i].paletteItem;
        return out;
    }

    const maxBonus = isTabGroup ? 51 : 0;
    let candidatePool = entries;
    const prevNarrow = prefixNarrowCache.get(entries);
    if (
        tokens.length === 1
        && prevNarrow
        && q.length > prevNarrow.prefix.length
        && q.startsWith(prevNarrow.prefix)
    ) {
        candidatePool = prevNarrow.subset;
    }

    const matchedSubset = (tokens.length === 1 && entries.length >= 32) ? [] : null;
    const top = [];

    for (let i = 0; i < candidatePool.length; i++) {
        const entry = candidatePool[i];
        if (!entryContainsTokens(entry, q, tokens)) continue;
        if (matchedSubset) matchedSubset.push(entry);

        const minBaseRequired = top.length === MAX_RESULTS_PER_GROUP
            ? Math.max(0, top[MAX_RESULTS_PER_GROUP - 1].score - maxBonus)
            : 0;

        let score = scoreNormalizedCandidate(
            q,
            tokens,
            entry._lowerTitle,
            entry._domain,
            entry._lowerUrl,
            minBaseRequired
        );
        if (score <= 0) continue;

        if (isTabGroup) {
            if (entry._active) score += 25;
            if (originWinId !== null && entry._windowId === originWinId) score += 12;
            if (entry._lastAccessed > 0) {
                const ageMs = Math.max(0, now - entry._lastAccessed);
                if (ageMs <= 5 * 60 * 1000) score += 14;
                else if (ageMs <= 60 * 60 * 1000) score += 7;
            }
        }

        const order = entry.order !== undefined ? entry.order : i;
        insertTopK(top, MAX_RESULTS_PER_GROUP, entry.paletteItem, score, order);
    }

    if (matchedSubset) {
        prefixNarrowCache.set(entries, { prefix: q, subset: matchedSubset });
    }

    const out = new Array(top.length);
    for (let i = 0; i < top.length; i++) out[i] = top[i].paletteItem;
    return out;
}

/**
 * `tag:` query bookmark results (AND semantics: all required tags + all keywords).
 * Uses `tagManager` inverted lookup into `bookmarksByIdMap` for O(#tagged) speed
 * while staying live against in-memory tag edits.
 */
function getTaggedBookmarkResults(keywords, tags) {
    const { list, byId } = ensureBookmarksCorpus();
    if (list.length === 0) return [];

    const joinedKeywords = keywords.join(' ');
    const now = Date.now();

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
                    const kw = keywords[k];
                    if (!entry._lowerTitle.includes(kw) && !entry._lowerUrl.includes(kw)) {
                        allMatch = false;
                        break;
                    }
                }
                if (!allMatch) continue;
            }
            matchedEntries.push(entry);
        }

        // Preserve original bookmark tree order (or rank by relevance when keywords exist)
        matchedEntries.sort((a, b) => a.order - b.order);
        if (keywords.length === 0) {
            return matchedEntries.slice(0, MAX_RESULTS_PER_GROUP).map((e) => e.paletteItem);
        }

        const top = [];
        for (let i = 0; i < matchedEntries.length; i++) {
            const e = matchedEntries[i];
            const score = scoreNormalizedCandidate(
                joinedKeywords,
                keywords,
                e._lowerTitle,
                e._domain,
                e._lowerUrl,
                0
            ) || 1;
            insertTopK(top, MAX_RESULTS_PER_GROUP, e.paletteItem, score, e.order);
        }
        return top.map((x) => x.paletteItem);
    }

    // Fallback when only getTagsForBookmark is mocked
    const out = [];
    for (let i = 0; i < list.length; i++) {
        const entry = list[i];
        const tagNames = tagManager.getTagsForBookmark(entry.id).map((t) => t.name);
        if (!bookmarkMatchesTags(tagNames, tags)) continue;
        if (keywords.length > 0 && !matchesAllLowerKeywords(`${entry._lowerTitle} ${entry._lowerUrl}`, keywords)) {
            continue;
        }
        out.push(entry.paletteItem);
        if (out.length >= MAX_RESULTS_PER_GROUP) break;
    }
    return out;
}

/**
 * Searches all Spotlight sources for the given query using the session-cached corpus.
 * Empty query returns guided top items from each source (all visible actions + capped groups).
 *
 * @param {string} query
 * @returns {Promise<Array<{type: string, titleKey: string, items: PaletteItem[]}>>}
 */
export async function searchAll(query) {
    ensureSpotlightSessionListeners();

    const plan = compileSearchQueryPlan(query || '');
    if (plan.hasTags) {
        const items = getTaggedBookmarkResults(plan.uniqueKeywords, plan.tags);
        return items.length > 0
            ? [{ type: 'bookmark', titleKey: 'cmdPaletteGroupBookmarks', items }]
            : [];
    }

    const q = plan.lowerQuery;
    const tokens = plan.uniqueKeywords;
    const now = Date.now();
    const originWinId = getOriginWindowId();

    // Fast path when both async corpora are already warm in memory: avoid Promise.all allocation!
    const versions = getSpotlightSessionVersions();
    const currentTabsFn = typeof chrome !== 'undefined' ? (chrome.tabs?.query || null) : null;
    const currentRlFn = typeof chrome !== 'undefined' ? (chrome.readingList?.query || null) : null;

    let tabEntries;
    let rlEntries;

    const tabsWarm = tabsCorpus !== null
        && tabsCorpusVersion === versions.tabs
        && tabsQueryFnRef === currentTabsFn
        && (now - tabsCorpusAt) < SESSION_CORPUS_TTL_MS;
    const rlWarm = rlCorpus !== null
        && rlCorpusVersion === versions.readingList
        && rlQueryFnRef === currentRlFn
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

    const stateSig = `${versions.tabs}:${versions.bookmarks}:${versions.readingList}:${versions.workspaces}:${versions.actions}:${versions.tags}:${originWinId ?? 'n'}:${tabEntries.length}:${bookmarkEntries.length}:${rlEntries.length}:${ workspacesSignature}:${actionsSignature}`;
    if (stateSig !== sessionQueryCacheStateSig) {
        sessionQueryCache.clear();
        sessionQueryCacheStateSig = stateSig;
    } else {
        const memoGroups = sessionQueryCache.get(plan.trimmed);
        if (memoGroups !== undefined) {
            return memoGroups;
        }
    }

    const actions = rankCorpusEntries(actionEntries, q, tokens, { capWhenEmpty: false, now });
    const workspaces = rankCorpusEntries(workspaceEntries, q, tokens, { now });
    const tabs = rankCorpusEntries(tabEntries, q, tokens, { isTabGroup: true, originWinId, now });
    const bookmarks = rankCorpusEntries(bookmarkEntries, q, tokens, { now });
    const readingList = rankCorpusEntries(rlEntries, q, tokens, { now });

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
    sessionQueryCache.set(plan.trimmed, groups);
    return groups;
}

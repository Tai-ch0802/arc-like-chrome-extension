import { getStorage, setStorage, getAllWindows, isTabGroupingAvailable as isTabGroupingAvailableAsync } from './apiManager.js';
import { getPrefsLike, setPrefsFromObject } from './prefs/prefsStore.js';
import { filterBookmarksUnderFolder } from './bookmark/bookmarkUtils.js';

// --- Smart Auto-Grouping Undo State ---

let lastAutoGroupState = {
  canUndo: false,
  timestamp: null,
  affectedTabs: [], // 被移動的分頁 ID 陣列
  createdGroups: [] // 新建的群組 ID 陣列
};

export function setLastAutoGroupState(state) {
  lastAutoGroupState = {
    canUndo: true,
    timestamp: Date.now(),
    affectedTabs: state.affectedTabs || [],
    createdGroups: state.createdGroups || []
  };
}

export function getLastAutoGroupState() {
  return lastAutoGroupState;
}

export function clearLastAutoGroupState() {
  lastAutoGroupState = {
    canUndo: false,
    timestamp: null,
    affectedTabs: [],
    createdGroups: []
  };
}

// --- UI State Management Module (O(1) Folder Expansion Set) ---

const expandedBookmarkFolders = new Set();

export const isFolderExpanded = (folderId) => expandedBookmarkFolders.has(String(folderId));

export const isFolderOpen = isFolderExpanded;

export const addExpandedFolder = (folderId) => {
  const key = String(folderId);
  if (expandedBookmarkFolders.has(key)) return false;
  expandedBookmarkFolders.add(key);
  return true;
};

export const removeExpandedFolder = (folderId) => expandedBookmarkFolders.delete(String(folderId));

export const setFolderOpen = (folderId, isOpen) => {
  return isOpen ? addExpandedFolder(folderId) : removeExpandedFolder(folderId);
};

export const clearExpandedFolders = () => expandedBookmarkFolders.clear();


// --- Window Naming State ---

const WINDOW_NAMES_STORAGE_KEY = 'windowNames';
let windowNames = {}; // In-memory cache of { windowId: "Custom Name" }

/**
 * Loads the window names mapping from chrome.storage.local into the in-memory cache.
 */
export async function initWindowNames() {
  const result = await getStorage('local', [WINDOW_NAMES_STORAGE_KEY]);
  windowNames = result[WINDOW_NAMES_STORAGE_KEY] || {};
}

/**
 * Saves the in-memory window names mapping to chrome.storage.local.
 * @private
 */
function _saveWindowNames() {
  return setStorage('local', { [WINDOW_NAMES_STORAGE_KEY]: windowNames });
}

/**
 * Gets the custom name for a specific window.
 * @param {number} windowId
 * @returns {string|undefined}
 */
export function getWindowName(windowId) {
  return windowNames[windowId];
}

/**
 * Sets the custom name for a specific window.
 * Avoids redundant storage writes if the effective value did not change.
 * @param {number} windowId
 * @param {string} name
 */
export async function setWindowName(windowId, name) {
  const trimmed = name ? name.trim() : '';
  if (trimmed.length > 0) {
    if (windowNames[windowId] === trimmed) return;
    windowNames[windowId] = trimmed;
  } else {
    if (!(windowId in windowNames)) return;
    delete windowNames[windowId];
  }
  await _saveWindowNames();
}

/**
 * Removes the custom name for a specific window.
 * @param {number} windowId
 */
export async function removeWindowName(windowId) {
  if (windowNames[windowId]) {
    delete windowNames[windowId];
    await _saveWindowNames();
  }
}

/**
 * Prunes window names that correspond to non-existent windows.
 */
export async function pruneWindowNames() {
  const allWindows = await getAllWindows();
  const activeWindowIds = new Set(allWindows.map(w => w.id.toString()));

  let changed = false;
  Object.keys(windowNames).forEach(storedId => {
    if (!activeWindowIds.has(storedId.toString())) {
      delete windowNames[storedId];
      changed = true;
    }
  });

  if (changed) {
    await _saveWindowNames();
  }
}

// --- Reading List Visibility State ---

const READING_LIST_VISIBLE_KEY = 'readingListVisible';
let readingListVisible = true; // Default to visible
let readingListVisibleHydrated = false;

/**
 * Loads the Reading List visibility state from prefsStore.
 * @returns {Promise<boolean>} The visibility state.
 */
export async function initReadingListVisibility() {
  const result = await getPrefsLike([READING_LIST_VISIBLE_KEY]);
  readingListVisible = result[READING_LIST_VISIBLE_KEY] !== false; // Default true if not set
  readingListVisibleHydrated = true;
  return readingListVisible;
}

/**
 * Gets the current Reading List visibility state from in-memory cache.
 * @returns {boolean} True if Reading List should be visible.
 */
export function isReadingListVisible() {
  return readingListVisible;
}

/**
 * Sets the Reading List visibility state.
 * @param {boolean} visible - Whether the Reading List should be visible.
 */
export async function setReadingListVisible(visible) {
  if (readingListVisibleHydrated && readingListVisible === visible) return;
  readingListVisible = visible;
  readingListVisibleHydrated = true;
  await setPrefsFromObject({ [READING_LIST_VISIBLE_KEY]: visible });
}

// --- Newswire Visibility State (BASE-016 N1) ---

const NEWSWIRE_VISIBLE_KEY = 'newswireVisible';
let newswireVisible = true; // Default to visible
let newswireVisibleHydrated = false;

/**
 * Loads the Newswire section visibility state from prefsStore.
 * @returns {Promise<boolean>} The visibility state.
 */
export async function initNewswireVisibility() {
  const result = await getPrefsLike([NEWSWIRE_VISIBLE_KEY]);
  newswireVisible = result[NEWSWIRE_VISIBLE_KEY] !== false; // Default true if not set
  newswireVisibleHydrated = true;
  return newswireVisible;
}

/**
 * Gets the current Newswire visibility state from in-memory cache.
 * @returns {boolean} True if the Newswire section should be visible.
 */
export function isNewswireVisible() {
  return newswireVisible;
}

/**
 * Sets the Newswire visibility state.
 * @param {boolean} visible - Whether the Newswire section should be visible.
 */
export async function setNewswireVisible(visible) {
  if (newswireVisibleHydrated && newswireVisible === visible) return;
  newswireVisible = visible;
  newswireVisibleHydrated = true;
  await setPrefsFromObject({ [NEWSWIRE_VISIBLE_KEY]: visible });
}

// --- Browser capability: tab grouping (ISSUE-257) ---

let tabGroupingAvailable = true; // Default: assume supported until observed otherwise

/**
 * Loads whether this browser can create tab groups (false once apiManager's
 * guard recorded the per-device `tabGroupsUnsupported` flag, e.g. on Dia).
 * Synchronous readers (renderers, context menu, Spotlight) use the cached value.
 * @returns {Promise<boolean>}
 */
export async function initTabGroupingAvailability() {
  tabGroupingAvailable = await isTabGroupingAvailableAsync();
  return tabGroupingAvailable;
}

/** @returns {boolean} cached capability; true until initTabGroupingAvailability() says otherwise. */
export function isTabGroupingAvailable() {
  return tabGroupingAvailable;
}

// --- AI Grouping Visibility State ---

const AI_GROUPING_VISIBLE_KEY = 'aiGroupingVisible';
let aiGroupingVisible = true; // Default to visible
let aiGroupingVisibleHydrated = false;

/**
 * Loads the AI Grouping visibility state from prefsStore.
 * @returns {Promise<boolean>} The visibility state.
 */
export async function initAiGroupingVisibility() {
  const result = await getPrefsLike([AI_GROUPING_VISIBLE_KEY]);
  aiGroupingVisible = result[AI_GROUPING_VISIBLE_KEY] !== false; // Default true if not set
  aiGroupingVisibleHydrated = true;
  return aiGroupingVisible;
}

/**
 * Gets the current AI Grouping visibility state from in-memory cache.
 * @returns {boolean} True if AI Grouping should be visible.
 */
export function isAiGroupingVisible() {
  return aiGroupingVisible;
}

/**
 * Sets the AI Grouping visibility state.
 * @param {boolean} visible - Whether the AI Grouping should be visible.
 */
export async function setAiGroupingVisible(visible) {
  if (aiGroupingVisibleHydrated && aiGroupingVisible === visible) return;
  aiGroupingVisible = visible;
  aiGroupingVisibleHydrated = true;
  await setPrefsFromObject({ [AI_GROUPING_VISIBLE_KEY]: visible });
}

// --- AI Auto Group Naming State ---

const AI_AUTO_NAMING_KEY = 'aiAutoNamingEnabled';
let aiAutoNamingEnabled = true; // Default to enabled
let aiAutoNamingHydrated = false;

/**
 * Loads the AI Auto Naming state from prefsStore.
 * @returns {Promise<boolean>}
 */
export async function initAiAutoNaming() {
  const result = await getPrefsLike([AI_AUTO_NAMING_KEY]);
  aiAutoNamingEnabled = result[AI_AUTO_NAMING_KEY] !== false; // Default true if not set
  aiAutoNamingHydrated = true;
  return aiAutoNamingEnabled;
}

export function isAiAutoNamingEnabled() {
  return aiAutoNamingEnabled;
}

export async function setAiAutoNamingEnabled(enabled) {
  if (aiAutoNamingHydrated && aiAutoNamingEnabled === enabled) return;
  aiAutoNamingEnabled = enabled;
  aiAutoNamingHydrated = true;
  await setPrefsFromObject({ [AI_AUTO_NAMING_KEY]: enabled });
}

// --- AI Cleanup Suggestion Visibility State ---

const AI_CLEANUP_VISIBLE_KEY = 'aiCleanupVisible';
let aiCleanupVisible = true; // Default to visible
let aiCleanupVisibleHydrated = false;

export async function initAiCleanupVisibility() {
  const result = await getPrefsLike([AI_CLEANUP_VISIBLE_KEY]);
  aiCleanupVisible = result[AI_CLEANUP_VISIBLE_KEY] !== false;
  aiCleanupVisibleHydrated = true;
  return aiCleanupVisible;
}

export function isAiCleanupVisible() {
  return aiCleanupVisible;
}

export async function setAiCleanupVisible(visible) {
  if (aiCleanupVisibleHydrated && aiCleanupVisible === visible) return;
  aiCleanupVisible = visible;
  aiCleanupVisibleHydrated = true;
  await setPrefsFromObject({ [AI_CLEANUP_VISIBLE_KEY]: visible });
}

// --- Page Reader Visibility State ---

const PAGE_READER_VISIBLE_KEY = 'pageReaderVisible';
let pageReaderVisible = true; // Default to visible
let pageReaderVisibleHydrated = false;

/**
 * Loads the Page Reader visibility state from prefsStore.
 * @returns {Promise<boolean>} The visibility state.
 */
export async function initPageReaderVisibility() {
  const result = await getPrefsLike([PAGE_READER_VISIBLE_KEY]);
  pageReaderVisible = result[PAGE_READER_VISIBLE_KEY] !== false; // Default true if not set
  pageReaderVisibleHydrated = true;
  return pageReaderVisible;
}

/**
 * Gets the current Page Reader visibility state from in-memory cache.
 * @returns {boolean} True if the Page Reader button should be visible.
 */
export function isPageReaderVisible() {
  return pageReaderVisible;
}

/**
 * Sets the Page Reader visibility state.
 * @param {boolean} visible - Whether the Page Reader button should be visible.
 */
export async function setPageReaderVisible(visible) {
  if (pageReaderVisibleHydrated && pageReaderVisible === visible) return;
  pageReaderVisible = visible;
  pageReaderVisibleHydrated = true;
  await setPrefsFromObject({ [PAGE_READER_VISIBLE_KEY]: visible });
}

// --- Hover Summarize State ---

const HOVER_SUMMARIZE_KEY = 'hoverSummarizeEnabled';
let hoverSummarizeEnabled = true; // Default to enabled
let hoverSummarizeHydrated = false;

/**
 * Loads the Hover Summarize state from prefsStore.
 * @returns {Promise<boolean>} The enabled state.
 */
export async function initHoverSummarize() {
  const result = await getPrefsLike([HOVER_SUMMARIZE_KEY]);
  hoverSummarizeEnabled = result[HOVER_SUMMARIZE_KEY] !== false; // Default true if not set
  hoverSummarizeHydrated = true;
  return hoverSummarizeEnabled;
}

/**
 * Gets the current Hover Summarize enabled state.
 * @returns {boolean}
 */
export function isHoverSummarizeEnabled() {
  return hoverSummarizeEnabled;
}

/**
 * Sets the Hover Summarize enabled state.
 * @param {boolean} enabled
 */
export async function setHoverSummarizeEnabled(enabled) {
  if (hoverSummarizeHydrated && hoverSummarizeEnabled === enabled) return;
  hoverSummarizeEnabled = enabled;
  hoverSummarizeHydrated = true;
  await setPrefsFromObject({ [HOVER_SUMMARIZE_KEY]: enabled });
}

// --- Reading List Summary Memory State ---

const READING_LIST_SUMMARY_KEY = 'readingListSummaryEnabled';
let readingListSummaryEnabled = true; // Default to enabled
let readingListSummaryHydrated = false;

export async function initReadingListSummary() {
  const result = await getPrefsLike([READING_LIST_SUMMARY_KEY]);
  readingListSummaryEnabled = result[READING_LIST_SUMMARY_KEY] !== false;
  readingListSummaryHydrated = true;
  return readingListSummaryEnabled;
}

export function isReadingListSummaryEnabled() {
  return readingListSummaryEnabled;
}

export async function setReadingListSummaryEnabled(enabled) {
  if (readingListSummaryHydrated && readingListSummaryEnabled === enabled) return;
  readingListSummaryEnabled = enabled;
  readingListSummaryHydrated = true;
  await setPrefsFromObject({ [READING_LIST_SUMMARY_KEY]: enabled });
}

// --- UI Language Override State ---

const UI_LANGUAGE_KEY = 'uiLanguage';
let uiLanguage = 'auto'; // Default to 'auto' (follow browser)
let uiLanguageHydrated = false;

/**
 * Loads the UI language override state from prefsStore.
 * @returns {Promise<string>} The configured UI language code.
 */
export async function initUiLanguage() {
  const result = await getPrefsLike([UI_LANGUAGE_KEY]);
  uiLanguage = result[UI_LANGUAGE_KEY] || 'auto';
  uiLanguageHydrated = true;
  return uiLanguage;
}

/**
 * Gets the current UI language override state from in-memory cache.
 * @returns {string} The configured UI language code.
 */
export function getUiLanguage() {
  return uiLanguage;
}

/**
 * Sets the UI language override state.
 * @param {string} lang - The language code (e.g., 'en', 'zh_TW', 'auto').
 */
export async function setUiLanguage(lang) {
  if (uiLanguageHydrated && uiLanguage === lang) return;
  uiLanguage = lang;
  uiLanguageHydrated = true;
  await setPrefsFromObject({ [UI_LANGUAGE_KEY]: lang });
}

// --- Bookmark-Tab Linking State (O(1) Synchronized Dual Indexes) ---

const LINKED_TABS_STORAGE_KEY = 'linkedTabs';
/** @type {Object<string, number[]>} Persisted schema: { bookmarkId: [tabId1, tabId2, ...] } */
let linkedTabs = {};
/** @type {Map<string, Set<number>>} O(1) forward index: bookmarkId -> Set<tabId> */
let bookmarkToTabsMap = new Map();
/** @type {Map<number, Set<string>>} O(1) reverse index: tabId -> Set<bookmarkId> */
let tabToBookmarksMap = new Map();

/**
 * Rebuilds the synchronized O(1) forward and reverse Maps from `linkedTabs`.
 * @private
 */
function _rebuildLinkedTabIndexes() {
  bookmarkToTabsMap = new Map();
  tabToBookmarksMap = new Map();
  const normalizedObj = {};

  for (const rawBookmarkId in linkedTabs) {
    if (!Object.prototype.hasOwnProperty.call(linkedTabs, rawBookmarkId)) continue;
    const rawList = linkedTabs[rawBookmarkId];
    if (!Array.isArray(rawList) || rawList.length === 0) continue;

    const bookmarkId = String(rawBookmarkId);
    let tabSet = bookmarkToTabsMap.get(bookmarkId);
    if (!tabSet) {
      tabSet = new Set();
      bookmarkToTabsMap.set(bookmarkId, tabSet);
    }

    for (let i = 0; i < rawList.length; i++) {
      const tabId = Number(rawList[i]);
      if (Number.isNaN(tabId)) continue;
      tabSet.add(tabId);

      let bSet = tabToBookmarksMap.get(tabId);
      if (!bSet) {
        bSet = new Set();
        tabToBookmarksMap.set(tabId, bSet);
      }
      bSet.add(bookmarkId);
    }

    if (tabSet.size > 0) {
      normalizedObj[bookmarkId] = Array.from(tabSet);
    } else {
      bookmarkToTabsMap.delete(bookmarkId);
    }
  }

  linkedTabs = normalizedObj;
}

/**
 * Loads the linked tabs mapping from chrome.storage.local into the in-memory cache
 * and synchronizes O(1) lookup indexes.
 */
export async function initLinkedTabs() {
  const result = await getStorage('local', [LINKED_TABS_STORAGE_KEY]);
  linkedTabs = result[LINKED_TABS_STORAGE_KEY] || {};
  _rebuildLinkedTabIndexes();
}

/**
 * Saves the in-memory linked tabs mapping to chrome.storage.local.
 * @private
 */
function _saveLinkedTabs() {
  return setStorage('local', { [LINKED_TABS_STORAGE_KEY]: linkedTabs });
}

/**
 * Associates a tab with a bookmark in O(1).
 * Short-circuits without touching storage if the link already exists.
 * @param {string} bookmarkId - The ID of the bookmark.
 * @param {number} tabId - The ID of the tab.
 * @returns {Promise<boolean>} True if mutated, false if already linked.
 */
export async function addLinkedTab(bookmarkId, tabId) {
  const bKey = String(bookmarkId);
  const tId = Number(tabId);
  if (Number.isNaN(tId)) return false;

  let tabSet = bookmarkToTabsMap.get(bKey);
  if (tabSet && tabSet.has(tId)) {
    return false;
  }

  if (!tabSet) {
    tabSet = new Set();
    bookmarkToTabsMap.set(bKey, tabSet);
  }
  tabSet.add(tId);

  let bSet = tabToBookmarksMap.get(tId);
  if (!bSet) {
    bSet = new Set();
    tabToBookmarksMap.set(tId, bSet);
  }
  bSet.add(bKey);

  if (!linkedTabs[bKey]) {
    linkedTabs[bKey] = [tId];
  } else {
    linkedTabs[bKey].push(tId);
  }

  await _saveLinkedTabs();
  return true;
}

/**
 * Removes a tab's link association(s) by its ID in O(1).
 * Short-circuits without calling chrome.storage when no link existed for that tabId.
 * @param {number} tabId - The ID of the tab to remove.
 * @returns {Promise<boolean>} True if at least one link was removed, false if no-op.
 */
export async function removeLinkedTabByTabId(tabId) {
  const tId = Number(tabId);
  const bSet = tabToBookmarksMap.get(tId);
  if (!bSet || bSet.size === 0) {
    return false;
  }

  for (const bKey of bSet) {
    const tabSet = bookmarkToTabsMap.get(bKey);
    if (tabSet) {
      tabSet.delete(tId);
      if (tabSet.size === 0) {
        bookmarkToTabsMap.delete(bKey);
        delete linkedTabs[bKey];
      } else {
        linkedTabs[bKey] = Array.from(tabSet);
      }
    } else {
      delete linkedTabs[bKey];
    }
  }

  tabToBookmarksMap.delete(tId);
  await _saveLinkedTabs();
  return true;
}

/**
 * Removes all tab links associated with a specific bookmark in O(1).
 * Short-circuits without calling chrome.storage when no link existed for that bookmarkId.
 * @param {string} bookmarkId - The ID of the bookmark.
 * @returns {Promise<boolean>} True if links were removed, false if no-op.
 */
export async function removeLinksByBookmarkId(bookmarkId) {
  const bKey = String(bookmarkId);
  const tabSet = bookmarkToTabsMap.get(bKey);
  if (!tabSet || tabSet.size === 0) {
    return false;
  }

  for (const tId of tabSet) {
    const bSet = tabToBookmarksMap.get(tId);
    if (bSet) {
      bSet.delete(bKey);
      if (bSet.size === 0) {
        tabToBookmarksMap.delete(tId);
      }
    }
  }

  bookmarkToTabsMap.delete(bKey);
  delete linkedTabs[bKey];
  await _saveLinkedTabs();
  return true;
}

/**
 * Retrieves all tab IDs linked to a specific bookmark in O(1).
 * @param {string} bookmarkId - The ID of the bookmark.
 * @returns {number[]} An array of tab IDs, or an empty array if none.
 */
export const getLinkedTabsByBookmarkId = (bookmarkId) => {
  return linkedTabs[String(bookmarkId)] || [];
};

/**
 * Retrieves the primary (first) tab ID linked to a specific bookmark in O(1).
 * @param {string} bookmarkId - The ID of the bookmark.
 * @returns {number|null} The linked tab ID, or null if none.
 */
export const getTabIdForBookmark = (bookmarkId) => {
  const list = linkedTabs[String(bookmarkId)];
  return (list && list.length > 0) ? list[0] : null;
};

/**
 * Finds the bookmark ID associated with a given tab ID in O(1) using the reverse index.
 * @param {number} tabId - The ID of the tab.
 * @returns {string|null} The bookmark ID, or null if not found.
 */
export const getBookmarkIdByTabId = (tabId) => {
  const bSet = tabToBookmarksMap.get(Number(tabId));
  if (!bSet || bSet.size === 0) return null;
  if (bSet.size === 1) return bSet.values().next().value;
  let latest = null;
  for (const bId of bSet) latest = bId;
  return latest;
};

/**
 * Retrieves all bookmark IDs linked to a given tab ID in O(1) using the reverse index.
 * @param {number} tabId - The ID of the tab.
 * @returns {string[]} Array of bookmark IDs linked to this tab.
 */
export const getBookmarkIdsForTab = (tabId) => {
  const bSet = tabToBookmarksMap.get(Number(tabId));
  return bSet ? Array.from(bSet) : [];
};

/**
 * Returns the entire linked tabs object.
 * @returns {Object} The linked tabs mapping.
 */
export const getAllLinkedTabs = () => {
  return linkedTabs;
};


// --- Bookmark Search Cache & O(1) URL / ID Indexes ---

const BOOKMARK_CACHE_KEY = 'arc_sidebar_bookmark_cache';
let bookmarkCache = []; // In-memory cache: [{ id, title, url, parentId, type, path }, ...] with non-enumerable _lowerTitle, _lowerUrl, _domain
let bookmarkTreeCache = null; // In-memory cache of the full tree structure
/** @type {Map<string, Object>} O(1) ID index: bookmarkId -> cache entry */
let bookmarkByIdMap = new Map();
/** @type {Map<string, Set<string>>} O(1) URL index: normalizedUrl -> Set<bookmarkId> */
let urlToBookmarkIdsMap = new Map();
// Tracks whether the cache key was ever observed in storage. Distinguishes
// "first install" from "user with zero bookmarks" (both have length 0).
let bookmarkCacheInitialized = false;

/**
 * Fast hostname extraction from a lowercased URL string without allocating `new URL()`
 * on standard http(s) URLs. Falls back to `new URL()` for uncommon schemes / credentials / IPv6.
 * @param {string} lowerUrl
 * @param {string} rawUrl
 * @returns {string}
 */
function extractFastDomain(lowerUrl, rawUrl) {
  if (!lowerUrl) return '';
  let start = -1;
  if (lowerUrl.startsWith('https://')) start = 8;
  else if (lowerUrl.startsWith('http://')) start = 7;

  if (start !== -1) {
    let end = lowerUrl.length;
    for (let i = start; i < end; i++) {
      const ch = lowerUrl.charCodeAt(i);
      // '/' = 47, '?' = 63, '#' = 35
      if (ch === 47 || ch === 63 || ch === 35) {
        end = i;
        break;
      }
    }
    const hostPort = lowerUrl.slice(start, end);
    if (hostPort && !hostPort.includes('@') && !hostPort.includes('[') && !hostPort.includes(' ')) {
      const colonIdx = hostPort.indexOf(':');
      const host = colonIdx === -1 ? hostPort : hostPort.slice(0, colonIdx);
      if (host) return host;
    }
  }

  try {
    return new URL(rawUrl || lowerUrl).hostname.toLowerCase();
  } catch {
    const match = lowerUrl.match(/^(?:https?:\/\/)?([^/:?#]+)/);
    return match ? match[1] : '';
  }
}

/**
 * Normalizes a URL for O(1) bookmark/tab URL matching:
 * lowercases scheme & host, strips `#fragment`, drops trailing slash on non-root paths,
 * and preserves query parameters.
 * @param {string} rawUrl
 * @returns {string}
 */
export function normalizeBookmarkUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';

  const hashIdx = trimmed.indexOf('#');
  const noHash = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);

  let protoLen = 0;
  if (noHash.length >= 8 && noHash.slice(0, 8).toLowerCase() === 'https://') {
    protoLen = 8;
  } else if (noHash.length >= 7 && noHash.slice(0, 7).toLowerCase() === 'http://') {
    protoLen = 7;
  }

  if (protoLen > 0) {
    let hostEnd = noHash.length;
    for (let i = protoLen; i < hostEnd; i++) {
      const ch = noHash.charCodeAt(i);
      if (ch === 47 || ch === 63) { // '/' or '?'
        hostEnd = i;
        break;
      }
    }
    const hostPart = noHash.slice(protoLen, hostEnd);
    if (hostPart && !hostPart.includes('@') && !hostPart.includes('[') && !hostPart.includes(' ')) {
      const schemeHost = noHash.slice(0, hostEnd).toLowerCase();
      const rest = noHash.slice(hostEnd);
      if (!rest) return `${schemeHost}/`;
      const qIdx = rest.indexOf('?');
      let path = qIdx === -1 ? rest : rest.slice(0, qIdx);
      const search = qIdx === -1 ? '' : rest.slice(qIdx);
      if (!path) path = '/';
      else if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
      return `${schemeHost}${path}${search}`;
    }
  }

  try {
    const u = new URL(trimmed);
    let path = u.pathname;
    if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
    return `${u.protocol}//${u.hostname.toLowerCase()}${path}${u.search}`;
  } catch {
    return trimmed;
  }
}

/**
 * Attaches non-enumerable pre-computed lowercase fields (`_lowerTitle`, `_lowerUrl`, `_domain`)
 * to an in-memory bookmark cache item and indexes it in `bookmarkByIdMap` & `urlToBookmarkIdsMap`.
 * Non-enumerable descriptors keep `Object.keys` / `JSON.stringify` / persisted schema 100% unchanged.
 * @param {Array<Object>} rawEntries
 * @returns {Array<Object>}
 */
function _hydrateAndIndexBookmarkCache(rawEntries) {
  const hydrated = new Array(rawEntries.length);
  const nextById = new Map();
  const nextByUrl = new Map();

  for (let i = 0; i < rawEntries.length; i++) {
    const src = rawEntries[i];
    const title = src.title || '';
    const url = src.url || null;
    const entry = {
      id: src.id,
      title,
      url,
      parentId: src.parentId,
      type: src.type,
      path: Array.isArray(src.path) ? [...src.path] : []
    };

    const lowerTitle = title.toLowerCase();
    const lowerUrl = url ? url.toLowerCase() : '';
    const domain = url ? extractFastDomain(lowerUrl, url) : '';

    Object.defineProperties(entry, {
      _lowerTitle: { value: lowerTitle, writable: true, configurable: true, enumerable: false },
      _lowerUrl: { value: lowerUrl, writable: true, configurable: true, enumerable: false },
      _domain: { value: domain, writable: true, configurable: true, enumerable: false },
    });

    hydrated[i] = entry;

    const idKey = String(entry.id);
    nextById.set(idKey, entry);

    if (entry.type === 'bookmark' && url) {
      const normUrl = normalizeBookmarkUrl(url);
      if (normUrl) {
        let idSet = nextByUrl.get(normUrl);
        if (!idSet) {
          idSet = new Set();
          nextByUrl.set(normUrl, idSet);
        }
        idSet.add(idKey);
      }
    }
  }

  bookmarkByIdMap = nextById;
  urlToBookmarkIdsMap = nextByUrl;
  return hydrated;
}

/**
 * Fetches the Chrome bookmark tree supporting both callback-style (with `chrome.runtime.lastError`)
 * and Promise-style APIs/mocks.
 * @returns {Promise<Array>}
 */
export function fetchBookmarkTree() {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (res) => {
      if (settled) return;
      settled = true;
      const lastErr = typeof chrome !== 'undefined' && chrome?.runtime?.lastError;
      if (lastErr) {
        reject(new Error(lastErr.message || String(lastErr)));
        return;
      }
      resolve(res);
    };
    try {
      const maybePromise = chrome.bookmarks.getTree(done);
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(done, (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
      }
    } catch (err) {
      if (!settled) {
        settled = true;
        reject(err);
      }
    }
  });
}

/**
 * Flattens a bookmark tree into a clean serializable array with path information.
 * @param {Array} nodes - Bookmark tree nodes.
 * @param {Array} pathStack - Current path stack (folder names).
 * @param {Array} result - Accumulator array.
 * @returns {Array} Flat array of clean persisted bookmark items.
 */
function flattenBookmarkTree(nodes, pathStack = [], result = []) {
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.url) {
      result.push({
        id: node.id,
        title: node.title || '',
        url: node.url,
        parentId: node.parentId,
        type: 'bookmark',
        path: [...pathStack]
      });
    } else if (node.children) {
      result.push({
        id: node.id,
        title: node.title || '',
        url: null,
        parentId: node.parentId,
        type: 'folder',
        path: [...pathStack]
      });
      pathStack.push(node.title);
      flattenBookmarkTree(node.children, pathStack, result);
      pathStack.pop();
    }
  }
  return result;
}

/**
 * Builds the bookmark cache from the Chrome bookmark tree and saves clean schema to storage,
 * while hydrating in-memory O(1) indexes and normalized `_lowerTitle`/`_lowerUrl`/`_domain` fields.
 *
 * When `persistInBackground: true` is specified (live bookmark updates), in-memory caches are
 * updated immediately so visible DOM repaint is never blocked behind storage serialization.
 *
 * @param {{persistInBackground?: boolean, throwOnError?: boolean}} [options]
 */
export async function buildBookmarkCache({ persistInBackground = false, throwOnError = false } = {}) {
  try {
    const tree = await fetchBookmarkTree();
    if (!tree || !tree[0] || !tree[0].children) {
      if (throwOnError) {
        throw new Error('Bookmark tree unavailable');
      }
      return;
    }
    bookmarkTreeCache = tree;
    const persistedEntries = flattenBookmarkTree(tree[0].children, [], []);
    bookmarkCache = _hydrateAndIndexBookmarkCache(persistedEntries);
    bookmarkCacheInitialized = true;
    if (persistInBackground) {
      setStorage('local', { [BOOKMARK_CACHE_KEY]: persistedEntries }).catch((error) => {
        console.error('[stateManager] Error persisting bookmark cache:', error);
      });
    } else {
      await setStorage('local', { [BOOKMARK_CACHE_KEY]: persistedEntries });
    }
  } catch (error) {
    console.error('[stateManager] Error building bookmark cache:', error);
    if (throwOnError) {
      throw error;
    }
  }
}

/**
 * Loads the bookmark cache from storage into memory and hydrates O(1) indexes & normalized fields.
 */
export async function loadBookmarkCache() {
  try {
    const result = await getStorage('local', [BOOKMARK_CACHE_KEY]);
    if (result && BOOKMARK_CACHE_KEY in result) {
      const rawEntries = Array.isArray(result[BOOKMARK_CACHE_KEY]) ? result[BOOKMARK_CACHE_KEY] : [];
      bookmarkCache = _hydrateAndIndexBookmarkCache(rawEntries);
      bookmarkCacheInitialized = true;
    }
  } catch (error) {
    console.error('[stateManager] Error loading bookmark cache:', error);
    bookmarkCache = [];
    bookmarkByIdMap = new Map();
    urlToBookmarkIdsMap = new Map();
  }
}

/**
 * Returns true once the bookmark cache has been loaded from or written to storage.
 * Use this — not getBookmarkCache().length === 0 — to detect a true first install,
 * so users with zero bookmarks don't pay the cold-start cost on every launch.
 * @returns {boolean}
 */
export function isBookmarkCacheInitialized() {
  return bookmarkCacheInitialized;
}

/**
 * Returns the in-memory bookmark cache (entries include pre-computed `_lowerTitle`, `_lowerUrl`, `_domain`).
 * @returns {Array} The flattened bookmark cache.
 */
export function getBookmarkCache() {
  return bookmarkCache;
}

/**
 * Retrieves a single cached bookmark/folder entry by ID in O(1).
 * @param {string} bookmarkId
 * @returns {Object|null}
 */
export function getBookmarkFromCacheById(bookmarkId) {
  return bookmarkByIdMap.get(String(bookmarkId)) || null;
}

/**
 * Retrieves all bookmark IDs matching a URL (via normalized URL index) in O(1).
 * @param {string} url
 * @returns {string[]}
 */
export function getBookmarkIdsByUrl(url) {
  const norm = normalizeBookmarkUrl(url);
  if (!norm) return [];
  const idSet = urlToBookmarkIdsMap.get(norm);
  return idSet ? Array.from(idSet) : [];
}

/**
 * Checks in O(1) whether at least one cached bookmark matches the given URL.
 * @param {string} url
 * @returns {boolean}
 */
export function hasBookmarkForUrl(url) {
  const norm = normalizeBookmarkUrl(url);
  if (!norm) return false;
  const idSet = urlToBookmarkIdsMap.get(norm);
  return Boolean(idSet && idSet.size > 0);
}

/**
 * Retrieves all linked tab IDs associated with any bookmark matching the given URL in O(1).
 * @param {string} url
 * @returns {number[]}
 */
export function getLinkedTabIdsByUrl(url) {
  const norm = normalizeBookmarkUrl(url);
  if (!norm) return [];
  const idSet = urlToBookmarkIdsMap.get(norm);
  if (!idSet || idSet.size === 0) return [];
  const tabIds = [];
  for (const bId of idSet) {
    const list = linkedTabs[bId];
    if (list && list.length > 0) {
      for (let i = 0; i < list.length; i++) {
        if (!tabIds.includes(list[i])) tabIds.push(list[i]);
      }
    }
  }
  return tabIds;
}

/**
 * 取得指定資料夾子樹下的所有書籤（供局部掃描用）。
 * @param {string|null} folderId
 * @returns {Array}
 */
export function getBookmarkCacheUnderFolder(folderId) {
  return filterBookmarksUnderFolder(bookmarkCache, folderId);
}

/**
 * Returns the in-memory bookmark tree cache.
 * @returns {Array|null} The bookmark tree structure.
 */
export function getBookmarkTreeFromCache() {
  return bookmarkTreeCache;
}

// --- Cross-sidepanel sync ---

/**
 * Subscribes to chrome.storage.onChanged so multiple open sidepanels stay in sync.
 * Reloads affected in-memory caches and fires the provided callbacks.
 *
 * Bookmark cache is intentionally not handled here — chrome.bookmarks.* events
 * are already global, so each sidepanel rebuilds independently via its own listener.
 *
 * Same-sidepanel writes also fire onChanged; the redundant reload is cheap and
 * does not cause infinite loops because reload itself does not write.
 *
 * @param {{
 *   onLinkedTabsChanged?: () => void,
 *   onWindowNamesChanged?: () => void,
 * }} callbacks
 */
export function subscribeToStorageChanges(callbacks = {}) {
  if (!chrome?.storage?.onChanged) return;
  chrome.storage.onChanged.addListener(async (changes, areaName) => {
    if (areaName !== 'local') return;
    if (changes[LINKED_TABS_STORAGE_KEY]) {
      await initLinkedTabs();
      callbacks.onLinkedTabsChanged?.();
    }
    if (changes[WINDOW_NAMES_STORAGE_KEY]) {
      await initWindowNames();
      callbacks.onWindowNamesChanged?.();
    }
  });
}

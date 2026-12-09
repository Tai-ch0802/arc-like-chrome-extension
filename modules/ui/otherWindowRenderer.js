/**
 * Other Window Renderer Module
 * Handles keyed incremental DOM rendering of tabs from windows other than the current window.
 */
import * as api from '../apiManager.js';
import * as state from '../stateManager.js';
import * as wsManager from '../workspace/workspaceManager.js';
import { EDIT_ICON_SVG, renderIcon } from '../icons.js';
import { otherWindowsList } from './elements.js';
import { GROUP_COLORS, hexToRgba } from './groupColors.js';
import { applyAudioButtonState } from './tabRenderer.js';
import { reconcileChildrenFast } from '../utils/domUtils.js';
import { hasPlayingAudio } from '../utils/tabAudioUtils.js';
import { getPinnedWindow } from '../window/pinnedWindowStore.js';
import { mergeOtherWindowIntoCurrent } from './pinnedWindowBar.js';
import { showContextMenu } from './contextMenuManager.js';

const EXPAND_MORE_16_SVG = renderIcon('expand_more', { size: 16 });
const CALL_MERGE_15_SVG = renderIcon('call_merge', { size: 15 });
const PUSH_PIN_13_SVG = renderIcon('push_pin', { size: 13 });
const VOLUME_UP_14_SVG = renderIcon('volume_up', { size: 14 });
const FALLBACK_FAVICON = 'icons/fallback-favicon.svg';
const FAVICON_RETRY_BACKOFF_MS = 30_000;
const FAVICON_MAX_RETRIES = 3;

let cachedOtherTabProto = null;
let cachedOtherTabProtoDoc = null;

let cachedWindowFolderProto = null;
let cachedWindowFolderProtoDoc = null;
let cachedWindowFolderProtoKey = '';

let cachedOtherGroupProto = null;
let cachedOtherGroupProtoDoc = null;
let cachedOtherGroupProtoLabel = '';

function getOtherTabPrototype() {
    if (cachedOtherTabProto && cachedOtherTabProtoDoc === document) {
        return cachedOtherTabProto;
    }
    const proto = document.createElement('div');
    proto.className = 'tab-item';
    proto.setAttribute('role', 'button');
    proto.tabIndex = 0;

    const favicon = document.createElement('img');
    favicon.className = 'tab-favicon';
    favicon.alt = "";
    favicon.src = FALLBACK_FAVICON;

    const title = document.createElement('span');
    title.className = 'tab-title';
    const titleWrapper = document.createElement('div');
    titleWrapper.className = 'tab-content-wrapper';
    titleWrapper.appendChild(title);

    const audioBtn = document.createElement('button');
    audioBtn.type = 'button';
    audioBtn.className = 'tab-audio-btn hidden';
    audioBtn.tabIndex = -1;
    audioBtn.setAttribute('data-action', 'toggle-mute');
    audioBtn.setAttribute('data-audio-state', 'silent');

    proto.appendChild(favicon);
    proto.appendChild(titleWrapper);
    proto.appendChild(audioBtn);

    cachedOtherTabProto = proto;
    cachedOtherTabProtoDoc = document;
    return proto;
}

function getOtherGroupHeaderPrototype() {
    const audioLabel = api.getMessage('audioPlayingIndicator') || 'Playing audio';
    if (cachedOtherGroupProto && cachedOtherGroupProtoDoc === document && cachedOtherGroupProtoLabel === audioLabel) {
        return cachedOtherGroupProto;
    }
    const proto = document.createElement('div');
    proto.className = 'tab-group-header';
    proto.tabIndex = 0;
    proto.setAttribute('role', 'button');

    const arrow = document.createElement('span');
    arrow.className = 'tab-group-arrow is-chevron';
    arrow.innerHTML = EXPAND_MORE_16_SVG;

    const colorDot = document.createElement('div');
    colorDot.className = 'tab-group-color-dot';

    const groupTitle = document.createElement('span');
    groupTitle.className = 'tab-group-title';

    const audioBadge = document.createElement('span');
    audioBadge.className = 'group-audio-indicator hidden';
    audioBadge.innerHTML = VOLUME_UP_14_SVG;
    audioBadge.title = audioLabel;
    audioBadge.setAttribute('aria-label', audioLabel);

    proto.appendChild(arrow);
    proto.appendChild(colorDot);
    proto.appendChild(groupTitle);
    proto.appendChild(audioBadge);

    cachedOtherGroupProto = proto;
    cachedOtherGroupProtoDoc = document;
    cachedOtherGroupProtoLabel = audioLabel;
    return proto;
}

function getWindowFolderPrototype(canMerge) {
    const renameLabel = api.getMessage('renameWindow') || 'Rename Window';
    const mergeLabel = api.getMessage('mergeWindowIntoCurrent') || 'Merge into current window';
    const audioLabel = api.getMessage('audioPlayingIndicator') || 'Playing audio';
    const key = `${canMerge ? 1 : 0}|${renameLabel}|${mergeLabel}|${audioLabel}`;

    if (cachedWindowFolderProto && cachedWindowFolderProtoDoc === document && cachedWindowFolderProtoKey === key) {
        return cachedWindowFolderProto;
    }

    const folderItem = document.createElement('div');
    folderItem.className = 'window-folder';
    folderItem.tabIndex = 0;
    folderItem.setAttribute('role', 'button');
    folderItem.setAttribute('aria-expanded', 'false');
    folderItem.style.display = 'flex';
    folderItem.style.alignItems = 'center';

    const icon = document.createElement('span');
    icon.className = 'window-icon is-chevron is-collapsed';
    icon.innerHTML = EXPAND_MORE_16_SVG;

    const title = document.createElement('span');
    title.className = 'window-title';
    title.style.flex = '1';

    const audioBadge = document.createElement('span');
    audioBadge.className = 'group-audio-indicator hidden';
    audioBadge.innerHTML = VOLUME_UP_14_SVG;
    audioBadge.title = audioLabel;
    audioBadge.setAttribute('aria-label', audioLabel);

    folderItem.appendChild(icon);
    folderItem.appendChild(title);
    folderItem.appendChild(audioBadge);

    if (canMerge) {
        const mergeBtn = document.createElement('button');
        mergeBtn.type = 'button';
        mergeBtn.className = 'window-merge-btn';
        mergeBtn.innerHTML = CALL_MERGE_15_SVG;
        mergeBtn.tabIndex = -1;
        mergeBtn.title = mergeLabel;
        mergeBtn.setAttribute('aria-label', mergeLabel);
        folderItem.appendChild(mergeBtn);
    }

    const editBtn = document.createElement('button');
    editBtn.className = 'window-edit-btn';
    editBtn.innerHTML = EDIT_ICON_SVG;
    editBtn.style.marginLeft = '4px';
    editBtn.tabIndex = -1;
    editBtn.title = renameLabel;
    editBtn.setAttribute('aria-label', renameLabel);
    folderItem.appendChild(editBtn);

    cachedWindowFolderProto = folderItem;
    cachedWindowFolderProtoDoc = document;
    cachedWindowFolderProtoKey = key;
    return folderItem;
}

/** @type {Map<number, chrome.tabs.Tab>} Cache of tab objects for other windows */
let otherTabsCache = new Map();

/** @type {Map<number, HTMLElement>} Cache of tab DOM elements for other windows */
let otherTabElementsCache = new Map();

/** @type {Map<number, HTMLElement>} Cache of group header DOM elements for other windows */
let otherGroupHeaderElementsCache = new Map();

/** @type {Map<number, HTMLElement>} Cache of group content DOM elements for other windows */
let otherGroupContentElementsCache = new Map();

/** @type {Map<number, HTMLElement>} Cache of window folder DOM elements */
let otherWindowFolderElementsCache = new Map();

/** @type {Map<number, HTMLElement>} Cache of window content DOM elements */
let otherWindowContentElementsCache = new Map();

let otherRenderGen = 0;
let latestCurrentWindowId = null;
let delegatedAbortController = null;
let boundOtherContainer = null;

function resolveOtherWindowsContainer() {
    if (otherWindowsList && otherWindowsList.isConnected) return otherWindowsList;
    return document.getElementById('other-windows-list') || otherWindowsList;
}

/**
 * Returns the current cache of tab objects for other windows.
 * @returns {Map<number, chrome.tabs.Tab>}
 */
export function getOtherTabCache() {
    return otherTabsCache;
}

/**
 * Returns the current cache of tab DOM elements for other windows.
 * @returns {Map<number, HTMLElement>}
 */
export function getOtherTabElementsCache() {
    return otherTabElementsCache;
}

/**
 * Returns the current cache of group header DOM elements for other windows.
 * @returns {Map<number, HTMLElement>}
 */
export function getOtherGroupHeaderElementsCache() {
    return otherGroupHeaderElementsCache;
}

/**
 * Returns the current cache of window folder DOM elements.
 * @returns {Map<number, HTMLElement>}
 */
export function getOtherWindowFolderElementsCache() {
    return otherWindowFolderElementsCache;
}

/**
 * Resets the other window caches and delegated listeners.
 * Useful for testing, hot-reload, or when the container element is replaced.
 * @returns {void}
 */
export function resetOtherWindowCaches() {
    if (delegatedAbortController) {
        delegatedAbortController.abort();
        delegatedAbortController = null;
    }
    boundOtherContainer = null;
    latestCurrentWindowId = null;
    otherTabsCache = new Map();
    otherTabElementsCache = new Map();
    otherGroupHeaderElementsCache = new Map();
    otherGroupContentElementsCache = new Map();
    otherWindowFolderElementsCache = new Map();
    otherWindowContentElementsCache = new Map();
}

function buildTooltip(title, url) {
    let urlPreview = url;
    if (urlPreview && urlPreview.length > 300) {
        urlPreview = urlPreview.substring(0, 300) + '...';
    }
    return `${title}\n${urlPreview}`;
}

function resolveFaviconSrc(favIconUrl) {
    return (favIconUrl && favIconUrl.startsWith('http')) ? favIconUrl : FALLBACK_FAVICON;
}

function retryFailedOtherFaviconsOnOnline() {
    for (const tabItem of otherTabElementsCache.values()) {
        const st = tabItem._state;
        const favicon = tabItem._refs && tabItem._refs.favicon;
        if (!st || !favicon || !st.faviconFailed) continue;
        const nextSrc = resolveFaviconSrc(st.favIconUrl);
        if (nextSrc === FALLBACK_FAVICON) continue;
        // Connectivity is back: failures counted while offline say nothing about the icon
        // itself, so grant a fresh retry budget instead of pinning the row to the fallback.
        st.faviconFailCount = 0;
        st.faviconFailed = false;
        favicon.removeAttribute('src');
        favicon.src = nextSrc;
    }
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', retryFailedOtherFaviconsOnOnline, { passive: true });
}

function toggleWindowFolder(folderItem) {
    const refs = folderItem._refs;
    const st = folderItem._state;
    const folderContent = refs ? refs.content : folderItem.nextElementSibling;
    if (!folderContent) return;

    const wasExpanded = folderContent.style.display !== 'none';
    const nextExpanded = !wasExpanded;
    const nextCollapsed = !nextExpanded;
    folderContent.style.display = nextExpanded ? 'block' : 'none';

    const icon = refs ? refs.icon : folderItem.querySelector('.window-icon');
    if (icon) icon.classList.toggle('is-collapsed', nextCollapsed);

    const audioBadge = refs ? refs.audioBadge : folderItem.querySelector('.group-audio-indicator');
    if (audioBadge) {
        const hasPlaying = st ? Boolean(st.hasPlaying) : (folderItem.dataset.hasPlaying === 'true');
        const shouldHideBadge = !(nextCollapsed && hasPlaying);
        if (audioBadge.classList.contains('hidden') !== shouldHideBadge) {
            audioBadge.classList.toggle('hidden', shouldHideBadge);
        }
    }
    folderItem.setAttribute('aria-expanded', String(nextExpanded));
}

function toggleOtherGroupHeader(groupHeader) {
    const refs = groupHeader._refs;
    const st = groupHeader._state;
    const groupContent = refs ? refs.content : groupHeader.nextElementSibling;
    if (!groupContent) return;

    const isCollapsed = groupContent.style.display === 'none';
    const nextCollapsed = !isCollapsed;
    groupContent.style.display = nextCollapsed ? 'none' : 'block';

    const arrow = refs ? refs.arrow : groupHeader.querySelector('.tab-group-arrow');
    if (arrow) arrow.classList.toggle('is-collapsed', nextCollapsed);

    const audioBadge = refs ? refs.audioBadge : groupHeader.querySelector('.group-audio-indicator');
    if (audioBadge) {
        const hasPlaying = st ? Boolean(st.hasPlaying) : (groupHeader.dataset.hasPlaying === 'true');
        const shouldHideBadge = !(nextCollapsed && hasPlaying);
        if (audioBadge.classList.contains('hidden') !== shouldHideBadge) {
            audioBadge.classList.toggle('hidden', shouldHideBadge);
        }
    }
    groupHeader.setAttribute('aria-expanded', (!nextCollapsed).toString());
    groupHeader.dataset.collapsed = nextCollapsed ? 'true' : 'false';
    if (st) st.collapsed = nextCollapsed;
}

function initOtherWindowListeners(container) {
    if (!container) return;
    if (boundOtherContainer === container && delegatedAbortController) return;
    if (delegatedAbortController) {
        delegatedAbortController.abort();
    }
    boundOtherContainer = container;
    delegatedAbortController = new AbortController();
    const { signal } = delegatedAbortController;

    container.addEventListener('click', async (e) => {
        const button = e.target.closest('button');
        if (button) {
            e.stopPropagation();

            if (button.classList.contains('tab-audio-btn')) {
                const tabItem = button.closest('.tab-item');
                if (!tabItem) return;
                const tabId = tabItem._tabId !== undefined ? tabItem._tabId : parseInt(tabItem.dataset.tabId, 10);
                const tab = otherTabsCache.get(tabId);
                if (tab) {
                    const currentlyMuted = Boolean(tab.mutedInfo && tab.mutedInfo.muted);
                    api.updateTab(tab.id, { muted: !currentlyMuted });
                }
                return;
            }

            if (button.classList.contains('window-merge-btn')) {
                const folder = button.closest('.window-folder');
                if (!folder || latestCurrentWindowId === null) return;
                const winId = folder._windowId !== undefined ? folder._windowId : parseInt(folder.dataset.windowId, 10);
                mergeOtherWindowIntoCurrent(winId, latestCurrentWindowId);
                return;
            }

            if (button.classList.contains('window-edit-btn')) {
                const folder = button.closest('.window-folder');
                if (!folder) return;
                const winId = folder._windowId !== undefined ? folder._windowId : parseInt(folder.dataset.windowId, 10);
                const st = folder._state;
                const refs = folder._refs;
                const modal = await import('../modalManager.js');
                const newName = await modal.showPrompt({
                    title: api.getMessage('renameWindowDialogTitle') || 'Rename Window',
                    confirmButtonText: api.getMessage('saveButton') || 'Save',
                    defaultValue: (st && st.customName) || ''
                });

                if (newName !== null) {
                    await state.setWindowName(winId, newName);
                    const trimmed = newName.trim();
                    const defaultName = st ? st.defaultName : '';
                    const tabCount = st ? st.tabCount : 0;
                    const nextTitleText = trimmed || `${defaultName} (${tabCount})`;
                    const nextTooltip = trimmed || defaultName;
                    if (refs && refs.title) {
                        refs.title.textContent = nextTitleText;
                    }
                    folder.title = nextTooltip;
                    if (st) {
                        st.customName = trimmed || undefined;
                        st.titleText = nextTitleText;
                        st.tooltipTitle = nextTooltip;
                    }
                }
                return;
            }
            return;
        }

        const groupHeader = e.target.closest('.tab-group-header');
        if (groupHeader) {
            e.stopPropagation();
            toggleOtherGroupHeader(groupHeader);
            return;
        }

        const folderItem = e.target.closest('.window-folder');
        if (folderItem) {
            toggleWindowFolder(folderItem);
            return;
        }

        const tabItem = e.target.closest('.tab-item');
        if (tabItem) {
            const tabId = tabItem._tabId !== undefined ? tabItem._tabId : parseInt(tabItem.dataset.tabId, 10);
            const tab = otherTabsCache.get(tabId);
            if (tab) {
                api.updateTab(tab.id, { active: true });
                api.updateWindow(tab.windowId, { focused: true });
            }
        }
    }, { signal });

    container.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        if (e.target.tagName === 'BUTTON') return;

        const row = e.target.closest('.tab-item, .tab-group-header, .window-folder');
        if (!row || e.target !== row) return;

        if (row.classList.contains('tab-item')) {
            e.preventDefault();
            const tabId = row._tabId !== undefined ? row._tabId : parseInt(row.dataset.tabId, 10);
            const tab = otherTabsCache.get(tabId);
            if (tab) {
                api.updateTab(tab.id, { active: true });
                api.updateWindow(tab.windowId, { focused: true });
            }
        } else if (row.classList.contains('tab-group-header')) {
            e.preventDefault();
            e.stopPropagation();
            toggleOtherGroupHeader(row);
        } else if (row.classList.contains('window-folder')) {
            e.preventDefault();
            toggleWindowFolder(row);
        }
    }, { signal });

    container.addEventListener('contextmenu', (e) => {
        const tabItem = e.target.closest('.tab-item');
        if (!tabItem) return;
        const tabId = tabItem._tabId !== undefined ? tabItem._tabId : parseInt(tabItem.dataset.tabId, 10);
        const tab = otherTabsCache.get(tabId);
        if (tab) {
            e.preventDefault();
            showContextMenu(e.clientX, e.clientY, tab, tabItem);
        }
    }, { signal });
}

/**
 * Create a simple tab element for other windows (without group actions)
 * @param {Object} tab - Chrome tab object
 * @returns {HTMLElement}
 */
function createOtherWindowTabElement(tab) {
    const rawTitle = tab.title ?? '';
    const rawUrl = tab.url ?? '';
    const rawFavIcon = tab.favIconUrl ?? '';
    const rawStatus = tab.status ?? '';
    const groupId = tab.groupId > 0 ? tab.groupId : -1;

    const tabItem = getOtherTabPrototype().cloneNode(true);
    const favicon = tabItem.firstElementChild;
    const titleWrapper = favicon.nextElementSibling;
    const title = titleWrapper.firstElementChild;
    const audioBtn = titleWrapper.nextElementSibling;

    tabItem._tabId = tab.id;
    tabItem.setAttribute('data-tab-id', String(tab.id));
    tabItem.setAttribute('data-url', rawUrl);
    tabItem.setAttribute('data-window-id', String(tab.windowId));
    if (groupId > 0) {
        tabItem.setAttribute('data-group-id', String(groupId));
    }

    tabItem.title = buildTooltip(rawTitle, rawUrl);
    tabItem.setAttribute('aria-label', rawTitle);

    if (rawFavIcon && rawFavIcon.startsWith('http')) {
        favicon.src = rawFavIcon;
    }

    const stateObj = {
        title: rawTitle,
        url: rawUrl,
        status: rawStatus,
        favIconUrl: rawFavIcon,
        faviconFailed: false,
        faviconLastFailedAt: 0,
        faviconFailCount: 0,
        faviconFailedStatus: '',
        windowId: tab.windowId,
        groupId,
    };

    favicon.onerror = () => {
        if (favicon.getAttribute('src') === FALLBACK_FAVICON) return;
        stateObj.faviconFailed = true;
        stateObj.faviconLastFailedAt = Date.now();
        stateObj.faviconFailCount = (stateObj.faviconFailCount || 0) + 1;
        stateObj.faviconFailedStatus = stateObj.status || '';
        favicon.src = FALLBACK_FAVICON;
    };

    title.textContent = rawTitle || 'Loading...';

    audioBtn._audioState = 'silent';
    if (tab.audible || (tab.mutedInfo && tab.mutedInfo.muted)) {
        applyAudioButtonState(audioBtn, tab);
    }

    tabItem._refs = {
        favicon,
        title,
        titleWrapper,
        audioBtn,
    };
    tabItem._state = stateObj;

    return tabItem;
}

function updateOtherWindowTabElement(tabItem, tab) {
    const st = tabItem._state;
    const refs = tabItem._refs;
    if (!st || !refs) return;

    const rawTitle = tab.title ?? '';
    const rawUrl = tab.url ?? '';
    const rawFavIcon = tab.favIconUrl ?? '';
    const rawStatus = tab.status ?? '';
    const winId = tab.windowId;
    const newGroupId = tab.groupId > 0 ? tab.groupId : -1;

    const titleChanged = st.title !== rawTitle;
    const urlChanged = st.url !== rawUrl;

    if (urlChanged) {
        st.url = rawUrl;
        tabItem.setAttribute('data-url', rawUrl);
    }

    if (st.windowId !== winId) {
        st.windowId = winId;
        tabItem.setAttribute('data-window-id', String(winId));
    }

    if (st.groupId !== newGroupId) {
        st.groupId = newGroupId;
        if (newGroupId > 0) {
            tabItem.setAttribute('data-group-id', String(newGroupId));
        } else {
            tabItem.removeAttribute('data-group-id');
        }
    }

    if (titleChanged || urlChanged) {
        const newTitleTooltip = buildTooltip(rawTitle, rawUrl);
        if (tabItem.hasAttribute('data-hover-native-title')) {
            tabItem.setAttribute('data-hover-native-title', newTitleTooltip);
        } else {
            tabItem.title = newTitleTooltip;
        }
        if (titleChanged) {
            st.title = rawTitle;
            tabItem.setAttribute('aria-label', rawTitle);
            const displayTitle = rawTitle || 'Loading...';
            if (refs.title.textContent !== displayTitle) {
                refs.title.textContent = displayTitle;
            }
            if (refs.title.hasAttribute('data-original-text')) {
                refs.title.removeAttribute('data-original-text');
            }
        }
    }

    st.status = rawStatus;
    if (st.favIconUrl !== rawFavIcon) {
        const prevSrc = resolveFaviconSrc(st.favIconUrl);
        const nextSrc = resolveFaviconSrc(rawFavIcon);
        const wasFailed = st.faviconFailed;
        st.favIconUrl = rawFavIcon;
        st.faviconFailed = false;
        st.faviconLastFailedAt = 0;
        st.faviconFailCount = 0;
        st.faviconFailedStatus = '';
        if (prevSrc !== nextSrc || wasFailed) {
            if (wasFailed) {
                refs.favicon.removeAttribute('src');
            }
            refs.favicon.src = nextSrc;
        }
    } else if (st.faviconFailed && st.faviconFailCount <= FAVICON_MAX_RETRIES) {
        const nextSrc = resolveFaviconSrc(rawFavIcon);
        if (nextSrc !== FALLBACK_FAVICON) {
            const completedAfterNonCompleteFail = st.faviconFailedStatus !== 'complete' && rawStatus === 'complete';
            const backoffElapsed = (Date.now() - st.faviconLastFailedAt) >= FAVICON_RETRY_BACKOFF_MS;
            if (completedAfterNonCompleteFail || backoffElapsed) {
                st.faviconFailed = false;
                refs.favicon.removeAttribute('src');
                refs.favicon.src = nextSrc;
            }
        }
    }

    applyAudioButtonState(refs.audioBtn, tab);
}

function createMergeButton() {
    const mergeBtn = document.createElement('button');
    mergeBtn.type = 'button';
    mergeBtn.className = 'window-merge-btn';
    mergeBtn.innerHTML = CALL_MERGE_15_SVG;
    mergeBtn.tabIndex = -1;
    const mergeWindowLabel = api.getMessage('mergeWindowIntoCurrent') || 'Merge into current window';
    mergeBtn.title = mergeWindowLabel;
    mergeBtn.setAttribute('aria-label', mergeWindowLabel);
    return mergeBtn;
}

function createPinBadge() {
    const pinBadge = document.createElement('span');
    pinBadge.className = 'window-pin-badge';
    pinBadge.innerHTML = PUSH_PIN_13_SVG;
    pinBadge.setAttribute('aria-hidden', 'true');
    return pinBadge;
}

function createWindowFolderPair(winId, meta) {
    const folderItem = getWindowFolderPrototype(meta.canMerge).cloneNode(true);
    const icon = folderItem.firstElementChild;
    const title = icon.nextElementSibling;
    const windowAudioBadge = title.nextElementSibling;
    let mergeBtn = null;
    let editBtn;
    if (meta.canMerge) {
        mergeBtn = windowAudioBadge.nextElementSibling;
        editBtn = mergeBtn.nextElementSibling;
    } else {
        editBtn = windowAudioBadge.nextElementSibling;
    }

    folderItem._windowId = winId;
    folderItem.setAttribute('data-window-id', String(winId));
    folderItem.setAttribute('data-has-playing', meta.hasPlaying ? 'true' : 'false');
    folderItem.title = meta.tooltipTitle;
    title.textContent = meta.titleText;

    let pinBadge = null;
    if (meta.isPinned) {
        folderItem.classList.add('is-pinned-window');
        pinBadge = createPinBadge();
        folderItem.insertBefore(pinBadge, title);
    }

    if (meta.hasPlaying) {
        windowAudioBadge.classList.remove('hidden');
    }

    const folderContent = document.createElement('div');
    folderContent.className = 'folder-content';
    folderContent.style.display = 'none';

    folderItem._refs = {
        icon,
        pinBadge,
        title,
        audioBadge: windowAudioBadge,
        mergeBtn,
        editBtn,
        content: folderContent,
    };
    folderItem._state = {
        titleText: meta.titleText,
        tooltipTitle: meta.tooltipTitle,
        isPinned: meta.isPinned,
        canMerge: meta.canMerge,
        hasPlaying: meta.hasPlaying,
        customName: meta.customName,
        defaultName: meta.defaultName,
        tabCount: meta.tabCount,
    };

    return { folderItem, folderContent };
}

function updateWindowFolderElement(folderItem, folderContent, meta) {
    const st = folderItem._state;
    const refs = folderItem._refs;
    if (!st || !refs) return;

    refs.content = folderContent;
    st.customName = meta.customName;
    st.defaultName = meta.defaultName;
    st.tabCount = meta.tabCount;

    if (st.titleText !== meta.titleText) {
        st.titleText = meta.titleText;
        refs.title.textContent = meta.titleText;
    }

    if (st.tooltipTitle !== meta.tooltipTitle) {
        st.tooltipTitle = meta.tooltipTitle;
        folderItem.title = meta.tooltipTitle;
    }

    if (st.isPinned !== meta.isPinned) {
        st.isPinned = meta.isPinned;
        folderItem.classList.toggle('is-pinned-window', meta.isPinned);
        if (meta.isPinned) {
            if (!refs.pinBadge) refs.pinBadge = createPinBadge();
            folderItem.insertBefore(refs.pinBadge, refs.title);
        } else if (refs.pinBadge && refs.pinBadge.parentNode === folderItem) {
            folderItem.removeChild(refs.pinBadge);
        }
    }

    if (st.canMerge !== meta.canMerge) {
        st.canMerge = meta.canMerge;
        if (meta.canMerge) {
            if (!refs.mergeBtn) refs.mergeBtn = createMergeButton();
            folderItem.insertBefore(refs.mergeBtn, refs.editBtn);
        } else if (refs.mergeBtn && refs.mergeBtn.parentNode === folderItem) {
            folderItem.removeChild(refs.mergeBtn);
        }
    }

    const hasPlayingStr = meta.hasPlaying ? 'true' : 'false';
    if (st.hasPlaying !== meta.hasPlaying) {
        st.hasPlaying = meta.hasPlaying;
        folderItem.setAttribute('data-has-playing', hasPlayingStr);
    } else if (folderItem.getAttribute('data-has-playing') !== hasPlayingStr) {
        folderItem.setAttribute('data-has-playing', hasPlayingStr);
    }

    const isCollapsed = folderContent.style.display === 'none';
    if (refs.icon.classList.contains('is-collapsed') !== isCollapsed) {
        refs.icon.classList.toggle('is-collapsed', isCollapsed);
    }
    const desiredExpanded = (!isCollapsed).toString();
    if (folderItem.getAttribute('aria-expanded') !== desiredExpanded) {
        folderItem.setAttribute('aria-expanded', desiredExpanded);
    }
    const shouldHideBadge = !(isCollapsed && meta.hasPlaying);
    if (refs.audioBadge.classList.contains('hidden') !== shouldHideBadge) {
        refs.audioBadge.classList.toggle('hidden', shouldHideBadge);
    }
}

function createOtherGroupPair(group, groupHasPlaying) {
    const isCollapsed = Boolean(group.collapsed);
    const groupTitleText = group.title ?? '';
    const groupColor = group.color ?? '';
    const groupColorHex = GROUP_COLORS[groupColor] || '#5f6368';

    const groupHeader = getOtherGroupHeaderPrototype().cloneNode(true);
    const arrow = groupHeader.firstElementChild;
    const colorDot = arrow.nextElementSibling;
    const groupTitle = colorDot.nextElementSibling;
    const groupAudioBadge = groupTitle.nextElementSibling;

    const hasPlaying = Boolean(groupHasPlaying);
    const hasPlayingStr = hasPlaying ? 'true' : 'false';
    groupHeader.setAttribute('aria-expanded', (!isCollapsed).toString());
    groupHeader._groupId = group.id;
    groupHeader.setAttribute('data-collapsed', isCollapsed ? 'true' : 'false');
    groupHeader.setAttribute('data-group-id', String(group.id));
    groupHeader.setAttribute('data-has-playing', hasPlayingStr);
    groupHeader.setAttribute('data-has-playing-child', hasPlayingStr);
    groupHeader.title = groupTitleText;

    if (isCollapsed) {
        arrow.classList.add('is-collapsed');
    }
    colorDot.style.backgroundColor = groupColorHex;
    groupHeader.style.setProperty('--group-bg-color', hexToRgba(groupColorHex, 0.2));
    groupHeader.style.setProperty('--group-bg-hover-color', hexToRgba(groupColorHex, 0.35));
    groupTitle.textContent = groupTitleText;

    if (isCollapsed && groupHasPlaying) {
        groupAudioBadge.classList.remove('hidden');
    }

    const groupContent = document.createElement('div');
    groupContent.className = 'tab-group-content';
    groupContent.style.display = isCollapsed ? 'none' : 'block';

    groupHeader._refs = {
        arrow,
        colorDot,
        title: groupTitle,
        audioBadge: groupAudioBadge,
        content: groupContent,
    };
    groupHeader._state = {
        chromeCollapsed: isCollapsed,
        collapsed: isCollapsed,
        hasPlaying: Boolean(groupHasPlaying),
        title: groupTitleText,
        color: groupColor,
    };

    return { groupHeader, groupContent };
}

function updateOtherGroupPair(groupHeader, groupContent, group, groupHasPlaying) {
    const st = groupHeader._state;
    const refs = groupHeader._refs;
    if (!st || !refs) return;

    refs.content = groupContent;
    const chromeCollapsed = Boolean(group.collapsed);
    const hasPlaying = Boolean(groupHasPlaying);
    const groupTitleText = group.title ?? '';
    const groupColor = group.color ?? '';

    if (st.chromeCollapsed !== chromeCollapsed) {
        st.chromeCollapsed = chromeCollapsed;
        if (st.collapsed !== chromeCollapsed) {
            st.collapsed = chromeCollapsed;
            groupHeader.setAttribute('aria-expanded', (!chromeCollapsed).toString());
            groupHeader.dataset.collapsed = chromeCollapsed ? 'true' : 'false';
            refs.arrow.classList.toggle('is-collapsed', chromeCollapsed);
            const desiredDisplay = chromeCollapsed ? 'none' : 'block';
            if (groupContent.style.display !== desiredDisplay) {
                groupContent.style.display = desiredDisplay;
            }
        }
    }

    const hasPlayingStr = hasPlaying ? 'true' : 'false';
    if (st.hasPlaying !== hasPlaying) {
        st.hasPlaying = hasPlaying;
        groupHeader.setAttribute('data-has-playing', hasPlayingStr);
        groupHeader.setAttribute('data-has-playing-child', hasPlayingStr);
    } else if (groupHeader.getAttribute('data-has-playing') !== hasPlayingStr) {
        groupHeader.setAttribute('data-has-playing', hasPlayingStr);
        groupHeader.setAttribute('data-has-playing-child', hasPlayingStr);
    }

    const isCollapsed = groupContent.style.display === 'none';
    const shouldHideBadge = !(isCollapsed && hasPlaying);
    if (refs.audioBadge.classList.contains('hidden') !== shouldHideBadge) {
        refs.audioBadge.classList.toggle('hidden', shouldHideBadge);
    }

    if (st.title !== groupTitleText) {
        st.title = groupTitleText;
        groupHeader.title = groupTitleText;
        refs.title.textContent = groupTitleText;
    }

    if (st.color !== groupColor) {
        st.color = groupColor;
        const groupColorHex = GROUP_COLORS[groupColor] || '#5f6368';
        refs.colorDot.style.backgroundColor = groupColorHex;
        groupHeader.style.setProperty('--group-bg-color', hexToRgba(groupColorHex, 0.2));
        groupHeader.style.setProperty('--group-bg-hover-color', hexToRgba(groupColorHex, 0.35));
    }
}

/**
 * Renders the "Other Windows" section in the sidebar using keyed incremental reconciliation.
 * @param {Array} otherWindows - Array of window objects with tabs
 * @param {number} currentWindowId - ID of the current window
 * @param {Array} allGroups - Array of all tab groups across all windows
 * @param {{currentWindowIncognito?: boolean}} [options]
 */
export function renderOtherWindowsSection(otherWindows, currentWindowId, allGroups = [], options = {}) {
    const container = resolveOtherWindowsContainer();
    if (!container) return;

    initOtherWindowListeners(container);
    latestCurrentWindowId = currentWindowId;
    const { currentWindowIncognito } = options;

    // Filter out: current window, non-normal windows (popup/devtools/app — e.g. the
    // Spotlight popup should not appear here), and windows with no tabs.
    const windowsToShow = [];
    for (let i = 0; i < otherWindows.length; i++) {
        const w = otherWindows[i];
        if (w.id !== currentWindowId && w.type === 'normal' && w.tabs && w.tabs.length > 0) {
            windowsToShow.push(w);
        }
    }

    if (windowsToShow.length === 0) {
        if (container.firstElementChild !== null) {
            container.textContent = '';
        }
        if (otherTabsCache.size > 0) otherTabsCache.clear();
        if (otherTabElementsCache.size > 0) otherTabElementsCache.clear();
        if (otherGroupHeaderElementsCache.size > 0) otherGroupHeaderElementsCache.clear();
        if (otherGroupContentElementsCache.size > 0) otherGroupContentElementsCache.clear();
        if (otherWindowFolderElementsCache.size > 0) otherWindowFolderElementsCache.clear();
        if (otherWindowContentElementsCache.size > 0) otherWindowContentElementsCache.clear();
        return;
    }

    // Track focused descendant inside #other-windows-list so background updates never drop focus
    const activeEl = document.activeElement;
    let preserveFocusEl = null;
    let fallbackFocusSelector = null;
    if (activeEl && activeEl !== document.body && activeEl !== document.documentElement && container.contains(activeEl)) {
        preserveFocusEl = activeEl;
        const folder = activeEl.closest('.window-folder[data-window-id]');
        const tabRow = activeEl.closest('.tab-item[data-tab-id]');
        if (folder) {
            fallbackFocusSelector = `.window-folder[data-window-id="${folder.dataset.windowId}"]`;
        } else if (tabRow) {
            fallbackFocusSelector = `.tab-item[data-tab-id="${tabRow.dataset.tabId}"]`;
        }
    }

    const renderGen = ++otherRenderGen;

    // Pre-group all groups by windowId
    let groupsByWindow = null;
    if (allGroups.length > 0) {
        groupsByWindow = new Map();
        for (let i = 0; i < allGroups.length; i++) {
            const g = allGroups[i];
            let bucket = groupsByWindow.get(g.windowId);
            if (!bucket) {
                bucket = [];
                groupsByWindow.set(g.windowId, bucket);
            }
            bucket.push(g);
        }
    }

    let seenWindowCount = 0;
    let seenGroupCount = 0;
    let seenTabCount = 0;
    let totalLiveTabs = 0;

    const topLevelChildren = new Array(windowsToShow.length * 2);

    for (let index = 0; index < windowsToShow.length; index++) {
        const win = windowsToShow[index];
        const winTabs = win.tabs;
        totalLiveTabs += winTabs.length;

        // Title precedence: explicit per-window custom name > pinned search
        // window query (BASE-031) > bound workspace's name > "Window N".
        const customName = state.getWindowName(win.id);
        const pinnedEntry = getPinnedWindow(win.id);
        const boundWsId = wsManager.getActiveWorkspaceId(win.id);
        const boundWs = boundWsId ? wsManager.getWorkspace(boundWsId) : null;
        const defaultName = pinnedEntry
            ? pinnedEntry.query
            : (boundWs ? boundWs.name : `Window ${index + 1}`);
        const titleText = customName || `${defaultName} (${winTabs.length})`;
        const tooltipTitle = customName || defaultName;
        const isPinned = Boolean(pinnedEntry);
        const canMerge = currentWindowIncognito === undefined
            || Boolean(win.incognito) === Boolean(currentWindowIncognito);
        const windowHasPlaying = hasPlayingAudio(winTabs);

        const folderMeta = {
            titleText,
            tooltipTitle,
            isPinned,
            canMerge,
            hasPlaying: windowHasPlaying,
            customName,
            defaultName,
            tabCount: winTabs.length,
        };

        let folderItem = otherWindowFolderElementsCache.get(win.id);
        let folderContent = otherWindowContentElementsCache.get(win.id);
        if (folderItem && folderContent) {
            updateWindowFolderElement(folderItem, folderContent, folderMeta);
        } else {
            const created = createWindowFolderPair(win.id, folderMeta);
            folderItem = created.folderItem;
            folderContent = created.folderContent;
            otherWindowFolderElementsCache.set(win.id, folderItem);
            otherWindowContentElementsCache.set(win.id, folderContent);
        }
        folderItem._seenGen = renderGen;
        folderContent._seenGen = renderGen;
        seenWindowCount++;

        // Pre-group tabs for this window
        const windowGroups = groupsByWindow ? groupsByWindow.get(win.id) : undefined;
        let groupsMap = null;
        if (windowGroups && windowGroups.length > 0) {
            groupsMap = new Map();
            for (let gIdx = 0; gIdx < windowGroups.length; gIdx++) {
                const g = windowGroups[gIdx];
                groupsMap.set(g.id, g);
            }
        }

        let tabsByGroup = null;
        for (let tIdx = 0; tIdx < winTabs.length; tIdx++) {
            const t = winTabs[tIdx];
            otherTabsCache.set(t.id, t);
            if (t.groupId > 0 && groupsMap) {
                if (!tabsByGroup) tabsByGroup = new Map();
                let bucket = tabsByGroup.get(t.groupId);
                if (!bucket) {
                    bucket = [];
                    tabsByGroup.set(t.groupId, bucket);
                }
                bucket.push(t);
            }
        }

        const folderChildren = [];

        const getOrCreateOtherTabEl = (tab) => {
            let tabElement = otherTabElementsCache.get(tab.id);
            if (tabElement) {
                updateOtherWindowTabElement(tabElement, tab);
            } else {
                tabElement = createOtherWindowTabElement(tab);
                otherTabElementsCache.set(tab.id, tabElement);
            }
            if (tabElement._seenGen !== renderGen) {
                tabElement._seenGen = renderGen;
                seenTabCount++;
            }
            return tabElement;
        };

        for (let tIdx = 0; tIdx < winTabs.length; tIdx++) {
            const tab = winTabs[tIdx];

            if (tab.groupId > 0 && groupsMap) {
                const group = groupsMap.get(tab.groupId);
                if (!group) continue;

                let groupHeader = otherGroupHeaderElementsCache.get(group.id);
                if (groupHeader && groupHeader._seenGen === renderGen) {
                    continue;
                }

                const tabsInThisGroup = tabsByGroup ? (tabsByGroup.get(group.id) || []) : [];
                const groupHasPlaying = hasPlayingAudio(tabsInThisGroup);
                let groupContent = otherGroupContentElementsCache.get(group.id);

                if (groupHeader && groupContent) {
                    updateOtherGroupPair(groupHeader, groupContent, group, groupHasPlaying);
                } else {
                    const pair = createOtherGroupPair(group, groupHasPlaying);
                    groupHeader = pair.groupHeader;
                    groupContent = pair.groupContent;
                    otherGroupHeaderElementsCache.set(group.id, groupHeader);
                    otherGroupContentElementsCache.set(group.id, groupContent);
                }
                groupHeader._seenGen = renderGen;
                groupContent._seenGen = renderGen;
                seenGroupCount++;

                const groupChildren = new Array(tabsInThisGroup.length);
                for (let j = 0; j < tabsInThisGroup.length; j++) {
                    groupChildren[j] = getOrCreateOtherTabEl(tabsInThisGroup[j]);
                }
                reconcileChildrenFast(groupContent, groupChildren);

                folderChildren.push(groupHeader);
                folderChildren.push(groupContent);
            } else {
                folderChildren.push(getOrCreateOtherTabEl(tab));
            }
        }

        reconcileChildrenFast(folderContent, folderChildren);
        topLevelChildren[index * 2] = folderItem;
        topLevelChildren[index * 2 + 1] = folderContent;
    }

    reconcileChildrenFast(container, topLevelChildren);

    // Prune caches ONLY when counts differ (zero Map scan on steady-state update ticks)
    if (otherWindowFolderElementsCache.size !== seenWindowCount) {
        for (const [id, el] of otherWindowFolderElementsCache) {
            if (el._seenGen !== renderGen) {
                otherWindowFolderElementsCache.delete(id);
                otherWindowContentElementsCache.delete(id);
            }
        }
    }
    if (otherGroupHeaderElementsCache.size !== seenGroupCount) {
        for (const [id, el] of otherGroupHeaderElementsCache) {
            if (el._seenGen !== renderGen) {
                otherGroupHeaderElementsCache.delete(id);
                otherGroupContentElementsCache.delete(id);
            }
        }
    }
    if (otherTabElementsCache.size !== seenTabCount) {
        for (const [id, el] of otherTabElementsCache) {
            if (el._seenGen !== renderGen) {
                otherTabElementsCache.delete(id);
                otherTabsCache.delete(id);
            }
        }
    }
    if (otherTabsCache.size !== totalLiveTabs) {
        const liveIds = new Set();
        for (let i = 0; i < windowsToShow.length; i++) {
            const wTabs = windowsToShow[i].tabs;
            for (let j = 0; j < wTabs.length; j++) liveIds.add(wTabs[j].id);
        }
        for (const id of otherTabsCache.keys()) {
            if (!liveIds.has(id)) otherTabsCache.delete(id);
        }
    }

    if (preserveFocusEl && document.activeElement !== preserveFocusEl) {
        if (preserveFocusEl.isConnected && container.contains(preserveFocusEl)) {
            preserveFocusEl.focus({ preventScroll: true });
        } else if (fallbackFocusSelector) {
            const nextTarget = container.querySelector(fallbackFocusSelector);
            if (nextTarget) nextTarget.focus({ preventScroll: true });
        }
    }
}

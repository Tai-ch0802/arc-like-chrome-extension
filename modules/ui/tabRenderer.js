import * as api from '../apiManager.js';
import * as state from '../stateManager.js';
import { ADD_TO_GROUP_ICON_SVG, BOOKMARK_ICON_SVG, renderIcon } from '../icons.js';
import { tabListContainer } from './elements.js';
import { GROUP_COLORS, hexToRgba } from './groupColors.js';
import { getTabAudioState, hasPlayingAudio } from '../utils/tabAudioUtils.js';
import { initTabListeners, resetTabListeners as resetListeners } from './tab/tabListeners.js';
import { buildSplitTabsMap, createSplitOrTabRenderer } from './tab/splitViewRenderer.js';
import { reconcileChildrenFast } from '../utils/domUtils.js';

// Pre-rendered deterministic SVG icons to avoid repeated template work per row
const VOLUME_UP_15_SVG = renderIcon('volume_up', { size: 15 });
const VOLUME_OFF_15_SVG = renderIcon('volume_off', { size: 15 });
const VOLUME_UP_14_SVG = renderIcon('volume_up', { size: 14 });
const EXPAND_MORE_16_SVG = renderIcon('expand_more', { size: 16 });
const FALLBACK_FAVICON = 'icons/fallback-favicon.svg';
const FAVICON_RETRY_BACKOFF_MS = 30_000;
const FAVICON_MAX_RETRIES = 3;

/**
 * Module-level state for event delegation and keyed render-cycle caching.
 * Caches persist in place across renders and prune disconnected/closed keys in O(N).
 */

/** @type {Function|null} Set per renderTabsAndGroups call, read by listeners on click. */
let currentAddToGroupCallback = null;

/** @type {Map<number, chrome.tabs.Tab>} */
let tabsCache = new Map();
/** @type {Map<number, HTMLElement>} */
let tabElementsCache = new Map();
/** @type {Map<number, HTMLElement>} */
let groupHeaderElementsCache = new Map();
/** @type {Map<number, HTMLElement>} */
let groupContentElementsCache = new Map();
/** @type {Map<number, HTMLElement>} */
let splitGroupElementsCache = new Map();

/** @type {HTMLElement|null} O(1) pointer to the currently active tab element */
let currentActiveTabEl = null;

/** Monotonic render generation counter for O(1) mark-and-prune without extra Sets */
let renderCycleGen = 0;

// Cached prototype DOM templates (keyed by ownerDocument + localized labels) so cold
// renders clone pre-parsed SVG subtrees in 1 C++/JS call instead of invoking the HTML
// parser hundreds of times.
let cachedTabProto = null;
let cachedTabProtoDoc = null;
let cachedTabProtoKey = '';

let cachedGroupHeaderProto = null;
let cachedGroupHeaderProtoDoc = null;
let cachedGroupHeaderProtoLabel = '';

function createAddToGroupButton(label) {
    const btn = document.createElement('button');
    btn.className = 'add-to-group-btn';
    btn.innerHTML = ADD_TO_GROUP_ICON_SVG;
    btn.tabIndex = -1;
    btn.setAttribute('data-action', 'add-to-group');
    btn.title = label;
    btn.setAttribute('aria-label', label);
    return btn;
}

function getTabRowPrototype(groupingAvailable) {
    const closeTabLabel = api.getMessage("closeTab") || "Close Tab";
    const addToGroupLabel = api.getMessage("addToGroup") || "Add tab to new group";
    const addToBookmarkLabel = api.getMessage("addBookmark") || "Add to bookmarks";
    const key = `${groupingAvailable ? 1 : 0}|${closeTabLabel}|${addToGroupLabel}|${addToBookmarkLabel}`;

    if (cachedTabProto && cachedTabProtoDoc === document && cachedTabProtoKey === key) {
        return cachedTabProto;
    }

    const proto = document.createElement('div');
    proto.className = 'tab-item';
    proto.tabIndex = 0;
    proto.setAttribute('role', 'button');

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

    const actionsContainer = document.createElement('div');
    actionsContainer.className = 'tab-actions';
    if (groupingAvailable) {
        actionsContainer.appendChild(createAddToGroupButton(addToGroupLabel));
    }

    const addToBookmarkBtn = document.createElement('button');
    addToBookmarkBtn.className = 'add-to-bookmark-btn';
    addToBookmarkBtn.innerHTML = BOOKMARK_ICON_SVG;
    addToBookmarkBtn.tabIndex = -1;
    addToBookmarkBtn.setAttribute('data-action', 'add-to-bookmark');
    addToBookmarkBtn.title = addToBookmarkLabel;
    addToBookmarkBtn.setAttribute('aria-label', addToBookmarkLabel);

    const closeBtn = document.createElement('button');
    closeBtn.className = 'close-btn';
    closeBtn.textContent = '×';
    closeBtn.tabIndex = -1;
    closeBtn.setAttribute('data-action', 'close');
    closeBtn.title = closeTabLabel;
    closeBtn.setAttribute('aria-label', closeTabLabel);

    actionsContainer.appendChild(addToBookmarkBtn);
    actionsContainer.appendChild(closeBtn);

    proto.appendChild(favicon);
    proto.appendChild(titleWrapper);
    proto.appendChild(audioBtn);
    proto.appendChild(actionsContainer);

    cachedTabProto = proto;
    cachedTabProtoDoc = document;
    cachedTabProtoKey = key;
    return proto;
}

function getGroupHeaderPrototype() {
    const audioLabel = api.getMessage('audioPlayingIndicator') || 'Playing audio';
    if (cachedGroupHeaderProto && cachedGroupHeaderProtoDoc === document && cachedGroupHeaderProtoLabel === audioLabel) {
        return cachedGroupHeaderProto;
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

    const title = document.createElement('span');
    title.className = 'tab-group-title';

    const audioBadge = document.createElement('span');
    audioBadge.className = 'group-audio-indicator hidden';
    audioBadge.innerHTML = VOLUME_UP_14_SVG;
    audioBadge.title = audioLabel;
    audioBadge.setAttribute('aria-label', audioLabel);

    proto.appendChild(arrow);
    proto.appendChild(colorDot);
    proto.appendChild(title);
    proto.appendChild(audioBadge);

    cachedGroupHeaderProto = proto;
    cachedGroupHeaderProtoDoc = document;
    cachedGroupHeaderProtoLabel = audioLabel;
    return proto;
}

function resolveTabListContainer() {
    if (tabListContainer && tabListContainer.isConnected) return tabListContainer;
    return document.getElementById('tab-list') || tabListContainer;
}

/**
 * Resets listeners and all render caches. For tests / container replacement.
 */
export function resetTabListeners() {
    resetListeners();
    currentAddToGroupCallback = null;
    tabsCache = new Map();
    tabElementsCache = new Map();
    groupHeaderElementsCache = new Map();
    groupContentElementsCache = new Map();
    splitGroupElementsCache = new Map();
    currentActiveTabEl = null;
}

/**
 * Returns the current cache of tab objects.
 * @returns {Map<number, chrome.tabs.Tab>}
 */
export function getTabCache() {
    return tabsCache;
}

/**
 * Returns the current cache of tab DOM elements.
 * @returns {Map<number, HTMLElement>}
 */
export function getTabElementsCache() {
    return tabElementsCache;
}

/**
 * Returns the current cache of group header DOM elements.
 * @returns {Map<number, HTMLElement>}
 */
export function getGroupHeaderElementsCache() {
    return groupHeaderElementsCache;
}

/**
 * Synchronous active-tab visual update for `chrome.tabs.onActivated`.
 * Fast path updates the cached outgoing pointer (`currentActiveTabEl`) and
 * incoming `tabElementsCache.get(activeTabId)` via direct Map lookup without
 * waiting for Chrome IPC; falls back to scanning `tabElementsCache` or
 * `querySelector` only when `currentActiveTabEl` or the cache entry is unpopulated.
 *
 * @param {number} activeTabId
 * @returns {boolean} true if the target tab element was found
 */
export function applyActiveTabFast(activeTabId) {
    const numericId = Number(activeTabId);
    if (!Number.isFinite(numericId)) return false;

    if (currentActiveTabEl && currentActiveTabEl._tabId !== numericId) {
        currentActiveTabEl.classList.remove('active');
        currentActiveTabEl.removeAttribute('aria-selected');
        if (currentActiveTabEl._state) currentActiveTabEl._state.active = false;
        const prevTab = tabsCache.get(currentActiveTabEl._tabId);
        if (prevTab) prevTab.active = false;
        currentActiveTabEl = null;
    } else if (!currentActiveTabEl) {
        for (const [id, el] of tabElementsCache) {
            if (id !== numericId && (el._state ? el._state.active : el.classList.contains('active'))) {
                el.classList.remove('active');
                el.removeAttribute('aria-selected');
                if (el._state) el._state.active = false;
                const prevTab = tabsCache.get(id);
                if (prevTab) prevTab.active = false;
            }
        }
    }

    const nextEl = tabElementsCache.get(numericId);
    if (nextEl) {
        if (!nextEl._state || !nextEl._state.active) {
            nextEl.classList.add('active');
            nextEl.setAttribute('aria-selected', 'true');
            if (nextEl._state) nextEl._state.active = true;
        }
        const nextTab = tabsCache.get(numericId);
        if (nextTab) nextTab.active = true;
        currentActiveTabEl = nextEl;
        return true;
    }

    const container = resolveTabListContainer();
    const domEl = container ? container.querySelector(`.tab-item[data-tab-id="${numericId}"]`) : null;
    if (domEl) {
        domEl.classList.add('active');
        domEl.setAttribute('aria-selected', 'true');
        if (domEl._state) domEl._state.active = true;
        currentActiveTabEl = domEl;
        return true;
    }

    return false;
}

export function applyAudioButtonState(audioBtn, tab) {
    if (!audioBtn) return;
    const nextState = getTabAudioState(tab);
    const prevState = audioBtn._audioState !== undefined ? audioBtn._audioState : audioBtn.getAttribute('data-audio-state');
    if (prevState === nextState) return;
    audioBtn._audioState = nextState;
    audioBtn.setAttribute('data-audio-state', nextState);

    if (nextState === 'silent') {
        audioBtn.classList.add('hidden');
        audioBtn.classList.remove('is-playing', 'is-muted');
        return;
    }

    audioBtn.classList.remove('hidden');
    if (nextState === 'playing') {
        audioBtn.classList.add('is-playing');
        audioBtn.classList.remove('is-muted');
        audioBtn.innerHTML = VOLUME_UP_15_SVG;
        const label = api.getMessage('muteTab') || 'Mute tab';
        audioBtn.title = label;
        audioBtn.setAttribute('aria-label', label);
    } else {
        audioBtn.classList.add('is-muted');
        audioBtn.classList.remove('is-playing');
        audioBtn.innerHTML = VOLUME_OFF_15_SVG;
        const label = api.getMessage('unmuteTab') || 'Unmute tab';
        audioBtn.title = label;
        audioBtn.setAttribute('aria-label', label);
    }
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

function retryFailedFaviconsOnOnline() {
    for (const tabItem of tabElementsCache.values()) {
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
    window.addEventListener('online', retryFailedFaviconsOnOnline, { passive: true });
}

function updateTabElement(tabItem, tab, groupingAvailable = state.isTabGroupingAvailable()) {
    const st = tabItem._state;
    const refs = tabItem._refs;
    const isActive = Boolean(tab.active);
    const rawTitle = tab.title ?? '';
    const rawUrl = tab.url ?? '';
    const rawFavIcon = tab.favIconUrl ?? '';
    const rawStatus = tab.status ?? '';
    const winId = tab.windowId;
    const newGroupId = tab.groupId > 0 ? tab.groupId : -1;

    if (!st) {
        // Fallback path for elements created outside createTabElement
        const hasActiveClass = tabItem.classList.contains('active');
        if (isActive && !hasActiveClass) {
            tabItem.classList.add('active');
            tabItem.setAttribute('aria-selected', 'true');
        } else if (!isActive && hasActiveClass) {
            tabItem.classList.remove('active');
            tabItem.removeAttribute('aria-selected');
        }
        if (tabItem.dataset.url !== rawUrl) tabItem.dataset.url = rawUrl;
        if (tabItem.dataset.windowId !== String(winId)) tabItem.dataset.windowId = winId;
        if (newGroupId > 0) tabItem.dataset.groupId = newGroupId;
        else delete tabItem.dataset.groupId;

        const newTitleTooltip = buildTooltip(rawTitle, rawUrl);
        if (tabItem.hasAttribute('data-hover-native-title')) {
            tabItem.dataset.hoverNativeTitle = newTitleTooltip;
        } else {
            tabItem.title = newTitleTooltip;
        }
        tabItem.setAttribute('aria-label', rawTitle);

        const titleSpan = refs ? refs.title : tabItem.querySelector('.tab-title');
        if (titleSpan && titleSpan.textContent !== (rawTitle || 'Loading...')) {
            titleSpan.textContent = rawTitle || 'Loading...';
            if (titleSpan.hasAttribute('data-original-text')) {
                titleSpan.removeAttribute('data-original-text');
            }
        }
        const favicon = refs ? refs.favicon : tabItem.querySelector('.tab-favicon');
        if (favicon) {
            const newSrc = resolveFaviconSrc(rawFavIcon);
            if (favicon.getAttribute('src') !== newSrc) favicon.src = newSrc;
        }
        const audioBtn = refs ? refs.audioBtn : tabItem.querySelector('.tab-audio-btn');
        if (audioBtn) applyAudioButtonState(audioBtn, tab);
        if (isActive) currentActiveTabEl = tabItem;
        return;
    }

    if (st.active !== isActive) {
        st.active = isActive;
        if (isActive) {
            tabItem.classList.add('active');
            tabItem.setAttribute('aria-selected', 'true');
        } else {
            tabItem.classList.remove('active');
            tabItem.removeAttribute('aria-selected');
        }
    }
    if (isActive) {
        currentActiveTabEl = tabItem;
    } else if (currentActiveTabEl === tabItem) {
        currentActiveTabEl = null;
    }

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
        // Hover Summarize may have stashed this row's native title (see
        // hoverTooltip.suppressAnchorTitle) to stop the browser tooltip from
        // covering its summary popup. Keep the stash fresh when suppressed.
        if (tabItem.hasAttribute('data-hover-native-title')) {
            tabItem.setAttribute('data-hover-native-title', newTitleTooltip);
        } else {
            tabItem.title = newTitleTooltip;
        }
        if (titleChanged) {
            st.title = rawTitle;
            tabItem.setAttribute('aria-label', rawTitle);
            const titleSpan = refs.title;
            const displayTitle = rawTitle || 'Loading...';
            if (titleSpan.textContent !== displayTitle) {
                titleSpan.textContent = displayTitle;
            }
            if (titleSpan.hasAttribute('data-original-text')) {
                titleSpan.removeAttribute('data-original-text');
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

    if (st.groupingAvail !== groupingAvailable && refs.actionsContainer) {
        st.groupingAvail = groupingAvailable;
        if (groupingAvailable) {
            if (!refs.addToGroupBtn) {
                const addToGroupLabel = api.getMessage("addToGroup") || "Add tab to new group";
                refs.addToGroupBtn = createAddToGroupButton(addToGroupLabel);
            }
            refs.actionsContainer.insertBefore(refs.addToGroupBtn, refs.actionsContainer.firstChild);
        } else if (refs.addToGroupBtn && refs.addToGroupBtn.parentNode === refs.actionsContainer) {
            refs.actionsContainer.removeChild(refs.addToGroupBtn);
        }
    }
}

function createGroupHeaderElement(group, hasPlayingChild) {
    const groupHeader = getGroupHeaderPrototype().cloneNode(true);
    const isCollapsed = Boolean(group.collapsed);
    const groupTitle = group.title ?? '';
    const groupColor = group.color ?? '';
    const groupColorHex = GROUP_COLORS[groupColor] || '#5f6368';

    const arrow = groupHeader.firstElementChild;
    const colorDot = arrow.nextElementSibling;
    const title = colorDot.nextElementSibling;
    const audioBadge = title.nextElementSibling;

    const hasPlayingStr = hasPlayingChild ? 'true' : 'false';
    groupHeader._groupId = group.id;
    groupHeader.setAttribute('data-group-id', String(group.id));
    groupHeader.setAttribute('aria-expanded', (!isCollapsed).toString());
    groupHeader.setAttribute('data-collapsed', isCollapsed ? 'true' : 'false');
    groupHeader.setAttribute('data-has-playing', hasPlayingStr);
    groupHeader.setAttribute('data-has-playing-child', hasPlayingStr);
    groupHeader.title = groupTitle;

    if (isCollapsed) {
        arrow.classList.add('is-collapsed');
    }
    colorDot.style.backgroundColor = groupColorHex;
    groupHeader.style.setProperty('--group-bg-color', hexToRgba(groupColorHex, 0.2));
    groupHeader.style.setProperty('--group-bg-hover-color', hexToRgba(groupColorHex, 0.35));
    title.textContent = groupTitle;

    if (isCollapsed && hasPlayingChild) {
        audioBadge.classList.remove('hidden');
    }

    groupHeader._refs = { arrow, colorDot, title, audioBadge };
    groupHeader._state = {
        collapsed: isCollapsed,
        hasPlaying: Boolean(hasPlayingChild),
        title: groupTitle,
        color: groupColor,
    };

    return groupHeader;
}

function updateGroupHeaderElement(header, group, hasPlayingChild = false, groupContent = null) {
    const st = header._state;
    const refs = header._refs;
    const isCollapsed = Boolean(group.collapsed);
    const hasPlaying = Boolean(hasPlayingChild);
    const hasPlayingStr = hasPlaying ? 'true' : 'false';
    const groupTitle = group.title ?? '';
    const groupColor = group.color ?? '';
    const contentEl = groupContent || header.nextElementSibling;
    const effectiveCollapsed = contentEl ? contentEl.style.display === 'none' : isCollapsed;
    const shouldHideBadge = !(effectiveCollapsed && hasPlaying);

    if (!st || !refs) {
        const desiredExpanded = (!isCollapsed).toString();
        const desiredCollapsedAttr = isCollapsed ? 'true' : 'false';
        if (header.getAttribute('aria-expanded') !== desiredExpanded) {
            header.setAttribute('aria-expanded', desiredExpanded);
        }
        if (header.dataset.collapsed !== desiredCollapsedAttr) {
            header.dataset.collapsed = desiredCollapsedAttr;
        }
        const arrow = header.querySelector('.tab-group-arrow');
        if (arrow && arrow.classList.contains('is-collapsed') !== isCollapsed) {
            arrow.classList.toggle('is-collapsed', isCollapsed);
        }
        header.dataset.hasPlaying = hasPlayingStr;
        header.dataset.hasPlayingChild = hasPlayingStr;
        const audioBadge = header.querySelector('.group-audio-indicator');
        if (audioBadge && audioBadge.classList.contains('hidden') !== shouldHideBadge) {
            audioBadge.classList.toggle('hidden', shouldHideBadge);
        }
        if (header.title !== groupTitle) header.title = groupTitle;
        const titleSpan = header.querySelector('.tab-group-title');
        if (titleSpan && titleSpan.textContent !== groupTitle) titleSpan.textContent = groupTitle;
        const colorDot = header.querySelector('.tab-group-color-dot');
        const groupColorHex = GROUP_COLORS[groupColor] || '#5f6368';
        if (colorDot) {
            colorDot.style.backgroundColor = groupColorHex;
            header.style.setProperty('--group-bg-color', hexToRgba(groupColorHex, 0.2));
            header.style.setProperty('--group-bg-hover-color', hexToRgba(groupColorHex, 0.35));
        }
        return;
    }

    const desiredExpanded = (!isCollapsed).toString();
    const desiredCollapsedAttr = isCollapsed ? 'true' : 'false';
    if (st.collapsed !== isCollapsed) {
        st.collapsed = isCollapsed;
    }
    if (header.getAttribute('aria-expanded') !== desiredExpanded) {
        header.setAttribute('aria-expanded', desiredExpanded);
    }
    if (header.getAttribute('data-collapsed') !== desiredCollapsedAttr) {
        header.setAttribute('data-collapsed', desiredCollapsedAttr);
    }
    if (refs.arrow.classList.contains('is-collapsed') !== isCollapsed) {
        refs.arrow.classList.toggle('is-collapsed', isCollapsed);
    }

    if (st.hasPlaying !== hasPlaying) {
        st.hasPlaying = hasPlaying;
        header.setAttribute('data-has-playing', hasPlayingStr);
        header.setAttribute('data-has-playing-child', hasPlayingStr);
    } else if (header.getAttribute('data-has-playing') !== hasPlayingStr) {
        header.setAttribute('data-has-playing', hasPlayingStr);
        header.setAttribute('data-has-playing-child', hasPlayingStr);
    }

    if (refs.audioBadge.classList.contains('hidden') !== shouldHideBadge) {
        refs.audioBadge.classList.toggle('hidden', shouldHideBadge);
    }

    if (st.title !== groupTitle) {
        st.title = groupTitle;
        header.title = groupTitle;
        refs.title.textContent = groupTitle;
    }

    if (st.color !== groupColor) {
        st.color = groupColor;
        const groupColorHex = GROUP_COLORS[groupColor] || '#5f6368';
        refs.colorDot.style.backgroundColor = groupColorHex;
        header.style.setProperty('--group-bg-color', hexToRgba(groupColorHex, 0.2));
        header.style.setProperty('--group-bg-hover-color', hexToRgba(groupColorHex, 0.35));
    }
}

export function createTabElement(tab, { onAddToGroupClick } = {}) {
    const groupingAvailable = state.isTabGroupingAvailable();
    const isActive = Boolean(tab.active);
    const rawTitle = tab.title ?? '';
    const rawUrl = tab.url ?? '';
    const rawFavIcon = tab.favIconUrl ?? '';
    const rawStatus = tab.status ?? '';
    const groupId = tab.groupId > 0 ? tab.groupId : -1;

    const tabItem = getTabRowPrototype(groupingAvailable).cloneNode(true);
    const favicon = tabItem.firstElementChild;
    const titleWrapper = favicon.nextElementSibling;
    const title = titleWrapper.firstElementChild;
    const audioBtn = titleWrapper.nextElementSibling;
    const actionsContainer = audioBtn.nextElementSibling;

    let addToGroupBtn = null;
    let addToBookmarkBtn;
    let closeBtn;
    if (groupingAvailable) {
        addToGroupBtn = actionsContainer.firstElementChild;
        addToBookmarkBtn = addToGroupBtn.nextElementSibling;
        closeBtn = addToBookmarkBtn.nextElementSibling;
    } else {
        addToBookmarkBtn = actionsContainer.firstElementChild;
        closeBtn = addToBookmarkBtn.nextElementSibling;
    }

    if (isActive) {
        tabItem.className = 'tab-item active';
        tabItem.setAttribute('aria-selected', 'true');
    }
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
        active: isActive,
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
        inSplit: false,
        groupingAvail: groupingAvailable,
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

    // Cache DOM references and state signature to avoid repeated querySelector & DOM bridge reads
    tabItem._refs = {
        favicon,
        title,
        titleWrapper,
        audioBtn,
        actionsContainer,
        addToGroupBtn,
        addToBookmarkBtn,
        closeBtn,
    };
    tabItem._state = stateObj;

    if (isActive) {
        currentActiveTabEl = tabItem;
    }

    return tabItem;
}

export function renderTabsAndGroups(tabs, groups = [], { onAddToGroupClick } = {}) {
    const container = resolveTabListContainer();
    if (!container) return;

    initTabListeners(container, {
        getTabsCache: () => tabsCache,
        getAddToGroupCallback: () => currentAddToGroupCallback,
    });
    currentAddToGroupCallback = onAddToGroupClick || null;

    const renderGen = ++renderCycleGen;
    const groupingAvailable = state.isTabGroupingAvailable();

    // Track focused descendant inside container so background re-renders never drop focus to <body>
    const activeEl = document.activeElement;
    const preserveFocusEl = (activeEl && activeEl !== document.body && activeEl !== document.documentElement && container.contains(activeEl))
        ? activeEl
        : null;

    // Single pre-pass over tabs: update tabsCache in place, bucket grouped tabs, detect split views
    let tabsByGroup = null;
    let hasAnySplit = false;
    const tabCount = tabs.length;

    for (let i = 0; i < tabCount; i++) {
        const tab = tabs[i];
        tabsCache.set(tab.id, tab);
        if (tab.groupId > 0) {
            if (!tabsByGroup) tabsByGroup = new Map();
            let bucket = tabsByGroup.get(tab.groupId);
            if (!bucket) {
                bucket = [];
                tabsByGroup.set(tab.groupId, bucket);
            }
            bucket.push(tab);
        }
        if (tab.splitViewId && tab.splitViewId > 0) {
            hasAnySplit = true;
        }
    }

    let groupsMap = null;
    if (groups.length > 0) {
        groupsMap = new Map();
        for (let i = 0; i < groups.length; i++) {
            const g = groups[i];
            groupsMap.set(g.id, g);
        }
    }

    let seenTabCount = 0;
    let seenGroupCount = 0;
    let seenSplitGroupCount = 0;

    const getOrCreateTabElement = (tab) => {
        let tabElement = tabElementsCache.get(tab.id);
        if (tabElement) {
            updateTabElement(tabElement, tab, groupingAvailable);
        } else {
            tabElement = createTabElement(tab, { onAddToGroupClick });
            tabElementsCache.set(tab.id, tabElement);
        }
        if (tabElement._seenGen !== renderGen) {
            tabElement._seenGen = renderGen;
            seenTabCount++;
        }
        return tabElement;
    };

    const topLevelChildren = [];

    if (!hasAnySplit) {
        // Fast path (99.9% of renders): zero split-view Maps/Sets/closures allocated
        for (let i = 0; i < tabCount; i++) {
            const tab = tabs[i];

            if (tab.groupId > 0) {
                const group = groupsMap ? groupsMap.get(tab.groupId) : undefined;
                if (!group) continue;

                let groupHeader = groupHeaderElementsCache.get(group.id);
                if (groupHeader && groupHeader._seenGen === renderGen) {
                    continue; // Group already rendered in this pass
                }

                const tabsInThisGroup = tabsByGroup ? (tabsByGroup.get(group.id) || []) : [];
                const groupHasPlaying = hasPlayingAudio(tabsInThisGroup);

                let groupContent = groupContentElementsCache.get(group.id);
                const isCollapsed = Boolean(group.collapsed);
                const desiredDisplay = isCollapsed ? 'none' : 'block';
                if (!groupContent) {
                    groupContent = document.createElement('div');
                    groupContent.className = 'tab-group-content';
                    groupContent.style.display = desiredDisplay;
                    groupContentElementsCache.set(group.id, groupContent);
                } else if (groupContent.style.display !== desiredDisplay) {
                    groupContent.style.display = desiredDisplay;
                }
                groupContent._seenGen = renderGen;

                if (groupHeader) {
                    updateGroupHeaderElement(groupHeader, group, groupHasPlaying, groupContent);
                } else {
                    groupHeader = createGroupHeaderElement(group, groupHasPlaying);
                    groupHeaderElementsCache.set(group.id, groupHeader);
                }
                groupHeader._seenGen = renderGen;
                seenGroupCount++;
                topLevelChildren.push(groupHeader);

                const groupChildren = new Array(tabsInThisGroup.length);
                for (let j = 0; j < tabsInThisGroup.length; j++) {
                    const el = getOrCreateTabElement(tabsInThisGroup[j]);
                    if (el._state && el._state.inSplit) {
                        el.classList.remove('in-split-view');
                        el._state.inSplit = false;
                    }
                    groupChildren[j] = el;
                }
                reconcileChildrenFast(groupContent, groupChildren);
                topLevelChildren.push(groupContent);
            } else {
                const el = getOrCreateTabElement(tab);
                if (el._state && el._state.inSplit) {
                    el.classList.remove('in-split-view');
                    el._state.inSplit = false;
                }
                topLevelChildren.push(el);
            }
        }
    } else {
        // Split-view path
        const renderedTabIds = new Set();
        const splitTabsMap = buildSplitTabsMap(tabs);
        const renderSplitOrTab = createSplitOrTabRenderer({
            splitTabsMap,
            splitGroupElementsCache,
            renderGen,
            renderedTabIds,
            getOrCreateTabElement,
        });

        for (let i = 0; i < tabCount; i++) {
            const tab = tabs[i];
            if (renderedTabIds.has(tab.id)) continue;

            if (tab.groupId > 0) {
                const group = groupsMap ? groupsMap.get(tab.groupId) : undefined;
                if (!group) continue;

                const tabsInThisGroup = tabsByGroup ? (tabsByGroup.get(group.id) || []) : [];
                const groupHasPlaying = hasPlayingAudio(tabsInThisGroup);

                let groupContent = groupContentElementsCache.get(group.id);
                const isCollapsed = Boolean(group.collapsed);
                const desiredDisplay = isCollapsed ? 'none' : 'block';
                if (!groupContent) {
                    groupContent = document.createElement('div');
                    groupContent.className = 'tab-group-content';
                    groupContent.style.display = desiredDisplay;
                    groupContentElementsCache.set(group.id, groupContent);
                } else if (groupContent.style.display !== desiredDisplay) {
                    groupContent.style.display = desiredDisplay;
                }
                groupContent._seenGen = renderGen;

                let groupHeader = groupHeaderElementsCache.get(group.id);
                if (groupHeader) {
                    updateGroupHeaderElement(groupHeader, group, groupHasPlaying, groupContent);
                } else {
                    groupHeader = createGroupHeaderElement(group, groupHasPlaying);
                    groupHeaderElementsCache.set(group.id, groupHeader);
                }
                groupHeader._seenGen = renderGen;
                seenGroupCount++;
                topLevelChildren.push(groupHeader);

                const groupChildren = [];
                for (let j = 0; j < tabsInThisGroup.length; j++) {
                    renderSplitOrTab(tabsInThisGroup[j], groupChildren);
                }
                reconcileChildrenFast(groupContent, groupChildren);
                topLevelChildren.push(groupContent);
            } else {
                renderSplitOrTab(tab, topLevelChildren);
            }
        }

        for (const [, splitEl] of splitGroupElementsCache) {
            if (splitEl._seenGen === renderGen) seenSplitGroupCount++;
        }
    }

    // Reconcile top-level container
    reconcileChildrenFast(container, topLevelChildren);

    // Prune caches ONLY when stale entries exist (zero Map iteration on normal update ticks!)
    if (tabElementsCache.size !== seenTabCount) {
        for (const [id, el] of tabElementsCache) {
            if (el._seenGen !== renderGen) {
                if (currentActiveTabEl === el) currentActiveTabEl = null;
                tabElementsCache.delete(id);
                tabsCache.delete(id);
            }
        }
    }
    if (tabsCache.size !== tabCount) {
        const liveIds = new Set();
        for (let i = 0; i < tabCount; i++) liveIds.add(tabs[i].id);
        for (const id of tabsCache.keys()) {
            if (!liveIds.has(id)) tabsCache.delete(id);
        }
    }
    if (groupHeaderElementsCache.size !== seenGroupCount) {
        for (const [id, el] of groupHeaderElementsCache) {
            if (el._seenGen !== renderGen) {
                groupHeaderElementsCache.delete(id);
                groupContentElementsCache.delete(id);
            }
        }
    }
    if (splitGroupElementsCache.size !== seenSplitGroupCount) {
        for (const [id, el] of splitGroupElementsCache) {
            if (el._seenGen !== renderGen) {
                splitGroupElementsCache.delete(id);
            }
        }
    }

    // Restore keyboard focus if a DOM move blurred a surviving descendant
    if (preserveFocusEl && document.activeElement !== preserveFocusEl && preserveFocusEl.isConnected && container.contains(preserveFocusEl)) {
        container._restoringFocus = true;
        try {
            preserveFocusEl.focus({ preventScroll: true });
        } finally {
            container._restoringFocus = false;
        }
    }
}

import * as api from '../apiManager.js';
import * as state from '../stateManager.js';
import { ADD_TO_GROUP_ICON_SVG, BOOKMARK_ICON_SVG, renderIcon } from '../icons.js';
import { tabListContainer } from './elements.js';
import { GROUP_COLORS, hexToRgba } from './groupColors.js';
import { reconcileDOM } from '../utils/domUtils.js';
import { getTabAudioState, hasPlayingAudio } from '../utils/tabAudioUtils.js';
import { initTabListeners, resetTabListeners as resetListeners } from './tab/tabListeners.js';
import { buildSplitTabsMap, createSplitOrTabRenderer } from './tab/splitViewRenderer.js';

/**
 * Module-level state for event delegation and render-cycle caching.
 * Caches are reassigned per render; listeners read them via getter to see latest.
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

export function applyAudioButtonState(audioBtn, tab) {
    if (!audioBtn) return;
    const state = getTabAudioState(tab);
    if (audioBtn.dataset.audioState === state) return;
    audioBtn.dataset.audioState = state;

    if (state === 'silent') {
        audioBtn.classList.add('hidden');
        audioBtn.classList.remove('is-playing', 'is-muted');
        return;
    }

    audioBtn.classList.remove('hidden');
    if (state === 'playing') {
        audioBtn.classList.add('is-playing');
        audioBtn.classList.remove('is-muted');
        audioBtn.innerHTML = renderIcon('volume_up', { size: 15 });
        const label = api.getMessage('muteTab') || 'Mute tab';
        audioBtn.title = label;
        audioBtn.setAttribute('aria-label', label);
    } else {
        audioBtn.classList.add('is-muted');
        audioBtn.classList.remove('is-playing');
        audioBtn.innerHTML = renderIcon('volume_off', { size: 15 });
        const label = api.getMessage('unmuteTab') || 'Unmute tab';
        audioBtn.title = label;
        audioBtn.setAttribute('aria-label', label);
    }
}

export function createAudioButton(tab) {
    const audioBtn = document.createElement('button');
    audioBtn.type = 'button';
    audioBtn.className = 'tab-audio-btn hidden';
    audioBtn.tabIndex = -1;
    audioBtn.dataset.action = 'toggle-mute';
    applyAudioButtonState(audioBtn, tab);
    return audioBtn;
}

export function createGroupAudioIndicator() {
    const badge = document.createElement('span');
    badge.className = 'group-audio-indicator hidden';
    badge.innerHTML = renderIcon('volume_up', { size: 14 });
    const label = api.getMessage('audioPlayingIndicator') || 'Playing audio';
    badge.title = label;
    badge.setAttribute('aria-label', label);
    return badge;
}

function updateTabElement(tabItem, tab, displayGroupId = tab.groupId) {
    const isActive = tab.active;
    const hasActiveClass = tabItem.classList.contains('active');
    if (isActive && !hasActiveClass) {
        tabItem.classList.add('active');
        tabItem.setAttribute('aria-selected', 'true');
    } else if (!isActive && hasActiveClass) {
        tabItem.classList.remove('active');
        tabItem.removeAttribute('aria-selected');
    }

    if (tabItem.dataset.url !== tab.url) tabItem.dataset.url = tab.url;
    if (tabItem.dataset.windowId !== String(tab.windowId)) tabItem.dataset.windowId = tab.windowId;

    const currentGroupId = tabItem.dataset.groupId ? parseInt(tabItem.dataset.groupId) : -1;
    const newGroupId = displayGroupId > 0 ? displayGroupId : -1;
    if (currentGroupId !== newGroupId) {
        if (newGroupId > 0) tabItem.dataset.groupId = newGroupId;
        else delete tabItem.dataset.groupId;
    }

    let urlPreview = tab.url;
    if (urlPreview && urlPreview.length > 300) {
        urlPreview = urlPreview.substring(0, 300) + '...';
    }
    const newTitleTooltip = `${tab.title}\n${urlPreview}`;
    // Hover Summarize may have stashed this row's native title (see
    // hoverTooltip.suppressAnchorTitle) to stop the browser tooltip from
    // covering its summary popup. While stashed, keep the stash fresh instead
    // of writing the live attribute, so a mid-hover re-render doesn't bring the
    // native tooltip back.
    if (tabItem.dataset.hoverNativeTitle !== undefined) {
        if (tabItem.dataset.hoverNativeTitle !== newTitleTooltip) {
            tabItem.dataset.hoverNativeTitle = newTitleTooltip;
            tabItem.setAttribute('aria-label', tab.title);
        }
    } else if (tabItem.title !== newTitleTooltip) {
        tabItem.title = newTitleTooltip;
        tabItem.setAttribute('aria-label', tab.title);
    }

    const titleSpan = tabItem._refs ? tabItem._refs.title : tabItem.querySelector('.tab-title');
    if (titleSpan && titleSpan.textContent !== tab.title) {
        titleSpan.textContent = tab.title || 'Loading...';
        delete titleSpan.dataset.originalText;
    }

    const favicon = tabItem._refs ? tabItem._refs.favicon : tabItem.querySelector('.tab-favicon');
    if (favicon) {
        const newSrc = (tab.favIconUrl && tab.favIconUrl.startsWith('http')) ? tab.favIconUrl : 'icons/fallback-favicon.svg';
        const currentSrc = favicon.getAttribute('src');
        if (currentSrc !== newSrc && !currentSrc?.endsWith(newSrc)) {
            favicon.src = newSrc;
        }
    }

    const audioBtn = tabItem._refs ? tabItem._refs.audioBtn : tabItem.querySelector('.tab-audio-btn');
    if (audioBtn) {
        applyAudioButtonState(audioBtn, tab);
    }
}

function updateGroupHeaderElement(header, group, hasPlayingChild = false) {
    const isCollapsed = group.collapsed;
    const wasCollapsed = header.dataset.collapsed === 'true';

    if (isCollapsed !== wasCollapsed) {
        header.setAttribute('aria-expanded', (!isCollapsed).toString());
        header.dataset.collapsed = isCollapsed ? 'true' : 'false';
        const arrow = header.querySelector('.tab-group-arrow');
        if (arrow) arrow.classList.toggle('is-collapsed', isCollapsed);
    }

    header.dataset.hasPlayingChild = hasPlayingChild ? 'true' : 'false';
    const audioBadge = header.querySelector('.group-audio-indicator');
    if (audioBadge) {
        audioBadge.classList.toggle('hidden', !(isCollapsed && hasPlayingChild));
    }

    if (header.title !== group.title) header.title = group.title;

    const titleSpan = header.querySelector('.tab-group-title');
    if (titleSpan && titleSpan.textContent !== group.title) {
        titleSpan.textContent = group.title;
    }

    const colorDot = header.querySelector('.tab-group-color-dot');
    const groupColorHex = GROUP_COLORS[group.color] || '#5f6368';
    if (colorDot) {
        colorDot.style.backgroundColor = groupColorHex;
        header.style.setProperty('--group-bg-color', hexToRgba(groupColorHex, 0.2));
        header.style.setProperty('--group-bg-hover-color', hexToRgba(groupColorHex, 0.35));
    }
}

export function createTabElement(tab, { onAddToGroupClick, displayGroupId = tab.groupId }) {
    const tabItem = document.createElement('div');
    tabItem.className = 'tab-item';
    if (tab.active) {
        tabItem.classList.add('active');
        tabItem.setAttribute('aria-selected', 'true');
    }
    tabItem.tabIndex = 0; // Make tab focusable
    tabItem.setAttribute('role', 'button');
    tabItem.dataset.tabId = tab.id;
    tabItem.dataset.url = tab.url;
    tabItem.dataset.windowId = tab.windowId;
    if (displayGroupId > 0) {
        tabItem.dataset.groupId = displayGroupId;
    }

    let urlPreview = tab.url;
    if (urlPreview && urlPreview.length > 300) {
        urlPreview = urlPreview.substring(0, 300) + '...';
    }
    tabItem.title = `${tab.title}\n${urlPreview}`;
    tabItem.setAttribute('aria-label', tab.title);
    const favicon = document.createElement('img');
    favicon.className = 'tab-favicon';
    favicon.alt = "";
    if (tab.favIconUrl && tab.favIconUrl.startsWith('http')) {
        favicon.src = tab.favIconUrl;
    } else {
        favicon.src = 'icons/fallback-favicon.svg';
    }
    favicon.onerror = () => {
        favicon.src = 'icons/fallback-favicon.svg';
    };
    const title = document.createElement('span');
    title.className = 'tab-title';
    title.textContent = tab.title || 'Loading...';

    // 創建 title 容器，用於包裹 title 和可能的 domain
    const titleWrapper = document.createElement('div');
    titleWrapper.className = 'tab-content-wrapper';
    titleWrapper.appendChild(title);

    const closeBtn = document.createElement('button');
    closeBtn.className = 'close-btn';
    closeBtn.textContent = '×';
    closeBtn.tabIndex = -1;
    closeBtn.dataset.action = 'close';
    const closeTabLabel = api.getMessage("closeTab") || "Close Tab";
    closeBtn.title = closeTabLabel;
    closeBtn.setAttribute('aria-label', closeTabLabel);

    const addToGroupBtn = document.createElement('button');
    addToGroupBtn.className = 'add-to-group-btn';
    addToGroupBtn.innerHTML = ADD_TO_GROUP_ICON_SVG;
    addToGroupBtn.tabIndex = -1;
    addToGroupBtn.dataset.action = 'add-to-group';
    const addToGroupLabel = api.getMessage("addToGroup") || "Add tab to new group";
    addToGroupBtn.title = addToGroupLabel;
    addToGroupBtn.setAttribute('aria-label', addToGroupLabel);

    const addToBookmarkBtn = document.createElement('button');
    addToBookmarkBtn.className = 'add-to-bookmark-btn';
    addToBookmarkBtn.innerHTML = BOOKMARK_ICON_SVG;
    addToBookmarkBtn.tabIndex = -1;
    addToBookmarkBtn.dataset.action = 'add-to-bookmark';
    const addToBookmarkLabel = api.getMessage("addBookmark") || "Add to bookmarks";
    addToBookmarkBtn.title = addToBookmarkLabel;
    addToBookmarkBtn.setAttribute('aria-label', addToBookmarkLabel);

    const audioBtn = createAudioButton(tab);

    const actionsContainer = document.createElement('div');
    actionsContainer.className = 'tab-actions';
    // ISSUE-257: no "add to group" affordance where the browser cannot group tabs.
    if (state.isTabGroupingAvailable()) actionsContainer.appendChild(addToGroupBtn);
    actionsContainer.appendChild(addToBookmarkBtn);
    actionsContainer.appendChild(closeBtn);

    tabItem.appendChild(favicon);
    tabItem.appendChild(titleWrapper);
    tabItem.appendChild(audioBtn);
    tabItem.appendChild(actionsContainer);

    // Cache DOM references to avoid repeated querySelector calls
    tabItem._refs = {
        favicon,
        title,
        titleWrapper,
        audioBtn
    };

    return tabItem;
}

export function renderTabsAndGroups(tabs, groups, { onAddToGroupClick }) {
    initTabListeners(tabListContainer, {
        getTabsCache: () => tabsCache,
        getAddToGroupCallback: () => currentAddToGroupCallback,
    });
    currentAddToGroupCallback = onAddToGroupClick;

    // Update cache with full tab objects
    tabsCache = new Map(tabs.map(t => [t.id, t]));

    // New caches for this render cycle
    const newTabElementsCache = new Map();
    const newGroupHeaderElementsCache = new Map();
    const newGroupContentElementsCache = new Map();
    const newSplitGroupElementsCache = new Map();

    const groupsMap = new Map(groups.map(group => [group.id, group]));

    // Optimization: Pre-group tabs by groupId
    const tabsByGroup = new Map();
    for (const tab of tabs) {
        if (tab.groupId > 0) {
            if (!tabsByGroup.has(tab.groupId)) {
                tabsByGroup.set(tab.groupId, []);
            }
            tabsByGroup.get(tab.groupId).push(tab);
        }
    }

    const renderedTabIds = new Set();
    const topLevelChildren = [];

    const splitTabsMap = buildSplitTabsMap(tabs);

    // A tab whose group is missing from `groups` is shown as a plain top-level
    // row (Dia reports groupId on its native groups but tabGroups.query() returns
    // []; Chrome hits this for one frame when a group is created between the
    // two queries behind a render). Such a row must not carry dataset.groupId:
    // drag/drop and search read it as a real group that has a header.
    const displayGroupIdFor = (tab) => (tab.groupId > 0 && groupsMap.has(tab.groupId)) ? tab.groupId : -1;

    // Helper to get or create tab element
    const getOrCreateTabElement = (tab) => {
        const displayGroupId = displayGroupIdFor(tab);
        let tabElement = tabElementsCache.get(tab.id);
        if (tabElement) {
            updateTabElement(tabElement, tab, displayGroupId);
        } else {
            tabElement = createTabElement(tab, { onAddToGroupClick, displayGroupId });
        }
        newTabElementsCache.set(tab.id, tabElement);
        return tabElement;
    };

    const renderSplitOrTab = createSplitOrTabRenderer({
        splitTabsMap,
        splitGroupElementsCache,
        newSplitGroupElementsCache,
        renderedTabIds,
        getOrCreateTabElement,
    });

    for (const tab of tabs) {
        if (renderedTabIds.has(tab.id)) {
            continue;
        }

        if (tab.groupId > 0) {
            const group = groupsMap.get(tab.groupId);
            if (!group) {
                // Unknown group: render flat in tab-strip order instead of dropping the tab.
                renderSplitOrTab(tab, topLevelChildren);
                continue;
            }

            // Optimization: Use pre-grouped tabs
            const tabsInThisGroup = tabsByGroup.get(group.id) || [];
            const groupHasPlaying = hasPlayingAudio(tabsInThisGroup);

            let groupHeader = groupHeaderElementsCache.get(group.id);
            if (groupHeader) {
                updateGroupHeaderElement(groupHeader, group, groupHasPlaying);
            } else {
                groupHeader = document.createElement('div');
                groupHeader.className = 'tab-group-header';
                groupHeader.tabIndex = 0;
                groupHeader.setAttribute('role', 'button');
                // 初始狀態必須在建立時就寫齊(ISSUE-162 C5):updateGroupHeaderElement
                // 只在 isCollapsed 變化時更新,新建的「展開」header 會卡在
                // 無 aria-expanded 的狀態(role=button 卻沒有開合語意)。
                groupHeader.setAttribute('aria-expanded', (!group.collapsed).toString());
                groupHeader.dataset.collapsed = group.collapsed ? 'true' : 'false';

                const arrow = document.createElement('span');
                arrow.className = 'tab-group-arrow is-chevron' + (group.collapsed ? ' is-collapsed' : '');
                arrow.innerHTML = renderIcon('expand_more', { size: 16 });

                const colorDot = document.createElement('div');
                colorDot.className = 'tab-group-color-dot';

                const title = document.createElement('span');
                title.className = 'tab-group-title';

                const audioBadge = createGroupAudioIndicator();

                groupHeader.appendChild(arrow);
                groupHeader.appendChild(colorDot);
                groupHeader.appendChild(title);
                groupHeader.appendChild(audioBadge);

                updateGroupHeaderElement(groupHeader, group, groupHasPlaying);
            }

            groupHeader.dataset.groupId = group.id; // Ensure ID is set
            newGroupHeaderElementsCache.set(group.id, groupHeader);
            topLevelChildren.push(groupHeader);

            // Get or create groupContent container
            let groupContent = groupContentElementsCache.get(group.id);
            if (!groupContent) {
                groupContent = document.createElement('div');
                groupContent.className = 'tab-group-content';
            }
            groupContent.style.display = group.collapsed ? 'none' : 'block';
            newGroupContentElementsCache.set(group.id, groupContent);

            const groupChildren = [];
            for (const groupTab of tabsInThisGroup) {
                renderSplitOrTab(groupTab, groupChildren);
            }
            reconcileDOM(groupContent, groupChildren);

            topLevelChildren.push(groupContent);

        } else {
            renderSplitOrTab(tab, topLevelChildren);
        }
    }

    // Reconcile top-level container
    reconcileDOM(tabListContainer, topLevelChildren);

    // Update caches
    tabElementsCache = newTabElementsCache;
    groupHeaderElementsCache = newGroupHeaderElementsCache;
    groupContentElementsCache = newGroupContentElementsCache;
    splitGroupElementsCache = newSplitGroupElementsCache;
}

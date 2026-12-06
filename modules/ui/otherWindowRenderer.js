/**
 * Other Window Renderer Module
 * Handles rendering of tabs from windows other than the current window.
 */
import * as api from '../apiManager.js';
import * as state from '../stateManager.js';
import * as wsManager from '../workspace/workspaceManager.js';
import { EDIT_ICON_SVG, PIN_ICON_SVG, renderIcon } from '../icons.js';
import { otherWindowsList } from './elements.js';
import { GROUP_COLORS, hexToRgba } from './groupColors.js';
import { getGroupMetaCache, buildSyntheticGroupView } from '../groupMetaCache.js';
import { getBrowserInfo } from '../utils/browserCapabilities.js';
import { createAudioButton, createGroupAudioIndicator } from './tabRenderer.js';
import { hasPlayingAudio } from '../utils/tabAudioUtils.js';
import { getPinnedWindow } from '../window/pinnedWindowStore.js';
import { mergeOtherWindowIntoCurrent } from './pinnedWindowBar.js';
import { bindContextMenu } from './contextMenuManager.js';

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
 * Resets the other window caches.
 * Useful for testing, hot-reload, or when the container element is replaced.
 * @returns {void}
 */
export function resetOtherWindowCaches() {
    otherTabsCache = new Map();
    otherTabElementsCache = new Map();
    otherGroupHeaderElementsCache = new Map();
    otherGroupContentElementsCache = new Map();
    otherWindowFolderElementsCache = new Map();
    otherWindowContentElementsCache = new Map();
}

/**
 * Create a simple tab element for other windows (without group actions)
 * @param {Object} tab - Chrome tab object
 * @returns {HTMLElement}
 */
function createOtherWindowTabElement(tab, displayGroupId = tab.groupId, syntheticGroupId = -1) {
    const tabItem = document.createElement('div');
    tabItem.className = 'tab-item';
    tabItem.setAttribute('role', 'button');
    tabItem.tabIndex = 0;
    tabItem.dataset.tabId = tab.id;
    tabItem.dataset.url = tab.url;
    tabItem.dataset.windowId = tab.windowId;
    if (displayGroupId > 0) {
        tabItem.dataset.groupId = displayGroupId;
    }
    // ISSUE-263: row of a synthetic group (hidden from the tabGroups API); searchManager
    // counts it under this id, drag/drop never sees it (no dataset.groupId).
    if (syntheticGroupId > 0) {
        tabItem.dataset.syntheticGroupId = syntheticGroupId;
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

    const titleWrapper = document.createElement('div');
    titleWrapper.className = 'tab-content-wrapper';
    titleWrapper.appendChild(title);

    const audioBtn = createAudioButton(tab);
    audioBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const currentlyMuted = Boolean(tab.mutedInfo && tab.mutedInfo.muted);
        api.updateTab(tab.id, { muted: !currentlyMuted });
    });

    tabItem.appendChild(favicon);
    tabItem.appendChild(titleWrapper);
    tabItem.appendChild(audioBtn);

    // Cache DOM references
    tabItem._refs = {
        favicon,
        title,
        titleWrapper,
        audioBtn
    };

    // Click to focus the tab and its window
    const activateTab = () => {
        api.updateTab(tab.id, { active: true });
        api.updateWindow(tab.windowId, { focused: true });
    };

    tabItem.addEventListener('click', activateTab);
    tabItem.addEventListener('keydown', (e) => {
        if (e.target !== e.currentTarget) return;

        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            activateTab();
        }
    });

    bindContextMenu(tabItem, tab);

    return tabItem;
}

/**
 * Renders the "Other Windows" section in the sidebar.
 * @param {Array} otherWindows - Array of window objects with tabs
 * @param {number} currentWindowId - ID of the current window
 * @param {Array} allGroups - Array of all tab groups across all windows
 * @param {{ currentWindowIncognito?: boolean, groupMeta?: object, synthesizeHiddenGroups?: boolean }} [options]
 *   currentWindowIncognito (PR #266): gates the merge-into-current-window button.
 *   groupMeta (ISSUE-263): title/color cache + local collapse state for groups the
 *   browser hides; defaults to the storage-backed instance. synthesizeHiddenGroups:
 *   same rule as tabRenderer — off on Google Chrome, whose only "missing group" is
 *   the one-frame creation race, kept flat as in #262.
 */
export function renderOtherWindowsSection(otherWindows, currentWindowId, allGroups = [], {
    currentWindowIncognito,
    groupMeta = getGroupMetaCache(),
    synthesizeHiddenGroups = !getBrowserInfo().isGoogleChrome,
} = {}) {
    if (!otherWindowsList) return;

    // Filter out: current window, non-normal windows (popup/devtools/app — e.g. the
    // Spotlight popup should not appear here), and windows with no tabs.
    const windowsToShow = otherWindows.filter(w => w.id !== currentWindowId && w.type === 'normal' && w.tabs && w.tabs.length > 0);

    // Preserve keyboard focus inside #other-windows-list across full rebuilds
    // so background tab/window events (`debouncedUpdateTabList`) never reset
    // `document.activeElement` to `<body>` mid-navigation.
    let restoreFocusSelector = null;
    const activeEl = document.activeElement;
    if (activeEl && otherWindowsList.contains(activeEl)) {
        const folder = activeEl.closest('.window-folder[data-window-id]');
        const tabRow = activeEl.closest('.tab-item[data-tab-id]');
        if (folder) {
            const wid = folder.dataset.windowId;
            if (activeEl.classList.contains('window-merge-btn')) {
                restoreFocusSelector = `.window-folder[data-window-id="${wid}"] .window-merge-btn`;
            } else if (activeEl.classList.contains('window-edit-btn')) {
                restoreFocusSelector = `.window-folder[data-window-id="${wid}"] .window-edit-btn`;
            } else {
                restoreFocusSelector = `.window-folder[data-window-id="${wid}"]`;
            }
        } else if (tabRow) {
            const tid = tabRow.dataset.tabId;
            if (activeEl.classList.contains('tab-audio-btn')) {
                restoreFocusSelector = `.tab-item[data-tab-id="${tid}"] .tab-audio-btn`;
            } else {
                restoreFocusSelector = `.tab-item[data-tab-id="${tid}"]`;
            }
        }
    }

    otherWindowsList.innerHTML = '';

    if (windowsToShow.length === 0) return;

    // Optimization: Pre-group all groups by windowId
    const groupsByWindow = new Map();
    for (const g of allGroups) {
        if (!groupsByWindow.has(g.windowId)) {
            groupsByWindow.set(g.windowId, []);
        }
        groupsByWindow.get(g.windowId).push(g);
    }

    // Reset and rebuild cache
    otherTabsCache.clear();
    otherTabElementsCache.clear();
    otherGroupHeaderElementsCache.clear();
    otherGroupContentElementsCache.clear();
    otherWindowFolderElementsCache.clear();
    otherWindowContentElementsCache.clear();

    windowsToShow.forEach(window => {
        window.tabs.forEach(tab => {
            otherTabsCache.set(tab.id, tab);
        });
    });

    // Use DocumentFragment to batch DOM updates
    const fragment = document.createDocumentFragment();

    windowsToShow.forEach((window, index) => {
        // Use bookmark-folder style
        const folderItem = document.createElement('div');
        folderItem.className = 'window-folder';
        folderItem.tabIndex = 0;
        folderItem.setAttribute('role', 'button');
        folderItem.setAttribute('aria-expanded', 'false');
        folderItem.dataset.windowId = window.id;

        const icon = document.createElement('span');
        icon.className = 'window-icon is-chevron is-collapsed';
        icon.innerHTML = renderIcon('expand_more', { size: 16 });

        // Title precedence: explicit per-window custom name > pinned search
        // window query (BASE-031) > bound workspace's name > "Window N".
        const customName = state.getWindowName(window.id);
        const pinnedEntry = getPinnedWindow(window.id);
        const boundWsId = wsManager.getActiveWorkspaceId(window.id);
        const boundWs = boundWsId ? wsManager.getWorkspace(boundWsId) : null;
        const defaultName = pinnedEntry
            ? pinnedEntry.query
            : (boundWs ? boundWs.name : `Window ${index + 1}`);
        const titleText = customName || `${defaultName} (${window.tabs.length})`;
        folderItem.title = customName || defaultName;
        if (pinnedEntry) {
            folderItem.classList.add('is-pinned-window');
        }

        const title = document.createElement('span');
        title.className = 'window-title';
        title.textContent = titleText;
        title.style.flex = '1';

        // Chrome forbids moving tabs across incognito boundaries (spanning mode);
        // only expose the merge action when both windows share the same incognito profile (PR #266 review #3).
        const canMergeIntoCurrent = currentWindowIncognito === undefined
            || Boolean(window.incognito) === Boolean(currentWindowIncognito);

        let mergeBtn = null;
        if (canMergeIntoCurrent) {
            mergeBtn = document.createElement('button');
            mergeBtn.type = 'button';
            mergeBtn.className = 'window-merge-btn';
            mergeBtn.innerHTML = renderIcon('call_merge', { size: 15 });
            mergeBtn.tabIndex = -1;
            const mergeWindowLabel = api.getMessage('mergeWindowIntoCurrent') || 'Merge into current window';
            mergeBtn.title = mergeWindowLabel;
            mergeBtn.setAttribute('aria-label', mergeWindowLabel);
            mergeBtn.onclick = (e) => {
                e.stopPropagation();
                mergeOtherWindowIntoCurrent(window.id, currentWindowId);
            };
        }

        const editBtn = document.createElement('button');
        editBtn.className = 'window-edit-btn';
        editBtn.innerHTML = EDIT_ICON_SVG;
        editBtn.style.marginLeft = '4px';
        editBtn.tabIndex = -1;
        const renameWindowLabel = api.getMessage('renameWindow') || 'Rename Window';
        editBtn.title = renameWindowLabel;
        editBtn.setAttribute('aria-label', renameWindowLabel);

        editBtn.onclick = async (e) => {
            e.stopPropagation();
            const modal = await import('../modalManager.js');
            const newName = await modal.showPrompt({
                title: api.getMessage('renameWindowDialogTitle') || 'Rename Window',
                confirmButtonText: api.getMessage('saveButton') || 'Save',
                defaultValue: customName || ''
            });

            if (newName !== null) {
                await state.setWindowName(window.id, newName);
                // Clearing the custom name falls back to the workspace-aware default.
                title.textContent = newName || `${defaultName} (${window.tabs.length})`;
            }
        };

        editBtn.addEventListener('mouseenter', () => editBtn.style.opacity = '1');
        editBtn.addEventListener('mouseleave', () => editBtn.style.opacity = '0.6');

        folderItem.style.display = 'flex';
        folderItem.style.alignItems = 'center';

        const windowHasPlaying = hasPlayingAudio(window.tabs);
        const windowAudioBadge = createGroupAudioIndicator();
        windowAudioBadge.classList.toggle('hidden', !windowHasPlaying);

        folderItem.appendChild(icon);
        if (pinnedEntry) {
            const pinBadge = document.createElement('span');
            pinBadge.className = 'window-pin-badge';
            pinBadge.innerHTML = renderIcon('push_pin', { size: 13 });
            pinBadge.setAttribute('aria-hidden', 'true');
            folderItem.appendChild(pinBadge);
        }
        folderItem.appendChild(title);
        folderItem.appendChild(windowAudioBadge);
        if (mergeBtn) {
            folderItem.appendChild(mergeBtn);
        }
        folderItem.appendChild(editBtn);

        otherWindowFolderElementsCache.set(window.id, folderItem);

        const folderContent = document.createElement('div');
        folderContent.className = 'folder-content';
        folderContent.style.display = 'none';
        otherWindowContentElementsCache.set(window.id, folderContent);

        // Get groups for this window
        const windowGroups = groupsByWindow.get(window.id) || [];
        const groupsMap = new Map(windowGroups.map(group => [group.id, group]));

        // Optimization: Pre-group tabs for this window
        const tabsByGroup = new Map();
        for (const t of window.tabs) {
            if (t.groupId > 0) {
                if (!tabsByGroup.has(t.groupId)) {
                    tabsByGroup.set(t.groupId, []);
                }
                tabsByGroup.get(t.groupId).push(t);
            }
        }

        const renderedTabIds = new Set();

        // Render tabs with group support
        for (const tab of window.tabs) {
            if (renderedTabIds.has(tab.id)) continue;

            if (tab.groupId > 0) {
                const group = groupsMap.get(tab.groupId);
                if (!group && !synthesizeHiddenGroups) {
                    // Google Chrome race frame (#262): flat row inside the folder, no dataset.groupId.
                    const tabElement = createOtherWindowTabElement(tab, -1);
                    otherTabElementsCache.set(tab.id, tabElement);
                    folderContent.appendChild(tabElement);
                    renderedTabIds.add(tab.id);
                    continue;
                }
                // Optimization: Use pre-grouped tabs
                const tabsInThisGroup = tabsByGroup.get(tab.groupId) || [];
                // Group missing from `allGroups` (Dia pinned group — hidden from the
                // tabGroups API, groupId kept on its tabs): rebuild it as a synthetic
                // group from membership (ISSUE-263). Same rule as tabRenderer.
                const synthetic = !group;
                const view = group || buildSyntheticGroupView(tab.groupId, tabsInThisGroup, groupMeta, api.getMessage);

                const groupHeader = document.createElement('div');
                groupHeader.className = 'tab-group-header' + (synthetic ? ' is-synthetic' : '');
                groupHeader.tabIndex = 0;
                groupHeader.setAttribute('role', 'button');
                groupHeader.setAttribute('aria-expanded', (!view.collapsed).toString());
                groupHeader.dataset.collapsed = view.collapsed ? 'true' : 'false';
                // A synthetic header must NOT carry dataset.groupId (searchManager /
                // dragDropManager read it as a real group).
                if (synthetic) groupHeader.dataset.syntheticGroupId = view.id;
                else groupHeader.dataset.groupId = view.id;
                groupHeader.title = view.tooltip || view.title;

                const arrow = document.createElement('span');
                arrow.className = 'tab-group-arrow is-chevron';
                arrow.innerHTML = renderIcon('expand_more', { size: 16 });
                arrow.classList.toggle('is-collapsed', view.collapsed);

                const colorDot = document.createElement('div');
                colorDot.className = 'tab-group-color-dot';
                const groupColorHex = GROUP_COLORS[view.color] || '#5f6368';
                colorDot.style.backgroundColor = groupColorHex;

                const groupTitle = document.createElement('span');
                groupTitle.className = 'tab-group-title';
                groupTitle.textContent = view.title;

                groupHeader.style.backgroundColor = hexToRgba(groupColorHex, 0.2);
                groupHeader.style.setProperty('--group-bg-hover-color', hexToRgba(groupColorHex, 0.35));
                groupHeader.addEventListener('mouseenter', () => {
                    groupHeader.style.backgroundColor = hexToRgba(groupColorHex, 0.35);
                });
                groupHeader.addEventListener('mouseleave', () => {
                    groupHeader.style.backgroundColor = hexToRgba(groupColorHex, 0.2);
                });

                const groupHasPlaying = hasPlayingAudio(tabsInThisGroup);
                const groupAudioBadge = createGroupAudioIndicator();
                groupAudioBadge.classList.toggle('hidden', !(view.collapsed && groupHasPlaying));

                groupHeader.appendChild(arrow);
                groupHeader.appendChild(colorDot);
                if (synthetic) groupHeader.insertAdjacentHTML('beforeend', PIN_ICON_SVG); // static, trusted markup
                groupHeader.appendChild(groupTitle);
                groupHeader.appendChild(groupAudioBadge);
                folderContent.appendChild(groupHeader);
                otherGroupHeaderElementsCache.set(view.id, groupHeader);

                const groupContent = document.createElement('div');
                groupContent.className = 'tab-group-content' + (synthetic ? ' is-synthetic' : '');
                groupContent.style.display = view.collapsed ? 'none' : 'block';
                otherGroupContentElementsCache.set(view.id, groupContent);

                for (const groupTab of tabsInThisGroup) {
                    if (renderedTabIds.has(groupTab.id)) continue;
                    const tabElement = synthetic
                        ? createOtherWindowTabElement(groupTab, -1, view.id)
                        : createOtherWindowTabElement(groupTab);
                    otherTabElementsCache.set(groupTab.id, tabElement);
                    groupContent.appendChild(tabElement);
                    renderedTabIds.add(groupTab.id);
                }
                folderContent.appendChild(groupContent);

                groupHeader.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const isCollapsed = groupContent.style.display === 'none';
                    const nextCollapsed = !isCollapsed;
                    groupContent.style.display = isCollapsed ? 'block' : 'none';
                    arrow.classList.toggle('is-collapsed', nextCollapsed);
                    groupAudioBadge.classList.toggle('hidden', !(nextCollapsed && groupHasPlaying));
                    groupHeader.setAttribute('aria-expanded', isCollapsed.toString());
                    groupHeader.dataset.collapsed = isCollapsed ? 'false' : 'true';
                    // Other-window headers only toggle the DOM; a synthetic group also
                    // remembers it locally since the browser hides it from the API.
                    if (synthetic) Promise.resolve(groupMeta.setCollapsed(view.id, !isCollapsed)).catch(() => { /* memory-only */ });
                });

                groupHeader.addEventListener('keydown', (e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        e.stopPropagation();
                        groupHeader.click();
                    }
                });
            } else {
                const tabElement = createOtherWindowTabElement(tab);
                otherTabElementsCache.set(tab.id, tabElement);
                folderContent.appendChild(tabElement);
                renderedTabIds.add(tab.id);
            }
        }

        // Toggle collapse on click
        const toggleCollapse = () => {
            const isExpanded = folderContent.style.display !== 'none';
            folderContent.style.display = isExpanded ? 'none' : 'block';
            icon.classList.toggle('is-collapsed', isExpanded);
            windowAudioBadge.classList.toggle('hidden', !(isExpanded && windowHasPlaying));
            folderItem.setAttribute('aria-expanded', !isExpanded);
        };

        folderItem.addEventListener('click', toggleCollapse);
        folderItem.addEventListener('keydown', (e) => {
            if (e.target !== e.currentTarget) return;

            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                toggleCollapse();
            }
        });

        fragment.appendChild(folderItem);
        fragment.appendChild(folderContent);
    });
    otherWindowsList.appendChild(fragment);
    if (restoreFocusSelector) {
        const nextFocusTarget = otherWindowsList.querySelector(restoreFocusSelector);
        if (nextFocusTarget) {
            nextFocusTarget.focus({ preventScroll: true });
        }
    }
}

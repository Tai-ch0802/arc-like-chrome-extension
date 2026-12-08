import * as api from './apiManager.js';
import * as ui from './uiManager.js';
import * as state from './stateManager.js';
import * as modal from './modalManager.js';

/** @type {Map<HTMLElement, any>} Live container -> Sortable instance map for #tab-list and .tab-group-content */
const tabSortableMap = new Map();
/** @type {Map<HTMLElement, any>} Live container -> Sortable instance map for #bookmark-list and .folder-content */
const bookmarkSortableMap = new Map();

/** Mutable callback refs so reused Sortable instances never invoke stale closures */
const callbacksRef = {
    updateTabList: null,
    refreshBookmarks: null,
};

let tabSortableEpoch = 0;
let bmSortableEpoch = 0;
let folderOpenTimer = null;
let folderExpandedListenerBound = false;
let reducedMotionQuery = null;
let reducedMotionListenerBound = false;

const SORTABLE_DEFAULT_ANIMATION_MS = 150;

const prefersReducedMotion = () =>
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    Boolean(window.matchMedia('(prefers-reduced-motion: reduce)')?.matches);

const getSortableAnimationMs = () => (prefersReducedMotion() ? 0 : SORTABLE_DEFAULT_ANIMATION_MS);

function setInstanceAnimation(instance, duration) {
    if (!instance) return;
    if (typeof instance.option === 'function') {
        instance.option('animation', duration);
    } else if (instance.options && typeof instance.options === 'object') {
        instance.options.animation = duration;
    }
}

function syncAllSortableAnimations() {
    const duration = getSortableAnimationMs();
    for (const instance of tabSortableMap.values()) {
        setInstanceAnimation(instance, duration);
    }
    for (const instance of bookmarkSortableMap.values()) {
        setInstanceAnimation(instance, duration);
    }
}

function ensureReducedMotionListener() {
    if (reducedMotionListenerBound) return;
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (!mql) return;
    reducedMotionQuery = mql;
    if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', syncAllSortableAnimations);
        reducedMotionListenerBound = true;
    } else if (typeof mql.addListener === 'function') {
        mql.addListener(syncAllSortableAnimations);
        reducedMotionListenerBound = true;
    }
}

function teardownReducedMotionListener() {
    if (!reducedMotionQuery || !reducedMotionListenerBound) return;
    if (typeof reducedMotionQuery.removeEventListener === 'function') {
        reducedMotionQuery.removeEventListener('change', syncAllSortableAnimations);
    } else if (typeof reducedMotionQuery.removeListener === 'function') {
        reducedMotionQuery.removeListener(syncAllSortableAnimations);
    }
    reducedMotionQuery = null;
    reducedMotionListenerBound = false;
}

const TAB_SORTABLE_OPTIONS = {
    group: {
        name: 'shared-list',
        pull: true,
        put: true
    },
    animation: SORTABLE_DEFAULT_ANIMATION_MS,
    scroll: true,
    scrollSensitivity: 50,
    scrollSpeed: 15,
    // Specify which elements can be dragged:
    // - .tab-item (but not .in-split-view - those are filtered out)
    // - .tab-group-header
    // - .tab-split-group (entire split view groups)
    draggable: '.tab-item, .tab-group-header, .tab-split-group',
    // Prevent dragging individual tabs within a split view to preserve splitViewId
    filter: '.in-split-view',
    preventOnFilter: true,
    onEnd: (evt) => handleDragEnd(evt, callbacksRef.updateTabList),
    onAdd: (evt) => handleDragAdd(evt, callbacksRef.updateTabList),
};

const BOOKMARK_SORTABLE_OPTIONS = {
    group: {
        name: 'shared-list',
        pull: true,
        put: true
    },
    animation: SORTABLE_DEFAULT_ANIMATION_MS,
    scroll: true,
    scrollSensitivity: 50,
    scrollSpeed: 15,
    // Only allow dragging .bookmark-item and .bookmark-folder, not .folder-content
    draggable: '.bookmark-item, .bookmark-folder',
    onEnd: (evt) => handleBookmarkDrop(evt, callbacksRef.refreshBookmarks, callbacksRef.updateTabList),
    onAdd: (evt) => handleBookmarkDrop(evt, callbacksRef.refreshBookmarks, callbacksRef.updateTabList),
    onDragOver: function (evt) {
        clearTimeout(folderOpenTimer);
        const { related } = evt;
        if (related && related.classList) {
            const isCollapsedFolder = related.classList.contains('bookmark-folder') &&
                related.getAttribute('aria-expanded') === 'false';
            if (isCollapsedFolder) {
                folderOpenTimer = setTimeout(() => {
                    related.click();
                }, 1000);
            }
        }
    },
};

function createTabSortable(container, animationMs) {
    return new Sortable(container, { ...TAB_SORTABLE_OPTIONS, animation: animationMs });
}

function createBookmarkSortable(container, animationMs) {
    return new Sortable(container, { ...BOOKMARK_SORTABLE_OPTIONS, animation: animationMs });
}

function resolveTabContainer() {
    if (ui.tabListContainer && ui.tabListContainer.isConnected) return ui.tabListContainer;
    return document.getElementById('tab-list') || ui.tabListContainer;
}

function resolveBookmarkContainer() {
    if (ui.bookmarkListContainer && ui.bookmarkListContainer.isConnected) return ui.bookmarkListContainer;
    return document.getElementById('bookmark-list') || ui.bookmarkListContainer;
}

function pruneDisconnectedFromMap(map) {
    for (const [el, instance] of map) {
        if (!el.isConnected) {
            instance.destroy();
            map.delete(el);
        }
    }
}

function initialize(refreshBookmarks, updateTabList) {
    initializeTabSortable(updateTabList);
    initializeBookmarkSortable(refreshBookmarks, updateTabList);

    if (!folderExpandedListenerBound) {
        folderExpandedListenerBound = true;
        // Listen for folder expansion to initialize Sortable for newly expanded containers
        document.addEventListener('folderExpanded', () => {
            initializeBookmarkSortable(callbacksRef.refreshBookmarks, callbacksRef.updateTabList);
        });
    }
}

function initializeTabSortable(updateTabList) {
    if (typeof updateTabList === 'function') {
        callbacksRef.updateTabList = updateTabList;
    }

    const rootContainer = resolveTabContainer();
    if (typeof Sortable === 'undefined' || !rootContainer || !rootContainer.isConnected) {
        pruneDisconnectedFromMap(tabSortableMap);
        return;
    }

    ensureReducedMotionListener();
    const animationMs = getSortableAnimationMs();

    const epoch = ++tabSortableEpoch;
    let activeCount = 1;
    rootContainer._tabSortableEpoch = epoch;
    if (!tabSortableMap.has(rootContainer)) {
        tabSortableMap.set(rootContainer, createTabSortable(rootContainer, animationMs));
    }

    // .tab-group-content containers in the main tab list are direct children of #tab-list.
    // Walking direct siblings skips traversing thousands of inner tab spans/buttons/SVGs.
    for (let child = rootContainer.firstElementChild; child !== null; child = child.nextElementSibling) {
        if (child.classList.contains('tab-group-content')) {
            child._tabSortableEpoch = epoch;
            activeCount++;
            if (!tabSortableMap.has(child)) {
                tabSortableMap.set(child, createTabSortable(child, animationMs));
            }
        }
    }

    if (tabSortableMap.size !== activeCount) {
        for (const [el, instance] of tabSortableMap) {
            if (el._tabSortableEpoch !== epoch || !el.isConnected) {
                instance.destroy();
                tabSortableMap.delete(el);
            }
        }
    }
}

function syncBookmarkContainerTree(container, epoch, animationMs) {
    let count = 1;
    container._bmSortableEpoch = epoch;
    if (!bookmarkSortableMap.has(container)) {
        bookmarkSortableMap.set(container, createBookmarkSortable(container, animationMs));
    }
    // .folder-content is always a direct child of #bookmark-list or a parent .folder-content
    for (let child = container.firstElementChild; child !== null; child = child.nextElementSibling) {
        if (child.classList.contains('folder-content')) {
            count += syncBookmarkContainerTree(child, epoch, animationMs);
        }
    }
    return count;
}

function initializeBookmarkSortable(refreshBookmarks, updateTabList) {
    if (typeof refreshBookmarks === 'function') {
        callbacksRef.refreshBookmarks = refreshBookmarks;
    }
    if (typeof updateTabList === 'function') {
        callbacksRef.updateTabList = updateTabList;
    }

    const rootContainer = resolveBookmarkContainer();
    if (typeof Sortable === 'undefined' || !rootContainer || !rootContainer.isConnected) {
        pruneDisconnectedFromMap(bookmarkSortableMap);
        return;
    }

    ensureReducedMotionListener();
    const animationMs = getSortableAnimationMs();

    const epoch = ++bmSortableEpoch;
    const activeCount = syncBookmarkContainerTree(rootContainer, epoch, animationMs);

    if (bookmarkSortableMap.size !== activeCount) {
        for (const [el, instance] of bookmarkSortableMap) {
            if (el._bmSortableEpoch !== epoch || !el.isConnected) {
                instance.destroy();
                bookmarkSortableMap.delete(el);
            }
        }
    }
}

/**
 * Returns the live Map of tab containers to Sortable instances (for diagnostics & unit tests).
 * @returns {Map<HTMLElement, any>}
 */
function getTabSortableMap() {
    return tabSortableMap;
}

/**
 * Returns the live Map of bookmark containers to Sortable instances (for diagnostics & unit tests).
 * @returns {Map<HTMLElement, any>}
 */
function getBookmarkSortableMap() {
    return bookmarkSortableMap;
}

/**
 * Destroys all active Sortable instances and resets tracking maps (for tests).
 */
function resetSortableInstances() {
    for (const instance of tabSortableMap.values()) {
        instance.destroy();
    }
    tabSortableMap.clear();
    for (const instance of bookmarkSortableMap.values()) {
        instance.destroy();
    }
    bookmarkSortableMap.clear();
    callbacksRef.updateTabList = null;
    callbacksRef.refreshBookmarks = null;
    teardownReducedMotionListener();
}

async function handleDragEnd(evt, updateTabList) {
    if (evt.to.closest('#bookmark-list')) {
        return;
    }
    const { item, newIndex } = evt;
    try {
        await moveItem(item, newIndex, evt.to);
    } catch (error) {
        console.error("Error in moveItem:", error);
    }
}

async function handleDragAdd(evt, updateTabList) {
    const { item, newIndex, to, from } = evt;
    if (item.classList.contains('bookmark-item') || item.classList.contains('bookmark-folder')) {
        from.appendChild(item);
        return;
    }

    let tabIdsToMove = [];
    if (item.classList.contains('tab-split-group')) {
        const children = Array.from(item.querySelectorAll('.tab-item'));
        tabIdsToMove = children.map(el => parseInt(el.dataset.tabId, 10)).filter(id => !isNaN(id));
    } else {
        const id = parseInt(item.dataset.tabId, 10);
        if (id) tabIdsToMove.push(id);
    }

    if (tabIdsToMove.length === 0) return;

    // When adding to a group or ungrouping, Chrome API handles the move internally.
    // We should NOT call moveItem afterwards as it causes race conditions/crashes.
    if (to.classList.contains('tab-group-content')) {
        const header = to.previousElementSibling;
        const targetGroupId = parseInt(header.dataset.groupId, 10);
        await api.groupTabs(tabIdsToMove, targetGroupId);
        // No moveItem call - groupTabs handles positioning
    } else if (to.id === 'tab-list') {
        await api.ungroupTabs(tabIdsToMove);
        // No moveItem call - ungroupTabs handles positioning
    }
}

function getNextDraggable(currentElement) {
    // Helper to check if element matches draggable selector
    const matches = (el) => {
        return (el.classList.contains('tab-item') && !el.classList.contains('in-split-view')) ||
            el.classList.contains('tab-group-header') ||
            el.classList.contains('tab-split-group');
    };

    // Try next sibling
    let sibling = currentElement.nextElementSibling;

    while (sibling) {
        // If sibling is a group content, we want its first child
        if (sibling.classList.contains('tab-group-content')) {
            let child = sibling.firstElementChild;
            while (child) {
                if (matches(child)) return child;
                child = child.nextElementSibling;
            }
        } else if (matches(sibling)) {
            return sibling;
        }
        sibling = sibling.nextElementSibling;
    }

    // If no sibling found in current container, go up
    const parent = currentElement.parentElement;
    if (parent && parent.classList.contains('tab-group-content')) {
        // We are inside a group. Continue from parent's next sibling.
        return getNextDraggable(parent);
    }

    return undefined;
}

async function moveItem(item, newIndex, container) {
    // Optimized: Use DOM traversal to find the next draggable element instead of querySelectorAll
    // which eliminates O(N) operations on large tab lists.
    const targetElement = getNextDraggable(item);

    let targetAbsoluteIndex = -1;
    if (targetElement) {
        if (targetElement.classList.contains('tab-item')) {
            const targetTabId = parseInt(targetElement.dataset.tabId, 10);
            const tab = await api.getTab(targetTabId);
            targetAbsoluteIndex = tab.index;
        } else if (targetElement.classList.contains('tab-group-header')) {
            const targetGroupId = parseInt(targetElement.dataset.groupId, 10);
            if (!isNaN(targetGroupId)) {
                const tabsInGroup = await api.getTabsInGroup(targetGroupId);
                if (tabsInGroup.length > 0) {
                    targetAbsoluteIndex = Math.min(...tabsInGroup.map(t => t.index));
                }
            }
        } else if (targetElement.classList.contains('tab-split-group')) {
            // If target is a split group, target the index of its first child tab
            const firstChild = targetElement.querySelector('.tab-item');
            if (firstChild) {
                const targetTabId = parseInt(firstChild.dataset.tabId, 10);
                const tab = await api.getTab(targetTabId);
                targetAbsoluteIndex = tab.index;
            }
        }
    }

    if (item.classList.contains('tab-item')) {
        const tabIdToMove = parseInt(item.dataset.tabId, 10);
        await api.moveTab(tabIdToMove, targetAbsoluteIndex);
    } else if (item.classList.contains('tab-group-header')) {
        const groupIdToMove = parseInt(item.dataset.groupId, 10);
        await api.moveTabGroup(groupIdToMove, targetAbsoluteIndex);
    } else if (item.classList.contains('tab-split-group')) {
        const children = Array.from(item.querySelectorAll('.tab-item'));
        const tabIdsToMove = children.map(el => parseInt(el.dataset.tabId, 10)).filter(id => !isNaN(id));
        if (tabIdsToMove.length > 0) {
            await api.moveTab(tabIdsToMove, targetAbsoluteIndex);
        }
    }
}

async function handleBookmarkDrop(evt, refreshBookmarks, updateTabList) {
    const { item, to, newIndex } = evt;
    if (item.classList.contains('tab-item')) {
        const tabId = parseInt(item.dataset.tabId, 10);
        const title = item.querySelector('.tab-title').textContent;
        const url = item.dataset.url;
        const parentId = to.dataset.parentId;
        if (title && url && parentId && tabId) {
            // Check for duplicate bookmark
            const existingBookmark = await api.searchBookmarksByUrl(url);
            if (existingBookmark) {
                const confirm = await modal.showConfirm({
                    title: api.getMessage('duplicateBookmarkConfirm', existingBookmark.title),
                    confirmButtonText: api.getMessage('addButton'),
                    cancelButtonText: api.getMessage('cancelButton')
                });
                if (!confirm) {
                    // User cancelled, do not create bookmark.
                    // SortableJS will handle returning the item to its original list.
                    if (refreshBookmarks) refreshBookmarks();
                    if (updateTabList) updateTabList();
                    return;
                }
            }
            const newBookmark = await api.createBookmark({
                parentId: parentId,
                title: title,
                url: url,
                index: newIndex
            });
            // Add the link between the original tab and the new bookmark
            if (newBookmark) {
                await state.addLinkedTab(newBookmark.id, tabId);
            }
            item.remove();
            if (refreshBookmarks) refreshBookmarks();
            if (updateTabList) updateTabList();
        }
        return;
    }
    const bookmarkId = item.dataset.bookmarkId;
    const newParentId = to.dataset.parentId;
    if (!bookmarkId || !newParentId) return;
    let safeIndex;
    try {
        const destinationChildren = await api.getBookmarkChildren(newParentId);
        safeIndex = Math.min(newIndex, destinationChildren.length);
        await api.moveBookmark(bookmarkId, {
            parentId: newParentId,
            index: safeIndex
        });
        if (refreshBookmarks) refreshBookmarks();
    } catch (error) {
        console.error("Failed to move bookmark with safe index. Details:", {
            bookmarkId,
            newParentId,
            originalIndex: newIndex,
            safeIndex,
            error
        });
        if (refreshBookmarks) refreshBookmarks();
    }
}

export {
    initialize,
    initializeTabSortable,
    initializeBookmarkSortable,
    getTabSortableMap,
    getBookmarkSortableMap,
    resetSortableInstances,
};

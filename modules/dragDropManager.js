import * as api from './apiManager.js';
import * as ui from './uiManager.js';
import * as state from './stateManager.js';
import * as modal from './modalManager.js';

let tabSortableInstances = [];
let bookmarkSortableInstances = [];
let folderOpenTimer = null;

function initialize(refreshBookmarks, updateTabList) {
    initializeTabSortable(updateTabList);
    initializeBookmarkSortable(refreshBookmarks, updateTabList);

    // Listen for folder expansion to reinitialize Sortable for new containers
    document.addEventListener('folderExpanded', () => {
        initializeBookmarkSortable(refreshBookmarks, updateTabList);
    });
}

function initializeTabSortable(updateTabList) {
    tabSortableInstances.forEach(instance => instance.destroy());
    tabSortableInstances = [];
    const sortableOptions = {
        group: {
            name: 'shared-list',
            pull: true,
            put: true
        },
        animation: 150,
        scroll: true,
        scrollSensitivity: 50,
        scrollSpeed: 15,
        // Specify which elements can be dragged:
        // - .tab-item (but not .in-split-view - those are filtered out)
        // - .tab-group-header, except synthetic ones (ISSUE-263: a group the
        //   browser hides from the tabGroups API has no group to move)
        // - .tab-split-group (entire split view groups)
        draggable: '.tab-item, .tab-group-header:not(.is-synthetic), .tab-split-group',
        // Prevent dragging individual tabs within a split view to preserve splitViewId
        filter: '.in-split-view',
        preventOnFilter: true,
        onEnd: (evt) => handleDragEnd(evt, updateTabList),
        onAdd: (evt) => handleDragAdd(evt, updateTabList),
    };
    tabSortableInstances.push(new Sortable(ui.tabListContainer, sortableOptions));
    // Only initialize Sortable on tab groups within the main tab list. Synthetic
    // group containers get none: tabs.group / ungroup cannot target a group the
    // browser hides, so their rows are not draggable and nothing can be dropped in.
    ui.tabListContainer.querySelectorAll('.tab-group-content:not(.is-synthetic)').forEach(groupContent => {
        tabSortableInstances.push(new Sortable(groupContent, sortableOptions));
    });
}

function initializeBookmarkSortable(refreshBookmarks, updateTabList) {
    bookmarkSortableInstances.forEach(instance => instance.destroy());
    bookmarkSortableInstances = [];
    const sortableOptions = {
        group: {
            name: 'shared-list',
            pull: true,
            put: true
        },
        animation: 150,
        scroll: true,
        scrollSensitivity: 50,
        scrollSpeed: 15,
        // Only allow dragging .bookmark-item and .bookmark-folder, not .folder-content
        draggable: '.bookmark-item, .bookmark-folder',
        onEnd: (evt) => handleBookmarkDrop(evt, refreshBookmarks, updateTabList),
        onAdd: (evt) => handleBookmarkDrop(evt, refreshBookmarks, updateTabList),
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

    // Initialize Sortable on all folder-content containers within the bookmark section only.
    // This excludes Other Windows section which should be read-only.
    const folderContents = Array.from(ui.bookmarkListContainer.querySelectorAll('.folder-content'));
    const sortableContainers = [ui.bookmarkListContainer, ...folderContents];

    sortableContainers.forEach(container => {
        bookmarkSortableInstances.push(new Sortable(container, sortableOptions));
    });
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
        if (!header || !header.dataset.groupId) return; // synthetic group (ISSUE-263): no real group to join
        const targetGroupId = parseInt(header.dataset.groupId, 10);
        if (isNaN(targetGroupId)) return;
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
            (el.classList.contains('tab-group-header') && !el.classList.contains('is-synthetic')) ||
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

    // console.log("moveItem", { item, targetElement });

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

    // console.log("Calculated targetAbsoluteIndex:", targetAbsoluteIndex);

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
                    refreshBookmarks(); // This will now show the linked icon
                    updateTabList();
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
            refreshBookmarks(); // This will now show the linked icon
            updateTabList();
        }
        return;
    }
    const bookmarkId = item.dataset.bookmarkId;
    const newParentId = to.dataset.parentId;
    if (!bookmarkId || !newParentId) return;
    try {
        const destinationChildren = await api.getBookmarkChildren(newParentId);
        const safeIndex = Math.min(newIndex, destinationChildren.length);
        await api.moveBookmark(bookmarkId, {
            parentId: newParentId,
            index: safeIndex
        });
        refreshBookmarks();
    } catch (error) {
        console.error("Failed to move bookmark with safe index. Details:", {
            bookmarkId,
            newParentId,
            originalIndex: newIndex,
            safeIndex,
            error
        });
        refreshBookmarks();
    }
}

export { initialize, initializeTabSortable, initializeBookmarkSortable };
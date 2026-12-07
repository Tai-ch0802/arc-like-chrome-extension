import * as api from '../apiManager.js';
import * as state from '../stateManager.js';
import * as modal from '../modalManager.js';
import { EDIT_ICON_SVG, LINKED_TAB_ICON_SVG, EMPTY_FOLDER_ICON_SVG, PLUS_ICON_SVG, renderIcon } from '../icons.js';
import { GROUP_COLORS } from './groupColors.js';
import { findHighlightIntervals } from '../utils/searchUtils.js';
import * as tagManager from '../bookmark/tagManager.js';
import { createTagPicker, diffTagSelection } from '../bookmark/tagPicker.js';
import { showBookmarkContextMenu } from './bookmarkContextMenu.js';
import { openBookmarkToolsDialog } from '../bookmark/bookmarkToolsUI.js';

export async function showLinkedTabsPanel(bookmarkId, refreshBookmarksCallback) {
    const [bookmark, allGroups] = await Promise.all([
        api.getBookmark(bookmarkId),
        api.getTabGroupsInCurrentWindow()
    ]);

    if (!bookmark) return;

    const groupMap = new Map(allGroups.map(g => [g.id, g]));
    const linkedTabIds = state.getLinkedTabsByBookmarkId(bookmarkId);
    // Fetch tab info; if getTab fails (tab closed), catch returns null, then we filter out nulls.
    const linkedTabs = (await Promise.all(linkedTabIds.map(id => api.getTab(id).catch(() => null)))).filter(Boolean);

    const listContainer = document.createElement('div');
    listContainer.className = 'linked-tabs-list';
    let shouldAutoClose = false;

    // Check if we have stale tabs (IDs existed in state but tabs are gone)
    // or if the list is just empty.
    if (linkedTabs.length === 0) {
        const msg = document.createElement('p');
        msg.textContent = api.getMessage('noLinkedTabs');
        listContainer.appendChild(msg);

        // If we had IDs in state but no actual tabs found, it means they were stale.
        // We should clean up and auto-close.
        if (linkedTabIds.length > 0) {
            shouldAutoClose = true;
            await state.removeLinksByBookmarkId(bookmarkId);
            const warning = document.createElement('p');
            warning.className = 'auto-close-warning';
            warning.style.marginTop = '10px';
            warning.style.color = 'var(--accent-color)';
            warning.style.fontSize = '0.9em';
            warning.textContent = api.getMessage('autoCloseDialog');
            listContainer.appendChild(warning);
        }
    } else {
        const closeTabLabel = api.getMessage('closeTab') || 'Close Tab';
        for (const tab of linkedTabs) {
            const group = tab.groupId ? groupMap.get(tab.groupId) : null;
            const faviconUrl = (tab.favIconUrl && tab.favIconUrl.startsWith('http')) ? tab.favIconUrl : 'icons/fallback-favicon.svg';

            const item = document.createElement('div');
            item.className = 'linked-tab-item';
            item.dataset.tabId = tab.id;
            item.dataset.windowId = tab.windowId;
            item.title = 'Switch to this tab';

            const img = document.createElement('img');
            img.src = faviconUrl;
            img.alt = "";
            img.className = 'linked-tab-favicon';
            item.appendChild(img);

            const titleSpan = document.createElement('span');
            titleSpan.className = 'linked-tab-title';
            titleSpan.textContent = tab.title;
            item.appendChild(titleSpan);

            if (group) {
                const groupSpan = document.createElement('span');
                groupSpan.className = 'linked-tab-group';
                groupSpan.style.color = GROUP_COLORS[group.color] || '#5f6368';
                groupSpan.textContent = group.title;
                item.appendChild(groupSpan);
            }

            const closeBtn = document.createElement('button');
            closeBtn.className = 'linked-tab-close-btn';
            closeBtn.dataset.tabIdToClose = tab.id;
            closeBtn.setAttribute('aria-label', closeTabLabel);
            closeBtn.title = closeTabLabel;
            closeBtn.textContent = '×';
            item.appendChild(closeBtn);

            listContainer.appendChild(item);
        }
    }

    await modal.showCustomDialog({
        title: `${api.getMessage('linkedTabsPanelTitle')} "${bookmark.title}"`,
        content: listContainer,
        onOpen: (modalContentElement) => {
            const listElement = modalContentElement.querySelector('.linked-tabs-list');
            const closeBtn = modalContentElement.querySelector('#closeButton');

            if (shouldAutoClose) {
                setTimeout(() => {
                    if (closeBtn) closeBtn.click();
                    if (refreshBookmarksCallback) refreshBookmarksCallback();
                }, 5000);
            }

            modalContentElement.querySelectorAll('.linked-tab-item').forEach(item => {
                item.addEventListener('click', async (e) => {
                    if (e.target.classList.contains('linked-tab-close-btn')) {
                        return; // Handled by the button's own listener
                    }
                    const tabId = parseInt(item.dataset.tabId, 10);
                    const windowId = parseInt(item.dataset.windowId, 10);
                    await api.updateTab(tabId, { active: true });
                    await api.updateWindow(windowId, { focused: true });
                    if (closeBtn) closeBtn.click();
                });
            });

            modalContentElement.querySelectorAll('.linked-tab-close-btn').forEach(btn => {
                btn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    const tabId = parseInt(btn.dataset.tabIdToClose, 10);
                    await api.removeTab(tabId);
                    btn.closest('.linked-tab-item').remove();

                    // If the list is now empty, close the dialog
                    if (listElement && listElement.children.length === 0) {
                        if (closeBtn) closeBtn.click();
                    }
                });
            });
        }
    });
}


// --- Event Delegation & Focus Continuity State ---
let listenersInitialized = false;
let listenerAbortController = null;
let bookmarkContainer = null;
/** @type {Function|null} Callback for refreshing bookmarks */
let currentRefreshCallback = null;
/** @type {boolean} Flag to expand all folders */
let currentForceExpandAll = false;
/** @type {RegExp[]} Current highlight regexes for lazy load */
let currentHighlightRegexes = [];
/** @type {HTMLElement|null} Tracks focused element inside bookmark list across caller innerHTML resets */
let lastFocusedElement = null;

// Shared data access helpers for delegation
const getBookmarkItem = (el) => el.closest('.bookmark-item');
const getFolderItem = (el) => el.closest('.bookmark-folder');
const getLinkedIcon = (el) => el.closest('.linked-tab-icon');
const getActionBtn = (el) => el.closest('.bookmark-actions button');

// --- Keyed DOM Node Pool & In-Place Reconciler ---

/**
 * Keyed node cache mapped by `String(node.id)` -> CacheRecord.
 * Preserves exact HTMLElement instances, SVG icons, and focus states across refreshes
 * whether or not the caller cleared `container.innerHTML`.
 * @type {Map<string, Object>}
 */
let bookmarkNodeCache = new Map();

/** @type {Map<string, HTMLElement>} Cache for empty folder message elements, keyed by parentId */
let emptyMsgCache = new Map();

// Cached chevron icon HTML string so folder creation doesn't re-invoke renderIcon template builders repeatedly
let cachedChevronSvg = null;
function getChevronSvg() {
    if (!cachedChevronSvg) {
        cachedChevronSvg = renderIcon('expand_more', { size: 16 });
    }
    return cachedChevronSvg;
}

export function resetBookmarkCache() {
    bookmarkRenderGeneration++;
    bookmarkNodeCache = new Map();
    emptyMsgCache = new Map();
    bookmarkItemTemplate = null;
    bookmarkItemTemplateLang = null;
    folderItemTemplate = null;
    folderItemTemplateLang = null;
    linkedIconTemplate = null;
}

/**
 * Returns the number of currently cached bookmark/folder DOM entries.
 * @returns {number}
 */
export function getBookmarkNodeCacheSize() {
    return bookmarkNodeCache.size;
}

/**
 * Resets bookmark listeners. Useful for re-initialization or cleanup.
 */
export function resetBookmarkListeners() {
    if (listenerAbortController) {
        listenerAbortController.abort();
        listenerAbortController = null;
    }
    listenersInitialized = false;
    currentRefreshCallback = null;
    bookmarkContainer = null;
    lastFocusedElement = null;
}

let bmReconcileGen = 0;
let bookmarkRenderGeneration = 0;

/**
 * Returns a monotonic counter incremented on every top-level `#bookmark-list` render
 * (and cache reset) so `searchManager` can detect when an external `renderBookmarks`
 * call overwrote the filtered bookmark tree.
 * @returns {number}
 */
export function getBookmarkRenderGeneration() {
    return bookmarkRenderGeneration;
}

/**
 * O(N) dead-first pointer-based child reconciler using `firstElementChild` / `nextElementSibling`.
 * Avoids O(N^2) live `HTMLCollection` (`container.children[i]`) indexing in jsdom/DOM,
 * batches initial empty-container population via a single `DocumentFragment`, and removes
 * stale siblings before advancing so surviving nodes are NEVER detached during search
 * narrowing or widening (preserving scroll position, CSS hover, and keyboard focus).
 *
 * @param {HTMLElement} container
 * @param {HTMLElement[]} desiredNodes
 */
export function reconcileChildren(container, desiredNodes) {
    const len = desiredNodes.length;
    if (len === 0) {
        if (container.firstChild) container.replaceChildren();
        return;
    }

    if (!container.firstElementChild) {
        if (container.firstChild) container.replaceChildren();
        if (len === 1) {
            container.appendChild(desiredNodes[0]);
            return;
        }
        const fragment = document.createDocumentFragment();
        for (let i = 0; i < len; i++) {
            fragment.appendChild(desiredNodes[i]);
        }
        container.appendChild(fragment);
        return;
    }

    const gen = ++bmReconcileGen;
    for (let i = 0; i < len; i++) {
        desiredNodes[i]._bmRkGen = gen;
    }

    let cursor = container.firstElementChild;
    let i = 0;
    while (i < len) {
        while (cursor && cursor._bmRkGen !== gen) {
            const dead = cursor;
            cursor = cursor.nextElementSibling;
            container.removeChild(dead);
        }
        const desired = desiredNodes[i];
        if (cursor === desired) {
            cursor = cursor.nextElementSibling;
            i++;
        } else {
            // Count contiguous insertions needed before the current live `cursor`
            let runEnd = i + 1;
            while (runEnd < len && desiredNodes[runEnd] !== cursor) {
                runEnd++;
            }
            if (runEnd - i >= 3) {
                const fragment = document.createDocumentFragment();
                for (let k = i; k < runEnd; k++) {
                    fragment.appendChild(desiredNodes[k]);
                }
                container.insertBefore(fragment, cursor);
            } else {
                for (let k = i; k < runEnd; k++) {
                    container.insertBefore(desiredNodes[k], cursor);
                }
            }
            i = runEnd;
        }
    }

    while (cursor) {
        const next = cursor.nextElementSibling;
        container.removeChild(cursor);
        cursor = next;
    }
}

/**
 * Initializes event listeners on the container using delegation.
 */
function initBookmarkListeners(container) {
    if (listenersInitialized && bookmarkContainer === container) return;
    if (listenerAbortController) {
        listenerAbortController.abort();
    }
    listenersInitialized = true;
    bookmarkContainer = container;
    listenerAbortController = new AbortController();
    const { signal } = listenerAbortController;

    const handleRefresh = () => {
        if (currentRefreshCallback) currentRefreshCallback();
    };

    container.addEventListener('focusin', (e) => {
        if (e.target && e.target !== container) {
            lastFocusedElement = e.target;
        }
    }, { signal });

    container.addEventListener('focusout', (e) => {
        // Only clear when the target is still connected (genuine user blur to outside).
        // If `container.innerHTML = ''` detached the node right before `renderBookmarks`,
        // `e.target.isConnected` is false, allowing `renderBookmarks` to restore focus seamlessly.
        if (e.target && e.target.isConnected) {
            if (!e.relatedTarget || !container.contains(e.relatedTarget)) {
                lastFocusedElement = null;
            }
        }
    }, { signal });

    container.addEventListener('click', async (e) => {
        // 0. Handle Tag Dot Click (filter search by that tag)
        const tagDot = e.target.closest('.bookmark-tag-dot');
        if (tagDot) {
            e.preventDefault();
            e.stopPropagation();
            const name = tagDot.dataset.tagName || '';
            if (name) {
                const token = /\s/.test(name) ? `tag:"${name}"` : `tag:${name}`;
                const box = document.getElementById('search-box');
                if (box) {
                    const cur = box.value.trim();
                    if (!cur.includes(token)) {
                        box.value = cur ? `${cur} ${token}` : token;
                    }
                    box.dispatchEvent(new Event('input', { bubbles: true }));
                    box.focus();
                }
            }
            return;
        }

        // 1. Handle Action Buttons (Edit, Delete, Add Folder)
        const btn = getActionBtn(e.target);
        if (btn) {
            e.preventDefault();
            e.stopPropagation();
            const action = btn.dataset.action;
            const item = btn.closest('.bookmark-item, .bookmark-folder');
            const id = item.dataset.bookmarkId;

            if (action === 'edit-bookmark') {
                try {
                    const node = await api.getBookmark(id);
                    if (!node) return;
                    const originalTagIds = tagManager.getTagsForBookmark(id).map(t => t.id);
                    let picker;
                    const result = await modal.showFormDialog({
                        title: api.getMessage("editBookmarkPromptForTitle"),
                        fields: [
                            { name: 'title', label: 'Name', defaultValue: node.title },
                            { name: 'url', label: 'URL', defaultValue: node.url },
                            {
                                name: 'tags',
                                type: 'custom',
                                render: () => {
                                    picker = createTagPicker(originalTagIds);
                                    return { element: picker.element, getValue: () => picker.getSelectedTagIds() };
                                },
                            },
                        ],
                        confirmButtonText: api.getMessage("saveButton")
                    });
                    if (result) {
                        if (result.title !== node.title || result.url !== node.url) {
                            await api.updateBookmark(id, { title: result.title, url: result.url });
                        }
                        const { toAdd, toRemove } = diffTagSelection(originalTagIds, result.tags || []);
                        for (const t of toAdd) await tagManager.addTagToBookmark(id, t);
                        for (const t of toRemove) await tagManager.removeTagFromBookmark(id, t);
                        handleRefresh();
                    }
                } catch (err) { console.error(err); }
            } else if (action === 'delete-bookmark') {
                try {
                    const node = await api.getBookmark(id);
                    const confirm = await modal.showConfirm({
                        title: api.getMessage("deleteBookmarkConfirm", node ? node.title : ''),
                        confirmButtonText: api.getMessage("deleteButton"),
                        confirmButtonClass: 'danger'
                    });
                    if (confirm) {
                        await api.removeBookmark(id);
                        handleRefresh();
                    }
                } catch (err) { console.error(err); }
            } else if (action === 'edit-folder') {
                try {
                    const node = await api.getBookmark(id);
                    const newTitle = await modal.showPrompt({
                        title: api.getMessage("editBookmarkFolderPromptForTitle"),
                        defaultValue: node ? node.title : '',
                        confirmButtonText: api.getMessage("saveButton")
                    });
                    if (newTitle && newTitle !== node.title) {
                        await api.updateBookmark(id, { title: newTitle });
                        handleRefresh();
                    }
                } catch (err) { console.error(err); }
            } else if (action === 'add-folder') {
                const node = await api.getBookmark(id);
                const newFolderName = await modal.showPrompt({
                    title: api.getMessage("addFolderPrompt", node ? node.title : ''),
                    confirmButtonText: api.getMessage("createButton")
                });
                if (newFolderName) {
                    await api.createBookmark({ parentId: id, title: newFolderName });
                    state.addExpandedFolder(id);
                    handleRefresh();
                }
            } else if (action === 'delete-folder') {
                const node = await api.getBookmark(id);
                const confirm = await modal.showConfirm({
                    title: api.getMessage("deleteFolderConfirm", node ? node.title : ''),
                    confirmButtonText: api.getMessage("deleteButton"),
                    confirmButtonClass: 'danger'
                });
                if (confirm) {
                    await api.removeBookmarkTree(id);
                    state.removeExpandedFolder(id);
                    handleRefresh();
                }
            }
            return;
        }

        // 2. Handle Linked Tab Icon
        const linkedIcon = getLinkedIcon(e.target);
        if (linkedIcon) {
            e.stopPropagation();
            const item = linkedIcon.closest('.bookmark-item');
            showLinkedTabsPanel(item.dataset.bookmarkId, currentRefreshCallback);
            return;
        }

        // 3. Handle Bookmark Item Click (Open Tab)
        const bookmarkItem = getBookmarkItem(e.target);
        if (bookmarkItem) {
            e.preventDefault();
            const id = bookmarkItem.dataset.bookmarkId;
            const node = await api.getBookmark(id);
            if (node && node.url) {
                const newTab = await api.createTab({ url: node.url, active: true });
                await state.addLinkedTab(id, newTab.id);
                handleRefresh();
            }
            return;
        }

        // 4. Handle Empty State Action (Add Current Tab)
        const emptyStateBtn = e.target.closest('.empty-state-action-btn');
        if (emptyStateBtn) {
            e.preventDefault();
            e.stopPropagation();

            const parentContainer = emptyStateBtn.closest('[data-parent-id]');
            const parentId = parentContainer ? parentContainer.dataset.parentId : null;

            if (parentId) {
                try {
                    const tab = await api.getActiveTab();
                    if (tab && tab.url && tab.url.startsWith('http')) {
                        await api.createBookmark({
                            parentId: parentId,
                            title: tab.title,
                            url: tab.url
                        });
                        handleRefresh();
                    }
                } catch (err) {
                    console.error('Failed to add current tab to empty folder:', err);
                }
            }
            return;
        }

        // 5. Handle Folder Click (Expand/Collapse)
        const folderItem = getFolderItem(e.target);
        if (folderItem) {
            const id = folderItem.dataset.bookmarkId;
            const isNowExpanded = folderItem.getAttribute('aria-expanded') !== 'true';
            folderItem.setAttribute('aria-expanded', isNowExpanded.toString());

            const cached = bookmarkNodeCache.get(String(id));
            const icon = cached?.refs?.icon || folderItem.querySelector('.bookmark-icon');
            const content = folderItem.nextElementSibling; // folder-content

            if (icon) icon.classList.toggle('is-collapsed', !isNowExpanded);
            if (cached) {
                cached.isExpanded = isNowExpanded;
                cached.sig = ''; // Invalidate cached sig so next render verifies expanded state cleanly
            }

            if (content) {
                content.style.display = isNowExpanded ? 'block' : 'none';

                if (isNowExpanded) {
                    state.addExpandedFolder(id);
                    // Lazy Load / Render children if empty
                    if (!content.firstElementChild) {
                        try {
                            const subtree = await api.getSubTree(id);
                            if (subtree && subtree[0] && subtree[0].children) {
                                renderBookmarks(subtree[0].children, content, id, currentRefreshCallback, {
                                    forceExpandAll: currentForceExpandAll,
                                    highlightRegexes: currentHighlightRegexes
                                });
                            }
                        } catch (err) {
                            console.error('Failed to load bookmark subtree:', err);
                        }

                        setTimeout(() => {
                            document.dispatchEvent(new CustomEvent('folderExpanded', { detail: { folderId: id } }));
                        }, 50);
                    }
                } else {
                    state.removeExpandedFolder(id);
                }
            }
        }
    }, { signal });

    container.addEventListener('contextmenu', async (e) => {
        const bookmarkEl = e.target.closest('.bookmark-item');
        const folderEl = e.target.closest('.bookmark-folder');
        const targetEl = bookmarkEl || folderEl;
        if (!targetEl) return;
        e.preventDefault();
        const id = targetEl.dataset.bookmarkId;
        const node = await api.getBookmark(id).catch(() => null);
        if (!node) return;
        showBookmarkContextMenu(e.clientX, e.clientY, {
            id,
            url: node.url,
            title: node.title,
            isFolder: !node.url,
        }, targetEl, {
            onTagsChanged: () => { if (currentRefreshCallback) currentRefreshCallback(); },
            onScanFolder: (folderId, tool, folderName) => openBookmarkToolsDialog(tool, { scopeFolderId: folderId, scopeFolderName: folderName }),
        });
    }, { signal });

    // Keydown Delegation
    container.addEventListener('keydown', (e) => {
        const item = e.target.closest('.bookmark-item, .bookmark-folder, .linked-tab-icon');
        if (!item) return;

        // Skip if focus is on an action button inside
        if (e.target.tagName === 'BUTTON' && !e.target.classList.contains('linked-tab-icon')) return;

        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            item.click();
        } else if (e.key === 'F2') { // Rename shortcut
            e.preventDefault();
            e.stopPropagation();
            const editBtn = item.querySelector('.bookmark-edit-btn');
            if (editBtn) editBtn.click();
        } else if (e.key === 'Delete') { // Delete shortcut
            e.preventDefault();
            e.stopPropagation();
            const closeBtn = item.querySelector('.bookmark-close-btn');
            if (closeBtn) closeBtn.click();
        }
    }, { signal });
}

// --- Fast URL & Signature Helpers ---

/**
 * Extracts hostname from an http(s) URL without `new URL()` overhead on standard URLs.
 * @param {string} url
 * @returns {string}
 */
function extractFastHostname(url) {
    if (!url) return '';
    let start = -1;
    if (url.startsWith('https://')) start = 8;
    else if (url.startsWith('http://')) start = 7;

    if (start !== -1) {
        let end = url.length;
        for (let i = start; i < end; i++) {
            const c = url.charCodeAt(i);
            if (c === 47 || c === 63 || c === 35) { // / ? #
                end = i;
                break;
            }
        }
        const hostPort = url.slice(start, end);
        if (hostPort && !hostPort.includes('@') && !hostPort.includes('[') && !hostPort.includes(' ')) {
            const colon = hostPort.indexOf(':');
            const host = colon === -1 ? hostPort : hostPort.slice(0, colon);
            if (host) return host.toLowerCase();
        }
    }

    if (url.startsWith('http')) {
        try {
            return new URL(url).hostname;
        } catch {
            return '';
        }
    }
    return '';
}

function computeHighlightSig(highlightRegexes) {
    if (!highlightRegexes || highlightRegexes.length === 0) return '';
    if (highlightRegexes.length === 1) return highlightRegexes[0].source;
    let out = '';
    for (let i = 0; i < highlightRegexes.length; i++) {
        if (i > 0) out += '\x1f';
        out += highlightRegexes[i].source;
    }
    return out;
}

function computeTagsSig(tags) {
    const len = tags.length;
    if (len === 0) return '';
    if (len === 1) {
        const t = tags[0];
        return `${t.id}:${t.name}:${t.color}`;
    }
    let out = '';
    for (let i = 0; i < len; i++) {
        const t = tags[i];
        if (i > 0) out += '\x1f';
        out += `${t.id}:${t.name}:${t.color}`;
    }
    return out;
}

function updateLinkedIconTooltip(icon, count) {
    const countStr = count.toString();
    const tooltip = api.getMessage('linkedTabsTooltip', countStr);
    const label = `${api.getMessage('linkedTabsIcon')} - ${tooltip}`;
    icon.setAttribute('aria-label', label);
    icon.title = tooltip;
}

let bookmarkItemTemplate = null;
let bookmarkItemTemplateLang = null;
let folderItemTemplate = null;
let folderItemTemplateLang = null;
let linkedIconTemplate = null;

function getLinkedIconTemplate() {
    if (!linkedIconTemplate) {
        const span = document.createElement('span');
        span.className = 'linked-tab-icon';
        span.style.marginRight = '8px';
        span.innerHTML = LINKED_TAB_ICON_SVG;
        span.setAttribute('role', 'button');
        span.setAttribute('tabindex', '0');
        linkedIconTemplate = span;
    }
    return linkedIconTemplate;
}

function getBookmarkItemTemplate(uiLang) {
    if (!bookmarkItemTemplate || bookmarkItemTemplateLang !== uiLang) {
        const item = document.createElement('div');
        item.className = 'bookmark-item';
        item.tabIndex = 0;
        item.setAttribute('role', 'button');

        const icon = document.createElement('img');
        icon.className = 'bookmark-icon';
        icon.alt = '';
        item.appendChild(icon);

        const title = document.createElement('span');
        title.className = 'bookmark-title';

        const titleWrapper = document.createElement('div');
        titleWrapper.className = 'bookmark-content-wrapper';
        titleWrapper.appendChild(title);
        item.appendChild(titleWrapper);

        const actionsContainer = document.createElement('div');
        actionsContainer.className = 'bookmark-actions';

        const editLabel = api.getMessage('editBookmark');
        const editBtn = document.createElement('button');
        editBtn.className = 'bookmark-edit-btn';
        editBtn.innerHTML = EDIT_ICON_SVG;
        editBtn.tabIndex = -1;
        editBtn.setAttribute('aria-label', editLabel);
        editBtn.title = editLabel;
        editBtn.dataset.action = 'edit-bookmark';

        const deleteLabel = api.getMessage('deleteBookmark');
        const closeBtn = document.createElement('button');
        closeBtn.className = 'bookmark-close-btn';
        closeBtn.textContent = '×';
        closeBtn.tabIndex = -1;
        closeBtn.setAttribute('aria-label', deleteLabel);
        closeBtn.title = deleteLabel;
        closeBtn.dataset.action = 'delete-bookmark';

        actionsContainer.appendChild(editBtn);
        actionsContainer.appendChild(closeBtn);
        item.appendChild(actionsContainer);

        bookmarkItemTemplate = item;
        bookmarkItemTemplateLang = uiLang;
    }
    return bookmarkItemTemplate;
}

const MAX_DOM_HIGHLIGHT_MARKS = 4;

function createHighlightPool() {
    return { marks: [], texts: [], mountedCount: 0, hasOrigAttr: false };
}

function setTextNodeFast(textNode, val) {
    if (textNode._val !== val) {
        textNode.nodeValue = val;
        textNode._val = val;
    }
}

/**
 * Renders `<mark>` highlight intervals into `containerEl` using reusable `Text` and `<mark>`
 * DOM nodes with incremental tail grow/shrink (100% structurally XSS-safe, zero `innerHTML`).
 */
function renderPooledHighlight(containerEl, pool, rawText, intervals, markClass, trailingSuffix = '') {
    const m = intervals.length > MAX_DOM_HIGHLIGHT_MARKS ? MAX_DOM_HIGHLIGHT_MARKS : intervals.length;
    while (pool.marks.length < m) {
        const markEl = document.createElement('mark');
        markEl.className = markClass;
        const markText = document.createTextNode('');
        markText._val = '';
        markEl.appendChild(markText);
        markEl._text = markText;
        pool.marks.push(markEl);
    }
    while (pool.texts.length < m + 1) {
        const t = document.createTextNode('');
        t._val = '';
        pool.texts.push(t);
    }

    setTextNodeFast(pool.texts[0], rawText.slice(0, intervals[0].start));
    for (let i = 0; i < m; i++) {
        const seg = intervals[i];
        setTextNodeFast(pool.marks[i]._text, rawText.slice(seg.start, seg.end));
        const nextStart = (i + 1 < m) ? intervals[i + 1].start : rawText.length;
        const tailSlice = rawText.slice(seg.end, nextStart);
        setTextNodeFast(
            pool.texts[i + 1],
            (i + 1 === m && trailingSuffix) ? (tailSlice + trailingSuffix) : tailSlice
        );
    }

    const prevM = pool.mountedCount;
    if (
        prevM <= 0
        || containerEl.firstChild !== pool.texts[0]
        || containerEl.childNodes.length !== prevM * 2 + 1
    ) {
        const frag = document.createDocumentFragment();
        frag.appendChild(pool.texts[0]);
        for (let i = 0; i < m; i++) {
            frag.appendChild(pool.marks[i]);
            frag.appendChild(pool.texts[i + 1]);
        }
        containerEl.replaceChildren(frag);
        pool.mountedCount = m;
        return;
    }

    if (m < prevM) {
        let toPop = (prevM - m) * 2;
        while (toPop > 0 && containerEl.lastChild && containerEl.lastChild !== pool.texts[0]) {
            containerEl.removeChild(containerEl.lastChild);
            toPop--;
        }
        pool.mountedCount = m;
    } else if (m > prevM) {
        if (m - prevM === 1) {
            containerEl.appendChild(pool.marks[prevM]);
            containerEl.appendChild(pool.texts[prevM + 1]);
        } else {
            const frag = document.createDocumentFragment();
            for (let i = prevM; i < m; i++) {
                frag.appendChild(pool.marks[i]);
                frag.appendChild(pool.texts[i + 1]);
            }
            containerEl.appendChild(frag);
        }
        pool.mountedCount = m;
    }
}

function clearPooledTitleHighlight(titleEl, pool, plainText, forceWrite) {
    if (pool.mountedCount > 0 || pool.hasOrigAttr) {
        if (pool.texts.length > 0 && titleEl.firstChild === pool.texts[0]) {
            while (titleEl.lastChild && titleEl.lastChild !== pool.texts[0]) {
                titleEl.removeChild(titleEl.lastChild);
            }
            setTextNodeFast(pool.texts[0], plainText);
        } else {
            titleEl.textContent = plainText;
        }
        if (pool.hasOrigAttr) {
            titleEl.removeAttribute('data-original-text');
            pool.hasOrigAttr = false;
        }
        pool.mountedCount = 0;
    } else if (forceWrite) {
        if (pool.texts.length > 0 && titleEl.firstChild === pool.texts[0] && titleEl.lastChild === pool.texts[0]) {
            setTextNodeFast(pool.texts[0], plainText);
        } else {
            titleEl.textContent = plainText;
        }
    }
}

function hideBookmarkDomainBadge(item, record) {
    const { refs } = record;
    if (refs.domainEl) {
        if (refs.domainEl.parentNode) {
            refs.domainEl.remove();
        }
        if (refs.domainEl.firstChild) {
            refs.domainEl.replaceChildren();
        }
        record.domainPool.mountedCount = 0;
    }
    if (record.hasUrlMatchAttr) {
        item.removeAttribute('data-url-match');
        item.removeAttribute('data-matched-domain');
        record.hasUrlMatchAttr = false;
    }
}

function createBookmarkCacheRecord(idStr, uiLang) {
    const item = getBookmarkItemTemplate(uiLang).cloneNode(true);
    item.dataset.bookmarkId = idStr;

    const icon = item.firstChild;
    const titleWrapper = icon.nextSibling;
    const title = titleWrapper.firstChild;
    const actionsContainer = titleWrapper.nextSibling;
    const editBtn = actionsContainer.firstChild;
    const closeBtn = editBtn.nextSibling;

    return {
        isFolder: false,
        nodeId: idStr,
        item,
        content: null,
        sig: '',
        title: null,
        url: null,
        domain: '',
        faviconSrc: '',
        titleMatched: false,
        hasUrlMatchAttr: false,
        linkedCount: 0,
        tagsSig: '',
        highlightSig: null,
        uiLang,
        titlePool: createHighlightPool(),
        domainPool: createHighlightPool(),
        refs: {
            icon,
            title,
            titleWrapper,
            actions: actionsContainer,
            editBtn,
            closeBtn,
            domainEl: null,
            tagContainer: null,
            linkedIcon: null,
        }
    };
}

function patchBookmarkRecord(record, node, highlightRegexes, highlightSig, uiLang) {
    const idStr = record.nodeId;
    const nodeTitle = node.title || '';
    const nodeUrl = node.url || '';
    const linkedTabIds = state.getLinkedTabsByBookmarkId(idStr);
    const linkedCount = linkedTabIds.length;
    const tags = tagManager.getTagsForBookmark(idStr);
    const tagsSig = computeTagsSig(tags);

    const sig = `${nodeTitle}\x1e${nodeUrl}\x1e${linkedCount}\x1e${tagsSig}\x1e${highlightSig}\x1e${uiLang}`;
    if (record.sig === sig) {
        return record.item;
    }

    const { item, refs } = record;
    const titleChanged = record.title !== nodeTitle;
    const urlChanged = record.url !== nodeUrl;
    const highlightChanged = record.highlightSig !== highlightSig;
    const langChanged = record.uiLang !== uiLang;

    if (langChanged) {
        const editLabel = api.getMessage('editBookmark');
        refs.editBtn.setAttribute('aria-label', editLabel);
        refs.editBtn.title = editLabel;
        const deleteLabel = api.getMessage('deleteBookmark');
        refs.closeBtn.setAttribute('aria-label', deleteLabel);
        refs.closeBtn.title = deleteLabel;
    }

    // 1. Tooltip (title + truncated URL)
    if (titleChanged || urlChanged) {
        const urlPreview = nodeUrl.length > 300 ? `${nodeUrl.substring(0, 300)}...` : nodeUrl;
        item.title = `${nodeTitle}\n${urlPreview}`;
    }

    // 2. Favicon & cached hostname
    if (urlChanged) {
        const domain = extractFastHostname(nodeUrl);
        record.domain = domain;
        const newSrc = domain
            ? `https://www.google.com/s2/favicons?sz=16&domain_url=${domain}`
            : 'icons/fallback-favicon.svg';
        if (record.faviconSrc !== newSrc) {
            refs.icon.src = newSrc;
            record.faviconSrc = newSrc;
        }
    }

    // 3. Title & Highlight (Zero innerHTML via reusable Text/<mark> node pool)
    if (titleChanged || highlightChanged) {
        if (highlightSig) {
            const intervals = findHighlightIntervals(nodeTitle, highlightRegexes);
            if (intervals) {
                renderPooledHighlight(refs.title, record.titlePool, nodeTitle, intervals, 'title-match');
                if (!record.titlePool.hasOrigAttr || titleChanged) {
                    refs.title.setAttribute('data-original-text', nodeTitle);
                    record.titlePool.hasOrigAttr = true;
                }
                record.titleMatched = true;
            } else {
                clearPooledTitleHighlight(refs.title, record.titlePool, nodeTitle, titleChanged);
                record.titleMatched = false;
            }
        } else {
            clearPooledTitleHighlight(refs.title, record.titlePool, nodeTitle, titleChanged);
            record.titleMatched = false;
        }
    }

    // 4. Domain match subtitle during active search (Zero innerHTML via reusable Text/<mark> node pool)
    if (highlightChanged || urlChanged || titleChanged) {
        if (highlightSig && record.domain && !record.titleMatched) {
            const domainIntervals = findHighlightIntervals(record.domain, highlightRegexes);
            if (domainIntervals) {
                if (!refs.domainEl) {
                    const domainElement = document.createElement('div');
                    domainElement.className = 'matched-domain';
                    refs.domainEl = domainElement;
                    record.domainPool.mountedCount = 0;
                }
                if (!refs.domainEl.parentNode) {
                    refs.titleWrapper.appendChild(refs.domainEl);
                }
                renderPooledHighlight(refs.domainEl, record.domainPool, record.domain, domainIntervals, 'url-match', '...');
                if (!record.hasUrlMatchAttr || urlChanged) {
                    item.setAttribute('data-url-match', 'true');
                    item.setAttribute('data-matched-domain', record.domain);
                    record.hasUrlMatchAttr = true;
                }
            } else {
                hideBookmarkDomainBadge(item, record);
            }
        } else {
            hideBookmarkDomainBadge(item, record);
        }
    }

    // 5. Tag dots (in-place update only when tag assignment/color/name changed)
    if (record.tagsSig !== tagsSig) {
        if (tags.length > 0) {
            let tagContainer = refs.tagContainer;
            if (!tagContainer) {
                tagContainer = document.createElement('span');
                tagContainer.className = 'bookmark-tags';
                item.insertBefore(tagContainer, refs.actions);
                refs.tagContainer = tagContainer;
            } else {
                tagContainer.replaceChildren();
            }
            for (let i = 0; i < tags.length; i++) {
                const tag = tags[i];
                const dot = document.createElement('span');
                dot.className = 'bookmark-tag-dot';
                dot.dataset.color = tag.color;
                dot.dataset.tagName = tag.name;
                dot.title = tag.name;
                tagContainer.appendChild(dot);
            }
        } else if (refs.tagContainer) {
            refs.tagContainer.remove();
            refs.tagContainer = null;
        }
    }

    // 6. Linked Tabs Badge
    if (record.linkedCount !== linkedCount || (linkedCount > 0 && langChanged)) {
        if (linkedCount > 0) {
            if (!refs.linkedIcon) {
                const newLinkedIcon = getLinkedIconTemplate().cloneNode(true);
                item.insertBefore(newLinkedIcon, refs.titleWrapper);
                refs.linkedIcon = newLinkedIcon;
            }
            updateLinkedIconTooltip(refs.linkedIcon, linkedCount);
        } else if (refs.linkedIcon) {
            refs.linkedIcon.remove();
            refs.linkedIcon = null;
        }
    }

    record.sig = sig;
    record.title = nodeTitle;
    record.url = nodeUrl;
    record.linkedCount = linkedCount;
    record.tagsSig = tagsSig;
    record.highlightSig = highlightSig;
    record.uiLang = uiLang;

    return item;
}

function getOrCreateBookmarkElement(node, highlightRegexes, highlightSig, uiLang) {
    const idStr = String(node.id);
    let record = bookmarkNodeCache.get(idStr);
    if (!record || record.isFolder) {
        record = createBookmarkCacheRecord(idStr, uiLang);
        bookmarkNodeCache.set(idStr, record);
    }
    return patchBookmarkRecord(record, node, highlightRegexes, highlightSig, uiLang);
}

function getFolderItemTemplate(uiLang) {
    if (!folderItemTemplate || folderItemTemplateLang !== uiLang) {
        const folderItem = document.createElement('div');
        folderItem.className = 'bookmark-folder';
        folderItem.tabIndex = 0;
        folderItem.setAttribute('role', 'button');

        const icon = document.createElement('span');
        icon.className = 'bookmark-icon is-chevron';
        icon.innerHTML = getChevronSvg();
        folderItem.appendChild(icon);

        const title = document.createElement('span');
        title.className = 'bookmark-title';
        folderItem.appendChild(title);

        const actionsContainer = document.createElement('div');
        actionsContainer.className = 'bookmark-actions';

        const editFolderLabel = api.getMessage('editFolder');
        const editBtn = document.createElement('button');
        editBtn.className = 'bookmark-edit-btn';
        editBtn.innerHTML = EDIT_ICON_SVG;
        editBtn.tabIndex = -1;
        editBtn.setAttribute('aria-label', editFolderLabel);
        editBtn.title = editFolderLabel;
        editBtn.dataset.action = 'edit-folder';

        const addFolderLabel = api.getMessage('addFolder');
        const addFolderBtn = document.createElement('button');
        addFolderBtn.className = 'add-folder-btn';
        addFolderBtn.textContent = '+';
        addFolderBtn.tabIndex = -1;
        addFolderBtn.setAttribute('aria-label', addFolderLabel);
        addFolderBtn.title = addFolderLabel;
        addFolderBtn.dataset.action = 'add-folder';

        const deleteFolderLabel = api.getMessage('deleteFolder');
        const closeBtn = document.createElement('button');
        closeBtn.className = 'bookmark-close-btn';
        closeBtn.textContent = '×';
        closeBtn.tabIndex = -1;
        closeBtn.setAttribute('aria-label', deleteFolderLabel);
        closeBtn.title = deleteFolderLabel;
        closeBtn.dataset.action = 'delete-folder';

        actionsContainer.appendChild(editBtn);
        actionsContainer.appendChild(addFolderBtn);
        actionsContainer.appendChild(closeBtn);
        folderItem.appendChild(actionsContainer);

        folderItemTemplate = folderItem;
        folderItemTemplateLang = uiLang;
    }
    return folderItemTemplate;
}

function createFolderCacheRecord(idStr, uiLang) {
    const folderItem = getFolderItemTemplate(uiLang).cloneNode(true);
    folderItem.dataset.bookmarkId = idStr;

    const icon = folderItem.firstChild;
    const title = icon.nextSibling;
    const actionsContainer = title.nextSibling;
    const editBtn = actionsContainer.firstChild;
    const addFolderBtn = editBtn.nextSibling;
    const closeBtn = addFolderBtn.nextSibling;

    const content = document.createElement('div');
    content.className = 'folder-content';
    content.dataset.parentId = idStr;

    return {
        isFolder: true,
        nodeId: idStr,
        item: folderItem,
        content,
        sig: '',
        title: null,
        isExpanded: null,
        childCount: -1,
        highlightSig: null,
        uiLang,
        titlePool: createHighlightPool(),
        refs: {
            icon,
            title,
            actions: actionsContainer,
            editBtn,
            addFolderBtn,
            closeBtn,
        }
    };
}

function getOrCreateFolderElement(node, isExpanded, highlightRegexes, highlightSig, uiLang) {
    const idStr = String(node.id);
    let record = bookmarkNodeCache.get(idStr);
    if (!record || !record.isFolder) {
        record = createFolderCacheRecord(idStr, uiLang);
        bookmarkNodeCache.set(idStr, record);
    }

    const nodeTitle = node.title || '';
    const childCount = Array.isArray(node.children) ? node.children.length : -1;
    const sig = `${nodeTitle}\x1e${isExpanded ? 1 : 0}\x1e${childCount}\x1e${highlightSig}\x1e${uiLang}`;

    if (record.sig !== sig) {
        const { item, content, refs } = record;
        const titleChanged = record.title !== nodeTitle;

        if (record.uiLang !== uiLang) {
            const editFolderLabel = api.getMessage('editFolder');
            refs.editBtn.setAttribute('aria-label', editFolderLabel);
            refs.editBtn.title = editFolderLabel;
            const addFolderLabel = api.getMessage('addFolder');
            refs.addFolderBtn.setAttribute('aria-label', addFolderLabel);
            refs.addFolderBtn.title = addFolderLabel;
            const deleteFolderLabel = api.getMessage('deleteFolder');
            refs.closeBtn.setAttribute('aria-label', deleteFolderLabel);
            refs.closeBtn.title = deleteFolderLabel;
        }

        if (titleChanged || record.childCount !== childCount) {
            item.title = childCount > 0 ? `${nodeTitle} (${childCount})` : nodeTitle;
            if (childCount >= 0) {
                item.dataset.childCount = String(childCount);
            }
        }

        if (record.isExpanded !== isExpanded) {
            item.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
            refs.icon.classList.toggle('is-collapsed', !isExpanded);
            content.style.display = isExpanded ? 'block' : 'none';
        }

        if (titleChanged || record.highlightSig !== highlightSig) {
            if (highlightSig) {
                const intervals = findHighlightIntervals(nodeTitle, highlightRegexes);
                if (intervals) {
                    renderPooledHighlight(refs.title, record.titlePool, nodeTitle, intervals, 'title-match');
                    if (!record.titlePool.hasOrigAttr || titleChanged) {
                        refs.title.setAttribute('data-original-text', nodeTitle);
                        record.titlePool.hasOrigAttr = true;
                    }
                } else {
                    clearPooledTitleHighlight(refs.title, record.titlePool, nodeTitle, titleChanged);
                }
            } else {
                clearPooledTitleHighlight(refs.title, record.titlePool, nodeTitle, titleChanged);
            }
        }

        record.sig = sig;
        record.title = nodeTitle;
        record.isExpanded = isExpanded;
        record.childCount = childCount;
        record.highlightSig = highlightSig;
        record.uiLang = uiLang;
    }

    return record;
}

/**
 * Collects all alive node IDs recursively from a bookmark tree array for O(N) stale-cache pruning.
 * @param {Array} nodes
 * @param {Set<string>} aliveIds
 */
function collectTreeNodeIds(nodes, aliveIds) {
    for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        aliveIds.add(String(n.id));
        if (n.children && n.children.length > 0) {
            collectTreeNodeIds(n.children, aliveIds);
        }
    }
}

/**
 * Internal recursive renderer carrying precomputed `highlightSig` and `uiLang`
 * so per-node reconciliation performs zero redundant array mapping or storage checks.
 */
function renderBookmarksInternal(bookmarkNodes, container, parentId, refreshBookmarksCallback, forceExpandAll, highlightRegexes, highlightSig, uiLang) {
    const parentIdStr = String(parentId);
    if (container.dataset.parentId !== parentIdStr) {
        container.dataset.parentId = parentIdStr;
    }

    if (!bookmarkNodes || bookmarkNodes.length === 0) {
        let emptyMsg = emptyMsgCache.get(parentIdStr);
        if (!emptyMsg) {
            emptyMsg = document.createElement('div');
            emptyMsg.className = 'empty-folder-state';

            const msgRow = document.createElement('div');
            msgRow.className = 'empty-folder-message';
            msgRow.innerHTML = EMPTY_FOLDER_ICON_SVG;
            const msgSpan = document.createElement('span');
            msgSpan.textContent = api.getMessage('emptyFolder') || 'Folder is empty';
            msgRow.appendChild(msgSpan);

            const actionBtn = document.createElement('button');
            actionBtn.className = 'empty-state-action-btn';
            actionBtn.dataset.action = 'add-current-tab';
            actionBtn.innerHTML = PLUS_ICON_SVG;
            const actionSpan = document.createElement('span');
            actionSpan.textContent = api.getMessage('addCurrentTab') || 'Add Current Tab';
            actionBtn.appendChild(actionSpan);

            emptyMsg.appendChild(msgRow);
            emptyMsg.appendChild(actionBtn);
            emptyMsgCache.set(parentIdStr, emptyMsg);
        }
        reconcileChildren(container, [emptyMsg]);
        return;
    }

    const newChildren = [];

    for (let i = 0; i < bookmarkNodes.length; i++) {
        const node = bookmarkNodes[i];
        if (node.url) {
            const item = getOrCreateBookmarkElement(node, highlightRegexes, highlightSig, uiLang);
            newChildren.push(item);
        } else if (node.children || !('url' in node)) {
            const isExpanded = forceExpandAll || state.isFolderExpanded(node.id);
            const { item, content } = getOrCreateFolderElement(node, isExpanded, highlightRegexes, highlightSig, uiLang);

            if (isExpanded && node.children) {
                renderBookmarksInternal(node.children, content, node.id, refreshBookmarksCallback, forceExpandAll, highlightRegexes, highlightSig, uiLang);
            } else if (content.firstChild) {
                // Collapsed folder: lazily detach stale subtree nodes (e.g. from a prior forceExpandAll search
                // with <mark> highlights) while keeping their HTMLElements alive in `bookmarkNodeCache`.
                content.replaceChildren();
            }

            newChildren.push(item);
            newChildren.push(content);
        }
    }

    reconcileChildren(container, newChildren);
}

export function renderBookmarks(bookmarkNodes, container, parentId, refreshBookmarksCallback, options = {}) {
    if (container.id === 'bookmark-list' && (!listenersInitialized || bookmarkContainer !== container)) {
        initBookmarkListeners(container);
    }

    let forceExpandAll = false;
    let highlightRegexes = [];

    if (typeof options === 'boolean') {
        forceExpandAll = options;
    } else if (options) {
        forceExpandAll = Boolean(options.forceExpandAll);
        highlightRegexes = options.highlightRegexes || [];
    }

    const isSubfolderContent = Boolean(container.classList && container.classList.contains('folder-content'));
    const isRootRender = !isSubfolderContent && (container.id === 'bookmark-list' || String(parentId) === '1');
    if (isRootRender) {
        bookmarkRenderGeneration++;
        currentRefreshCallback = refreshBookmarksCallback;
        currentForceExpandAll = forceExpandAll;
        currentHighlightRegexes = highlightRegexes;
    }

    // Capture focus continuity target prior to reconciliation (covers both in-place updates
    // and legacy callers that ran `container.innerHTML = ''` synchronously before `renderBookmarks`).
    const focusCandidate = isRootRender ? lastFocusedElement : null;

    const highlightSig = computeHighlightSig(highlightRegexes);
    const uiLang = state.getUiLanguage();

    renderBookmarksInternal(
        bookmarkNodes || [],
        container,
        parentId,
        refreshBookmarksCallback,
        forceExpandAll,
        highlightRegexes,
        highlightSig,
        uiLang
    );

    // Prune stale deleted bookmark/folder nodes after an unfiltered top-level render
    // (Skip pruning during `forceExpandAll` / search renders so non-matching cached nodes stay warm!)
    if (isRootRender && !forceExpandAll && !highlightSig && bookmarkNodeCache.size > 0) {
        const aliveIds = new Set();
        if (Array.isArray(bookmarkNodes)) {
            collectTreeNodeIds(bookmarkNodes, aliveIds);
        }
        for (const cachedId of bookmarkNodeCache.keys()) {
            if (!aliveIds.has(cachedId)) {
                bookmarkNodeCache.delete(cachedId);
            }
        }
        for (const cachedParentId of emptyMsgCache.keys()) {
            if (cachedParentId !== '1' && !aliveIds.has(cachedParentId)) {
                emptyMsgCache.delete(cachedParentId);
            }
        }
    }

    // Restore focus if a caller wiped `container.innerHTML` synchronously before `renderBookmarks`
    // and the previously focused cached element was re-attached into the live document.
    if (focusCandidate && document.activeElement === document.body) {
        if (focusCandidate.isConnected && container.contains(focusCandidate)) {
            focusCandidate.focus({ preventScroll: true });
        } else {
            lastFocusedElement = null;
        }
    }
}

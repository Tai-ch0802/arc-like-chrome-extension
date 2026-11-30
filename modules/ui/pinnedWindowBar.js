/**
 * Pinned Search Window UI Controller (BASE-031)
 *
 * Coordinates all user-facing interactions for:
 *  1. `#pin-search-window-btn` in the search status bar (extract working set to new window)
 *  2. `#pinned-window-bar` banner at the top of a Pinned Search Window (merge back,
 *     merge without group, merge into chosen window, or unpin in place)
 *  3. `Other Windows` whole-window merge (`mergeOtherWindowIntoCurrent`)
 *  4. Single-tab cross-window move (`moveSingleTabToWindowFlow`)
 *  5. Cross-window `pinnedWindow:merged` Undo Toast (`claimUndo`)
 */
import * as api from '../apiManager.js';
import * as state from '../stateManager.js';
import * as wsManager from '../workspace/workspaceManager.js';
import * as modal from '../modalManager.js';
import { renderIcon } from '../icons.js';
import { showToast, claimUndo } from './toast.js';
import { searchBox, pinSearchWindowBtn, pinnedWindowBar } from './elements.js';
import { recordSearchQuery } from '../searchHistoryStore.js';
import {
    resolveMergeTarget,
    formatWindowPickerLabel,
} from '../window/pinnedWindowLogic.js';
import {
    getPinnedWindow,
    removePinnedWindow,
    subscribePinnedWindows,
} from '../window/pinnedWindowStore.js';

/** @type {number[]} */
let currentPinCandidateIds = [];
let myWindowId = null;
let myWindowIncognito = false;

/**
 * Updates the current window's extractable tab IDs from `searchUI`.
 * @param {number[]} tabIds
 */
export function setPinSearchCandidates(tabIds) {
    currentPinCandidateIds = Array.isArray(tabIds) ? [...tabIds] : [];
}

/**
 * Builds labeled window options for `showWindowPickerDialog`.
 * @param {Array<{id:number, tabs?:Array}>} windows
 * @returns {Array<{windowId:number, label:string, isPinned:boolean}>}
 */
export function buildWindowPickerOptions(windows) {
    return (windows || []).map((win, idx) => {
        const customName = state.getWindowName(win.id);
        const pinned = getPinnedWindow(win.id);
        const boundWsId = wsManager.getActiveWorkspaceId(win.id);
        const boundWs = boundWsId ? wsManager.getWorkspace(boundWsId) : null;
        const label = formatWindowPickerLabel(win, idx, {
            customName,
            pinnedQuery: pinned ? pinned.query : '',
            workspaceName: boundWs ? boundWs.name : '',
            fallbackPrefix: api.getMessage('windowFallbackPrefix') || 'Window',
        });
        return {
            windowId: win.id,
            label,
            isPinned: Boolean(pinned),
        };
    });
}

/**
 * Merges `sourceWindowId` into `targetWindowId` via the background SW coordinator.
 * @param {number} sourceWindowId
 * @param {number} targetWindowId
 */
export async function mergeOtherWindowIntoCurrent(sourceWindowId, targetWindowId) {
    const pinned = getPinnedWindow(sourceWindowId);
    try {
        await api.sendRuntimeMessage({
            action: 'pinnedWindow:merge',
            sourceWindowId,
            targetWindowId,
            createGroup: Boolean(pinned),
            groupTitle: pinned ? pinned.query : '',
        });
    } catch (err) {
        console.warn('[pinnedWindow] mergeOtherWindowIntoCurrent failed:', err);
    }
}

/**
 * Moves a single tab to another normal window (direct if only 1 candidate, else dialog).
 * @param {{id:number, windowId:number}} tab
 * @param {Array<{id:number, tabs?:Array}>} candidateWindows
 */
export async function moveSingleTabToWindowFlow(tab, candidateWindows) {
    if (!tab || !Array.isArray(candidateWindows) || candidateWindows.length === 0) return;

    let targetWindowId = null;
    if (candidateWindows.length === 1) {
        targetWindowId = candidateWindows[0].id;
    } else {
        // Hydrate tab counts lazily only when the multi-window picker actually opens (PR #266 review #6b)
        let richCandidates = candidateWindows;
        if (!Array.isArray(candidateWindows[0].tabs)) {
            const populated = await api.getAllWindowsWithTabs().catch(() => []);
            const byId = new Map(populated.map(w => [w.id, w]));
            richCandidates = candidateWindows.map(w => byId.get(w.id) || w);
        }
        const opts = buildWindowPickerOptions(richCandidates);
        targetWindowId = await modal.showWindowPickerDialog(opts, {
            title: api.getMessage('ctxMoveTabToWindowTitle') || 'Move tab to window…',
        });
    }
    if (typeof targetWindowId !== 'number') return;

    try {
        await api.moveTabs(tab.id, { windowId: targetWindowId, index: -1 });
        await api.updateWindow(targetWindowId, { focused: true });
        await api.updateTab(tab.id, { active: true });
    } catch (err) {
        console.warn('[pinnedWindow] single-tab move failed:', err);
    }
}

function renderBanner() {
    if (!pinnedWindowBar || typeof myWindowId !== 'number') return;
    const entry = getPinnedWindow(myWindowId);
    if (!entry) {
        pinnedWindowBar.classList.add('hidden');
        return;
    }

    pinnedWindowBar.classList.remove('hidden');
    const labelEl = document.getElementById('pinned-window-bar-label');
    if (labelEl) {
        labelEl.textContent = entry.query;
        labelEl.title = entry.query;
    }

    const mergeBtn = document.getElementById('pinned-window-merge-btn');
    if (mergeBtn) {
        const mergeLabel = api.getMessage('pinnedWindowMergeBtn') || 'Merge back';
        mergeBtn.innerHTML = `${renderIcon('call_merge', { size: 13 })}<span></span>`;
        mergeBtn.querySelector('span').textContent = mergeLabel;
        mergeBtn.title = mergeLabel;
        mergeBtn.setAttribute('aria-label', mergeLabel);
    }

    const moreBtn = document.getElementById('pinned-window-more-btn');
    if (moreBtn) {
        const moreLabel = api.getMessage('pinnedWindowMoreOptions') || 'More merge options';
        moreBtn.title = moreLabel;
        moreBtn.setAttribute('aria-label', moreLabel);
    }

    const unpinBtn = document.getElementById('pinned-window-unpin-btn');
    if (unpinBtn) {
        const unpinLabel = api.getMessage('pinnedWindowUnpinBtn') || 'Keep as regular window';
        unpinBtn.title = unpinLabel;
        unpinBtn.setAttribute('aria-label', unpinLabel);
    }
}

async function executeBannerMerge({ createGroup = true, forcePick = false } = {}) {
    if (typeof myWindowId !== 'number') return;
    const entry = getPinnedWindow(myWindowId);
    if (!entry) return;

    const allWindows = await api.getAllWindowsWithTabs().catch(() => []);
    const decision = resolveMergeTarget(entry, myWindowId, allWindows, myWindowIncognito);

    if (decision.mode === 'none') {
        await removePinnedWindow(myWindowId);
        showToast(
            api.getMessage('pinnedWindowNoOtherWindowToast')
                || 'No other open window — kept as a regular window.',
            false
        );
        return;
    }

    let targetWindowId = null;
    if (!forcePick && decision.mode === 'direct') {
        targetWindowId = decision.targetWindowId;
    } else {
        const eligible = allWindows.filter(w =>
            w
            && w.id !== myWindowId
            && w.type === 'normal'
            && Boolean(w.incognito) === Boolean(myWindowIncognito)
        );
        const options = buildWindowPickerOptions(eligible);
        targetWindowId = await modal.showWindowPickerDialog(options, {
            title: api.getMessage('windowPickerMergeTitle') || 'Merge into window…',
        });
    }

    if (typeof targetWindowId !== 'number') return;

    await api.sendRuntimeMessage({
        action: 'pinnedWindow:merge',
        sourceWindowId: myWindowId,
        targetWindowId,
        createGroup,
        groupTitle: entry.query,
    });
}

function openBannerMoreMenu(anchorBtn) {
    const existing = document.querySelector('.custom-context-menu');
    if (existing) {
        existing.remove();
        return;
    }

    const menu = document.createElement('div');
    menu.className = 'custom-context-menu';
    menu.setAttribute('role', 'menu');
    menu.tabIndex = -1;

    const rect = anchorBtn.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.right - 190, window.innerWidth - 198));
    menu.style.left = `${left}px`;
    menu.style.top = `${rect.bottom + 4}px`;

    const closeMenu = () => {
        menu.remove();
        document.removeEventListener('click', handleOutsideClick);
    };
    const handleOutsideClick = (e) => {
        if (!menu.contains(e.target) && e.target !== anchorBtn) closeMenu();
    };

    const appendItem = (iconName, label, onActivate) => {
        const item = document.createElement('div');
        item.className = 'context-menu-item';
        item.setAttribute('role', 'menuitem');
        item.tabIndex = 0;
        item.innerHTML = `${renderIcon(iconName, { size: 15 })}<span></span>`;
        item.querySelector('span').textContent = label;
        item.addEventListener('click', (e) => {
            e.stopPropagation();
            closeMenu();
            onActivate();
        });
        item.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                closeMenu();
                onActivate();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                closeMenu();
                anchorBtn.focus();
            }
        });
        menu.appendChild(item);
        return item;
    };

    let firstItem = null;
    if (state.isTabGroupingAvailable()) {
        firstItem = appendItem(
            'call_merge',
            api.getMessage('pinnedWindowMergeUngrouped') || 'Merge back without grouping',
            () => executeBannerMerge({ createGroup: false, forcePick: false })
        );
    }

    const pickItem = appendItem(
        'open_in_new',
        api.getMessage('pinnedWindowMergePickWindow') || 'Merge into another window…',
        () => executeBannerMerge({ createGroup: true, forcePick: true })
    );
    if (!firstItem) firstItem = pickItem;

    document.body.appendChild(menu);
    if (firstItem) firstItem.focus();
    setTimeout(() => document.addEventListener('click', handleOutsideClick), 0);
}

/**
 * Initializes the Pinned Search Window controls & listeners in the sidepanel.
 * @param {{ clearSearch: () => void, onRefreshTabs?: () => void }} deps
 */
export async function initPinnedWindowUI({ clearSearch, onRefreshTabs } = {}) {
    try {
        const win = await api.getCurrentWindow();
        if (win) {
            myWindowId = win.id;
            myWindowIncognito = Boolean(win.incognito);
        }
    } catch {
        myWindowId = null;
    }

    // 1. Search status bar "Pin to window" action button
    if (pinSearchWindowBtn) {
        pinSearchWindowBtn.addEventListener('click', async () => {
            const query = searchBox ? searchBox.value.trim() : '';
            const tabIds = [...currentPinCandidateIds];
            if (!query || tabIds.length === 0 || typeof myWindowId !== 'number') return;

            await recordSearchQuery(query);
            try {
                const res = await api.sendRuntimeMessage({
                    action: 'pinnedWindow:extract',
                    originWindowId: myWindowId,
                    tabIds,
                    query,
                });
                if (!res || !res.ok) return;

                // Best-effort: try opening Side Panel on the newly created window
                try {
                    if (chrome.sidePanel && chrome.sidePanel.open) {
                        await chrome.sidePanel.open({ windowId: res.newWindowId });
                    }
                } catch {
                    // User gesture may have expired across async boundary — safe to ignore
                }

                if (clearSearch) clearSearch({ restoreFocus: false });

                const msg = api.getMessage('pinnedWindowExtractedToast', [
                    res.query,
                    String(res.movedTabIds.length),
                ]) || `Pinned ${res.movedTabIds.length} tab(s) for "${res.query}" to a new window`;

                showToast(msg, true);
                claimUndo(() => {
                    api.sendRuntimeMessage({
                        action: 'pinnedWindow:merge',
                        sourceWindowId: res.newWindowId,
                        targetWindowId: myWindowId,
                        createGroup: false,
                        suppressBroadcast: true,
                    }).catch(err => console.warn('[pinnedWindow] undo extract failed:', err));
                });
            } catch (err) {
                console.warn('[pinnedWindow] extract failed:', err);
            }
        });
    }

    // 2. Top banner controls when this window IS a Pinned Search Window
    const mergeBtn = document.getElementById('pinned-window-merge-btn');
    const moreBtn = document.getElementById('pinned-window-more-btn');
    const unpinBtn = document.getElementById('pinned-window-unpin-btn');

    if (mergeBtn) {
        mergeBtn.addEventListener('click', () => {
            executeBannerMerge({ createGroup: true, forcePick: false })
                .catch(err => console.warn('[pinnedWindow] merge failed:', err));
        });
    }
    if (moreBtn) {
        moreBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            openBannerMoreMenu(moreBtn);
        });
    }
    if (unpinBtn) {
        unpinBtn.addEventListener('click', async () => {
            if (typeof myWindowId === 'number') {
                await removePinnedWindow(myWindowId);
            }
        });
    }

    renderBanner();
    subscribePinnedWindows(() => {
        renderBanner();
        if (onRefreshTabs) onRefreshTabs();
    });

    // 3. Listen for `pinnedWindow:merged` broadcasts aimed at THIS target window
    api.addRuntimeMessageListener((msg) => {
        if (!msg || msg.type !== 'pinnedWindow:merged') return;
        if (msg.targetWindowId !== myWindowId) return;

        const countStr = String(Array.isArray(msg.movedTabIds) ? msg.movedTabIds.length : 0);
        const toastMsg = msg.label
            ? (api.getMessage('pinnedWindowMergedToast', [msg.label, countStr])
                || `Merged ${countStr} tab(s) from "${msg.label}" into this window`)
            : (api.getMessage('windowMergedGenericToast', [countStr])
                || `Merged ${countStr} tab(s) into this window`);

        showToast(toastMsg, true);
        claimUndo(() => {
            api.sendRuntimeMessage({
                action: 'pinnedWindow:undoMerge',
                originWindowId: myWindowId,
                tabIds: msg.movedTabIds,
                createdGroupId: msg.createdGroupId,
                previousPinnedEntry: msg.previousPinnedEntry,
                previousWorkspaceId: msg.previousWorkspaceId || null,
            }).catch(err => console.warn('[pinnedWindow] undo merge failed:', err));
        });
    });
}

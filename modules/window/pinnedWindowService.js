/**
 * Pinned Search Window Service (Background Service Worker, BASE-031)
 *
 * Executes multi-window tab extraction, window merging, automatic tab-group
 * bundling, and merge-undo atomically inside the Service Worker so that when a
 * merged source window closes (destroying its own sidepanel renderer process),
 * post-move grouping and toast broadcasting complete without interruption.
 */
import { addTabToNewGroup, ungroupTabs } from '../apiManager.js';
import * as workspaceManager from '../workspace/workspaceManager.js';
import { sanitizePinnedGroupTitle } from './pinnedWindowLogic.js';
import { setPinnedWindow, removePinnedWindow } from './pinnedWindowStore.js';

/**
 * Extracts `tabIds` from `originWindowId` into a new Pinned Search Window.
 * @param {{originWindowId:number, tabIds:number[], query:string}} payload
 */
export async function extractToPinnedWindow({ originWindowId, tabIds, query }) {
    const cleanQuery = sanitizePinnedGroupTitle(query);
    if (!cleanQuery || typeof originWindowId !== 'number' || !Array.isArray(tabIds) || tabIds.length === 0) {
        return { ok: false, error: 'invalid-args' };
    }

    const windowTabs = await chrome.tabs.query({ windowId: originWindowId });
    const byId = new Map(windowTabs.map(t => [t.id, t]));

    // Preserve requested order while dropping stale IDs and native pinned tabs (FR-1.02)
    const validTabIds = [];
    for (const id of tabIds) {
        const tab = byId.get(id);
        if (tab && !tab.pinned && !validTabIds.includes(id)) {
            validTabIds.push(id);
        }
    }

    const remainingCount = windowTabs.length - validTabIds.length;
    if (validTabIds.length === 0 || remainingCount < 1) {
        return { ok: false, error: 'insufficient-tabs' };
    }

    const [firstTabId, ...restTabIds] = validTabIds;
    const newWin = await chrome.windows.create({ tabId: firstTabId, focused: true });
    const newWindowId = newWin.id;

    if (restTabIds.length > 0) {
        await chrome.tabs.move(restTabIds, { windowId: newWindowId, index: -1 });
    }

    await setPinnedWindow(newWindowId, {
        query: cleanQuery,
        originWindowId,
        createdAt: Date.now(),
    });

    return {
        ok: true,
        newWindowId,
        movedTabIds: validTabIds,
        query: cleanQuery,
    };
}

/**
 * Atomically merges all tabs of `sourceWindowId` into `targetWindowId`.
 * When `createGroup` is true and a group title is available, bundles moved
 * non-pinned tabs into a Tab Group named after `groupTitle` / pinned query (FR-2.03).
 *
 * @param {{sourceWindowId:number, targetWindowId:number, createGroup?:boolean, groupTitle?:string, suppressBroadcast?:boolean}} payload
 */
export async function mergeWindowIntoTarget({
    sourceWindowId,
    targetWindowId,
    createGroup = true,
    groupTitle = '',
    suppressBroadcast = false,
}) {
    if (typeof sourceWindowId !== 'number' || typeof targetWindowId !== 'number' || sourceWindowId === targetWindowId) {
        return { ok: false, error: 'invalid-window-ids' };
    }

    const targetWin = await chrome.windows.get(targetWindowId).catch(() => null);
    if (!targetWin) {
        return { ok: false, error: 'target-window-closed' };
    }

    // Protect Workspace snapshot if merging a workspace-bound window (SA §1.2)
    await workspaceManager.initWorkspaces();
    if (workspaceManager.getActiveWorkspaceId(sourceWindowId)) {
        await workspaceManager.setActiveWorkspace(sourceWindowId, null);
    }

    // Capture & clear pinned metadata BEFORE moving tabs triggers windows.onRemoved
    const previousPinnedEntry = await removePinnedWindow(sourceWindowId);

    const sourceTabs = await chrome.tabs.query({ windowId: sourceWindowId });
    if (!sourceTabs || sourceTabs.length === 0) {
        return { ok: false, error: 'empty-source-window' };
    }

    const ordered = [...sourceTabs].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const allTabIds = ordered.map(t => t.id);
    const pinnedTabIds = ordered.filter(t => t.pinned).map(t => t.id);
    const nonPinnedTabIds = ordered.filter(t => !t.pinned).map(t => t.id);

    await chrome.tabs.move(allTabIds, { windowId: targetWindowId, index: -1 });

    // Restore native pinned status for any tab that was pinned in the source window
    for (const pid of pinnedTabIds) {
        await chrome.tabs.update(pid, { pinned: true }).catch(() => {});
    }

    const effectiveTitle = sanitizePinnedGroupTitle(groupTitle || (previousPinnedEntry && previousPinnedEntry.query) || '');
    let createdGroupId = null;
    if (createGroup && effectiveTitle && nonPinnedTabIds.length > 0) {
        createdGroupId = await addTabToNewGroup(nonPinnedTabIds, effectiveTitle, 'cyan', targetWindowId);
    }

    await chrome.windows.update(targetWindowId, { focused: true }).catch(() => {});

    if (!suppressBroadcast) {
        chrome.runtime.sendMessage({
            type: 'pinnedWindow:merged',
            targetWindowId,
            movedTabIds: allTabIds,
            createdGroupId,
            label: effectiveTitle,
            previousPinnedEntry,
        }).catch(() => {});
    }

    return {
        ok: true,
        movedTabIds: allTabIds,
        createdGroupId,
        label: effectiveTitle,
        previousPinnedEntry,
    };
}

/**
 * Reverses a previous window merge by splitting `tabIds` back out of
 * `originWindowId` into a standalone window and restoring pinned metadata.
 *
 * @param {{originWindowId:number, tabIds:number[], createdGroupId?:number|null, previousPinnedEntry?:object|null}} payload
 */
export async function undoWindowMerge({
    originWindowId,
    tabIds,
    createdGroupId = null,
    previousPinnedEntry = null,
}) {
    if (typeof originWindowId !== 'number' || !Array.isArray(tabIds) || tabIds.length === 0) {
        return { ok: false, error: 'invalid-args' };
    }

    const currentTabs = await chrome.tabs.query({ windowId: originWindowId }).catch(() => []);
    const aliveIds = new Set(currentTabs.map(t => t.id));
    const validIds = tabIds.filter(id => aliveIds.has(id));

    if (validIds.length === 0 || currentTabs.length - validIds.length < 1) {
        return { ok: false, error: 'cannot-undo' };
    }

    if (createdGroupId != null) {
        await ungroupTabs(validIds);
    }

    const [firstId, ...restIds] = validIds;
    const restoredWin = await chrome.windows.create({ tabId: firstId, focused: true });
    if (restIds.length > 0) {
        await chrome.tabs.move(restIds, { windowId: restoredWin.id, index: -1 });
    }

    if (previousPinnedEntry && previousPinnedEntry.query) {
        await setPinnedWindow(restoredWin.id, {
            query: previousPinnedEntry.query,
            originWindowId: typeof previousPinnedEntry.originWindowId === 'number'
                ? previousPinnedEntry.originWindowId
                : originWindowId,
            createdAt: Date.now(),
        });
    }

    return { ok: true, restoredWindowId: restoredWin.id };
}

/**
 * Dispatches `pinnedWindow:*` runtime messages with MV3 pending `sendResponse` keepalive.
 * @param {object} message
 * @param {(res:any) => void} sendResponse
 * @returns {boolean}
 */
export function handlePinnedWindowMessage(message, sendResponse) {
    const action = message && message.action;
    if (action === 'pinnedWindow:extract') {
        extractToPinnedWindow(message)
            .then(sendResponse)
            .catch(err => sendResponse({ ok: false, error: err && err.message }));
        return true;
    }
    if (action === 'pinnedWindow:merge') {
        mergeWindowIntoTarget(message)
            .then(sendResponse)
            .catch(err => sendResponse({ ok: false, error: err && err.message }));
        return true;
    }
    if (action === 'pinnedWindow:undoMerge') {
        undoWindowMerge(message)
            .then(sendResponse)
            .catch(err => sendResponse({ ok: false, error: err && err.message }));
        return true;
    }
    return false;
}

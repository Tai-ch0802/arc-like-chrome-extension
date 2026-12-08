/**
 * Split-view rendering: detects Chrome split-view tabs (same splitViewId)
 * and renders them inside a shared `.tab-split-group` container.
 * Single-tab splits fall back to normal rendering.
 *
 * Pure module: caller provides caches and the per-tab element factory.
 */
import { reconcileChildrenFast } from '../../utils/domUtils.js';

/**
 * Builds a Map<splitViewId, Tab[]> from the current tab list.
 * @param {chrome.tabs.Tab[]} tabs
 * @returns {Map<number, chrome.tabs.Tab[]>}
 */
export function buildSplitTabsMap(tabs) {
    const map = new Map();
    for (let i = 0; i < tabs.length; i++) {
        const tab = tabs[i];
        if (tab.splitViewId && tab.splitViewId > 0) {
            let bucket = map.get(tab.splitViewId);
            if (!bucket) {
                bucket = [];
                map.set(tab.splitViewId, bucket);
            }
            bucket.push(tab);
        }
    }
    return map;
}

/**
 * Creates a render function bound to the current render-cycle context.
 * The returned function decides per-tab whether to wrap in a split-group
 * or fall through to a normal tab element.
 *
 * @param {{
 *   splitTabsMap: Map<number, chrome.tabs.Tab[]>,
 *   splitGroupElementsCache: Map<number, HTMLElement>,
 *   newSplitGroupElementsCache?: Map<number, HTMLElement>,
 *   renderGen?: number,
 *   renderedTabIds: Set<number>,
 *   getOrCreateTabElement: (tab: chrome.tabs.Tab) => HTMLElement,
 * }} ctx
 * @returns {(tab: chrome.tabs.Tab, targetArray: HTMLElement[]) => void}
 */
export function createSplitOrTabRenderer(ctx) {
    return function renderSplitOrTab(tab, targetArray) {
        if (ctx.renderedTabIds.has(tab.id)) return;

        if (tab.splitViewId && tab.splitViewId > 0) {
            const splitTabs = ctx.splitTabsMap.get(tab.splitViewId);

            if (splitTabs && splitTabs.length > 1) {
                let splitGroup = ctx.splitGroupElementsCache.get(tab.splitViewId);
                if (!splitGroup) {
                    splitGroup = document.createElement('div');
                    splitGroup.className = 'tab-split-group';
                    splitGroup.dataset.splitViewId = String(tab.splitViewId);
                    ctx.splitGroupElementsCache.set(tab.splitViewId, splitGroup);
                }
                if (ctx.newSplitGroupElementsCache) {
                    ctx.newSplitGroupElementsCache.set(tab.splitViewId, splitGroup);
                }
                if (ctx.renderGen !== undefined) {
                    splitGroup._seenGen = ctx.renderGen;
                }

                const splitChildren = new Array(splitTabs.length);
                for (let i = 0; i < splitTabs.length; i++) {
                    const splitTab = splitTabs[i];
                    const tabElement = ctx.getOrCreateTabElement(splitTab);
                    if (!tabElement._state || !tabElement._state.inSplit) {
                        tabElement.classList.add('in-split-view');
                        if (tabElement._state) tabElement._state.inSplit = true;
                    }
                    splitChildren[i] = tabElement;
                    ctx.renderedTabIds.add(splitTab.id);
                }
                reconcileChildrenFast(splitGroup, splitChildren);

                targetArray.push(splitGroup);
                return;
            }
        }

        // Not split, or only one tab in the split → render as a normal tab.
        const tabElement = ctx.getOrCreateTabElement(tab);
        if (tabElement._state) {
            if (tabElement._state.inSplit) {
                tabElement.classList.remove('in-split-view');
                tabElement._state.inSplit = false;
            }
        } else {
            tabElement.classList.remove('in-split-view');
        }
        targetArray.push(tabElement);
        ctx.renderedTabIds.add(tab.id);
    };
}

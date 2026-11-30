import * as api from '../apiManager.js';
import { renderIcon } from '../icons.js';
import { searchBox, searchResultCount, pinSearchWindowBtn, noSearchResults, contentContainer } from './elements.js';
import { setPinSearchCandidates } from './pinnedWindowBar.js';

/**
 * 設定搜尋載入狀態
 * @param {boolean} isLoading - 是否正在搜尋中
 */
export function setSearchLoading(isLoading) {
    if (isLoading) {
        // Hide content and empty state, show loading message
        if (contentContainer) contentContainer.classList.add('hidden');
        if (noSearchResults) noSearchResults.classList.add('hidden');
        if (pinSearchWindowBtn) pinSearchWindowBtn.classList.add('hidden');

        const loadingText = api.getMessage('searchSearching') || 'Searching...';
        searchResultCount.textContent = loadingText;
        searchResultCount.classList.remove('hidden');
    }
}

/**
 * 更新搜尋結果計數顯示與「釘選為視窗」按鈕狀態
 * Note: This function implicitly resets the loading state set by setSearchLoading(true)
 * by updating searchResultCount with actual results.
 * @param {number} tabCount - 可見分頁數量
 * @param {number} bookmarkCount - 可見書籤數量
 * @param {number[]} [pinCandidateTabIds=[]] - 目前視窗可抽取為新視窗之分頁 ID
 */
export function updateSearchResultCount(tabCount, bookmarkCount, pinCandidateTabIds = []) {
    const isSearching = searchBox.value.trim().length > 0;
    const candidateIds = isSearching && Array.isArray(pinCandidateTabIds) ? pinCandidateTabIds : [];
    setPinSearchCandidates(candidateIds);

    if (pinSearchWindowBtn) {
        if (candidateIds.length > 0) {
            const label = api.getMessage('pinSearchToWindowBtn', [String(candidateIds.length)])
                || `Pin to window (${candidateIds.length})`;
            pinSearchWindowBtn.innerHTML = `${renderIcon('push_pin', { size: 12 })}<span></span>`;
            pinSearchWindowBtn.querySelector('span').textContent = label;
            pinSearchWindowBtn.title = label;
            pinSearchWindowBtn.setAttribute('aria-label', label);
            pinSearchWindowBtn.classList.remove('hidden');
        } else {
            pinSearchWindowBtn.classList.add('hidden');
        }
    }

    if (isSearching) {
        if (tabCount === 0 && bookmarkCount === 0) {
            // No results found: Hide content, show big empty state
            searchResultCount.classList.add('hidden');
            if (contentContainer) contentContainer.classList.add('hidden');
            if (noSearchResults) noSearchResults.classList.remove('hidden');
        } else {
            // Results found: Show content, hide big empty state, show small count
            if (contentContainer) contentContainer.classList.remove('hidden');
            if (noSearchResults) noSearchResults.classList.add('hidden');

            const message = api.getMessage('searchResultCount', [tabCount.toString(), bookmarkCount.toString()]);
            searchResultCount.textContent = message || `${tabCount} tabs, ${bookmarkCount} bookmarks`;
            searchResultCount.classList.remove('hidden');
        }
    } else {
        // Not searching: Show content, hide all search feedback
        searchResultCount.classList.add('hidden');
        if (contentContainer) contentContainer.classList.remove('hidden');
        if (noSearchResults) noSearchResults.classList.add('hidden');
    }
}

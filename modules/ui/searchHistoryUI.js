/**
 * Reusable Recent Search Chips Bar (BASE-030)
 *
 * Shared between the Sidepanel (`#search-history-bar`) and the Spotlight popup
 * (`#spotlight-history-bar`). Uses `mousedown` preventDefault so clicking chips
 * or delete buttons never blurs the host input prematurely.
 */
import * as api from '../apiManager.js';
import { renderIcon } from '../icons.js';
import {
    getSearchHistory,
    recordSearchQuery,
    deleteSearchQuery,
    clearSearchHistory,
    subscribeSearchHistory,
} from '../searchHistoryStore.js';

/**
 * Mounts interactive search history chips onto `container` bound to `inputEl`.
 *
 * @param {{
 *   container: HTMLElement | null,
 *   inputEl: HTMLInputElement | null,
 *   onSelectQuery: (query: string) => void,
 *   alwaysVisibleWhenEmpty?: boolean,
 *   commitOnArrowDown?: boolean,
 * }} opts
 * @returns {{ refresh: () => void, destroy: () => void }}
 */
export function initSearchHistoryBar({
    container,
    inputEl,
    onSelectQuery,
    alwaysVisibleWhenEmpty = false,
    commitOnArrowDown = false,
}) {
    if (!container || !inputEl) {
        return { refresh: () => {}, destroy: () => {} };
    }

    const abortController = new AbortController();
    const { signal } = abortController;
    let isFocused = document.activeElement === inputEl;
    let dismissedUntilReopen = false;

    const shouldShow = (items) => {
        if (!items || items.length === 0) return false;
        if (inputEl.value.trim().length > 0) return false;
        if (dismissedUntilReopen) return false;
        return alwaysVisibleWhenEmpty || isFocused;
    };

    const render = () => {
        const items = getSearchHistory();
        if (!shouldShow(items)) {
            container.classList.add('hidden');
            container.textContent = '';
            return;
        }

        container.textContent = '';
        container.classList.remove('hidden');

        const header = document.createElement('div');
        header.className = 'search-history-header';

        const titleWrap = document.createElement('span');
        titleWrap.className = 'search-history-title';
        titleWrap.innerHTML = renderIcon('history', { size: 13 });
        const titleText = document.createElement('span');
        titleText.textContent = api.getMessage('searchHistoryHeader') || 'Recent searches';
        titleWrap.appendChild(titleText);

        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'search-history-clear-btn';
        const clearLabel = api.getMessage('searchHistoryClearAll') || 'Clear';
        clearBtn.textContent = clearLabel;
        clearBtn.title = clearLabel;
        clearBtn.setAttribute('aria-label', clearLabel);
        clearBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            clearSearchHistory();
        });

        header.appendChild(titleWrap);
        header.appendChild(clearBtn);

        const chipsWrap = document.createElement('div');
        chipsWrap.className = 'search-history-chips';

        for (const query of items) {
            const chip = document.createElement('div');
            chip.className = 'search-history-chip';

            const labelBtn = document.createElement('button');
            labelBtn.type = 'button';
            labelBtn.className = 'search-history-chip__label';
            labelBtn.textContent = query;
            labelBtn.title = query;
            labelBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                recordSearchQuery(query);
                onSelectQuery(query);
                render();
            });

            const removeBtn = document.createElement('button');
            removeBtn.type = 'button';
            removeBtn.className = 'search-history-chip__remove';
            removeBtn.textContent = '×';
            const removeLabel = api.getMessage('searchHistoryRemoveItem', [query]) || `Remove "${query}"`;
            removeBtn.title = removeLabel;
            removeBtn.setAttribute('aria-label', removeLabel);
            removeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                deleteSearchQuery(query);
            });

            chip.appendChild(labelBtn);
            chip.appendChild(removeBtn);
            chipsWrap.appendChild(chip);
        }

        container.appendChild(header);
        container.appendChild(chipsWrap);
    };

    // Keep input focused when interacting with history chips/buttons
    container.addEventListener('mousedown', (e) => {
        e.preventDefault();
    }, { signal });

    inputEl.addEventListener('focus', () => {
        isFocused = true;
        dismissedUntilReopen = false;
        render();
    }, { signal });

    inputEl.addEventListener('click', () => {
        if (dismissedUntilReopen && inputEl.value.trim().length === 0) {
            dismissedUntilReopen = false;
            render();
        }
    }, { signal });

    inputEl.addEventListener('blur', () => {
        isFocused = false;
        render();
    }, { signal });

    inputEl.addEventListener('input', () => {
        dismissedUntilReopen = false;
        render();
    }, { signal });

    inputEl.addEventListener('keydown', (e) => {
        const val = inputEl.value.trim();
        if (e.key === 'Escape' && val.length === 0 && !container.classList.contains('hidden')) {
            if (!alwaysVisibleWhenEmpty) {
                e.stopPropagation();
                dismissedUntilReopen = true;
                render();
            }
            return;
        }
        if (val.length > 0 && (e.key === 'Enter' || (commitOnArrowDown && e.key === 'ArrowDown'))) {
            recordSearchQuery(val);
        }
    }, { signal });

    const unsubscribe = subscribeSearchHistory(render);
    render();

    return {
        refresh: render,
        destroy: () => {
            abortController.abort();
            unsubscribe();
        },
    };
}

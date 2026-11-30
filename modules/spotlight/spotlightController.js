/**
 * Spotlight controller — renders dataProvider results into the popup window,
 * keyboard navigation + Enter to execute. The window itself is the overlay,
 * so there is no open/close/backdrop logic here (Esc / blur close the window).
 */
import * as api from '../apiManager.js';
import { searchAll } from '../commandPalette/dataProvider.js';
import { debounce } from '../utils/functionUtils.js';
import { isImageSrc } from '../utils/iconUtils.js';
import { renderIcon, renderIconEl, hasIcon } from '../icons.js';
import { recordSearchQuery } from '../searchHistoryStore.js';
import { initSearchHistoryBar } from '../ui/searchHistoryUI.js';

let inputEl, resultsEl;
/** @type {Array<{item: object, row: HTMLElement}>} */
let currentResults = [];
let activeIndex = 0;
/** Monotonic id so a late-arriving stale refresh() doesn't overwrite a newer one. */
let currentRequestId = 0;

export function initSpotlight() {
    inputEl = document.getElementById('spotlight-input');
    resultsEl = document.getElementById('spotlight-results');
    const historyBarEl = document.getElementById('spotlight-history-bar');
    if (!inputEl || !resultsEl) return;

    inputEl.setAttribute('aria-label', api.getMessage('cmdPaletteAriaLabel') || 'Search');
    inputEl.addEventListener('input', debouncedRefresh);
    inputEl.addEventListener('keydown', handleInputKeydown);
    document.addEventListener('keydown', handleEscapeKeydown);

    initSearchHistoryBar({
        container: historyBarEl,
        inputEl,
        alwaysVisibleWhenEmpty: true,
        onSelectQuery: (query) => {
            inputEl.value = query;
            inputEl.focus();
            refresh();
        },
    });

    inputEl.focus();
    refresh(); // 空白 → 引導預設
}

function handleEscapeKeydown(e) {
    if (e.key === 'Escape') { e.preventDefault(); window.close(); }
}

function handleInputKeydown(e) {
    if (e.key === 'ArrowDown') { e.preventDefault(); moveActive(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); moveActive(-1); }
    else if (e.key === 'Enter') { e.preventDefault(); executeActive(); }
}

const debouncedRefresh = debounce(() => refresh(), 100);

async function refresh() {
    const myId = ++currentRequestId;
    const query = inputEl.value;
    const groups = await searchAll(query);
    if (myId !== currentRequestId) return; // 丟棄過期結果
    renderGroups(groups);
}

function renderGroups(groups) {
    resultsEl.innerHTML = '';
    currentResults = [];
    activeIndex = 0;

    if (groups.length === 0) {
        inputEl.removeAttribute('aria-activedescendant');
        const empty = document.createElement('div');
        empty.className = 'cmd-palette-empty';
        empty.textContent = api.getMessage('cmdPaletteEmpty') || 'No results';
        resultsEl.appendChild(empty);
        return;
    }

    const frag = document.createDocumentFragment();
    for (const group of groups) {
        const header = document.createElement('div');
        header.className = 'cmd-palette-group-header';
        header.textContent = api.getMessage(group.titleKey) || group.titleKey;
        frag.appendChild(header);
        for (const item of group.items) {
            const row = buildRow(item, currentResults.length);
            currentResults.push({ item, row });
            frag.appendChild(row);
        }
    }
    resultsEl.appendChild(frag);
    setActive(0);
}

function buildRow(item, index) {
    const row = document.createElement('div');
    row.className = 'cmd-palette-row';
    row.dataset.index = String(index);
    row.id = `spotlight-row-${index}`;
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', 'false');

    const icon = document.createElement('span');
    icon.className = 'cmd-palette-icon';
    // item.icon 可能是 favicon URL/URI 或短字串(emoji/glyph)。凡可作 <img> 來源的 scheme
    // (http/https/chrome/chrome-extension/data/blob/file)都以圖片渲染;其餘才當文字。
    // 漏掉 data: 等 scheme 會讓 data URI favicon(分頁常見)被當成 textContent,在固定寬度的
    // 圖示框內水平溢出而與相鄰列文字重疊。
    // dispatch 順序固定:① favicon URL/URI → <img>(real favicon 優先,且避免 data: URI 被
    // 當文字溢出);② 已註冊的 Material Symbols icon-id → 內嵌 SVG;③ 其餘 → 文字(emoji/glyph)。
    const iconStr = typeof item.icon === 'string' ? item.icon : '';
    if (isImageSrc(iconStr)) {
        const img = document.createElement('img');
        img.src = iconStr;
        img.alt = '';
        img.onerror = () => { img.replaceWith(renderIconEl('language', { size: 16 })); };
        icon.appendChild(img);
    } else if (hasIcon(iconStr)) {
        icon.innerHTML = renderIcon(iconStr, { size: 16 });
    } else {
        icon.textContent = iconStr || '•';
    }

    const meta = document.createElement('div');
    meta.className = 'cmd-palette-meta';
    const title = document.createElement('div');
    title.className = 'cmd-palette-title';
    title.textContent = item.titleKey ? (api.getMessage(item.titleKey) || item.titleKey) : (item.title || '');
    meta.appendChild(title);
    if (item.subtitle) {
        const subtitle = document.createElement('div');
        subtitle.className = 'cmd-palette-subtitle';
        subtitle.textContent = item.subtitle;
        meta.appendChild(subtitle);
    }

    row.appendChild(icon);
    row.appendChild(meta);
    row.addEventListener('click', () => {
        activeIndex = parseInt(row.dataset.index, 10) || 0;
        executeActive();
    });
    return row;
}

function setActive(index) {
    if (currentResults.length === 0) return;
    activeIndex = Math.max(0, Math.min(currentResults.length - 1, index));
    currentResults.forEach((r, i) => {
        const on = i === activeIndex;
        r.row.classList.toggle('active', on);
        r.row.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    const active = currentResults[activeIndex];
    if (active) {
        inputEl.setAttribute('aria-activedescendant', active.row.id);
        active.row.scrollIntoView({ block: 'nearest' });
    }
}

function moveActive(delta) { setActive(activeIndex + delta); }

async function executeActive() {
    const current = currentResults[activeIndex];
    if (!current) return;
    try {
        if (inputEl && inputEl.value.trim().length > 0) {
            await recordSearchQuery(inputEl.value);
        }
        await current.item.handler();
    } catch (err) {
        console.error('Spotlight action failed:', err);
    } finally {
        window.close();
    }
}

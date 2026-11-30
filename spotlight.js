import * as api from './modules/apiManager.js';
import * as prefs from './modules/prefs/prefsStore.js';
import { applyTheme } from './modules/ui/settingManager.js';
import * as customTheme from './modules/ui/customThemeManager.js';
import * as state from './modules/stateManager.js';
import * as workspaceManager from './modules/workspace/workspaceManager.js';
import * as tagManager from './modules/bookmark/tagManager.js';
import { setOriginWindowId } from './modules/commandPalette/searchContext.js';
import { initSpotlight } from './modules/spotlight/spotlightController.js';
import { initSearchHistory, setSearchHistoryIncognito } from './modules/searchHistoryStore.js';

/**
 * Resolves whether Spotlight's active origin window is incognito.
 * Called both on initial load and whenever `spotlightOriginWindowId` changes
 * on an already-open Spotlight popup (PR #266 review #2).
 * @param {number|null|undefined} originWindowId
 * @returns {Promise<boolean>}
 */
async function resolveOriginIncognito(originWindowId) {
    try {
        if (chrome?.extension?.inIncognitoContext) return true;
        if (typeof originWindowId === 'number' && chrome.windows?.get) {
            const originWin = await chrome.windows.get(originWindowId).catch(() => null);
            // If an explicit originWindowId was provided, fail-closed (true) if lookup fails
            return originWin ? Boolean(originWin.incognito) : true;
        }
        if (chrome.windows?.getCurrent) {
            const curWin = await chrome.windows.getCurrent().catch(() => null);
            if (curWin) return Boolean(curWin.incognito);
        }
    } catch { /* ignore */ }
    return false;
}

async function applyOwnTheme() {
    try {
        const { theme } = await prefs.getPrefsLike({ theme: 'geek' });
        if (theme === 'custom') { await customTheme.loadAndApplyCustomTheme(); }
        else { applyTheme(theme); }
    } catch (e) { console.warn('spotlight theme apply failed', e); }
}

function localizeStatic() {
    document.querySelectorAll('[data-i18n]').forEach(el => {
        const msg = api.getMessage(el.getAttribute('data-i18n'));
        if (msg) el.textContent = msg;
    });
    const input = document.getElementById('spotlight-input');
    if (input) input.placeholder = api.getMessage('cmdPalettePlaceholder') || 'Search tabs, bookmarks, actions…';
}

document.addEventListener('DOMContentLoaded', async () => {
    // i18n 必須在套用任何字串前載入自訂字典
    const uiLang = await state.initUiLanguage();
    await api.loadCustomI18n(uiLang);
    await applyOwnTheme();
    localizeStatic();

    // 取得 background 記錄的來源 normal 視窗,讓 handler 作用於使用者視窗
    let initialOriginId = null;
    try {
        const { spotlightOriginWindowId } = await chrome.storage.session.get('spotlightOriginWindowId');
        initialOriginId = spotlightOriginWindowId;
        setOriginWindowId(spotlightOriginWindowId);
    } catch { /* ignore */ }
    // 從另一個視窗再按快捷鍵會「聚焦既有 Spotlight」並改寫 origin(不重載頁面),
    // 必須跟著更新 origin 與無痕唯讀狀態,否則先開一般視窗再從無痕視窗叫出時會把
    // 無痕搜尋寫入歷史(ISSUE-162 A2 + PR #266 review #2)。
    chrome.storage.session.onChanged.addListener((changes) => {
        if (changes.spotlightOriginWindowId) {
            const nextOriginId = changes.spotlightOriginWindowId.newValue;
            setOriginWindowId(nextOriginId);
            setSearchHistoryIncognito(resolveOriginIncognito(nextOriginId));
        }
    });

    // Hydrate data provider + action 可見性判斷所讀的 state
    await Promise.all([
        state.loadBookmarkCache(),
        state.initAiGroupingVisibility(),
        state.initAiCleanupVisibility(),
        state.initPageReaderVisibility(),
        state.initTabGroupingAvailability(), // ISSUE-257: hides Smart Group where tab groups are unusable
        workspaceManager.initWorkspaces(),
        tagManager.initTags(), // tag: 查詢需要(ISSUE-162 WP6)
        initSearchHistory({ isIncognito: resolveOriginIncognito(initialOriginId) }), // BASE-030: shared recent search keywords
    ]);

    initSpotlight();
});

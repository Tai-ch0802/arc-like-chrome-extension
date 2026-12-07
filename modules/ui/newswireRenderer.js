// newswire sidepanel 區塊 renderer (BASE-016 N1; BASE-032 stream batching, row pooling & zero-reflow fluency)。
//
// 資料流:初始經 `newswire:getState` 向 SW 回填 ring buffer;即時事件由
// SW 廣播 `newswire:events` runtime message(多個 sidepanel 各自收到,
// 跨視窗一致)。快訊標題為外部不可信內容——一律 textContent,點擊開原文
// 前再驗一次 URL scheme。暫停/未讀為本頁 UI 狀態;未讀水位(lastSeenTs)
// 經 `newswire:markSeen` 持久化(per-device)。
import * as api from '../apiManager.js';
import * as state from '../stateManager.js';

export const MAX_NEWSWIRE_ROWS = 300;
const MAX_ROWS = MAX_NEWSWIRE_ROWS;
const NEWSWIRE_COLLAPSED_KEY = 'newswireCollapsed';

let els = null;
let paused = false;
let pendingBatches = [];      // 暫停期間累積的事件批次(舊批次→新批次;每批內為新→舊)
let queuedLiveBatches = [];   // 同一 microtask 週期內合併的即時事件批次
let liveFlushScheduled = false;
let unreadCount = 0;
let latestTs = 0;             // 已呈現事件的最大 tsIngest,markSeen 水位
let enabledAny = false;
let collapsed = false;
let rowTemplate = null;
let rowPool = [];
let rowPoolDoc = null;
const rowsById = new Map();
const pendingReadIds = new Set();

// BASE-017:#newswire-list 有固定高度+內部捲動,「使用者看著最新訊息」
// 的判定改為列表自身的 scrollTop(≈0 即在頂部),取代原本的 IntersectionObserver
// sentinel(列表內部捲動後,列表外的 sentinel 恆在視野內,判定會失真)。
const AT_TOP_PX = 4;
const listAtTop = () => !!els?.list && els.list.scrollTop <= AT_TOP_PX;

const taipeiTimeFallback = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Taipei',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
});

// Asia/Taipei 自 1980 起恆為 UTC+8 無夏令時間:整數換算避免每列建立 Date 與跨 ICU 格式化開銷。
const TAIPEI_OFFSET_MS = 8 * 3600 * 1000;
const DAY_MS = 86_400_000;
const MIN_FAST_EPOCH_MS = 315_532_800_000; // 1980-01-01T00:00:00Z
const TWO_DIGIT = Array.from({ length: 60 }, (_, i) => (i < 10 ? `0${i}` : `${i}`));

function formatTaipeiTime(epochMs) {
    if (Number.isFinite(epochMs) && epochMs >= MIN_FAST_EPOCH_MS) {
        const secOfDay = Math.floor(((epochMs + TAIPEI_OFFSET_MS) % DAY_MS) / 1000);
        const h = (secOfDay / 3600) | 0;
        const rem = secOfDay - h * 3600;
        const m = (rem / 60) | 0;
        const s = rem - m * 60;
        return `${TWO_DIGIT[h]}:${TWO_DIGIT[m]}:${TWO_DIGIT[s]}`;
    }
    return taipeiTimeFallback.format(new Date(epochMs || Date.now()));
}

function escapeAttrSelector(value) {
    if (globalThis.CSS && typeof globalThis.CSS.escape === 'function') {
        return globalThis.CSS.escape(value);
    }
    return String(value).replace(/["\\]/g, '\\$&');
}

function getRowTemplate() {
    if (rowTemplate && rowTemplate.ownerDocument === document) {
        return rowTemplate;
    }
    const row = document.createElement('div');
    row.className = 'newswire-item';

    const time = document.createElement('span');
    time.className = 'newswire-item__time';

    const source = document.createElement('span');
    source.className = 'newswire-item__source';

    const title = document.createElement('span');
    title.className = 'newswire-item__title';

    row.append(time, source, title);
    rowTemplate = row;
    return rowTemplate;
}

function acquireRow() {
    if (rowPoolDoc !== document) {
        rowPool = [];
        rowPoolDoc = document;
    }
    const pooled = rowPool.pop();
    if (pooled) {
        return pooled;
    }
    const cloned = getRowTemplate().cloneNode(true);
    const timeEl = cloned.firstElementChild;
    const sourceEl = timeEl.nextElementSibling;
    const titleEl = sourceEl.nextElementSibling;
    cloned._timeEl = timeEl;
    cloned._sourceEl = sourceEl;
    cloned._titleEl = titleEl;
    return cloned;
}

function recycleRow(row) {
    if (!row) return;
    if (rowPoolDoc !== document) {
        rowPool = [];
        rowPoolDoc = document;
    }
    row.className = 'newswire-item';
    if (rowPool.length < MAX_ROWS) {
        rowPool.push(row);
    }
}

function clearListWithPooling(list) {
    let child = list.lastElementChild;
    while (child) {
        list.removeChild(child);
        if (child.classList && child.classList.contains('newswire-item')) {
            recycleRow(child);
        }
        child = list.lastElementChild;
    }
    rowsById.clear();
}

function renderRow(ev) {
    const row = acquireRow();
    const eventId = ev.id != null ? String(ev.id) : '';
    const titleText = ev.title || '';
    const sourceText = ev.source || '';
    const urlText = ev.url || '';
    const isRead = ev.read === true || (eventId !== '' && pendingReadIds.delete(eventId));

    row.classList.add('newswire-item');
    row.classList.remove('newswire-item--p0', 'newswire-item--p1', 'is-read', 'newswire-item--link', 'hidden');
    if (ev.importance === 0) row.classList.add('newswire-item--p0');
    else if (ev.importance === 1) row.classList.add('newswire-item--p1');
    if (isRead) row.classList.add('is-read'); // 已讀反灰(BASE-020,比照閱讀清單)
    if (urlText) row.classList.add('newswire-item--link');

    row.dataset.eventId = eventId;
    // 供 searchManager 過濾(BASE-017):快訊參與側欄搜尋。
    row.dataset.title = titleText;
    row.dataset.source = sourceText;
    // BASE-025: url 供搜尋的網域比對(已經 normalizer 的 new URL 驗證)。
    row.dataset.url = urlText;

    const timeEl = row._timeEl || row.firstElementChild;
    const sourceEl = row._sourceEl || timeEl.nextElementSibling;
    const titleEl = row._titleEl || sourceEl.nextElementSibling;

    if (titleEl.dataset.originalText !== undefined) {
        delete titleEl.dataset.originalText;
    }

    timeEl.textContent = formatTaipeiTime(ev.tsSource || ev.tsIngest || Date.now());
    sourceEl.textContent = sourceText;
    titleEl.textContent = titleText;
    titleEl.title = titleText;

    if (eventId) {
        rowsById.set(eventId, row);
    }

    return row;
}

function trimRows() {
    const list = els?.list;
    if (!list) return;
    while (list.childElementCount > MAX_ROWS) {
        const tail = list.lastElementChild;
        const tailId = tail.dataset?.eventId;
        tail.remove();
        if (tailId && rowsById.get(tailId) === tail) {
            rowsById.delete(tailId);
        }
        recycleRow(tail);
    }
}

/** 將累積的多批事件(舊批→新批,每批內新→舊)線性攤平為單一新→舊陣列。 */
function flattenBatchesNewestFirst(batches) {
    if (batches.length === 1) return batches[0];
    const merged = [];
    for (let b = batches.length - 1; b >= 0; b--) {
        const batch = batches[b];
        for (let i = 0; i < batch.length; i++) {
            merged.push(batch[i]);
        }
    }
    return merged;
}

/** 整批重繪(初始回填;events 已為新→舊)。 */
function renderAll(events) {
    if (!els?.list) return;
    clearListWithPooling(els.list);
    pendingReadIds.clear();
    const frag = document.createDocumentFragment();
    const renderCount = Math.min(events.length, MAX_ROWS);
    for (let i = 0; i < renderCount; i++) {
        frag.appendChild(renderRow(events[i]));
    }
    els.list.appendChild(frag);
    trimRows();
    for (let i = 0; i < events.length; i++) {
        const ts = events[i].tsIngest || 0;
        if (ts > latestTs) latestTs = ts;
    }
    // BASE-025: fresh rows must respect an active search query.
    document.dispatchEvent(new CustomEvent('sectionContentRerendered', { detail: { section: 'newswire' } }));
}

/**
 * 單次 DocumentFragment 批次插入即時事件於頂部(events 新→舊)。
 * 當使用者位於列表頂部(scrollTop === 0 / <= AT_TOP_PX)時跳過 scrollHeight 讀取,避免強制同步 reflow。
 */
function prependEvents(events) {
    if (!events.length || !els?.list) return;
    const list = els.list;
    const currentScrollTop = list.scrollTop;
    const keepPosition = currentScrollTop > 0 && currentScrollTop > AT_TOP_PX;
    const prevHeight = keepPosition ? list.scrollHeight : 0;

    const frag = document.createDocumentFragment();
    const renderCount = Math.min(events.length, MAX_ROWS);
    for (let i = 0; i < renderCount; i++) {
        frag.appendChild(renderRow(events[i]));
    }
    for (let i = 0; i < events.length; i++) {
        const ts = events[i].tsIngest || 0;
        if (ts > latestTs) latestTs = ts;
    }

    list.insertBefore(frag, list.firstChild);
    trimRows();

    if (keepPosition) {
        list.scrollTop = currentScrollTop + (list.scrollHeight - prevHeight);
    }
    // BASE-025: live-inserted rows must respect an active search query
    // (coalesced once per burst rather than once per item).
    document.dispatchEvent(new CustomEvent('sectionContentRerendered', { detail: { section: 'newswire' } }));
}

function refreshBadge() {
    if (!els?.badge) return;
    if (unreadCount > 0) {
        els.badge.textContent = unreadCount > 99 ? '99+' : String(unreadCount);
        els.badge.classList.remove('hidden');
    } else {
        els.badge.classList.add('hidden');
    }
}

function refreshControls() {
    if (!els?.list) return;
    // 有任一來源啟用才顯示操作鈕與內容;否則顯示空狀態+前往設定。
    const hasRows = els.list.childElementCount > 0;
    els.empty.classList.toggle('hidden', enabledAny || hasRows);
    els.pauseBtn.classList.toggle('hidden', !enabledAny);
    els.markReadBtn.classList.toggle('hidden', !enabledAny);
    // 清除鈕跟著「有沒有內容」走,不跟來源開關——來源全關後殘留的舊訊息
    // 也要能清(BASE-017)。
    els.clearBtn.classList.toggle('hidden', !hasRows);
}

/** SW 完成清除後的本地清空(所有開啟中的 sidepanel 各自收到廣播)。 */
function onCleared() {
    if (!els?.list) return;
    clearListWithPooling(els.list);
    pendingBatches = [];
    queuedLiveBatches = [];
    pendingReadIds.clear();
    unreadCount = 0;
    refreshBadge();
    refreshControls();
}

function markSeenNow() {
    if (!unreadCount && !latestTs) return;
    unreadCount = 0;
    refreshBadge();
    api.sendRuntimeMessage({ action: 'newswire:markSeen', ts: latestTs || Date.now() })
        .catch(() => { /* SW 剛好重啟:下次 getState 會重新對齊 */ });
}

function applyLiveBatch(events) {
    if (!events.length || !els?.list) return;
    prependEvents(events);
    if (listAtTop() && document.hasFocus()) {
        markSeenNow(); // 列表在頂部:即到即讀(FR-12)
    } else {
        unreadCount += events.length;
        refreshBadge();
    }
    refreshControls();
}

/** 立即沖刷目前排隊中的 microtask 快訊批次。 */
export function flushNewswireLiveQueue() {
    liveFlushScheduled = false;
    if (!queuedLiveBatches.length) return;
    if (paused) {
        for (let i = 0; i < queuedLiveBatches.length; i++) {
            pendingBatches.push(queuedLiveBatches[i]);
        }
        queuedLiveBatches = [];
        return;
    }
    const batches = queuedLiveBatches;
    queuedLiveBatches = [];
    applyLiveBatch(flattenBatchesNewestFirst(batches));
}

function onLiveEvents(events) {
    if (!Array.isArray(events) || !events.length) return;
    if (paused) {
        pendingBatches.push(events);
        return;
    }
    queuedLiveBatches.push(events);
    if (!liveFlushScheduled) {
        liveFlushScheduled = true;
        queueMicrotask(flushNewswireLiveQueue);
    }
}

function togglePause() {
    paused = !paused;
    if (paused && queuedLiveBatches.length) {
        for (let i = 0; i < queuedLiveBatches.length; i++) {
            pendingBatches.push(queuedLiveBatches[i]);
        }
        queuedLiveBatches = [];
    }
    const key = paused ? 'newswireResumeBtn' : 'newswirePauseBtn';
    const label = api.getMessage(key) || (paused ? 'Resume' : 'Pause');
    els.pauseBtn.textContent = label;
    els.pauseBtn.title = label;
    if (!paused && pendingBatches.length) {
        // 繼續:一次補齊暫停期間累積的事件(維持時間序,FR-13/AC-10)。
        const batches = pendingBatches;
        pendingBatches = [];
        applyLiveBatch(flattenBatchesNewestFirst(batches));
    }
}

function setCollapsed(next) {
    collapsed = next;
    els.toggle.setAttribute('aria-expanded', String(!next));
    els.list.classList.toggle('collapsed', next);
    els.empty.classList.toggle('force-hidden', next);
}

function applyVisibility(visible) {
    if (!els?.section) return;
    els.section.style.display = visible ? '' : 'none';
}

function handleVisibilityChanged(e) {
    applyVisibility(e.detail?.visible !== false);
}

function handleListClick(e) {
    if (!els?.list) return;
    const target = e.target instanceof Element ? e.target : null;
    const row = target ? target.closest('.newswire-item--link') : null;
    if (!row || !els.list.contains(row)) return;

    const rawUrl = row.dataset.url || '';
    if (rawUrl) {
        try {
            const u = new URL(rawUrl);
            if (u.protocol === 'http:' || u.protocol === 'https:') {
                api.createTab({ url: u.href });
            }
        } catch { /* 非法 URL:不動作 */ }
    }
    // 點擊即已讀:本地立即反灰,SW 落地 ring buffer 並廣播其他 sidepanel 同步。
    row.classList.add('is-read');
    api.sendRuntimeMessage({ action: 'newswire:markRead', id: row.dataset.eventId })
        .catch(() => { /* SW 重啟中:僅本地反灰,重開面板依 buffer 狀態 */ });
}

function handleRuntimeMessage(message) {
    if (!message || typeof message !== 'object' || !els?.list) return;
    if (message.type === 'newswire:events') {
        onLiveEvents(message.events || []);
    } else if (message.type === 'newswire:cleared') {
        onCleared();
    } else if (message.type === 'newswire:read') {
        // 其他 sidepanel 點擊的已讀:優先走 O(1) rowsById 索引;若同 tick 內早於 microtask flush,記進 pendingReadIds。
        const readId = message.id != null ? String(message.id) : '';
        if (!readId) return;
        const indexedRow = rowsById.get(readId);
        if (indexedRow && indexedRow.isConnected) {
            indexedRow.classList.add('is-read');
        } else if (queuedLiveBatches.length > 0 || pendingBatches.length > 0) {
            pendingReadIds.add(readId);
        } else {
            const fallbackRow = els.list.querySelector(`[data-event-id="${escapeAttrSelector(readId)}"]`);
            if (fallbackRow) fallbackRow.classList.add('is-read');
        }
    } else if (message.type === 'newswire:status') {
        enabledAny = Object.values(message.statuses || {}).some((s) => s !== 'disabled');
        refreshControls();
    }
    // 不回應、不 return true:留給其他 listener。
}

/** sidepanel 初始化進入點(不進首屏關鍵路徑,掛在 init 尾端)。 */
export async function initNewswireSection() {
    paused = false;
    pendingBatches = [];
    queuedLiveBatches = [];
    liveFlushScheduled = false;
    unreadCount = 0;
    latestTs = 0;
    enabledAny = false;
    collapsed = false;
    rowsById.clear();
    pendingReadIds.clear();

    els = {
        section: document.getElementById('newswire-section'),
        toggle: document.getElementById('newswire-toggle'),
        badge: document.getElementById('newswire-unread-badge'),
        pauseBtn: document.getElementById('newswire-pause-btn'),
        markReadBtn: document.getElementById('newswire-mark-read-btn'),
        clearBtn: document.getElementById('newswire-clear-btn'),
        list: document.getElementById('newswire-list'),
        empty: document.getElementById('newswire-empty'),
        emptyCta: document.getElementById('newswire-empty-cta'),
    };
    if (!els.section || !els.list) return;

    applyVisibility(state.isNewswireVisible());
    document.removeEventListener('newswireVisibilityChanged', handleVisibilityChanged);
    document.addEventListener('newswireVisibilityChanged', handleVisibilityChanged);

    const { [NEWSWIRE_COLLAPSED_KEY]: storedCollapsed } =
        await api.getStorage('local', { [NEWSWIRE_COLLAPSED_KEY]: false });
    setCollapsed(storedCollapsed === true);
    els.toggle.addEventListener('click', async () => {
        setCollapsed(!collapsed);
        await api.setStorage('local', { [NEWSWIRE_COLLAPSED_KEY]: collapsed });
    });

    els.badge.addEventListener('click', (e) => {
        e.stopPropagation(); // badge 在 toggle 按鈕內:點徽章=標記已讀,不觸發收合
        markSeenNow();
    });
    els.pauseBtn.addEventListener('click', togglePause);
    els.markReadBtn.addEventListener('click', markSeenNow);
    els.clearBtn.addEventListener('click', () => {
        // 一鍵清除:快訊為短暫流水非使用者資料,不做確認對話框(BASE-017);
        // SW 廣播 newswire:cleared 同步其他面板,發起端亦於收到 ok ack 時冪等套用
        // onCleared(),防止 SW 自 idle 喚醒瞬間廣播偶發丟失(同 BASE-018 診斷)。
        api.sendRuntimeMessage({ action: 'newswire:clear' })
            .then((res) => { if (res && res.ok) onCleared(); })
            .catch(() => { /* SW 重啟中忽略 */ });
    });
    els.emptyCta.addEventListener('click', () => api.openOptionsPage());

    // 委派點擊事件:避免高頻 burst 為每列建立獨立 click 閉包。
    els.list.addEventListener('click', handleListClick);

    // 捲回列表頂部 → 未讀歸零(FR-12 的捲動重置;BASE-017 改為內部捲動判定)。
    els.list.addEventListener('scroll', () => {
        if (listAtTop() && unreadCount > 0 && document.hasFocus()) markSeenNow();
    }, { passive: true });

    api.addRuntimeMessageListener(handleRuntimeMessage);

    try {
        const st = await api.sendRuntimeMessage({ action: 'newswire:getState' });
        if (st && !st.error) {
            enabledAny = st.enabledAny === true;
            renderAll(Array.isArray(st.events) ? st.events : []);
            const lastSeen = st.lastSeenTs || 0;
            unreadCount = (st.events || []).filter((e) => (e.tsIngest || 0) > lastSeen).length;
            refreshBadge();
        }
    } catch (err) {
        console.warn('[newswire] getState failed:', err?.message || err);
    }
    refreshControls();
}

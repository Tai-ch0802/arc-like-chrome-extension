/**
 * Hover Tooltip UI Component
 * Manages the floating tooltip DOM element for Hover Summarize.
 * Provides show/hide/update APIs with glassmorphism styling and
 * single read-then-write layout passes to avoid forced synchronous reflow.
 */

/** @type {HTMLElement|null} */
let tooltipEl = null;
/** @type {HTMLElement|null} */
let shimmerEl = null;
/** @type {HTMLElement|null} */
let contentEl = null;
/** @type {HTMLElement|null} */
let textEl = null;
/** @type {HTMLElement|null} */
let metaEl = null;
/** @type {HTMLElement|null} */
let domainEl = null;

/** @type {number|null} */
let hideTimerId = null;
/** @type {number|null} */
let pendingShowRafId = null;
/** @type {boolean} */
let isMouseInTooltip = false;
/** @type {boolean} */
let isStreamRevealed = false;
/** @type {number} */
let lastLeft = Number.NaN;
/** @type {number} */
let lastTop = Number.NaN;

function cancelPendingShowRaf() {
    if (pendingShowRafId !== null) {
        cancelAnimationFrame(pendingShowRafId);
        pendingShowRafId = null;
    }
}

/**
 * Lazily creates the tooltip DOM element with cached child references (zero innerHTML).
 * @returns {HTMLElement}
 */
function getOrCreateTooltip() {
    if (tooltipEl && tooltipEl.isConnected) return tooltipEl;

    const root = document.createElement('div');
    root.className = 'hover-tooltip';
    root.setAttribute('role', 'tooltip');

    const shimmer = document.createElement('div');
    shimmer.className = 'hover-tooltip__shimmer';

    const content = document.createElement('div');
    content.className = 'hover-tooltip__content hidden';

    const text = document.createElement('span');
    text.className = 'hover-tooltip__text';
    content.appendChild(text);

    const meta = document.createElement('div');
    meta.className = 'hover-tooltip__meta hidden';

    const domain = document.createElement('span');
    domain.className = 'hover-tooltip__domain';
    meta.appendChild(domain);

    root.append(shimmer, content, meta);

    // Keep tooltip visible when mouse enters it (FR-5.05)
    root.addEventListener('mouseenter', () => {
        isMouseInTooltip = true;
        if (hideTimerId !== null) {
            clearTimeout(hideTimerId);
            hideTimerId = null;
        }
    });

    root.addEventListener('mouseleave', () => {
        isMouseInTooltip = false;
        hide();
    });

    document.body.appendChild(root);

    tooltipEl = root;
    shimmerEl = shimmer;
    contentEl = content;
    textEl = text;
    metaEl = meta;
    domainEl = domain;
    isStreamRevealed = false;
    lastLeft = Number.NaN;
    lastTop = Number.NaN;
    return tooltipEl;
}

/**
 * Pure geometry read phase: measures anchor and viewport BEFORE any DOM writes.
 * @param {HTMLElement} anchorEl
 * @returns {{left: number, top: number}}
 */
function measureTooltipCoords(anchorEl) {
    const rect = anchorEl.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const ttWidth = 280; // max-width from CSS
    const margin = 8;

    // Try positioning to the right of the sidebar (which is typically the full width)
    let left = rect.right + margin;
    let top = rect.top;

    // If tooltip would overflow viewport width, position below
    if (left + ttWidth > vw) {
        left = rect.left;
        top = rect.bottom + margin;
    }

    // Ensure tooltip doesn't overflow viewport bottom
    if (top + 80 > vh) {
        top = Math.max(8, vh - 100);
    }

    return { left, top };
}

/**
 * Batched coordinate write + tracked rAF visibility reveal.
 * @param {HTMLElement} tt
 * @param {{left: number, top: number}} coords
 */
function commitTooltipPlacementAndReveal(tt, coords) {
    if (coords.left !== lastLeft) {
        tt.style.left = `${coords.left}px`;
        lastLeft = coords.left;
    }
    if (coords.top !== lastTop) {
        tt.style.top = `${coords.top}px`;
        lastTop = coords.top;
    }

    if (hideTimerId !== null) {
        clearTimeout(hideTimerId);
        hideTimerId = null;
    }

    cancelPendingShowRaf();
    pendingShowRafId = requestAnimationFrame(() => {
        pendingShowRafId = null;
        if (tooltipEl === tt) {
            tt.classList.add('visible');
        }
    });
}

/**
 * Shows the tooltip in loading (shimmer) state using a single read-then-write pass.
 * @param {HTMLElement} anchorEl
 */
export function showLoading(anchorEl) {
    // Phase 1: READ geometry before mutating DOM
    const coords = measureTooltipCoords(anchorEl);

    // Phase 2: WRITE all DOM mutations together
    const tt = getOrCreateTooltip();
    shimmerEl.classList.remove('hidden');
    contentEl.classList.add('hidden');
    metaEl.classList.add('hidden');
    // Clear previous text so append() starts fresh for new stream
    textEl.textContent = '';
    isStreamRevealed = false;

    commitTooltipPlacementAndReveal(tt, coords);
}

/**
 * Shows the tooltip with a completed summary using a single read-then-write pass.
 * @param {string} summary - The summary text (may include emoji prefix)
 * @param {string} domain - The page domain for the meta line
 * @param {HTMLElement} anchorEl
 */
export function showSummary(summary, domain, anchorEl) {
    // Phase 1: READ geometry before mutating DOM
    const coords = measureTooltipCoords(anchorEl);

    // Phase 2: WRITE all DOM mutations together
    const tt = getOrCreateTooltip();
    shimmerEl.classList.add('hidden');
    contentEl.classList.remove('hidden');
    textEl.textContent = summary;
    isStreamRevealed = true;

    if (domain) {
        metaEl.classList.remove('hidden');
        domainEl.textContent = domain;
    } else {
        metaEl.classList.add('hidden');
        domainEl.textContent = '';
    }

    commitTooltipPlacementAndReveal(tt, coords);
}

/**
 * Updates the tooltip text during streaming by appending a delta chunk.
 * Uses cached child refs and append() to avoid per-chunk querySelector & child rebuilds.
 * @param {string} chunk - A delta text chunk from the stream
 * @see https://developer.chrome.com/docs/ai/render-llm-responses
 */
export function updateStreamChunk(chunk) {
    if (!tooltipEl || !textEl) return;
    if (!isStreamRevealed) {
        shimmerEl.classList.add('hidden');
        contentEl.classList.remove('hidden');
        isStreamRevealed = true;
    }
    textEl.append(chunk);
}

/**
 * Returns true if the tooltip is currently visible or has a pending show/hide timer.
 * Used as an O(1) guard in passive scroll handlers.
 * @returns {boolean}
 */
export function isHoverTooltipActive() {
    return Boolean(
        pendingShowRafId !== null ||
        hideTimerId !== null ||
        (tooltipEl && tooltipEl.classList.contains('visible'))
    );
}

/**
 * Hides the tooltip with a 300ms delay.
 * If the mouse is inside the tooltip, it won't hide.
 */
export function hide() {
    if (isMouseInTooltip) return;

    cancelPendingShowRaf();

    if (hideTimerId !== null) {
        clearTimeout(hideTimerId);
    }

    hideTimerId = setTimeout(() => {
        if (tooltipEl && !isMouseInTooltip) {
            tooltipEl.classList.remove('visible');
        }
        hideTimerId = null;
    }, 300);
}

/**
 * Immediately hides the tooltip without delay and cancels any pending reveal frame.
 */
export function hideImmediately() {
    cancelPendingShowRaf();
    if (hideTimerId !== null) {
        clearTimeout(hideTimerId);
        hideTimerId = null;
    }
    if (tooltipEl) {
        tooltipEl.classList.remove('visible');
    }
    isMouseInTooltip = false;
}

// === Native title suppression ===
// The browser renders an element's `title` attribute as a built-in tooltip
// painted ABOVE all page content — higher than any z-index. A hovered tab
// carries title="<title>\n<url>", so that native tooltip pops up in the same
// spot as our summary tooltip: it overlaps it and, because it sits on top,
// hides every line of the summary but the first. While Hover Summarize owns a
// row we stash its title in a data attribute and drop the live attribute so
// only our tooltip shows, restoring it on hover-out.

/** @type {HTMLElement|null} The anchor whose native title is currently stashed. */
let suppressedTitleEl = null;

/**
 * Removes `el`'s native `title` (stashing it in `data-hover-native-title`) so
 * the browser tooltip can't cover our summary tooltip. Any previously
 * suppressed anchor is restored first. A no-op if `el` is already suppressed.
 * @param {HTMLElement} el
 */
export function suppressAnchorTitle(el) {
    if (!el || suppressedTitleEl === el) return;
    restoreAnchorTitle();
    if (el.hasAttribute('title')) {
        el.dataset.hoverNativeTitle = el.getAttribute('title');
        el.removeAttribute('title');
    }
    suppressedTitleEl = el;
}

/** Restores the native `title` stashed by {@link suppressAnchorTitle}. Idempotent. */
export function restoreAnchorTitle() {
    const el = suppressedTitleEl;
    suppressedTitleEl = null;
    if (el && el.dataset.hoverNativeTitle !== undefined) {
        el.setAttribute('title', el.dataset.hoverNativeTitle);
        delete el.dataset.hoverNativeTitle;
    }
}

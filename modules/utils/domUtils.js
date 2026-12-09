/**
 * Reconciles the children of a container to match a new list of elements.
 * Moves existing elements to the correct position, inserts new ones, and removes extra ones.
 * This minimizes DOM reflows compared to clearing and re-appending.
 *
 * @param {HTMLElement} container - The container element.
 * @param {HTMLElement[]} newChildren - The array of elements that should be in the container.
 * @example
 * // Initial render - uses DocumentFragment for batch insertion
 * const items = [createElement('a'), createElement('b'), createElement('c')];
 * reconcileDOM(container, items);
 *
 * // Update render - moves/inserts only changed elements
 * const updatedItems = [createElement('b'), createElement('a'), createElement('d')];
 * reconcileDOM(container, updatedItems); // 'b' moves to front, 'c' removed, 'd' added
 */
export function reconcileDOM(container, newChildren) {
    // Optimization: If container is empty, use DocumentFragment for batch insertion
    // This significantly improves performance for initial renders
    if (container.children.length === 0 && newChildren.length > 0) {
        const fragment = document.createDocumentFragment();
        for (const child of newChildren) {
            fragment.appendChild(child);
        }
        container.appendChild(fragment);
        return;
    }

    // Iterate through the desired children
    for (let i = 0; i < newChildren.length; i++) {
        const newChild = newChildren[i];
        const currentChild = container.children[i];

        if (currentChild !== newChild) {
            // Mismatch detected.
            // Insert newChild at this position.
            // If newChild is already in the DOM (at a later index), insertBefore moves it.
            // If newChild is not in DOM, it inserts it.
            // We use insertBefore. If currentChild is undefined (end of list), it appends.
            container.insertBefore(newChild, currentChild || null);
        }
    }

    // Remove any remaining children in the container that are not in the new list
    while (container.children.length > newChildren.length) {
        container.removeChild(container.lastChild);
    }
}

let reconcileGen = 0;

/**
 * Zero-allocation, two-ended in-place DOM child reconciler.
 *
 * Avoids `container.children[i]` live HTMLCollection index lookups (which are
 * O(N^2) in jsdom and cross the DOM bridge on every step), removes stale
 * children first, aligns unchanged head/tail prefixes and suffixes without
 * touching the DOM, and batches contiguous insertions via `DocumentFragment`
 * so surviving rows are never detached/re-inserted (preserving keyboard focus
 * and CSS `:hover` states).
 *
 * @param {HTMLElement} container
 * @param {HTMLElement[]} desiredNodes
 */
export function reconcileChildrenFast(container, desiredNodes) {
    const len = desiredNodes.length;

    if (len === 0) {
        if (container.firstChild !== null) {
            container.replaceChildren();
        }
        return;
    }

    if (container.firstElementChild === null) {
        if (container.firstChild !== null) {
            container.replaceChildren();
        }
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

    const gen = ++reconcileGen;
    for (let i = 0; i < len; i++) {
        desiredNodes[i]._rkGen = gen;
    }

    let headIdx = 0;
    let tailIdx = len - 1;
    let headCursor = container.firstElementChild;
    let tailCursor = container.lastElementChild;

    while (headIdx <= tailIdx && headCursor !== null && tailCursor !== null) {
        if (headCursor._rkGen !== gen) {
            const dead = headCursor;
            if (headCursor === tailCursor) {
                headCursor = null;
                tailCursor = null;
            } else {
                headCursor = headCursor.nextElementSibling;
            }
            container.removeChild(dead);
            continue;
        }

        if (tailCursor._rkGen !== gen) {
            const dead = tailCursor;
            tailCursor = tailCursor.previousElementSibling;
            container.removeChild(dead);
            continue;
        }

        const desiredHead = desiredNodes[headIdx];
        if (headCursor === desiredHead) {
            if (headCursor === tailCursor) {
                headCursor = null;
                tailCursor = null;
            } else {
                headCursor = headCursor.nextElementSibling;
            }
            headIdx++;
            continue;
        }

        const desiredTail = desiredNodes[tailIdx];
        if (tailCursor === desiredTail) {
            if (headCursor === tailCursor) {
                headCursor = null;
                tailCursor = null;
            } else {
                tailCursor = tailCursor.previousElementSibling;
            }
            tailIdx--;
            continue;
        }

        if (headCursor === desiredTail) {
            const nodeToMove = headCursor;
            headCursor = headCursor.nextElementSibling;
            const afterTail = tailIdx + 1 < len ? desiredNodes[tailIdx + 1] : null;
            container.insertBefore(nodeToMove, afterTail);
            tailIdx--;
            continue;
        }

        if (tailCursor === desiredHead) {
            const nodeToMove = tailCursor;
            tailCursor = tailCursor.previousElementSibling;
            container.insertBefore(nodeToMove, headCursor);
            headIdx++;
            continue;
        }

        container.insertBefore(desiredHead, headCursor);
        headIdx++;
    }

    const afterTail = tailIdx + 1 < len ? desiredNodes[tailIdx + 1] : null;

    if (headIdx <= tailIdx) {
        const remaining = tailIdx - headIdx + 1;
        if (remaining > 3) {
            const fragment = document.createDocumentFragment();
            for (let i = headIdx; i <= tailIdx; i++) {
                fragment.appendChild(desiredNodes[i]);
            }
            container.insertBefore(fragment, afterTail);
        } else {
            for (let i = headIdx; i <= tailIdx; i++) {
                container.insertBefore(desiredNodes[i], afterTail);
            }
        }
    } else if (headCursor !== null) {
        let cur = headCursor;
        while (cur !== null && cur !== afterTail) {
            const next = cur.nextElementSibling;
            if (cur._rkGen !== gen) {
                container.removeChild(cur);
            }
            cur = next;
        }
    }
}

function setTextNodeFast(textNode, val) {
    if (textNode._val !== val) {
        textNode.nodeValue = val;
        textNode._val = val;
    }
}

/**
 * Creates a reusable pool of `Text` and `<mark>` DOM nodes for zero-`innerHTML`
 * search highlight rendering.
 *
 * @returns {{marks: HTMLElement[], texts: Text[], mountedCount: number, hasOrigAttr: boolean}}
 */
export function createHighlightPool() {
    return { marks: [], texts: [], mountedCount: 0, hasOrigAttr: false };
}

/**
 * Renders ALL `[start, end)` highlight intervals into `containerEl` using reusable
 * `Text` and `<mark>` DOM nodes stored on `pool`, updating `.nodeValue` in place
 * with incremental tail grow/shrink (100% structurally XSS-safe, zero `innerHTML`,
 * no artificial cap on match count).
 *
 * @param {HTMLElement} containerEl
 * @param {string} text
 * @param {Array<{start: number, end: number}>} intervals
 * @param {{marks: HTMLElement[], texts: Text[], mountedCount: number}} pool
 * @param {string} [markClass='']
 * @param {string} [trailingSuffix='']
 */
export function renderPooledHighlight(containerEl, text, intervals, pool, markClass = '', trailingSuffix = '') {
    const rawText = typeof text === 'string' ? text : '';
    const m = Array.isArray(intervals) ? intervals.length : 0;
    if (m === 0) {
        containerEl.textContent = trailingSuffix ? (rawText + trailingSuffix) : rawText;
        if (pool) pool.mountedCount = 0;
        return;
    }

    while (pool.marks.length < m) {
        const markEl = document.createElement('mark');
        if (markClass) markEl.className = markClass;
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
        const markEl = pool.marks[i];
        if (markEl.className !== markClass) {
            markEl.className = markClass;
        }
        setTextNodeFast(markEl._text, rawText.slice(seg.start, seg.end));
        const nextStart = (i + 1 < m) ? intervals[i + 1].start : rawText.length;
        const tailSlice = rawText.slice(seg.end, nextStart);
        setTextNodeFast(
            pool.texts[i + 1],
            (i + 1 === m && trailingSuffix) ? (tailSlice + trailingSuffix) : tailSlice
        );
    }

    const prevM = pool.mountedCount;
    if (
        !(
            prevM > 0
            && containerEl.firstChild === pool.texts[0]
            && containerEl.childNodes.length === prevM * 2 + 1
        )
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

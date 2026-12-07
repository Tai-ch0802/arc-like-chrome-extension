/**
 * Zero-allocation, two-ended in-place DOM child reconciliation.
 *
 * Avoids `container.children[i]` live HTMLCollection index lookups (which are
 * O(N^2) in jsdom and cross the DOM bridge on every step) and removes stale
 * children before shifting surviving siblings so unchanged rows are never
 * detached/re-inserted (preserving keyboard focus and CSS :hover states).
 */

let reconcileGen = 0;

/**
 * Reconciles `container`'s child elements to match `newChildren` with minimal
 * DOM mutations.
 *
 * @param {HTMLElement} container
 * @param {HTMLElement[]} newChildren
 */
export function reconcileChildrenFast(container, newChildren) {
    const len = newChildren.length;

    if (len === 0) {
        if (container.firstElementChild !== null) {
            container.textContent = '';
        }
        return;
    }

    if (container.firstElementChild === null) {
        if (len === 1) {
            container.appendChild(newChildren[0]);
            return;
        }
        const fragment = document.createDocumentFragment();
        for (let i = 0; i < len; i++) {
            fragment.appendChild(newChildren[i]);
        }
        container.appendChild(fragment);
        return;
    }

    const gen = ++reconcileGen;
    for (let i = 0; i < len; i++) {
        newChildren[i]._rkGen = gen;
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

        const desiredHead = newChildren[headIdx];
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

        const desiredTail = newChildren[tailIdx];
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
            const afterTail = tailIdx + 1 < len ? newChildren[tailIdx + 1] : null;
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

    const afterTail = tailIdx + 1 < len ? newChildren[tailIdx + 1] : null;

    if (headIdx <= tailIdx) {
        const remaining = tailIdx - headIdx + 1;
        if (remaining > 3) {
            const fragment = document.createDocumentFragment();
            for (let i = headIdx; i <= tailIdx; i++) {
                fragment.appendChild(newChildren[i]);
            }
            container.insertBefore(fragment, afterTail);
        } else {
            for (let i = headIdx; i <= tailIdx; i++) {
                container.insertBefore(newChildren[i], afterTail);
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

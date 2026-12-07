/**
 * Coalescing scheduler for `updateTabList` (and general async UI refresh tasks).
 *
 * Deduplicates rapid tab/group/window event bursts within the same animation frame
 * (or while an earlier IPC batch is in-flight) into a single trailing execution,
 * while escalating `includeOtherWindows` monotonically (`false | true -> true`)
 * so cross-window refreshes are never lost when merged with current-window ticks.
 *
 * Uses `requestAnimationFrame` + a 24ms safety fallback timer when visible, and
 * falls back immediately to `setTimeout(0)` when `document.hidden` or in non-RAF
 * environments (Node/jsdom, backgrounded Puppeteer tabs where Chromium freezes RAF).
 */

/**
 * Normalizes caller arguments passed to `updateTabList(arg)`.
 * Safe when invoked directly as a Chrome event listener (`tabId`, `Tab`, `Window`, `Event`, `null`).
 *
 * @param {any} rawOptions
 * @returns {{ includeOtherWindows: boolean, immediate: boolean }}
 */
export function normalizeTabUpdateOptions(rawOptions) {
    if (rawOptions && typeof rawOptions === 'object') {
        const includeOtherWindows = typeof rawOptions.includeOtherWindows === 'boolean'
            ? rawOptions.includeOtherWindows
            : true;
        const immediate = rawOptions.immediate === true;
        return { includeOtherWindows, immediate };
    }
    return { includeOtherWindows: true, immediate: false };
}

/**
 * @param {(opts: { includeOtherWindows: boolean }) => Promise<void>} execute
 * @param {{
 *   requestAnimationFrame?: ((cb: FrameRequestCallback) => number) | null,
 *   cancelAnimationFrame?: ((id: number) => void) | null,
 *   setTimeout?: typeof globalThis.setTimeout,
 *   clearTimeout?: typeof globalThis.clearTimeout,
 *   isHidden?: () => boolean,
 * }} [env]
 */
export function createTabUpdateScheduler(execute, env = {}) {
    const raf = env.requestAnimationFrame !== undefined
        ? env.requestAnimationFrame
        : (typeof globalThis.requestAnimationFrame === 'function'
            ? globalThis.requestAnimationFrame.bind(globalThis)
            : null);
    const caf = env.cancelAnimationFrame !== undefined
        ? env.cancelAnimationFrame
        : (typeof globalThis.cancelAnimationFrame === 'function'
            ? globalThis.cancelAnimationFrame.bind(globalThis)
            : null);
    const setTimer = env.setTimeout || globalThis.setTimeout.bind(globalThis);
    const clearTimer = env.clearTimeout || globalThis.clearTimeout.bind(globalThis);
    const isHidden = env.isHidden || (() => (
        typeof document !== 'undefined' && document.hidden === true
    ));

    /** @type {{
     *   includeOtherWindows: boolean,
     *   immediateRequested: boolean,
     *   promise: Promise<void>,
     *   resolve: () => void,
     *   reject: (err: unknown) => void,
     *   rafId: number | null,
     *   timerId: any,
     *   armed: boolean,
     * } | null} */
    let scheduledBatch = null;
    /** @type {Promise<void> | null} */
    let inFlightPromise = null;

    function cancelBatchTimers(batch) {
        if (batch.rafId !== null && caf) {
            caf(batch.rafId);
            batch.rafId = null;
        }
        if (batch.timerId !== null) {
            clearTimer(batch.timerId);
            batch.timerId = null;
        }
        batch.armed = false;
    }

    function armBatch(batch) {
        if (batch.armed) return;
        batch.armed = true;

        const onTick = () => {
            if (scheduledBatch !== batch) return;
            cancelBatchTimers(batch);
            if (!inFlightPromise) {
                startBatch(batch);
            }
        };

        if (raf && !isHidden()) {
            batch.rafId = raf(onTick);
            // Safety fallback if the page becomes backgrounded mid-frame (RAF freeze guard)
            batch.timerId = setTimer(onTick, 24);
        } else {
            batch.timerId = setTimer(onTick, 0);
        }
    }

    function startBatch(batch) {
        if (scheduledBatch === batch) {
            scheduledBatch = null;
        }
        cancelBatchTimers(batch);

        const scope = { includeOtherWindows: batch.includeOtherWindows };
        const runPromise = Promise.resolve()
            .then(() => execute(scope))
            .then(
                () => { batch.resolve(); },
                (err) => { batch.reject(err); }
            )
            .finally(() => {
                inFlightPromise = null;
                if (scheduledBatch) {
                    const next = scheduledBatch;
                    if (next.immediateRequested || !next.armed) {
                        // Coalesce any synchronous/microtask followers right as inFlight settles
                        queueMicrotask(() => {
                            if (scheduledBatch === next && !inFlightPromise) {
                                cancelBatchTimers(next);
                                startBatch(next);
                            }
                        });
                    }
                }
            });

        inFlightPromise = runPromise;
    }

    function schedule(rawOptions) {
        const { includeOtherWindows, immediate } = normalizeTabUpdateOptions(rawOptions);

        if (scheduledBatch) {
            if (includeOtherWindows) {
                scheduledBatch.includeOtherWindows = true;
            }
            if (immediate) {
                scheduledBatch.immediateRequested = true;
                if (!inFlightPromise) {
                    const batch = scheduledBatch;
                    startBatch(batch);
                    return batch.promise;
                }
            }
            return scheduledBatch.promise;
        }

        let resolveFn;
        let rejectFn;
        const promise = new Promise((res, rej) => {
            resolveFn = res;
            rejectFn = rej;
        });

        const batch = {
            includeOtherWindows,
            immediateRequested: immediate,
            promise,
            resolve: resolveFn,
            reject: rejectFn,
            rafId: null,
            timerId: null,
            armed: false,
        };
        scheduledBatch = batch;

        if (!inFlightPromise) {
            if (immediate) {
                startBatch(batch);
            } else {
                armBatch(batch);
            }
        }

        return batch.promise;
    }

    function cancelPending() {
        if (scheduledBatch) {
            cancelBatchTimers(scheduledBatch);
            scheduledBatch = null;
        }
    }

    return {
        schedule,
        cancelPending,
        isPending: () => Boolean(scheduledBatch || inFlightPromise),
    };
}

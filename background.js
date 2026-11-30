// background.js

import {
    handleAlarm as handleRssAlarm,
    exportLocalRssState,
    importMergedRssState,
} from './modules/rssManager.js';
import { mergeRssState, rssStateEqual } from './modules/rss/rssSyncLogic.js';
import { generateGroupName } from './modules/aiManager.js';
import {
    getStorage,
    setStorage,
    groupTabs,
    isSidePanelUnavailable,
    markSidePanelUnavailable,
    resetCapabilityFlagsIfBrowserChanged,
} from './modules/apiManager.js';
import { getBrowserInfo } from './modules/utils/browserCapabilities.js';
import { getPrefs, exportPrefsState, importMergedPrefs, isPrefStorageKey } from './modules/prefs/prefsStore.js';
import { runPrefsSync, PREFS_SYNC_FILE } from './modules/prefs/prefsSync.js';
import { createReadingListSyncStore, RL_META_KEY, RL_TOMBSTONES_KEY } from './modules/readingList/readingListSyncStore.js';
import { runReadingListSync, READING_LIST_SYNC_FILE } from './modules/readingList/readingListSync.js';
import { createSidePanelEntry } from './modules/sidePanelEntry.js';
import * as workspaceManager from './modules/workspace/workspaceManager.js';
import { initWorkspaceLifecycle } from './modules/workspace/workspaceLifecycle.js';
import { initRoutingEngine } from './modules/routing/routingEngine.js';
import {
  initLifecycleEngine,
  handleLifecycleAlarm,
  handleSnoozeNotificationClick,
  HEARTBEAT_ALARM as ALARM_LIFECYCLE_HEARTBEAT,
  WAKE_ALARM_PREFIX as LIFECYCLE_WAKE_PREFIX,
} from './modules/lifecycle/lifecycleEngine.js';
import { createSyncEngine } from './modules/sync/syncEngine.js';
import { createGoogleDriveProvider } from './modules/sync/googleDriveProvider.js';
import * as driveAuth from './modules/sync/driveAuth.js';
import {
  initNewswire,
  handleNewswireWatchdog,
  handleNewswireMessage,
  handleNewswireConfigChange,
  handleNewswireNotificationClick,
  handleTgOffscreenMessage,
  exportLocalNewswireState,
  importMergedNewswireState,
  ALARM_NEWSWIRE_WATCHDOG,
  NEWSWIRE_CONFIG_KEY,
  NEWSWIRE_KEYS_KEY,
} from './modules/newswire/feedManager.js';
import { mergeNewswireState, buildNewswirePayload, canonicalizeNewswire } from './modules/newswire/newswireSyncLogic.js';
import { exportRoutingState, importMergedRoutingState, ROUTING_RULES_KEY } from './modules/routing/rulesStore.js';
import {
  mergeRoutingRules,
  buildRoutingRulesPayload,
  routingStatesEqual,
  isRoutingSchemaTooNew,
} from './modules/routing/routingRulesSyncLogic.js';
import { handlePinnedWindowMessage } from './modules/window/pinnedWindowService.js';

const AI_AUTO_NAMING_KEY = 'aiAutoNamingEnabled';

// Workspace lifecycle: live snapshots of bound windows, binding cleanup on
// window close, and post-restart window↔workspace re-binding. Listener
// registration must happen synchronously at SW top level (MV3).
initWorkspaceLifecycle();

// Tab routing rules (BASE-022): first-navigation routing + claim exemptions.
initRoutingEngine();

// Reading-list sync store (ISSUE-257 WP4): listeners registered synchronously at
// SW top level so entries added/removed from the side panel (or by native
// Chrome sync) wake the SW and get a Lamport stamp / tombstone.
const readingListSyncStore = createReadingListSyncStore({
    readingList: (typeof chrome !== 'undefined' && chrome.readingList) || null,
    storage: {
        get: (k) => getStorage('local', [k]).then((r) => r[k]),
        set: (k, v) => setStorage('local', { [k]: v }),
    },
});
readingListSyncStore.attach();

// Tab lifecycle (BASE-024): auto-archive scan heartbeat + snooze wake/sweep.
initLifecycleEngine();

// ---------------------------------------------------------------------------
// Drive sync wiring (E3b)
// ---------------------------------------------------------------------------
//
// This block wires the (already-built, tested) sync engine into the service
// worker with REAL deps: GoogleDriveProvider for I/O, workspaceManager for
// local state, and chrome.storage.local for the engine's queue / baseRev /
// restorable / status surfaces.
//
// Inert-when-not-connected: GoogleDriveProvider.isConnected() delegates to
// driveAuth.isConnected(), which returns false whenever no OAuth token can be
// obtained non-interactively (the default while manifest.json carries the
// placeholder client_id). Every engine entry point guards on isConnected()
// first, so with no token the engine returns early and nothing throws.

// Storage keys owned by the sync layer (all chrome.storage.local).
const DRIVE_DEVICE_ID_KEY = 'driveDeviceId';
const DRIVE_BASE_REV_KEY = 'driveBaseRev';       // { [workspaceId]: rev }
const DRIVE_SYNC_QUEUE_KEY = 'driveSyncQueue';   // Array<{type, workspaceId}>
const DRIVE_RESTORABLE_KEY = 'driveRestorable';  // Array<{id, rev, metadata}>
const DRIVE_SYNC_STATUS_KEY = 'driveSyncStatus'; // SyncStatus

// Workspace storage key prefixes (mirrors workspaceManager schema v2) — used
// to identify per-workspace onChanged events. The changed id is the suffix.
const WS_META_PREFIX = 'wsMeta_';   // chrome.storage.sync (identity)
const WS_SNAP_PREFIX = 'wsSnap_';   // chrome.storage.local ({tabs, rev, updatedAt})

// Alarm names.
const ALARM_PULL = 'driveSyncPull';     // periodic full runOnce
const ALARM_FLUSH = 'driveSyncFlush';   // one-shot debounced push flush
const ALARM_RSS_FLUSH = 'rssSyncFlush'; // one-shot debounced RSS Drive sync
const ALARM_NEWSWIRE_FLUSH = 'newswireSyncFlush'; // one-shot debounced newswire Drive sync
const PULL_PERIOD_MIN = 10;             // ~10 min periodic pull
const FLUSH_DEBOUNCE_MIN = 0.14;        // ~8.4s one-shot debounce (chrome.alarms min granularity)

// RSS Drive-sync surfaces. RSS subscriptions + dedup hashes + tombstones live in
// ONE Drive appdata file, merged atomically (see rssSyncLogic.js). These local
// keys mirror rssManager's schema and are watched to trigger a debounced sync.
const RSS_SYNC_FILE = 'rss-sync.json';
const NEWSWIRE_SYNC_FILE = 'newswire-sync.json';
const ROUTING_SYNC_FILE = 'routing-rules-sync.json';
const ALARM_ROUTING_FLUSH = 'routingSyncFlush'; // one-shot debounced routing-rules Drive sync
// ISSUE-257 WP3: preferences (former storage.sync flat keys) now live in
// storage.local as pref_<name> records and sync through ONE Drive file
// (PREFS_SYNC_FILE from modules/prefs/prefsSync.js).
const ALARM_PREFS_FLUSH = 'prefsSyncFlush';
// ISSUE-257 WP4: chrome.readingList stays the local store on every device; the
// SW keeps an app-controlled Lamport sidecar + tombstones and mirrors the list
// to ONE Drive file (READING_LIST_SYNC_FILE from modules/readingList/readingListSync.js).
const ALARM_RL_FLUSH = 'readingListSyncFlush';
const RSS_SUBSCRIPTIONS_KEY = 'rssSubscriptions';
const RSS_FETCHED_HASHES_KEY = 'rssFetchedHashes';
const RSS_TOMBSTONES_KEY = 'rssTombstones';

/**
 * Loop-suppression echo map. When an ENGINE-INITIATED write touches local
 * workspace state (applyRemoteSnapshot / removeLocalWorkspace), it fires
 * chrome.storage.onChanged like any other write. Without a guard the onChanged
 * handler below would re-enqueue a push for the very workspace we just pulled,
 * causing a pull→push→pull loop.
 *
 * A module boolean cleared in finally() is racy: chrome.storage.onChanged for
 * the engine's write is typically delivered in a LATER task — after the flag is
 * already cleared — so the handler never sees the suppression. Instead we record
 * exactly what the engine wrote ({rev, updatedAt}, or the string 'deleted' for
 * removals) keyed by workspace id. The onChanged handler consumes the entry by
 * comparing it against the workspace's NEW rev AND updatedAt: a full match
 * means engine-initiated → skip + delete the entry; a mismatch (or no entry)
 * means a genuine user edit → enqueue.
 *
 * Why BOTH fields (ISSUE-162 F4): rev alone can collide — a concurrent local
 * snapshot whose mirror predates the engine apply can mint the same rev for
 * different content, and a rev-only echo would swallow that genuine local edit
 * forever (local and Drive silently diverge at the same rev). updatedAt makes
 * the echo effectively a write-nonce.
 *
 * We own the suppression HERE (not in workspaceManager) so the manager stays
 * storage-agnostic. The map self-bounds: per-id set overwrites, and entries are
 * deleted on consumption. A lingering entry only occurs if onChanged never
 * arrives for a write (rare); it self-heals on the next engine write to that id.
 */
const engineWriteEcho = new Map(); // workspaceId -> {rev, updatedAt} the engine just wrote (or the string 'deleted')

/** In-memory device-id cache (avoids a storage read per buildPushPayload). */
let cachedDeviceId = null;

/** Has workspaceManager been initialized in this SW lifetime? */
let workspaceInitDone = false;

/** Ensure workspaceManager's in-memory mirror is populated in the SW context. */
async function ensureWorkspacesInit() {
    if (workspaceInitDone) return;
    await workspaceManager.initWorkspaces();
    workspaceInitDone = true;
}

/** Stable per-install device id. Generated + persisted on first use, then cached. */
async function getDeviceId() {
    if (cachedDeviceId) return cachedDeviceId;
    const res = await getStorage('local', [DRIVE_DEVICE_ID_KEY]);
    let id = res[DRIVE_DEVICE_ID_KEY];
    if (!id) {
        id = crypto.randomUUID();
        await setStorage('local', { [DRIVE_DEVICE_ID_KEY]: id });
    }
    cachedDeviceId = id;
    return id;
}

const syncProvider = createGoogleDriveProvider();

const syncEngine = createSyncEngine({
    provider: syncProvider,

    // getDeviceId is called synchronously inside buildPushPayload, so it must
    // return a string. We prime cachedDeviceId via ensureDeviceId() before any
    // runOnce/flush so the synchronous read always hits the cache.
    getDeviceId: () => cachedDeviceId || '',

    now: () => Date.now(),

    /**
     * ALL syncEnabled local workspaces, mapped to the engine's shape. The engine
     * filters to syncEnabled itself, but we pre-filter here too (cheaper, and
     * the contract only asks for synced ones to participate).
     */
    async listLocalWorkspaces() {
        await ensureWorkspacesInit();
        return workspaceManager.getAllWorkspaces()
            .filter((w) => w.syncEnabled)
            .map((w) => ({
                id: w.id,
                rev: w.rev,
                syncEnabled: w.syncEnabled,
                metadata: {
                    name: w.name,
                    color: w.color,
                    icon: w.icon,
                    bookmarkFolderId: w.bookmarkFolderId,
                    syncEnabled: w.syncEnabled,
                },
                tabSnapshot: w.tabSnapshot,
            }));
    },

    async getBaseRev(id) {
        const res = await getStorage('local', [DRIVE_BASE_REV_KEY]);
        const map = res[DRIVE_BASE_REV_KEY] || {};
        return map[id] || 0;
    },

    async setBaseRev(id, rev) {
        const res = await getStorage('local', [DRIVE_BASE_REV_KEY]);
        const map = res[DRIVE_BASE_REV_KEY] || {};
        map[id] = rev;
        await setStorage('local', { [DRIVE_BASE_REV_KEY]: map });
    },

    /**
     * Write a pulled file json into local state WITHOUT opening tabs. We record
     * the rev being written into engineWriteEcho BEFORE the persist so the
     * (later-delivered) onChanged for this engine-initiated write is recognized
     * by the handler and does not bounce back as a push. applyRemoteWorkspace
     * sets the workspace's rev to fileJson.rev, so the handler's new-rev compare
     * will match this echo entry exactly.
     */
    async applyRemoteSnapshot(id, fileJson) {
        // Full re-init (not ensure-once): the live-bound check below reads
        // windowWorkspaceMap, which another context may have changed since
        // this SW's mirror was last refreshed.
        await workspaceManager.initWorkspaces();
        workspaceInitDone = true;
        // F3 (ISSUE-162): a live-bound workspace's tabSnapshot is owned by the
        // live window on THIS device. Applying the remote copy would be
        // overwritten by the next auto-snapshot and would ping-pong revs
        // across devices forever. Keep local tabs; adopt remote rev/updatedAt
        // (ordering authority) so the next genuine local change bumps PAST the
        // remote rev and pushes legitimately.
        const keepLocalSnapshot = workspaceManager.isWorkspaceBound(id);
        // Resolve updatedAt EXACTLY like applyRemoteWorkspace will, so the
        // echo below always matches the persisted record (F4 nonce semantics).
        const effUpdatedAt = typeof fileJson.updatedAt === 'number'
            ? fileJson.updatedAt
            : (fileJson.metadata && typeof fileJson.metadata.updatedAt === 'number'
                ? fileJson.metadata.updatedAt
                : Date.now());
        engineWriteEcho.set(id, { rev: fileJson.rev, updatedAt: effUpdatedAt });
        await workspaceManager.applyRemoteWorkspace(id, {
            metadata: fileJson.metadata,
            tabSnapshot: fileJson.tabSnapshot,
            rev: fileJson.rev,
            updatedAt: effUpdatedAt,
            keepLocalSnapshot,
        });
    },

    async removeLocalWorkspace(id) {
        await ensureWorkspacesInit();
        engineWriteEcho.set(id, 'deleted');
        await workspaceManager.deleteWorkspace(id);
    },

    async isWorkspaceLiveBound(id) {
        await ensureWorkspacesInit();
        return workspaceManager.isWorkspaceBound(id);
    },

    async readQueue() {
        const res = await getStorage('local', [DRIVE_SYNC_QUEUE_KEY]);
        return res[DRIVE_SYNC_QUEUE_KEY] || [];
    },

    async writeQueue(ops) {
        await setStorage('local', { [DRIVE_SYNC_QUEUE_KEY]: ops });
    },

    async setRestorable(list) {
        await setStorage('local', { [DRIVE_RESTORABLE_KEY]: list });
    },

    async setStatus(status) {
        await setStorage('local', { [DRIVE_SYNC_STATUS_KEY]: status });
    },
});

/**
 * Prime the cached device id (so getDeviceId() returns synchronously inside the
 * engine) and then run a full sync cycle.
 *
 * Offline vs needs-auth (E3a Minor): a NETWORK failure should surface as
 * 'offline', not 'needs-auth'. We can't cleanly distinguish those inside the
 * pure engine, so we short-circuit here: if the device is offline, set the
 * offline status and skip the cycle entirely. When online, the engine's own
 * guards set 'needs-auth' iff there's genuinely no token.
 */
async function runSyncOnce() {
    try {
        // Inert-when-never-connected (I2): if no OAuth token can be obtained
        // (the default while manifest.json carries the placeholder client_id),
        // skip the WHOLE cycle WITHOUT writing any status. runOnce() would
        // otherwise write 'syncing' then 'needs-auth', causing storage churn and
        // a "Syncing…" badge flicker on every alarm for an install that has
        // never connected Drive. We early-return here BEFORE any status write.
        if (!(await syncProvider.isConnected())) return;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            await setStorage('local', { [DRIVE_SYNC_STATUS_KEY]: { state: 'offline' } });
            return;
        }
        await getDeviceId(); // prime cache for synchronous getDeviceId() in engine
        await ensureWorkspacesInit();
        await syncEngine.runOnce();
    } catch (err) {
        // The engine sets its own terminal status on provider errors; this catch
        // is a last-resort guard so an unexpected throw never crashes the SW.
        console.warn('[sync] runOnce failed:', err && err.message ? err.message : err);
    }
    // RSS Drive sync piggybacks on the same pull cadence. Kept OUTSIDE the
    // workspace try so an RSS failure can't mask a workspace error and vice
    // versa; rssSyncOnce swallows its own errors internally.
    await rssSyncOnce();
    // newswire settings sync (BASE-016 N3): same cadence, same single-flight
    // pattern; swallows its own errors internally.
    await newswireSyncOnce();
    // routing rules sync (BASE-022 P4): same cadence and pattern.
    await routingSyncOnce();
    // preferences sync (ISSUE-257 WP3): same cadence and pattern.
    await prefsSyncOnce();
    // reading list sync (ISSUE-257 WP4): same cadence and pattern.
    await readingListSyncOnce();
}

/**
 * Single-flight RSS Drive sync: read rss-sync.json, merge with the local working
 * copy, and write back BOTH sides only where they actually differ (the no-op
 * write guard). Serialised via rssSyncChain so the periodic-pull call and a
 * debounced-flush call can never interleave a read-modify-write on the same
 * Drive file (which would lose an update). Convergence: because mergeRssState is
 * commutative + idempotent, a real change settles in <=2 cycles (the write-back
 * fires onChanged → one more sync that finds nothing to write → stop).
 */
let rssSyncChain = Promise.resolve();
function rssSyncOnce() {
    rssSyncChain = rssSyncChain.then(async () => {
        try {
            if (!(await syncProvider.isConnected())) return;
            if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
            const remoteFile = await syncProvider.read(RSS_SYNC_FILE);
            const remote = (remoteFile && remoteFile.json)
                || { subscriptions: [], tombstones: {}, hashes: [] };
            const local = await exportLocalRssState();
            const merged = mergeRssState(local, remote, { now: Date.now() });
            if (!rssStateEqual(merged, local)) {
                await importMergedRssState(merged);
            }
            if (!rssStateEqual(merged, remote)) {
                await syncProvider.write(RSS_SYNC_FILE, merged);
            }
        } catch (err) {
            console.warn('[rss-sync] failed:', err && err.message ? err.message : err);
        }
    });
    return rssSyncChain;
}

/**
 * Single-flight newswire settings Drive sync (BASE-016 N3). Mirrors rssSyncOnce
 * but with per-group LWW (newswireSyncLogic) instead of set-union. Reads
 * newswire-sync.json, merges with the local working copy, writes back BOTH sides
 * only where they differ (no-op guard on the {config, keys} subset — the
 * payload's top-level updatedAt is excluded so an unchanged sync writes nothing).
 * Key opt-in (FR-20): merged.remoteKeys is undefined when prefs.syncKeys is off,
 * so buildNewswirePayload emits a keys-less payload that scrubs the remote copy.
 */
let newswireSyncChain = Promise.resolve();
function newswireSyncOnce() {
    newswireSyncChain = newswireSyncChain.then(async () => {
        try {
            if (!(await syncProvider.isConnected())) return;
            if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
            const remoteFile = await syncProvider.read(NEWSWIRE_SYNC_FILE);
            const remote = (remoteFile && remoteFile.json) || {};
            const local = await exportLocalNewswireState();
            const merged = mergeNewswireState(local, remote);
            await importMergedNewswireState(merged); // internal no-op guard per key
            const payload = buildNewswirePayload(merged, Date.now());
            // Compare the identity subset {config, keys} — NOT the top-level
            // updatedAt (changes every cycle) — so a settled state writes nothing.
            const remoteIdentity = { config: remote.config, keys: remote.keys };
            const payloadIdentity = { config: payload.config, keys: payload.keys };
            if (canonicalizeNewswire(remoteIdentity) !== canonicalizeNewswire(payloadIdentity)) {
                await syncProvider.write(NEWSWIRE_SYNC_FILE, payload);
            }
        } catch (err) {
            console.warn('[newswire-sync] failed:', err && err.message ? err.message : err);
        }
    });
    return newswireSyncChain;
}

/**
 * Single-flight routing-rules Drive sync (BASE-022 P4). Mirrors rssSyncOnce:
 * read routing-rules-sync.json, merge with the local working copy (per-rule
 * LWW + tombstones), write back BOTH sides only where they differ. Convergence
 * relies on mergeRoutingRules being commutative + idempotent — the write-back
 * fires onChanged → one more cycle that finds nothing to write → stop.
 */
let routingSyncChain = Promise.resolve();
function routingSyncOnce() {
    routingSyncChain = routingSyncChain.then(async () => {
        try {
            if (!(await syncProvider.isConnected())) return;
            if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
            const remoteFile = await syncProvider.read(ROUTING_SYNC_FILE);
            const remote = (remoteFile && remoteFile.json) || { rules: [], tombstones: {} };
            if (isRoutingSchemaTooNew(remote)) {
                // Never downgrade-write a payload from a newer extension version.
                console.warn('[routing-sync] remote schema is newer than this client; skipping cycle');
                return;
            }
            const local = await exportRoutingState();
            const merged = mergeRoutingRules(local, remote, { now: Date.now() });
            if (!routingStatesEqual(merged, local)) {
                await importMergedRoutingState(merged);
            }
            if (!routingStatesEqual(merged, remote)) {
                await syncProvider.write(
                    ROUTING_SYNC_FILE,
                    buildRoutingRulesPayload(merged, await getDeviceId(), Date.now()),
                );
            }
        } catch (err) {
            console.warn('[routing-sync] failed:', err && err.message ? err.message : err);
        }
    });
    return routingSyncChain;
}

/**
 * Single-flight preferences Drive sync (ISSUE-257 WP3). The cycle itself is
 * modules/prefs/prefsSync.js (tested end-to-end against the fake provider);
 * this wrapper only adds the serialisation + error swallowing every *SyncOnce
 * here has.
 */
let prefsSyncChain = Promise.resolve();
function prefsSyncOnce() {
    prefsSyncChain = prefsSyncChain.then(async () => {
        try {
            await runPrefsSync({
                provider: syncProvider,
                store: { exportState: exportPrefsState, importMerged: importMergedPrefs },
                fileName: PREFS_SYNC_FILE,
                isOnline: () => !(typeof navigator !== 'undefined' && navigator.onLine === false),
            });
        } catch (err) {
            console.warn('[prefs-sync] failed:', err && err.message ? err.message : err);
        }
    });
    return prefsSyncChain;
}

/** Single-flight reading-list Drive sync (ISSUE-257 WP4); cycle in modules/readingList/readingListSync.js. */
let readingListSyncChain = Promise.resolve();
function readingListSyncOnce() {
    readingListSyncChain = readingListSyncChain.then(async () => {
        try {
            if (!(typeof chrome !== 'undefined' && chrome.readingList)) return; // engine without the API
            await runReadingListSync({
                provider: syncProvider,
                store: readingListSyncStore,
                fileName: READING_LIST_SYNC_FILE,
                isOnline: () => !(typeof navigator !== 'undefined' && navigator.onLine === false),
            });
        } catch (err) {
            console.warn('[rl-sync] failed:', err && err.message ? err.message : err);
        }
    });
    return readingListSyncChain;
}

/** (Re)create the periodic pull alarm. Alarms don't survive a browser restart. */
function ensurePullAlarm() {
    chrome.alarms.create(ALARM_PULL, { periodInMinutes: PULL_PERIOD_MIN });
}

// Recreate the periodic alarm at the TOP of every SW startup (cold start after
// termination, browser restart, etc.). chrome.alarms.create with the same name
// is idempotent — it just resets the schedule.
ensurePullAlarm();

// newswire(BASE-016 N1):SW 每次啟動重建連線層——adapter/timer 活在 SW
// 記憶體,回收即消失;initNewswire 冪等,來源全關時為零網路行為的 no-op。
initNewswire();

// 通知點擊分派鏈：各 handler 以 id prefix 認領（回傳 true 即消費）。
// newswire: → 開原文(BASE-016 N4)；snooze: → 聚焦喚醒的分頁(BASE-024)。
if (chrome.notifications && chrome.notifications.onClicked) {
  chrome.notifications.onClicked.addListener((notificationId) => {
    if (handleNewswireNotificationClick(notificationId)) return;
    handleSnoozeNotificationClick(notificationId);
  });
}

/** Read one workspace's persisted base rev (same storage the engine deps use). */
async function readBaseRev(id) {
    const res = await getStorage('local', [DRIVE_BASE_REV_KEY]);
    const map = res[DRIVE_BASE_REV_KEY] || {};
    return map[id] || 0;
}

/**
 * onChanged → enqueue pushes for changed synced workspaces + schedule a debounced
 * flush.
 *
 * Engine-write suppression is timing-independent via engineWriteEcho (see its
 * declaration): for each changed id we compare the workspace's NEW rev against
 * the recorded echo. A match (or 'deleted' for a removed id) means the change was
 * engine-initiated → skip enqueue AND delete the echo entry, so a genuine future
 * user edit landing at the same rev is not wrongly suppressed. No entry / a
 * mismatch means a real user edit → enqueue. A defensive rev>baseRev guard then
 * skips ids already in sync (nothing to push), avoiding wasted flushes.
 */
async function handleWorkspaceStorageChange(changes, areaName) {
    const ids = new Set();
    if (areaName === 'sync') {
        let deleteEnqueued = false;
        for (const [key, c] of Object.entries(changes)) {
            if (!key.startsWith(WS_META_PREFIX)) continue;
            const id = key.slice(WS_META_PREFIX.length);
            if (c.newValue === undefined) {
                // Soft-delete tombstone wiring (C1): a synced workspace whose
                // wsMeta_<id> key vanished from chrome.storage.sync was DELETED
                // by the user; tombstone its Drive file so the deletion
                // propagates (otherwise it resurrects as "restorable").
                //
                // Echo guard: an ENGINE-initiated remove (pull-driven
                // delete-local) sets engineWriteEcho 'deleted' — consume and
                // SKIP enqueueDelete (re-tombstoning a remote tombstone loops).
                if (engineWriteEcho.get(id) === 'deleted') {
                    engineWriteEcho.delete(id);
                    continue;
                }
                if (c.oldValue && c.oldValue.syncEnabled) {
                    await syncEngine.enqueueDelete(id);
                    deleteEnqueued = true;
                }
                continue;
            }
            ids.add(id);
        }
        if (deleteEnqueued) {
            chrome.alarms.create(ALARM_FLUSH, { delayInMinutes: FLUSH_DEBOUNCE_MIN });
        }
    } else if (areaName === 'local') {
        for (const [key, c] of Object.entries(changes)) {
            if (!key.startsWith(WS_SNAP_PREFIX)) continue;
            // Deletions are handled via the sync-side wsMeta_ removal above.
            if (c.newValue === undefined) continue;
            ids.add(key.slice(WS_SNAP_PREFIX.length));
        }
    } else {
        return;
    }
    if (ids.size === 0) return;

    // Re-read storage into the SW's in-memory mirror. The mutating write almost
    // always comes from ANOTHER context (the sidepanel), so the SW's mirror is
    // stale; re-initializing makes the syncEnabled filter + rev reads below
    // reflect the authoritative just-changed state rather than a stale snapshot.
    await workspaceManager.initWorkspaces();
    workspaceInitDone = true;

    let enqueued = false;
    for (const id of ids) {
        const ws = workspaceManager.getWorkspace(id);

        // Engine-write echo: a removed id whose echo is 'deleted', or a present
        // id whose new rev AND updatedAt both equal the echoed write-nonce, is
        // an engine-initiated write. Consume (delete) the entry and skip.
        // (rev alone can collide with a concurrent local snapshot — F4.)
        if (engineWriteEcho.has(id)) {
            const echoed = engineWriteEcho.get(id);
            const isEngineWrite = ws
                ? (echoed && typeof echoed === 'object'
                    && echoed.rev === ws.rev && echoed.updatedAt === ws.updatedAt)
                : echoed === 'deleted';
            if (isEngineWrite) {
                engineWriteEcho.delete(id);
                continue;
            }
        }

        // Only enqueue workspaces the user has opted into syncing. A changed id
        // no longer a synced workspace (deleted, or sync turned off) is ignored
        // here; deletes are handled explicitly via driveSetWorkspaceSync.
        if (!ws || !ws.syncEnabled) continue;

        // Defensive no-op avoidance: a workspace already in sync (rev <= baseRev)
        // has nothing to push, so skip it rather than enqueue a no-op flush.
        if (ws.rev > await readBaseRev(id)) {
            await syncEngine.enqueuePush(id);
            enqueued = true;
        }
    }
    if (enqueued) {
        // Debounced one-shot flush: recreating the alarm pushes its fire time
        // out, so a burst of changes collapses into a single flush.
        chrome.alarms.create(ALARM_FLUSH, { delayInMinutes: FLUSH_DEBOUNCE_MIN });
    }
}

// --- Spotlight popup window (Cmd+Shift+K) ---------------------------------
const SPOTLIGHT_URL = 'spotlight.html';
const SPOTLIGHT_W = 640;
const SPOTLIGHT_H = 480;
let spotlightWindowId = null;
// 防重入:連按/key-repeat 可能在第一次 windows.create 解析前二次進入,
// 兩次皆見 spotlightWindowId==null 而各開一個視窗。此旗標確保同時間只開一個。
let spotlightCreating = false;

/** SW 重啟會遺失 spotlightWindowId;以 popup 視窗 url 比對找回既有 Spotlight。 */
async function findExistingSpotlight() {
    try {
        const wins = await chrome.windows.getAll({ windowTypes: ['popup'], populate: true });
        const url = chrome.runtime.getURL(SPOTLIGHT_URL);
        for (const w of wins) {
            if ((w.tabs || []).some(t => t.url && t.url.startsWith(url))) return w.id;
        }
    } catch { /* ignore */ }
    return null;
}

/**
 * 記住 Spotlight 視窗 id:模組快取 + chrome.storage.session 雙寫。
 * SW idle 回收會清空模組狀態(ISSUE-162 A2)— session 副本讓 onFocusChanged
 * 在 SW 重生後仍能 lazy 補位,失焦自動關閉不再失效。
 */
async function setSpotlightWindowId(id) {
    spotlightWindowId = id;
    try {
        if (id == null) await chrome.storage.session.remove('spotlightWindowId');
        else await chrome.storage.session.set({ spotlightWindowId: id });
    } catch { /* session unavailable → degrade to module cache only */ }
}

// 快捷鍵入口:一律開置中 popup(不論是否全螢幕)。每次行為一致、ESC 關閉後可靠重開。
// (注:macOS 原生全螢幕下 popup 可能被系統移到別的 Space,屬使用者選擇接受的取捨。)
async function openSpotlight() {
    if (spotlightCreating) return;
    spotlightCreating = true;
    try {
        const origin = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);

        // Origin 必須在 focus-existing 分支「之前」更新(ISSUE-162 A2):
        // 從另一個視窗再按 Cmd+Shift+K 聚焦既有 Spotlight 時,動作要路由到
        // 新的來源視窗。spotlight 頁有 session onChanged 監聽會即時接手。
        await chrome.storage.session.set({
            spotlightOriginWindowId: origin && typeof origin.id === 'number' ? origin.id : null
        });

        if (spotlightWindowId == null) spotlightWindowId = await findExistingSpotlight();
        if (spotlightWindowId != null) {
            try { await chrome.windows.update(spotlightWindowId, { focused: true }); return; }
            catch { await setSpotlightWindowId(null); }
        }
        const opts = { url: SPOTLIGHT_URL, type: 'popup', focused: true, width: SPOTLIGHT_W, height: SPOTLIGHT_H };
        if (origin && typeof origin.left === 'number' && typeof origin.width === 'number') {
            // 以 origin 視窗的左上為下限(非 0),避免左側副螢幕(origin.left 為負)時被推回主螢幕。
            opts.left = Math.max(origin.left, origin.left + Math.round((origin.width - SPOTLIGHT_W) / 2));
            opts.top = Math.max(origin.top, origin.top + Math.round((origin.height - SPOTLIGHT_H) / 3));
        }
        const win = await chrome.windows.create(opts);
        await setSpotlightWindowId(win && typeof win.id === 'number' ? win.id : null);
    } catch (err) {
        console.warn('[spotlight] open failed:', err && err.message ? err.message : err);
    } finally {
        spotlightCreating = false;
    }
}

// 失焦自動關閉(排除短暫無焦點 WINDOW_ID_NONE)。
// SW 重生後模組快取為 null → 先從 session lazy 補位再判斷(ISSUE-162 A2)。
chrome.windows.onFocusChanged.addListener((winId) => {
    if (winId === chrome.windows.WINDOW_ID_NONE) return;
    (async () => {
        if (spotlightWindowId == null) {
            try {
                const { spotlightWindowId: stored } = await chrome.storage.session.get('spotlightWindowId');
                if (typeof stored === 'number') spotlightWindowId = stored;
            } catch { /* ignore */ }
        }
        if (spotlightWindowId != null && winId !== spotlightWindowId) {
            // remove 後一律清掉記錄:成功=已關閉;失敗=id 已死(SW 重啟前殘留)。
            // 兩種情況都不該讓 stale id 在 session 裡無限期重試。
            chrome.windows.remove(spotlightWindowId)
                .catch(() => {})
                .finally(() => setSpotlightWindowId(null));
        }
    })();
});
chrome.windows.onRemoved.addListener((winId) => {
    if (winId === spotlightWindowId) setSpotlightWindowId(null);
});

// 監聽快捷鍵指令
chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'open-search') { await openSpotlight(); return; }
  if (command === 'create-new-tab-right') {
    // 查詢當前作用中的分頁
    const [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (currentTab) {
      const newTab = await chrome.tabs.create({
        index: currentTab.index + 1,
        active: true
      });
      // 如果當前分頁在群組中，也將新分頁加入同一個群組（best-effort，ISSUE-257）
      if (currentTab.groupId > 0) {
        await groupTabs(newTab.id, currentTab.groupId);
      }
    }
  }
});

// --- Side panel entry (ISSUE-257 WP0) ---------------------------------------
// Chrome: the browser opens the panel on icon click (behaviour set below).
// Other Chromium brands (Dia): we toggle it ourselves from action.onClicked,
// confirm via sidePanel.onOpened, and on failure flag + explain in options.
const sidePanelEntry = createSidePanelEntry({
  sidePanel: chrome.sidePanel,
  runtime: chrome.runtime,
  session: {
    get: (k) => chrome.storage.session.get(k).then((r) => r[k]),
    set: (k, v) => chrome.storage.session.set({ [k]: v }),
  },
  caps: { isSidePanelUnavailable, markSidePanelUnavailable },
  getInfo: getBrowserInfo,
});
chrome.action.onClicked.addListener((tab) => {
  sidePanelEntry.handleActionClick(tab).catch((err) => console.warn('[sidePanelEntry] click failed', err));
});
// Every SW start: drop capability flags recorded by another brand/major
// version (FR-1.01b), then arm the non-Chrome entry path.
resetCapabilityFlagsIfBrowserChanged()
  .catch(() => [])
  .then(() => sidePanelEntry.init())
  .catch((err) => console.warn('[sidePanelEntry] init failed', err));

// 首次安裝擴充功能時執行的程式碼
chrome.runtime.onInstalled.addListener(() => {
  // 這個設定會告訴瀏覽器，當使用者點擊工具列圖示「或觸發 _execute_action 指令」時，
  // 自動開關側邊欄。非 Chrome 品牌由 sidePanelEntry 自行接管（ISSUE-257）。
  if (getBrowserInfo().isGoogleChrome) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
      .catch((error) => console.error(error));
  }
  // (Re)create the periodic pull alarm on install/update as well as cold start.
  ensurePullAlarm();
});

// onStartup (browser launch): alarms may have been cleared, so recreate the
// periodic pull alarm and run one immediate sync cycle.
chrome.runtime.onStartup.addListener(() => {
  ensurePullAlarm();
  runSyncOnce();
});

// 監聯 RSS 定時抓取鬧鐘 + Drive 同步鬧鐘（單一 onAlarm 監聽器分派）
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_PULL) {
    runSyncOnce();
    return;
  }
  if (alarm.name === ALARM_FLUSH) {
    // Debounced push flush. Guard offline the same way as runOnce so a flush
    // while offline doesn't get misclassified as needs-auth.
    (async () => {
      try {
        // Inert guard (I2): never-connected installs skip the flush WITHOUT a
        // status write (flushQueue would otherwise set 'needs-auth' status churn).
        if (!(await syncProvider.isConnected())) return;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          await setStorage('local', { [DRIVE_SYNC_STATUS_KEY]: { state: 'offline' } });
          return;
        }
        await getDeviceId();
        await ensureWorkspacesInit();
        await syncEngine.flushQueue();
      } catch (err) {
        console.warn('[sync] flush failed:', err && err.message ? err.message : err);
      }
    })();
    return;
  }
  if (alarm.name === ALARM_RL_FLUSH) {
    // Debounced reading-list Drive sync (ISSUE-257 WP4). Explicit branch for the
    // same reason as ALARM_RSS_FLUSH — must not fall through to handleRssAlarm.
    readingListSyncOnce();
    return;
  }
  if (alarm.name === ALARM_PREFS_FLUSH) {
    // Debounced preferences Drive sync (ISSUE-257 WP3). Explicit branch for the
    // same reason as ALARM_RSS_FLUSH — must not fall through to handleRssAlarm.
    prefsSyncOnce();
    return;
  }
  if (alarm.name === ALARM_RSS_FLUSH) {
    // Debounced RSS Drive sync. MUST be an explicit branch: without it this
    // alarm falls through to handleRssAlarm, whose `rss_fetch_` prefix guard
    // early-returns → the push half of RSS sync would silently never run.
    rssSyncOnce();
    return;
  }
  if (alarm.name === ALARM_NEWSWIRE_FLUSH) {
    // Debounced newswire settings Drive sync (BASE-016 N3). Explicit branch for
    // the same reason as ALARM_RSS_FLUSH — must not fall through to handleRssAlarm.
    newswireSyncOnce();
    return;
  }
  if (alarm.name === ALARM_ROUTING_FLUSH) {
    // Debounced routing-rules Drive sync (BASE-022 P4). Explicit branch for the
    // same reason as ALARM_RSS_FLUSH — must not fall through to handleRssAlarm.
    routingSyncOnce();
    return;
  }
  if (alarm.name === ALARM_LIFECYCLE_HEARTBEAT || alarm.name.startsWith(LIFECYCLE_WAKE_PREFIX)) {
    // Tab lifecycle (BASE-024): auto-archive scan + snooze wake. Explicit
    // branch — must not fall through to handleRssAlarm.
    handleLifecycleAlarm(alarm);
    return;
  }
  if (alarm.name === ALARM_NEWSWIRE_WATCHDOG) {
    // newswire 看門狗:SW 存活時檢查各連線、被回收後由此喚醒重建(BASE-016)。
    handleNewswireWatchdog();
    return;
  }
  // Anything else → RSS fetch alarms (rss_fetch_<id>).
  handleRssAlarm(alarm);
});

/**
 * onChanged → schedule a debounced RSS Drive sync when the local RSS working
 * copy changes (a fetch adding hashes, or a subscription add/remove/edit). The
 * write-back from rssSyncOnce also fires onChanged, but the no-op write guard
 * makes the follow-up cycle write nothing, so it self-terminates. Zero overlap
 * with the workspace engineWriteEcho path (that only matches wsMeta_/wsSnap_).
 */
function handleRssStorageChange(changes, areaName) {
  if (areaName !== 'local') return;
  if (!changes[RSS_SUBSCRIPTIONS_KEY]
      && !changes[RSS_FETCHED_HASHES_KEY]
      && !changes[RSS_TOMBSTONES_KEY]) return;
  chrome.alarms.create(ALARM_RSS_FLUSH, { delayInMinutes: FLUSH_DEBOUNCE_MIN });
}

/**
 * onChanged → schedule a debounced newswire Drive sync when the local newswire
 * working copy (config or keys) changes. The write-back from newswireSyncOnce
 * also fires onChanged, but the no-op guard makes that follow-up cycle write
 * nothing, so it self-terminates (same convergence property as RSS).
 */
function handleNewswireStorageChange(changes, areaName) {
  if (areaName !== 'local') return;
  if (!changes[NEWSWIRE_CONFIG_KEY] && !changes[NEWSWIRE_KEYS_KEY]) return;
  chrome.alarms.create(ALARM_NEWSWIRE_FLUSH, { delayInMinutes: FLUSH_DEBOUNCE_MIN });
}

/** Sidecar (meta / tombstones) change → debounced reading-list Drive push. */
function handleReadingListStorageChange(changes, areaName) {
  if (areaName !== 'local') return;
  if (!changes[RL_META_KEY] && !changes[RL_TOMBSTONES_KEY]) return;
  chrome.alarms.create(ALARM_RL_FLUSH, { delayInMinutes: FLUSH_DEBOUNCE_MIN });
}

/** Any local pref_<name> record change → debounced preferences Drive push. */
function handlePrefsStorageChange(changes, areaName) {
  if (areaName !== 'local') return;
  if (!Object.keys(changes).some(isPrefStorageKey)) return;
  chrome.alarms.create(ALARM_PREFS_FLUSH, { delayInMinutes: FLUSH_DEBOUNCE_MIN });
}

/**
 * onChanged → schedule a debounced routing-rules Drive sync when the local
 * rules working copy changes (options/context-menu edits, engine has no write
 * path to it). The write-back from routingSyncOnce also fires onChanged, but
 * the no-op guard makes the follow-up cycle write nothing (same convergence
 * property as RSS/newswire).
 */
function handleRoutingStorageChange(changes, areaName) {
  if (areaName !== 'local') return;
  if (!changes[ROUTING_RULES_KEY]) return;
  chrome.alarms.create(ALARM_ROUTING_FLUSH, { delayInMinutes: FLUSH_DEBOUNCE_MIN });
}

// chrome.storage.onChanged → derive sync pushes for changed workspaces + RSS.
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'sync' && areaName !== 'local') return;
  handleWorkspaceStorageChange(changes, areaName).catch((err) => {
    console.warn('[sync] onChanged handling failed:', err && err.message ? err.message : err);
  });
  handleRssStorageChange(changes, areaName);
  handleNewswireStorageChange(changes, areaName);
  handleNewswireConfigChange(changes, areaName);
  handleRoutingStorageChange(changes, areaName);
  handlePrefsStorageChange(changes, areaName);
  handleReadingListStorageChange(changes, areaName);
});

// AI Auto Group Naming: 當使用者建立一個空白名稱的新群組時，由 background
// 統一處理避免多 sidepanel 重複觸發。generateGroupName 內部已限制只在
// checkModelAvailability() === 'available' 時執行：builtin 表示 Nano 已就緒
// （不會 silent kick off model download）；雲端供應商表示使用者已完成設定
// （此時會對使用者選定的供應商發出付費 API 呼叫，受 aiAutoNamingEnabled 開關控制）。
chrome.tabGroups.onCreated.addListener(async (group) => {
    try {
        if (group.title && group.title.trim()) return; // user provided a title

        const settings = await getPrefs([AI_AUTO_NAMING_KEY]);
        if (settings[AI_AUTO_NAMING_KEY] === false) return; // disabled by user

        // Two reasons for an 800ms delay before querying tabs:
        // 1. onCreated fires before Chrome finishes binding the dragged tabs'
        //    groupId, so an immediate chrome.tabs.query would return [].
        // 2. Gives the user a window to start typing a manual title in Chrome's
        //    title-input popover. We can't detect input-focus on a group title
        //    (no API for it), so a delay is the only mitigation against
        //    overwriting in-progress typing.
        await new Promise(resolve => setTimeout(resolve, 800));

        const tabs = await chrome.tabs.query({ groupId: group.id });
        if (!tabs || tabs.length === 0) return;

        const label = await generateGroupName(tabs.map(t => ({ title: t.title, url: t.url })));
        if (!label) return;

        // Re-check before writing: the user may have typed a title while
        // the AI request was in flight. Don't clobber human input.
        const current = await chrome.tabGroups.get(group.id);
        if (current.title && current.title.trim()) return;

        await chrome.tabGroups.update(group.id, { title: label });
    } catch (err) {
        // Group may have been removed, or AI call may have failed.
        // Naming is best-effort by design (PRD FR-1.06 silent skip).
        console.warn('[AI naming] skipped:', err && err.message ? err.message : err);
    }
});

// 監聽來自側邊面板的訊息
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'openShortcutsPage') {
    chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
    return false;
  } else if (message.action === 'openAppearanceSettingsPage') {
    chrome.tabs.create({ url: 'chrome://settings/appearance' });
    return false;
  } else if (message.action === 'driveSyncNow') {
    // Manual "Sync now".
    (async () => {
      await runSyncOnce();
      sendResponse({ ok: true });
    })().catch((err) => sendResponse({ ok: false, error: err && err.message }));
    return true;
  } else if (message.action === 'driveConnect') {
    // Interactive connect (must be triggered from a user gesture in options UI),
    // then run an immediate sync cycle.
    (async () => {
      const connected = await driveAuth.connect();
      if (connected) await runSyncOnce();
      sendResponse({ ok: connected });
    })().catch((err) => sendResponse({ ok: false, error: err && err.message }));
    return true;
  } else if (message.action === 'driveDisconnect') {
    (async () => {
      await driveAuth.disconnect();
      // Clear sync surfaces so the UI doesn't show stale connected state.
      await setStorage('local', {
        [DRIVE_SYNC_STATUS_KEY]: { state: 'idle' },
        [DRIVE_RESTORABLE_KEY]: [],
      });
      sendResponse({ ok: true });
    })().catch((err) => sendResponse({ ok: false, error: err && err.message }));
    return true;
  } else if (message.action === 'driveRestore') {
    // Explicit "Restore from Drive" for one workspace.
    (async () => {
      await getDeviceId();
      await ensureWorkspacesInit();
      const result = await syncEngine.restoreWorkspace(message.workspaceId);
      sendResponse(result);
    })().catch((err) => sendResponse({ ok: false, error: err && err.message }));
    return true;
  } else if (message.action === 'driveSetWorkspaceSync') {
    // Toggle a workspace's sync opt-in; on enable, flush promptly. The persist
    // above fires onChanged, and handleWorkspaceStorageChange enqueues the push
    // itself (a newly-enabled workspace with local changes has rev > baseRev), so
    // an explicit enqueuePush here would be redundant. We still schedule the
    // debounced flush directly so the queued push syncs promptly even if the
    // onChanged-driven flush scheduling were to race; if the workspace is already
    // in sync (rev === baseRev) nothing is queued and the flush is a cheap no-op.
    (async () => {
      await ensureWorkspacesInit();
      await workspaceManager.setWorkspaceSyncEnabled(message.workspaceId, message.enabled);
      if (message.enabled) {
        await getDeviceId();
        chrome.alarms.create(ALARM_FLUSH, { delayInMinutes: FLUSH_DEBOUNCE_MIN });
      }
      sendResponse({ ok: true });
    })().catch((err) => sendResponse({ ok: false, error: err && err.message }));
    return true;
  } else if (typeof message.action === 'string' && message.action.startsWith('pinnedWindow:')) {
    // Pinned Search Window & Seamless Window Merge (BASE-031)
    return handlePinnedWindowMessage(message, sendResponse);
  } else if (typeof message.action === 'string' && message.action.startsWith('newswire:')) {
    // newswire 協定(BASE-016):getState/markSeen 由 feedManager 分派。
    return handleNewswireMessage(message, sendResponse);
  } else if (message.action === 'tg:raw' || message.action === 'tg:status') {
    // offscreen 回報的 tg 訊息(BASE-018 TG2b):進管線/更新狀態。tg:raw 以 pending
    // sendResponse 保活 SW 至 append/broadcast 完成(fire-and-forget 會在 SW 掛起
    // 邊緣丟事件,BASE-020);回傳值透傳以保持 message channel 開啟。
    return handleTgOffscreenMessage(message, sendResponse);
  }
  // 不處理的 action：不攔截，讓 offscreen document 等其他 context 可以回應
});

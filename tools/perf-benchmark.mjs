#!/usr/bin/env node
/**
 * Quantitative Before/After Performance Benchmark Suite for Arc-like Chrome Sidebar
 *
 * Exercises real public module exports in a deterministic JSDOM + SortableJS +
 * mocked Chrome Extension MV3 environment across 5 heavy user-facing workloads:
 *   - W1: Tab & Group Re-render Storm (200 tabs / 12 groups x 30 ticks + 5 other windows / 80 tabs + SortableJS)
 *   - W2: Bookmark Tree Re-render & Linked-Tab Lookup (1,200-node tree / 15 folders x 10 renders + 5,000 stateManager lookups)
 *   - W3: Live Sidepanel Search & Idle-Search Short-Circuit (50 incremental keystrokes + 30 idle handleSearch() calls across full DOM)
 *   - W4: Spotlight Command Palette Session Typing (40 consecutive Spotlight query filter/rank passes across 1,200 bookmarks + 150 tabs + workspaces + actions)
 *   - W5: High-Frequency Stream & List Updates (200 newswireRenderer events + 100 readingListRenderer & 100 archiveRenderer re-renders)
 *
 * Usage:
 *   node tools/perf-benchmark.mjs [--json-out <path>] [--compare <baseline.json>] [--warmup <n>] [--iterations <n>]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module, { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

// Register ESM loader hook for repo `modules/**/*.js` (root package.json uses `"type": "commonjs"` for Jest)
const MODULES_URL_PREFIX = pathToFileURL(path.join(REPO_ROOT, 'modules') + path.sep).href;
if (typeof Module.registerHooks === 'function') {
    Module.registerHooks({
        load(url, context, nextLoad) {
            if (url.startsWith(MODULES_URL_PREFIX) && url.endsWith('.js')) {
                return {
                    format: 'module',
                    shortCircuit: true,
                    source: fs.readFileSync(fileURLToPath(url), 'utf8'),
                };
            }
            return nextLoad(url, context);
        },
    });
} else if (typeof Module.register === 'function') {
    const hookSrc = `
        import fs from 'node:fs/promises';
        import { fileURLToPath } from 'node:url';
        const PREFIX = ${JSON.stringify(MODULES_URL_PREFIX)};
        export async function load(url, context, nextLoad) {
            if (url.startsWith(PREFIX) && url.endsWith('.js')) {
                return { format: 'module', shortCircuit: true, source: await fs.readFile(fileURLToPath(url), 'utf8') };
            }
            return nextLoad(url, context);
        }
    `;
    Module.register(`data:text/javascript;base64,${Buffer.from(hookSrc).toString('base64')}`);
}

// ---------------------------------------------------------------------------
// 1. CLI Argument Parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
    const opts = {
        jsonOut: null,
        comparePath: null,
        warmup: 3,
        iterations: 9,
    };
    for (let i = 2; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--json-out' && argv[i + 1]) {
            opts.jsonOut = argv[++i];
        } else if (arg.startsWith('--json-out=')) {
            opts.jsonOut = arg.slice('--json-out='.length);
        } else if (arg === '--compare' && argv[i + 1]) {
            opts.comparePath = argv[++i];
        } else if (arg.startsWith('--compare=')) {
            opts.comparePath = arg.slice('--compare='.length);
        } else if (arg === '--warmup' && argv[i + 1]) {
            opts.warmup = Math.max(1, parseInt(argv[++i], 10) || 3);
        } else if (arg === '--iterations' && argv[i + 1]) {
            opts.iterations = Math.max(3, parseInt(argv[++i], 10) || 9);
        } else if (arg === '--help' || arg === '-h') {
            console.log(
                'Usage: node tools/perf-benchmark.mjs [--json-out <path>] [--compare <baseline.json>] [--warmup <n>] [--iterations <n>]'
            );
            process.exit(0);
        }
    }
    return opts;
}

// ---------------------------------------------------------------------------
// 2. Smart JSDOM Loader (supports both main repo and git worktrees without node_modules)
// ---------------------------------------------------------------------------

async function loadJsdom() {
    try {
        return await import('jsdom');
    } catch (err) {
        if (err && err.code !== 'ERR_MODULE_NOT_FOUND') throw err;
    }

    // Fallback for git worktrees where node_modules lives in the main repository root
    const dotGitPath = path.join(REPO_ROOT, '.git');
    if (fs.existsSync(dotGitPath) && fs.statSync(dotGitPath).isFile()) {
        const gitPtr = fs.readFileSync(dotGitPath, 'utf8').trim();
        const match = gitPtr.match(/^gitdir:\s*(.+?)\/\.git\/worktrees\/[^/]+$/);
        if (match) {
            const mainRepoPkg = path.resolve(REPO_ROOT, match[1], 'package.json');
            if (fs.existsSync(mainRepoPkg)) {
                const req = createRequire(mainRepoPkg);
                return req('jsdom');
            }
        }
    }
    throw new Error(
        'Cannot resolve "jsdom". Run `npm ci` in the repository or main worktree first.'
    );
}

// ---------------------------------------------------------------------------
// 3. Deterministic Seeded PRNG & Realistic Workload Fixtures
// ---------------------------------------------------------------------------

function createRng(seed = 0xa2c51de8) {
    let s = seed >>> 0;
    return function next() {
        s |= 0;
        s = (s + 0x6d2b79f5) | 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const GROUP_COLOR_NAMES = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan'];

const SAMPLE_DOMAINS = [
    'github.com',
    'developer.chrome.com',
    'workers.cloudflare.com',
    'docs.google.com',
    'stackoverflow.com',
    'developer.mozilla.org',
    'typescriptlang.org',
    'react.dev',
    'figma.com',
    'linear.app',
    'news.ycombinator.com',
    'arxiv.org',
    'npmjs.com',
    'web.dev',
    'taislife.work',
];

const SAMPLE_TOPICS = [
    'GitHub PR #284: Optimize DOM Reconciliation & Event Coalescing',
    'GitHub Pull Request Review — Manifest V3 Service Worker Lifecycle',
    'Chrome Extension Side Panel API Reference & Layout Guidelines',
    'Cloudflare Workers Durable Objects & R2 Streaming Pipeline',
    'TypeScript 5.8 Compiler Performance & Incremental Type Checking',
    'React vs Vanilla ES6 Keyed DOM Diffing Benchmark Analysis',
    'Google Docs — Q4 Product Architecture & SDD Specification',
    'MDN Web Docs: CSS Containment, content-visibility & Compositor Layers',
    'StackOverflow: Avoiding Forced Synchronous Reflow in Scroll Lists',
    'Linear Issue ARC-302 — Spotlight Command Palette Instant Search',
    'Hacker News: Zero-Backend Local Gemini Nano AI in Chrome Extensions',
    'Web.dev Core Web Vitals — INP Latency & Input Responsiveness < 50ms',
    'Figma Design System — Arc Vertical Sidebar Tokens & WCAG Contrast',
    'arXiv: Sub-millisecond Prefix Indexing for Client-Side Command Palettes',
    '搜尋與書籤同步效能壓測 — 繁體中文 CJK & HTML <script> Escape Test & Co.',
];

const NEWSWIRE_SOURCES = ['TREE', 'JIN10', 'ALPACA', 'FJ', 'TG'];
const NEWSWIRE_HEADLINES = [
    '⚡ [Breaking] Fed Chair signals steady rate path; tech futures rally +1.4%',
    'GitHub status update: Actions runner latency restored across US-East & APAC',
    'Cloudflare announces new Workers CPU profiler & edge WebSocket batching',
    '金十數據快訊：台指期夜盤突破關鍵壓力位，成交量較均量放大 1.8 倍',
    'NVIDIA & TSMC advance next-gen packaging capacity schedule for 2027',
    'Chrome Web Store Manifest V3 performance audit highlights zero-reflow UI',
    'Alpaca Market News: AAPL, NVDA, MSFT lead pre-market institutional volume',
    'Telegram Dev Channel: GramJS MTProto offscreen worker memory footprint cut 45%',
];

function buildFixtures(baseNow) {
    const rng = createRng(0x20261207);
    const pick = (arr) => arr[Math.floor(rng() * arr.length)];

    // --- A. Current Window: 12 Tab Groups + 200 Tabs (including split-view pairs) ---
    const currentWindowId = 100;
    const currentGroups = [];
    for (let g = 1; g <= 12; g++) {
        currentGroups.push({
            id: g,
            windowId: currentWindowId,
            title: `Group ${g} — ${['GitHub', 'Chrome Docs', 'Cloudflare', 'Research', 'Design', 'Infra'][g % 6]}`,
            color: GROUP_COLOR_NAMES[g % GROUP_COLOR_NAMES.length],
            collapsed: g % 4 === 0, // 3 collapsed groups, 9 expanded groups
        });
    }

    const buildTab = (id, windowId, index, groupId, active = false, splitViewId = -1) => {
        const domain = SAMPLE_DOMAINS[(id + index) % SAMPLE_DOMAINS.length];
        const topic = SAMPLE_TOPICS[(id * 7 + index) % SAMPLE_TOPICS.length];
        const audible = id % 19 === 0;
        const muted = id % 37 === 0;
        return {
            id,
            windowId,
            index,
            groupId,
            active,
            pinned: index < 3 && groupId === -1,
            audible,
            mutedInfo: { muted },
            splitViewId: splitViewId > 0 ? splitViewId : undefined,
            status: 'complete',
            title: `${topic} [#${id}]`,
            url: `https://${domain}/org/project/item-${id}?ref=bench&idx=${index}`,
            favIconUrl: `https://${domain}/favicon.ico`,
        };
    };

    const baseCurrentTabs = [];
    for (let i = 0; i < 200; i++) {
        const tabId = 1000 + i;
        // First 168 tabs distributed across 12 groups (14 per group); remaining 32 ungrouped (with 4 split-view pairs)
        const groupId = i < 168 ? (Math.floor(i / 14) + 1) : -1;
        let splitViewId = -1;
        if (i >= 168 && i < 176) {
            splitViewId = 500 + Math.floor((i - 168) / 2);
        }
        baseCurrentTabs.push(buildTab(tabId, currentWindowId, i, groupId, i === 0, splitViewId));
    }

    // --- B. Other Windows: 5 Windows, 80 Tabs total, 6 Tab Groups ---
    const otherWindowsBase = [];
    const otherGroupsBase = [];
    let nextOtherTabId = 3000;
    let nextOtherGroupId = 101;
    for (let w = 0; w < 5; w++) {
        const winId = 200 + w;
        const tabsInWin = [];
        const winGroup1 = {
            id: nextOtherGroupId++,
            windowId: winId,
            title: `Win${w + 1} Sprint`,
            color: GROUP_COLOR_NAMES[(w * 2) % GROUP_COLOR_NAMES.length],
            collapsed: w % 2 === 1,
        };
        otherGroupsBase.push(winGroup1);
        let winGroup2 = null;
        if (w === 0) {
            winGroup2 = {
                id: nextOtherGroupId++,
                windowId: winId,
                title: 'Hotfix Triage',
                color: 'red',
                collapsed: false,
            };
            otherGroupsBase.push(winGroup2);
        }

        for (let t = 0; t < 16; t++) {
            const tId = nextOtherTabId++;
            const gId = t < 8 ? winGroup1.id : (winGroup2 && t < 12 ? winGroup2.id : -1);
            tabsInWin.push(buildTab(tId, winId, t, gId, t === 0));
        }
        otherWindowsBase.push({
            id: winId,
            type: 'normal',
            incognito: false,
            focused: false,
            tabs: tabsInWin,
        });
    }

    // Pre-generate 30 incremental tick snapshots for W1 (fresh shallow-cloned objects simulating Chrome IPC)
    const w1TickSnapshots = [];
    let workingTabs = baseCurrentTabs.map((t) => ({ ...t, mutedInfo: { ...t.mutedInfo } }));
    let workingGroups = currentGroups.map((g) => ({ ...g }));
    let workingOtherWindows = otherWindowsBase.map((w) => ({
        ...w,
        tabs: w.tabs.map((t) => ({ ...t, mutedInfo: { ...t.mutedInfo } })),
    }));

    for (let tick = 0; tick < 30; tick++) {
        // Clone arrays and objects as Chrome IPC deserialization does
        workingTabs = workingTabs.map((t) => ({ ...t, mutedInfo: { ...t.mutedInfo } }));
        workingGroups = workingGroups.map((g) => ({ ...g }));
        workingOtherWindows = workingOtherWindows.map((w) => ({
            ...w,
            tabs: w.tabs.map((t) => ({ ...t, mutedInfo: { ...t.mutedInfo } })),
        }));

        // 1. Simulate onActivated switching active tab
        const prevActiveIdx = tick % 200;
        const nextActiveIdx = (tick * 7 + 3) % 200;
        for (let i = 0; i < workingTabs.length; i++) {
            if (workingTabs[i].active) workingTabs[i].active = false;
        }
        workingTabs[prevActiveIdx].active = false;
        workingTabs[nextActiveIdx].active = true;

        // 2. Simulate onUpdated mutating 2 tabs (title / loading / audio state)
        const mutIdx1 = (tick * 13 + 5) % 200;
        const mutIdx2 = (tick * 29 + 11) % 200;
        workingTabs[mutIdx1].title = `${SAMPLE_TOPICS[tick % SAMPLE_TOPICS.length]} (tick ${tick}) [#${workingTabs[mutIdx1].id}]`;
        workingTabs[mutIdx2].audible = tick % 2 === 0;
        workingTabs[mutIdx2].mutedInfo = { muted: tick % 3 === 0 };

        // 3. Every 5th tick, minor title update in one other-window tab
        if (tick % 5 === 0) {
            const ow = workingOtherWindows[(tick / 5) % workingOtherWindows.length];
            ow.tabs[0].title = `${ow.tabs[0].title.split(' [rev')[0]} [rev ${tick}]`;
        }

        const allWindows = [
            { id: currentWindowId, type: 'normal', incognito: false, focused: true, tabs: workingTabs },
            ...workingOtherWindows,
        ];
        const allGroups = [...workingGroups, ...otherGroupsBase.map((g) => ({ ...g }))];

        w1TickSnapshots.push({
            tabs: workingTabs,
            groups: workingGroups,
            allWindows,
            allGroups,
        });
    }

    // --- C. 1,200-Node Nested Bookmark Tree (15 folders + 1,185 bookmarks = 1,200 nodes) ---
    // Structure:
    //   Root '0' -> Bookmarks Bar '1' (10 top-level folders + 5 nested subfolders = 15 folders, plus root items)
    //   12 folders expanded (~950 visible bookmark items), 3 folders collapsed (~235 items)
    const tagsMap = {
        tag_dev: { id: 'tag_dev', name: 'dev', color: 'blue', createdAt: baseNow - 86400000 },
        tag_arch: { id: 'tag_arch', name: 'arch', color: 'purple', createdAt: baseNow - 86400000 },
        tag_perf: { id: 'tag_perf', name: 'perf', color: 'green', createdAt: baseNow - 86400000 },
        tag_ai: { id: 'tag_ai', name: 'ai', color: 'cyan', createdAt: baseNow - 86400000 },
        tag_ops: { id: 'tag_ops', name: 'ops', color: 'yellow', createdAt: baseNow - 86400000 },
    };
    const tagIds = Object.keys(tagsMap);
    const bookmarkTagsMap = {};
    const linkedTabsMap = {};

    const folderIds = [];
    const expandedFolderIds = [];
    const allBookmarkIds = [];

    let bmNumericId = 5000;
    const makeFolder = (title, parentId, isExpanded) => {
        const id = String(bmNumericId++);
        folderIds.push(id);
        if (isExpanded) expandedFolderIds.push(id);
        return { id, parentId, title, children: [] };
    };

    const makeBookmark = (index, parentId) => {
        const id = String(bmNumericId++);
        allBookmarkIds.push(id);
        const domain = SAMPLE_DOMAINS[index % SAMPLE_DOMAINS.length];
        const topic = SAMPLE_TOPICS[index % SAMPLE_TOPICS.length];
        // ~25% of bookmarks carry 1-2 tags (~140 with tag:dev)
        if (index % 4 === 0) {
            const primaryTag = index % 8 === 0 ? 'tag_dev' : tagIds[index % tagIds.length];
            bookmarkTagsMap[id] = index % 16 === 0 ? ['tag_dev', 'tag_perf'] : [primaryTag];
        }
        // 80 bookmarks are linked to open tabs
        if (index < 80) {
            const linkedTabId = 1000 + (index * 2);
            linkedTabsMap[id] = [linkedTabId];
        }
        return {
            id,
            parentId,
            title: `${topic} — Bookmark ${index + 1}`,
            url: `https://${domain}/bookmarks/doc-${index + 1}?id=${id}`,
        };
    };

    const topFolders = [];
    for (let f = 0; f < 10; f++) {
        // 8 of 10 top-level folders expanded, 2 collapsed
        const isExpanded = f < 8;
        const folder = makeFolder(`Folder ${f + 1} — ${['Engineering', 'GitHub Repos', 'Chrome MV3', 'Cloudflare', 'Frontend', 'AI Papers', 'Cloud Ops', 'Reading', 'Archive', 'Misc'][f]}`, '1', isExpanded);
        topFolders.push(folder);
    }
    // 5 nested subfolders inside first 5 top folders (4 expanded, 1 collapsed -> total 12 expanded, 3 collapsed = 15 folders)
    const subFolders = [];
    for (let sf = 0; sf < 5; sf++) {
        const parent = topFolders[sf];
        const sub = makeFolder(`Subfolder ${sf + 1} — Deep Reference`, parent.id, sf < 4);
        parent.children.push(sub);
        subFolders.push(sub);
    }

    const allFolders = [...topFolders, ...subFolders]; // 15 folders total
    // Distribute 1,185 bookmarks across the 15 folders (79 bookmarks per folder -> 15 * 79 = 1,185 bookmarks; + 15 folders = 1,200 nodes!)
    let bmIndex = 0;
    for (let fIdx = 0; fIdx < allFolders.length; fIdx++) {
        const targetFolder = allFolders[fIdx];
        for (let k = 0; k < 79; k++) {
            targetFolder.children.push(makeBookmark(bmIndex++, targetFolder.id));
        }
    }

    const cloneBookmarkNodes = (nodes) =>
        nodes.map((n) => (n.children ? { ...n, children: cloneBookmarkNodes(n.children) } : { ...n }));

    const baseBookmarkTree = [
        {
            id: '0',
            title: '',
            children: [
                {
                    id: '1',
                    parentId: '0',
                    title: 'Bookmarks Bar',
                    children: topFolders,
                },
            ],
        },
    ];

    // Pre-generate 10 bookmark tree snapshots for W2 (1 initial + 9 refreshes with minor mutations)
    const w2TreeSnapshots = [];
    for (let r = 0; r < 10; r++) {
        const clonedTop = cloneBookmarkNodes(topFolders);
        if (r > 0) {
            // Mutate 2 bookmark titles per refresh to simulate realistic bookmark edit / sync tick
            const folderA = clonedTop[r % 8];
            const bmCandidate = folderA.children.find((c) => Boolean(c.url));
            if (bmCandidate) {
                bmCandidate.title = `${bmCandidate.title.split(' [edit')[0]} [edit ${r}]`;
            }
        }
        w2TreeSnapshots.push(clonedTop);
    }

    // --- D. Reading List Fixtures: 60 items for W3/W4, 100 items (x6 snapshots) for W5 ---
    const makeReadingListItems = (count, rev = 0) => {
        const list = [];
        for (let i = 0; i < count; i++) {
            const domain = SAMPLE_DOMAINS[i % SAMPLE_DOMAINS.length];
            const topic = SAMPLE_TOPICS[i % SAMPLE_TOPICS.length];
            const hasBeenRead = (i + rev) % 3 === 0;
            const isRecent = i < 8;
            const creationTime = isRecent
                ? baseNow - (i + 1) * 3 * 60 * 1000
                : baseNow - (i + 2) * 86400000;
            list.push({
                url: `https://${domain}/reading-list/article-${i + 1}`,
                title: rev > 0 && i === rev
                    ? `${topic} (Updated #${rev})`
                    : `${topic} — Reading #${i + 1}`,
                hasBeenRead,
                creationTime,
                lastUpdateTime: creationTime + 3600000,
            });
        }
        return list;
    };
    const readingList60 = makeReadingListItems(60, 0);
    const w5ReadingListSnapshots = Array.from({ length: 6 }, (_, rev) => makeReadingListItems(100, rev));

    // --- E. Archive & Snooze Fixtures: 60 items for W3, 100 items (x6 snapshots) for W5 ---
    const makeArchiveState = (totalCount, rev = 0) => {
        const snoozedCount = Math.floor(totalCount * 0.2);
        const archivedCount = totalCount - snoozedCount;
        const snoozedItems = [];
        const archivedItems = [];
        for (let i = 0; i < snoozedCount; i++) {
            const domain = SAMPLE_DOMAINS[i % SAMPLE_DOMAINS.length];
            const topic = SAMPLE_TOPICS[(i + 3) % SAMPLE_TOPICS.length];
            snoozedItems.push({
                id: `snooze_${i + 1}`,
                url: `https://${domain}/snoozed/item-${i + 1}`,
                title: `${topic} (Snoozed #${i + 1})`,
                favIconUrl: `https://${domain}/favicon.ico`,
                snoozedAt: baseNow - 3600000,
                wakeAt: baseNow + (i + 1 + rev) * 1800000,
            });
        }
        for (let i = 0; i < archivedCount; i++) {
            const domain = SAMPLE_DOMAINS[(i + 5) % SAMPLE_DOMAINS.length];
            const topic = SAMPLE_TOPICS[(i + 7) % SAMPLE_TOPICS.length];
            archivedItems.push({
                id: `arch_${i + 1}`,
                url: `https://${domain}/archived/tab-${i + 1}`,
                title: rev > 0 && i === rev
                    ? `${topic} [Restored/Updated ${rev}]`
                    : `${topic} (Archived #${i + 1})`,
                favIconUrl: `https://${domain}/favicon.ico`,
                archivedAt: baseNow - (i + 1) * 7200000,
            });
        }
        return {
            snoozedTabs: { schemaVersion: 1, items: snoozedItems },
            archivedTabs: { schemaVersion: 1, items: archivedItems },
        };
    };
    const archive60 = makeArchiveState(60, 0);
    const w5ArchiveSnapshots = Array.from({ length: 6 }, (_, rev) => makeArchiveState(100, rev));

    // --- F. Newswire Fixtures: 150 initial items + 200 streaming burst events ---
    const makeNewswireEvent = (seq) => {
        const source = NEWSWIRE_SOURCES[seq % NEWSWIRE_SOURCES.length];
        const headline = NEWSWIRE_HEADLINES[seq % NEWSWIRE_HEADLINES.length];
        const domain = SAMPLE_DOMAINS[seq % SAMPLE_DOMAINS.length];
        const importance = seq % 17 === 0 ? 0 : (seq % 5 === 0 ? 1 : 2);
        const ts = baseNow - Math.max(0, (400 - seq) * 1000);
        return {
            id: `nw_ev_${seq}`,
            source,
            importance,
            title: `${headline} (#${seq})`,
            url: `https://${domain}/newswire/story-${seq}`,
            tsSource: ts,
            tsIngest: ts,
            read: seq % 9 === 0,
        };
    };
    // Initial 150 events (newest -> oldest)
    const initialNewswire150 = [];
    for (let s = 150; s >= 1; s--) {
        initialNewswire150.push(makeNewswireEvent(s));
    }
    // 200 live incoming events split into 20 realistic bursts of 10 events (newest -> oldest per burst)
    const w5NewswireBursts = [];
    let nextSeq = 151;
    for (let b = 0; b < 20; b++) {
        const burst = [];
        const startSeq = nextSeq;
        nextSeq += 10;
        for (let s = nextSeq - 1; s >= startSeq; s--) {
            burst.push(makeNewswireEvent(s));
        }
        w5NewswireBursts.push(burst);
    }

    // --- G. Workspaces Fixtures: 8 Workspaces for Spotlight & Other Windows ---
    const wsSyncData = {};
    const wsLocalData = {};
    for (let w = 1; w <= 8; w++) {
        const id = `ws_bench_${w}`;
        wsSyncData[`wsMeta_${id}`] = {
            id,
            name: `Workspace ${w} — ${['GitHub Core', 'Chrome Extension', 'Cloudflare Edge', 'AI Research', 'Design System', 'Trading Desk', 'Docs & Specs', 'Release QA'][w - 1]}`,
            color: GROUP_COLOR_NAMES[w % GROUP_COLOR_NAMES.length],
            icon: 'work',
            syncEnabled: true,
            lastActiveAt: baseNow - w * 600000,
        };
        wsLocalData[`wsSnap_${id}`] = {
            tabs: Array.from({ length: 18 }, (_, idx) => ({
                url: `https://${SAMPLE_DOMAINS[(w + idx) % SAMPLE_DOMAINS.length]}/ws-${w}/tab-${idx}`,
                title: `WS ${w} Tab ${idx}`,
                pinned: idx === 0,
            })),
            rev: 3,
            updatedAt: baseNow - w * 600000,
        };
    }

    // --- H. Spotlight 150 Tabs Fixture ---
    const spotlightTabs150 = [
        ...baseCurrentTabs.slice(0, 110),
        ...otherWindowsBase.flatMap((w) => w.tabs).slice(0, 40),
    ];

    // --- I. W3 50 Incremental Keystrokes + W4 40 Spotlight Session Queries ---
    const w3Keystrokes50 = [
        'g', 'gi', 'git', 'gith', 'githu', 'github',
        'github ', 'github p', 'github pr', 'github pull',
        'github pr', 'github', 'git', '',
        'c', 'ch', 'chr', 'chro', 'chrom', 'chrome', 'chrome e', 'chrome ext',
        'chrome', '',
        't', 'ta', 'tag', 'tag:', 'tag:d', 'tag:de', 'tag:dev',
        'tag:dev ', 'tag:dev g', 'tag:dev gi', 'tag:dev git', '',
        'd', 'do', 'doc', 'docs', 'docs.', 'docs.g', 'docs.google',
        'z', 'zx', 'zxq', 'zxqw', 'zxqwk', 'zxqwk999',
        '',
    ];
    if (w3Keystrokes50.length !== 50) {
        throw new Error(`Expected exactly 50 W3 keystrokes, got ${w3Keystrokes50.length}`);
    }

    const w4SpotlightQueries40 = [
        '',
        'g', 'gi', 'git', 'gith', 'githu', 'github',
        'github p', 'github pr', 'github', '',
        'c', 'cl', 'clo', 'clou', 'cloud', 'cloudflare',
        'w', 'wo', 'wor', 'work', 'workspace',
        'a', 'ai', 'ai ', 'ai c', 'ai cl', 'clean',
        't', 'ta', 'tag:', 'tag:d', 'tag:de', 'tag:dev', 'tag:dev github',
        'r', 're', 'rea', 'react', 'typescript',
    ];
    if (w4SpotlightQueries40.length !== 40) {
        throw new Error(`Expected exactly 40 W4 queries, got ${w4SpotlightQueries40.length}`);
    }

    return {
        currentWindowId,
        baseCurrentTabs,
        currentGroups,
        otherWindowsBase,
        otherGroupsBase,
        w1TickSnapshots,
        baseBookmarkTree,
        topFolders,
        w2TreeSnapshots,
        folderIds,
        expandedFolderIds,
        allBookmarkIds,
        tagsMap,
        bookmarkTagsMap,
        linkedTabsMap,
        readingList60,
        w5ReadingListSnapshots,
        archive60,
        w5ArchiveSnapshots,
        initialNewswire150,
        w5NewswireBursts,
        wsSyncData,
        wsLocalData,
        spotlightTabs150,
        w3Keystrokes50,
        w4SpotlightQueries40,
    };
}

// ---------------------------------------------------------------------------
// 4. JSDOM + Real SortableJS + Mocked Chrome MV3 Environment Setup
// ---------------------------------------------------------------------------

function createChromeEvent() {
    const listeners = new Set();
    return {
        addListener(fn) {
            listeners.add(fn);
        },
        removeListener(fn) {
            listeners.delete(fn);
        },
        hasListener(fn) {
            return listeners.has(fn);
        },
        _emit(...args) {
            for (const fn of listeners) {
                fn(...args);
            }
        },
        _count() {
            return listeners.size;
        },
    };
}

function createStorageArea(initialData, areaName, onChangedEvent) {
    const store = { ...initialData };
    return {
        _store: store,
        get(keys, cb) {
            let res = {};
            if (keys === null || keys === undefined) {
                res = { ...store };
            } else if (typeof keys === 'string') {
                if (keys in store) res[keys] = store[keys];
            } else if (Array.isArray(keys)) {
                for (const k of keys) {
                    if (k in store) res[k] = store[k];
                }
            } else if (typeof keys === 'object') {
                for (const [k, defVal] of Object.entries(keys)) {
                    res[k] = k in store ? store[k] : defVal;
                }
            }
            if (typeof cb === 'function') {
                cb(res);
                return undefined;
            }
            return Promise.resolve(res);
        },
        set(items, cb) {
            const changes = {};
            for (const [k, v] of Object.entries(items || {})) {
                const oldValue = store[k];
                store[k] = v;
                changes[k] = { oldValue, newValue: v };
            }
            if (typeof cb === 'function') cb();
            if (onChangedEvent && Object.keys(changes).length > 0) {
                onChangedEvent._emit(changes, areaName);
            }
            return Promise.resolve();
        },
        remove(keys, cb) {
            const arr = Array.isArray(keys) ? keys : [keys];
            const changes = {};
            for (const k of arr) {
                if (k in store) {
                    const oldValue = store[k];
                    delete store[k];
                    changes[k] = { oldValue };
                }
            }
            if (typeof cb === 'function') cb();
            if (onChangedEvent && Object.keys(changes).length > 0) {
                onChangedEvent._emit(changes, areaName);
            }
            return Promise.resolve();
        },
    };
}

async function setupBenchEnvironment(JSDOM, fixtures) {
    const sidepanelHtml = fs.readFileSync(path.join(REPO_ROOT, 'sidepanel.html'), 'utf8');
    const dom = new JSDOM(sidepanelHtml, {
        url: 'https://arc-sidebar.local/sidepanel.html',
        pretendToBeVisual: true,
    });

    const { window } = dom;
    const { document } = window;

    // Add hidden Spotlight host container so spotlightController can also be benchmarked safely
    const spotlightHost = document.createElement('div');
    spotlightHost.id = 'spotlight-bench-host';
    spotlightHost.hidden = true;
    spotlightHost.innerHTML = `
        <input type="text" id="spotlight-input" class="cmd-palette-input" role="combobox" aria-expanded="true" aria-controls="spotlight-results">
        <div id="spotlight-history-bar" class="search-history-bar search-history-bar--spotlight hidden"></div>
        <div id="spotlight-results" class="cmd-palette-results" role="listbox"></div>
    `;
    document.body.appendChild(spotlightHost);

    // Polyfills missing in JSDOM
    if (!window.HTMLElement.prototype.scrollIntoView) {
        window.HTMLElement.prototype.scrollIntoView = function scrollIntoViewStub() {};
    }
    if (!window.CSS) {
        window.CSS = {};
    }
    if (!window.CSS.escape) {
        window.CSS.escape = (str) => String(str).replace(/([^\w-])/g, '\\$1');
    }
    document.hasFocus = () => true;

    // Bind standard browser globals before importing any project ES modules
    globalThis.window = window;
    globalThis.document = document;
    globalThis.HTMLElement = window.HTMLElement;
    globalThis.Element = window.Element;
    globalThis.Node = window.Node;
    globalThis.NodeList = window.NodeList;
    globalThis.DocumentFragment = window.DocumentFragment;
    globalThis.Event = window.Event;
    globalThis.CustomEvent = window.CustomEvent;
    globalThis.KeyboardEvent = window.KeyboardEvent;
    globalThis.MouseEvent = window.MouseEvent;
    globalThis.MutationObserver = window.MutationObserver;
    globalThis.AbortController = window.AbortController;
    globalThis.CSS = window.CSS;
    globalThis.localStorage = window.localStorage;
    globalThis.sessionStorage = window.sessionStorage;
    globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 0);
    globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
    try {
        Object.defineProperty(globalThis, 'navigator', {
            value: window.navigator,
            configurable: true,
            writable: true,
        });
    } catch {
        // Node v21+ defines globalThis.navigator; safe to leave if non-configurable
    }

    // Load real SortableJS in the same V8 isolate (with JSDOM globals already bound)
    const localReq = createRequire(import.meta.url);
    const SortableCtor = localReq(path.join(REPO_ROOT, 'lib/Sortable.min.js'));
    window.Sortable = SortableCtor;
    globalThis.Sortable = SortableCtor;
    if (typeof globalThis.Sortable !== 'function') {
        throw new Error('Failed to initialize SortableJS inside JSDOM context');
    }

    // Instrument lightweight zero-overhead DOM allocation & innerHTML counters
    const domCounters = {
        nodesCreated: 0,
        innerHtmlWrites: 0,
        reset() {
            this.nodesCreated = 0;
            this.innerHtmlWrites = 0;
        },
        snapshot() {
            return {
                domNodesCreated: this.nodesCreated,
                innerHtmlWrites: this.innerHtmlWrites,
                domMutations: this.nodesCreated + this.innerHtmlWrites,
            };
        },
    };

    const origCreateElement = document.createElement.bind(document);
    document.createElement = function instrumentedCreateElement(tagName, options) {
        domCounters.nodesCreated++;
        return origCreateElement(tagName, options);
    };
    const origCreateElementNS = document.createElementNS.bind(document);
    document.createElementNS = function instrumentedCreateElementNS(ns, tagName, options) {
        domCounters.nodesCreated++;
        return origCreateElementNS(ns, tagName, options);
    };
    const origCloneNode = window.Node.prototype.cloneNode;
    window.Node.prototype.cloneNode = function instrumentedCloneNode(deep) {
        domCounters.nodesCreated++;
        return origCloneNode.call(this, deep);
    };
    const innerHtmlDesc = Object.getOwnPropertyDescriptor(window.Element.prototype, 'innerHTML');
    if (innerHtmlDesc && innerHtmlDesc.set) {
        Object.defineProperty(window.Element.prototype, 'innerHTML', {
            ...innerHtmlDesc,
            set(value) {
                domCounters.innerHtmlWrites++;
                return innerHtmlDesc.set.call(this, value);
            },
        });
    }

    // Setup mutable mock backing state for Chrome MV3 APIs
    const mockState = {
        activeTabsPool: fixtures.spotlightTabs150,
        bookmarkTree: fixtures.baseBookmarkTree,
        readingListEntries: fixtures.readingList60,
        newswireEvents: fixtures.initialNewswire150,
    };

    const storageOnChanged = createChromeEvent();
    const sessionOnChanged = createChromeEvent();
    const runtimeOnMessage = createChromeEvent();
    const tabsOnCreated = createChromeEvent();
    const tabsOnUpdated = createChromeEvent();
    const tabsOnRemoved = createChromeEvent();
    const tabsOnActivated = createChromeEvent();
    const bookmarksOnChanged = createChromeEvent();
    const bookmarksOnCreated = createChromeEvent();
    const bookmarksOnRemoved = createChromeEvent();
    const bookmarksOnMoved = createChromeEvent();

    const localArea = createStorageArea(
        {
            prefsMigratedFromSync: true,
            linkedTabs: structuredClone(fixtures.linkedTabsMap),
            tags: structuredClone(fixtures.tagsMap),
            bookmarkTags: structuredClone(fixtures.bookmarkTagsMap),
            archivedTabs: structuredClone(fixtures.archive60.archivedTabs),
            snoozedTabs: structuredClone(fixtures.archive60.snoozedTabs),
            windowNames: { 200: 'Backend API', 201: 'Docs & PRs' },
            ...structuredClone(fixtures.wsLocalData),
        },
        'local',
        storageOnChanged
    );
    const syncArea = createStorageArea(
        {
            ...structuredClone(fixtures.wsSyncData),
        },
        'sync',
        storageOnChanged
    );
    const sessionArea = createStorageArea({}, 'session', sessionOnChanged);
    sessionArea.onChanged = sessionOnChanged;

    const i18nFallbacks = {
        cmdPaletteActionSmartGroup: 'Smart Auto-Grouping',
        cmdPaletteActionAiCleanup: 'AI Tab Cleanup',
        cmdPaletteActionPageReader: 'Page Reader & Digest',
        cmdPaletteActionNewTabRight: 'New Tab to the Right',
        cmdPaletteActionRefreshBookmarks: 'Refresh Bookmarks',
        cmdPaletteActionSettings: 'Open Settings',
        cmdPaletteActionCreateWorkspace: 'Create Workspace from Window',
        cmdPaletteActionManageWorkspaces: 'Manage Workspaces',
        cmdPaletteActionBookmarkTools: 'Bookmark Cleanup & Tags',
        cmdPaletteActionAskAi: 'Ask AI Natural Language Search',
    };

    globalThis.chrome = {
        runtime: {
            lastError: null,
            id: 'abcdefghijklmnopabcdefghijklmnop',
            getURL: (relPath) => `chrome-extension://abcdefghijklmnopabcdefghijklmnop/${String(relPath || '').replace(/^\//, '')}`,
            getManifest: () => ({ version: '1.17.1', name: 'Sidebar for Tabs & Bookmarks' }),
            onMessage: runtimeOnMessage,
            openOptionsPage: () => Promise.resolve(),
            sendMessage: async (msg) => {
                if (msg && msg.action === 'newswire:getState') {
                    return {
                        enabledAny: true,
                        lastSeenTs: Date.now(),
                        events: mockState.newswireEvents,
                    };
                }
                return { ok: true };
            },
        },
        i18n: {
            getMessage: (key, subs) => {
                if (i18nFallbacks[key]) return i18nFallbacks[key];
                if (key === 'linkedTabsTooltip') return `${Array.isArray(subs) ? subs[0] : subs || 1} linked tab(s)`;
                return '';
            },
            getUILanguage: () => 'zh-TW',
        },
        commands: {
            getAll: async () => [],
        },
        storage: {
            local: localArea,
            sync: syncArea,
            session: sessionArea,
            onChanged: storageOnChanged,
        },
        windows: {
            WINDOW_ID_CURRENT: -2,
            getCurrent: async () => ({ id: fixtures.currentWindowId, type: 'normal', incognito: false, focused: true }),
            get: async (id) => ({ id, type: 'normal', incognito: false }),
            getAll: async () => [
                { id: fixtures.currentWindowId, type: 'normal', incognito: false, tabs: fixtures.baseCurrentTabs },
                ...fixtures.otherWindowsBase,
            ],
            create: async (opts) => ({ id: 999, tabs: [{ id: 9999, url: opts?.url || '' }] }),
            update: async (id, opts) => ({ id, ...opts }),
        },
        tabs: {
            query: async (queryInfo = {}) => {
                // Shallow-clone each tab object to faithfully model Chrome's structured-clone IPC deserialization
                let pool = mockState.activeTabsPool;
                if (typeof queryInfo.windowId === 'number' && queryInfo.windowId > 0) {
                    pool = pool.filter((t) => t.windowId === queryInfo.windowId);
                }
                if (typeof queryInfo.groupId === 'number') {
                    pool = pool.filter((t) => t.groupId === queryInfo.groupId);
                }
                if (queryInfo.active === true) {
                    pool = pool.filter((t) => t.active);
                }
                return pool.map((t) => ({ ...t }));
            },
            get: async (tabId) => {
                const found = mockState.activeTabsPool.find((t) => t.id === tabId);
                return found ? { ...found } : { id: tabId, title: 'Tab', url: 'https://example.com', index: 0 };
            },
            create: async (opts) => ({ id: 8888, ...opts }),
            update: async (tabId, opts) => ({ id: tabId, ...opts }),
            remove: async () => {},
            move: async () => {},
            group: async () => 1,
            ungroup: async () => {},
            onCreated: tabsOnCreated,
            onUpdated: tabsOnUpdated,
            onRemoved: tabsOnRemoved,
            onActivated: tabsOnActivated,
            onMoved: createChromeEvent(),
            onAttached: createChromeEvent(),
            onDetached: createChromeEvent(),
        },
        tabGroups: {
            query: async () => fixtures.currentGroups.map((g) => ({ ...g })),
            update: async (id, opts) => ({ id, ...opts }),
            move: async () => {},
            onCreated: createChromeEvent(),
            onUpdated: createChromeEvent(),
            onRemoved: createChromeEvent(),
            onMoved: createChromeEvent(),
        },
        bookmarks: {
            getTree: (cb) => {
                // Supports both callback-style (apiManager) and Promise-style (stateManager.buildBookmarkCache)
                const treeClone = structuredClone(mockState.bookmarkTree);
                if (typeof cb === 'function') {
                    cb(treeClone);
                    return undefined;
                }
                return Promise.resolve(treeClone);
            },
            getSubTree: (id, cb) => {
                const findNode = (nodes) => {
                    for (const n of nodes) {
                        if (n.id === String(id)) return n;
                        if (n.children) {
                            const hit = findNode(n.children);
                            if (hit) return hit;
                        }
                    }
                    return null;
                };
                const found = findNode(mockState.bookmarkTree);
                const res = found ? [structuredClone(found)] : [];
                if (typeof cb === 'function') {
                    cb(res);
                    return undefined;
                }
                return Promise.resolve(res);
            },
            get: (id, cb) => {
                const res = [{ id: String(id), title: 'Bookmark', url: 'https://example.com' }];
                if (typeof cb === 'function') {
                    cb(res);
                    return undefined;
                }
                return Promise.resolve(res);
            },
            getChildren: (_parentId, cb) => {
                if (typeof cb === 'function') {
                    cb([]);
                    return undefined;
                }
                return Promise.resolve([]);
            },
            search: (_q, cb) => {
                if (typeof cb === 'function') {
                    cb([]);
                    return undefined;
                }
                return Promise.resolve([]);
            },
            create: async (opts) => ({ id: '99999', ...opts }),
            update: async (id, opts) => ({ id, ...opts }),
            move: async (id, opts) => ({ id, ...opts }),
            remove: (_id, cb) => {
                if (typeof cb === 'function') cb();
                return Promise.resolve();
            },
            removeTree: (_id, cb) => {
                if (typeof cb === 'function') cb();
                return Promise.resolve();
            },
            onChanged: bookmarksOnChanged,
            onCreated: bookmarksOnCreated,
            onRemoved: bookmarksOnRemoved,
            onMoved: bookmarksOnMoved,
        },
        readingList: {
            query: async (info = {}) => {
                let entries = mockState.readingListEntries;
                if (info && info.url) {
                    entries = entries.filter((e) => e.url === info.url);
                } else if (info && typeof info.hasBeenRead === 'boolean') {
                    entries = entries.filter((e) => e.hasBeenRead === info.hasBeenRead);
                }
                return entries.map((e) => ({ ...e }));
            },
            addEntry: async () => {},
            removeEntry: async () => {},
            updateEntry: async () => {},
            onEntryAdded: createChromeEvent(),
            onEntryRemoved: createChromeEvent(),
            onEntryUpdated: createChromeEvent(),
        },
    };

    // Dynamically import target ES modules AFTER JSDOM & Chrome globals are live
    const [
        elements,
        tabRenderer,
        otherWindowRenderer,
        dragDropManager,
        bookmarkRenderer,
        stateManager,
        tagManager,
        workspaceManager,
        searchManager,
        searchUI,
        searchUtils,
        dataProvider,
        spotlightController,
        newswireRenderer,
        readingListRenderer,
        archiveRenderer,
    ] = await Promise.all([
        import('../modules/ui/elements.js'),
        import('../modules/ui/tabRenderer.js'),
        import('../modules/ui/otherWindowRenderer.js'),
        import('../modules/dragDropManager.js'),
        import('../modules/ui/bookmarkRenderer.js'),
        import('../modules/stateManager.js'),
        import('../modules/bookmark/tagManager.js'),
        import('../modules/workspace/workspaceManager.js'),
        import('../modules/searchManager.js'),
        import('../modules/ui/searchUI.js'),
        import('../modules/utils/searchUtils.js'),
        import('../modules/commandPalette/dataProvider.js'),
        import('../modules/spotlight/spotlightController.js'),
        import('../modules/ui/newswireRenderer.js'),
        import('../modules/ui/readingListRenderer.js'),
        import('../modules/ui/archiveRenderer.js'),
    ]);

    // Initialize in-memory state stores identically to sidepanel.js initialize()
    await Promise.all([
        stateManager.initLinkedTabs(),
        stateManager.initWindowNames(),
        stateManager.initTabGroupingAvailability(),
        tagManager.initTags(),
        workspaceManager.initWorkspaces(),
    ]);
    await stateManager.buildBookmarkCache();

    // Mark 12 of 15 bookmark folders as expanded so 1,200-node tree renders realistic deep hierarchy
    stateManager.clearExpandedFolders();
    for (const fid of fixtures.expandedFolderIds) {
        stateManager.addExpandedFolder(fid);
    }

    // Wire search events identically to sidepanel.js
    const noop = () => {};
    document.addEventListener('refreshBookmarksRequired', () => {
        bookmarkRenderer.renderBookmarks(
            fixtures.topFolders,
            elements.bookmarkListContainer,
            '1',
            noop
        );
    });
    document.addEventListener('searchResultUpdated', (e) => {
        searchUI.updateSearchResultCount(
            e.detail.tabCount,
            e.detail.bookmarkCount,
            e.detail.pinCandidateTabIds
        );
    });
    searchManager.initialize();
    await newswireRenderer.initNewswireSection();
    spotlightController.initSpotlight();

    return {
        dom,
        document,
        window,
        domCounters,
        mockState,
        localArea,
        events: {
            runtimeOnMessage,
            tabsOnUpdated,
            bookmarksOnChanged,
        },
        modules: {
            elements,
            tabRenderer,
            otherWindowRenderer,
            dragDropManager,
            bookmarkRenderer,
            stateManager,
            tagManager,
            workspaceManager,
            searchManager,
            searchUI,
            searchUtils,
            dataProvider,
            spotlightController,
            newswireRenderer,
            readingListRenderer,
            archiveRenderer,
        },
    };
}

// Fast microtask drain (settles Promise chains like prefs.getPrefsLike without 1ms timer sleep)
async function drainMicrotasks(hops = 8) {
    for (let i = 0; i < hops; i++) {
        await Promise.resolve();
    }
}

// Settle any background debounce timers between distinct workloads (never inside timed windows)
function settleTimers(ms = 340) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// 5. Workload Definitions (W1 – W5)
// ---------------------------------------------------------------------------

function buildWorkloads(env, fixtures) {
    const { document, window, mockState, localArea, events, modules } = env;
    const {
        elements,
        tabRenderer,
        otherWindowRenderer,
        dragDropManager,
        bookmarkRenderer,
        stateManager,
        searchManager,
        searchUtils,
        dataProvider,
        readingListRenderer,
        archiveRenderer,
    } = modules;
    const noop = () => {};

    return [
        // -------------------------------------------------------------------
        // W1 — Tab & Group Re-render Storm
        // -------------------------------------------------------------------
        {
            id: 'W1',
            name: 'W1 — Tab & Group Re-render Storm',
            description:
                '200 tabs across 12 groups (initial + 30 onUpdated/onActivated ticks) + 5 other windows (80 tabs) + SortableJS init',
            weight: 1.0,
            opsPerIteration: 31,
            opsUnit: 'render ticks',
            async beforeEach() {
                tabRenderer.resetTabListeners();
                otherWindowRenderer.resetOtherWindowCaches();
                elements.tabListContainer.textContent = '';
                elements.otherWindowsList.textContent = '';
            },
            async run() {
                const initialAllWindows = [
                    {
                        id: fixtures.currentWindowId,
                        type: 'normal',
                        incognito: false,
                        focused: true,
                        tabs: fixtures.baseCurrentTabs,
                    },
                    ...fixtures.otherWindowsBase,
                ];
                const initialAllGroups = [...fixtures.currentGroups, ...fixtures.otherGroupsBase];

                // Tick 0: Cold initial render + Sortable initialization
                tabRenderer.renderTabsAndGroups(fixtures.baseCurrentTabs, fixtures.currentGroups, {
                    onAddToGroupClick: noop,
                });
                otherWindowRenderer.renderOtherWindowsSection(
                    initialAllWindows,
                    fixtures.currentWindowId,
                    initialAllGroups,
                    { currentWindowIncognito: false }
                );
                dragDropManager.initializeTabSortable(noop);

                // Ticks 1..30: Consecutive onUpdated / onActivated incremental updates
                for (let t = 0; t < 30; t++) {
                    const snap = fixtures.w1TickSnapshots[t];
                    tabRenderer.renderTabsAndGroups(snap.tabs, snap.groups, {
                        onAddToGroupClick: noop,
                    });
                    otherWindowRenderer.renderOtherWindowsSection(
                        snap.allWindows,
                        fixtures.currentWindowId,
                        snap.allGroups,
                        { currentWindowIncognito: false }
                    );
                    dragDropManager.initializeTabSortable(noop);
                }
            },
            verify() {
                const tabRows = elements.tabListContainer.querySelectorAll('.tab-item').length;
                const otherRows = elements.otherWindowsList.querySelectorAll('.tab-item').length;
                if (tabRows !== 200 || otherRows !== 80) {
                    throw new Error(`W1 sanity check failed: tabRows=${tabRows}, otherRows=${otherRows}`);
                }
            },
        },

        // -------------------------------------------------------------------
        // W2 — Bookmark Tree Re-render & Linked-Tab Lookup
        // -------------------------------------------------------------------
        {
            id: 'W2',
            name: 'W2 — Bookmark Tree Re-render & Linked-Tab Lookup',
            description:
                '1,200-node nested bookmark tree (15 folders) rendered & refreshed 10x + SortableJS + 5,000 stateManager lookups',
            weight: 1.0,
            opsPerIteration: 20,
            opsUnit: 'tree renders + 500-lookup batches',
            async beforeEach() {
                bookmarkRenderer.resetBookmarkCache();
                bookmarkRenderer.resetBookmarkListeners();
                elements.bookmarkListContainer.textContent = '';
                stateManager.clearExpandedFolders();
                for (const fid of fixtures.expandedFolderIds) {
                    stateManager.addExpandedFolder(fid);
                }
            },
            async run() {
                // 10 renders (1 initial + 9 refreshes across 1,200-node nested tree) + SortableJS bookmark init
                for (let r = 0; r < 10; r++) {
                    bookmarkRenderer.renderBookmarks(
                        fixtures.w2TreeSnapshots[r],
                        elements.bookmarkListContainer,
                        '1',
                        noop
                    );
                    dragDropManager.initializeBookmarkSortable(noop, noop);
                }

                // 5,000 stateManager linked-tab / bookmark / folder lookups
                const bmIds = fixtures.allBookmarkIds;
                const bmLen = bmIds.length;
                const fIds = fixtures.folderIds;
                const fLen = fIds.length;
                let sink = 0;
                for (let i = 0; i < 1250; i++) {
                    const bmId = bmIds[i % bmLen];
                    const tabId = 1000 + (i % 300);
                    const unlinkedTabId = 9000 + i;
                    const folderId = fIds[i % fLen];

                    const linked = stateManager.getLinkedTabsByBookmarkId(bmId);
                    const revBm = stateManager.getBookmarkIdByTabId(tabId);
                    const open = stateManager.isFolderExpanded(folderId);
                    // Background tab removal check on unlinked tab (must be fast no-op)
                    const removed = await stateManager.removeLinkedTabByTabId(unlinkedTabId);
                    sink += linked.length + (revBm ? 1 : 0) + (open ? 1 : 0) + (removed ? 1 : 0);
                }
                if (sink < 0) throw new Error('Unreachable');
            },
            verify() {
                const renderedFolders = elements.bookmarkListContainer.querySelectorAll('.bookmark-folder').length;
                const renderedBookmarks = elements.bookmarkListContainer.querySelectorAll('.bookmark-item').length;
                if (renderedFolders < 10 || renderedBookmarks < 700) {
                    throw new Error(
                        `W2 sanity check failed: folders=${renderedFolders}, bookmarks=${renderedBookmarks}`
                    );
                }
            },
        },

        // -------------------------------------------------------------------
        // W3 — Live Sidepanel Search & Idle-Search Short-Circuit
        // -------------------------------------------------------------------
        {
            id: 'W3',
            name: 'W3 — Live Sidepanel Search & Idle-Search Short-Circuit',
            description:
                '50 incremental search keystrokes (incl. multi-term & tag:dev) + 30 empty-query handleSearch() calls across full DOM',
            weight: 1.0,
            opsPerIteration: 80,
            opsUnit: 'search passes',
            async beforeEach() {
                // Ensure full populated DOM: 200 tabs + 80 other-window tabs + 1,200 bookmarks + 60 readingList + 60 archive + 150 newswire
                elements.searchBox.value = '';
                tabRenderer.renderTabsAndGroups(fixtures.baseCurrentTabs, fixtures.currentGroups, {
                    onAddToGroupClick: noop,
                });
                otherWindowRenderer.renderOtherWindowsSection(
                    [
                        {
                            id: fixtures.currentWindowId,
                            type: 'normal',
                            incognito: false,
                            focused: true,
                            tabs: fixtures.baseCurrentTabs,
                        },
                        ...fixtures.otherWindowsBase,
                    ],
                    fixtures.currentWindowId,
                    [...fixtures.currentGroups, ...fixtures.otherGroupsBase],
                    { currentWindowIncognito: false }
                );
                stateManager.clearExpandedFolders();
                for (const fid of fixtures.expandedFolderIds) {
                    stateManager.addExpandedFolder(fid);
                }
                bookmarkRenderer.renderBookmarks(
                    fixtures.topFolders,
                    elements.bookmarkListContainer,
                    '1',
                    noop
                );
                mockState.readingListEntries = fixtures.readingList60;
                readingListRenderer.renderReadingList(
                    fixtures.readingList60,
                    elements.readingListContainer,
                    noop
                );
                await drainMicrotasks();

                localArea._store.archivedTabs = structuredClone(fixtures.archive60.archivedTabs);
                localArea._store.snoozedTabs = structuredClone(fixtures.archive60.snoozedTabs);
                await archiveRenderer.refreshArchiveSection();

                events.runtimeOnMessage._emit({ type: 'newswire:cleared' });
                events.runtimeOnMessage._emit({
                    type: 'newswire:events',
                    events: fixtures.initialNewswire150,
                });
                await drainMicrotasks();
                await searchManager.handleSearch();
            },
            async run() {
                // Part A: 15 idle empty-query handleSearch() calls before typing
                elements.searchBox.value = '';
                for (let i = 0; i < 15; i++) {
                    await searchManager.handleSearch();
                }

                // Part B: 50 incremental keystrokes across all query modes (keywords, multi-term, tag:dev, domain, miss, clear)
                for (let k = 0; k < fixtures.w3Keystrokes50.length; k++) {
                    elements.searchBox.value = fixtures.w3Keystrokes50[k];
                    await searchManager.handleSearch();
                }

                // Part C: 15 idle empty-query handleSearch() calls after search is cleared
                elements.searchBox.value = '';
                for (let i = 0; i < 15; i++) {
                    await searchManager.handleSearch();
                }
            },
            verify() {
                const rlCount = elements.readingListContainer.querySelectorAll('.reading-list-item').length;
                const archCount = document.querySelectorAll('#archive-list .archive-item').length;
                const nwCount = document.querySelectorAll('#newswire-list .newswire-item').length;
                if (rlCount !== 60 || archCount !== 60 || nwCount !== 150) {
                    throw new Error(
                        `W3 sanity check failed: rl=${rlCount}, archive=${archCount}, newswire=${nwCount}`
                    );
                }
            },
        },

        // -------------------------------------------------------------------
        // W4 — Spotlight Command Palette Session Typing
        // -------------------------------------------------------------------
        {
            id: 'W4',
            name: 'W4 — Spotlight Command Palette Session Typing',
            description:
                '40 consecutive Spotlight query filter/rank passes across 1,200 bookmarks + 150 tabs + 8 workspaces + 60 reading list + actions',
            weight: 1.0,
            opsPerIteration: 40,
            opsUnit: 'spotlight queries',
            async beforeEach() {
                mockState.activeTabsPool = fixtures.spotlightTabs150;
                mockState.readingListEntries = fixtures.readingList60;
                // Trigger a tab change event before opening the session so any session-level cache refreshes cleanly once per session
                events.tabsOnUpdated._emit(1000, { title: fixtures.spotlightTabs150[0].title }, fixtures.spotlightTabs150[0]);
            },
            async run() {
                let totalGroups = 0;
                for (let i = 0; i < fixtures.w4SpotlightQueries40.length; i++) {
                    const q = fixtures.w4SpotlightQueries40[i];
                    const parsed = searchUtils.parseSearchQuery(q);
                    if (parsed.keywords.length > 0) {
                        searchUtils.matchesAnyKeyword('GitHub Pull Request Architecture', parsed.keywords);
                    }
                    const groups = await dataProvider.searchAll(q);
                    totalGroups += groups.length;
                }

                // Exercise 20 keyboard selection moves (ArrowDown / ArrowUp) in Spotlight popup UI
                const spotlightInput = document.getElementById('spotlight-input');
                if (spotlightInput) {
                    for (let k = 0; k < 14; k++) {
                        spotlightInput.dispatchEvent(
                            new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
                        );
                    }
                    for (let k = 0; k < 6; k++) {
                        spotlightInput.dispatchEvent(
                            new window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })
                        );
                    }
                }
                if (totalGroups === 0) {
                    throw new Error('W4 sanity check failed: Spotlight returned zero result groups across 40 queries');
                }
            },
            verify() {},
        },

        // -------------------------------------------------------------------
        // W5 — High-Frequency Stream & List Updates
        // -------------------------------------------------------------------
        {
            id: 'W5',
            name: 'W5 — High-Frequency Stream & List Updates',
            description:
                'Prepending/updating 200 newswireRenderer events + re-rendering 100 readingListRenderer & 100 archiveRenderer items',
            weight: 1.0,
            opsPerIteration: 32,
            opsUnit: 'stream/list batches',
            async beforeEach() {
                elements.searchBox.value = '';
                events.runtimeOnMessage._emit({ type: 'newswire:cleared' });
                events.runtimeOnMessage._emit({
                    type: 'newswire:events',
                    events: fixtures.initialNewswire150,
                });
                elements.readingListContainer.textContent = '';
                const archList = document.getElementById('archive-list');
                if (archList) archList.textContent = '';
                await drainMicrotasks();
            },
            async run() {
                // 1. Prepend 200 newswire events across 20 live bursts (pushes 150 -> 350, exercising 300-row cap trim) + 20 read updates
                for (let b = 0; b < fixtures.w5NewswireBursts.length; b++) {
                    const burst = fixtures.w5NewswireBursts[b];
                    events.runtimeOnMessage._emit({ type: 'newswire:events', events: burst });
                    events.runtimeOnMessage._emit({ type: 'newswire:read', id: burst[0].id });
                }
                await drainMicrotasks();

                // 2. Render & incrementally update 100 Reading List items across 6 passes
                for (let r = 0; r < fixtures.w5ReadingListSnapshots.length; r++) {
                    const entries = fixtures.w5ReadingListSnapshots[r];
                    mockState.readingListEntries = entries;
                    readingListRenderer.renderReadingList(entries, elements.readingListContainer, noop);
                    await drainMicrotasks();
                }

                // 3. Render & incrementally update 100 Archive/Snooze items across 6 passes
                for (let r = 0; r < fixtures.w5ArchiveSnapshots.length; r++) {
                    const snap = fixtures.w5ArchiveSnapshots[r];
                    localArea._store.archivedTabs = snap.archivedTabs;
                    localArea._store.snoozedTabs = snap.snoozedTabs;
                    await archiveRenderer.refreshArchiveSection();
                }
            },
            verify() {
                const nwRows = document.querySelectorAll('#newswire-list .newswire-item').length;
                const rlRows = elements.readingListContainer.querySelectorAll('.reading-list-item').length;
                const archRows = document.querySelectorAll('#archive-list .archive-item').length;
                if (nwRows !== 300 || rlRows !== 100 || archRows !== 100) {
                    throw new Error(
                        `W5 sanity check failed: newswire=${nwRows} (expected 300), rl=${rlRows} (expected 100), archive=${archRows} (expected 100)`
                    );
                }
            },
        },
    ];
}

// ---------------------------------------------------------------------------
// 6. Statistical Aggregation, Formatting & Comparison Engine
// ---------------------------------------------------------------------------

function computeStats(samplesMs, opsPerIteration, domSnapshots) {
    const sorted = [...samplesMs].sort((a, b) => a - b);
    const n = sorted.length;
    const mid = Math.floor(n / 2);
    const medianMs = n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    const p95Idx = Math.min(n - 1, Math.ceil(n * 0.95) - 1);
    const p95Ms = sorted[p95Idx];
    const minMs = sorted[0];
    const maxMs = sorted[n - 1];
    const meanMs = sorted.reduce((acc, v) => acc + v, 0) / n;
    const variance = sorted.reduce((acc, v) => acc + (v - meanMs) ** 2, 0) / n;
    const stdDevMs = Math.sqrt(variance);

    const opsPerSec = (opsPerIteration * 1000) / medianMs;
    const iterationsPerSec = 1000 / medianMs;

    // Median DOM allocation count across iterations
    const sortedNodes = domSnapshots.map((d) => d.domNodesCreated).sort((a, b) => a - b);
    const sortedHtml = domSnapshots.map((d) => d.innerHtmlWrites).sort((a, b) => a - b);
    const sortedMut = domSnapshots.map((d) => d.domMutations).sort((a, b) => a - b);

    return {
        medianMs: round(medianMs, 3),
        p95Ms: round(p95Ms, 3),
        meanMs: round(meanMs, 3),
        minMs: round(minMs, 3),
        maxMs: round(maxMs, 3),
        stdDevMs: round(stdDevMs, 3),
        opsPerSec: round(opsPerSec, 2),
        iterationsPerSec: round(iterationsPerSec, 2),
        domNodesCreated: sortedNodes[mid],
        innerHtmlWrites: sortedHtml[mid],
        domMutations: sortedMut[mid],
        samplesMs: samplesMs.map((v) => round(v, 3)),
    };
}

function computeOverallSummary(workloadResults) {
    let totalMedianMs = 0;
    let totalP95Ms = 0;
    let totalDomNodesCreated = 0;
    let totalInnerHtmlWrites = 0;
    let totalDomMutations = 0;
    let weightSum = 0;
    let weightedLogOpsSum = 0;
    let weightedLogMsSum = 0;

    for (const w of workloadResults) {
        const weight = w.weight || 1.0;
        totalMedianMs += w.medianMs;
        totalP95Ms += w.p95Ms;
        totalDomNodesCreated += w.domNodesCreated;
        totalInnerHtmlWrites += w.innerHtmlWrites;
        totalDomMutations += w.domMutations;
        weightSum += weight;
        weightedLogOpsSum += weight * Math.log(w.opsPerSec);
        weightedLogMsSum += weight * Math.log(w.medianMs);
    }

    const weightedGeoMeanOpsPerSec = Math.exp(weightedLogOpsSum / weightSum);
    const weightedGeoMeanMs = Math.exp(weightedLogMsSum / weightSum);

    return {
        totalMedianMs: round(totalMedianMs, 3),
        totalP95Ms: round(totalP95Ms, 3),
        weightedGeoMeanOpsPerSec: round(weightedGeoMeanOpsPerSec, 2),
        weightedGeoMeanMs: round(weightedGeoMeanMs, 3),
        totalDomNodesCreated,
        totalInnerHtmlWrites,
        totalDomMutations,
    };
}

function buildComparison(baselineReport, currentReport) {
    const baseMap = new Map((baselineReport.workloads || []).map((w) => [w.id, w]));
    const perWorkload = [];

    for (const cur of currentReport.workloads) {
        const base = baseMap.get(cur.id);
        if (!base) continue;

        const speedupMultiplier = base.medianMs / cur.medianMs;
        const throughputGainPct = (speedupMultiplier - 1) * 100;
        const latencyReductionPct = ((base.medianMs - cur.medianMs) / base.medianMs) * 100;
        const domNodesReductionPct =
            base.domNodesCreated > 0
                ? ((base.domNodesCreated - cur.domNodesCreated) / base.domNodesCreated) * 100
                : 0;
        const domMutationsReductionPct =
            base.domMutations > 0
                ? ((base.domMutations - cur.domMutations) / base.domMutations) * 100
                : 0;

        perWorkload.push({
            id: cur.id,
            name: cur.name,
            baselineMedianMs: base.medianMs,
            afterMedianMs: cur.medianMs,
            baselineP95Ms: base.p95Ms,
            afterP95Ms: cur.p95Ms,
            baselineOpsPerSec: base.opsPerSec,
            afterOpsPerSec: cur.opsPerSec,
            speedupMultiplier: round(speedupMultiplier, 2),
            throughputGainPct: round(throughputGainPct, 2),
            latencyReductionPct: round(latencyReductionPct, 2),
            baselineDomNodesCreated: base.domNodesCreated,
            afterDomNodesCreated: cur.domNodesCreated,
            domNodesReductionPct: round(domNodesReductionPct, 2),
            baselineDomMutations: base.domMutations,
            afterDomMutations: cur.domMutations,
            domMutationsReductionPct: round(domMutationsReductionPct, 2),
        });
    }

    const bSum = baselineReport.summary;
    const cSum = currentReport.summary;

    const totalTimeMultiplier = bSum.totalMedianMs / cSum.totalMedianMs;
    const totalThroughputGainPct = (totalTimeMultiplier - 1) * 100;
    const totalLatencyReductionPct =
        ((bSum.totalMedianMs - cSum.totalMedianMs) / bSum.totalMedianMs) * 100;

    const geoMeanMultiplier = cSum.weightedGeoMeanOpsPerSec / bSum.weightedGeoMeanOpsPerSec;
    const geoMeanThroughputGainPct = (geoMeanMultiplier - 1) * 100;
    const geoMeanLatencyReductionPct = (1 - 1 / geoMeanMultiplier) * 100;

    const totalDomNodesReductionPct =
        bSum.totalDomNodesCreated > 0
            ? ((bSum.totalDomNodesCreated - cSum.totalDomNodesCreated) / bSum.totalDomNodesCreated) * 100
            : 0;
    const totalDomMutationsReductionPct =
        bSum.totalDomMutations > 0
            ? ((bSum.totalDomMutations - cSum.totalDomMutations) / bSum.totalDomMutations) * 100
            : 0;

    return {
        baselineGit: baselineReport.git || null,
        afterGit: currentReport.git || null,
        workloads: perWorkload,
        overall: {
            baselineTotalMedianMs: bSum.totalMedianMs,
            afterTotalMedianMs: cSum.totalMedianMs,
            totalSpeedupMultiplier: round(totalTimeMultiplier, 2),
            totalThroughputGainPct: round(totalThroughputGainPct, 2),
            totalLatencyReductionPct: round(totalLatencyReductionPct, 2),
            baselineGeoMeanOpsPerSec: bSum.weightedGeoMeanOpsPerSec,
            afterGeoMeanOpsPerSec: cSum.weightedGeoMeanOpsPerSec,
            geoMeanSpeedupMultiplier: round(geoMeanMultiplier, 2),
            geoMeanThroughputGainPct: round(geoMeanThroughputGainPct, 2),
            geoMeanLatencyReductionPct: round(geoMeanLatencyReductionPct, 2),
            baselineTotalDomNodesCreated: bSum.totalDomNodesCreated,
            afterTotalDomNodesCreated: cSum.totalDomNodesCreated,
            totalDomNodesReductionPct: round(totalDomNodesReductionPct, 2),
            baselineTotalDomMutations: bSum.totalDomMutations,
            afterTotalDomMutations: cSum.totalDomMutations,
            totalDomMutationsReductionPct: round(totalDomMutationsReductionPct, 2),
        },
    };
}

function round(val, decimals = 2) {
    const f = 10 ** decimals;
    return Math.round(val * f) / f;
}

function fmtSignedPct(pct) {
    const sign = pct >= 0 ? '+' : '';
    return `${sign}${pct.toFixed(1)}%`;
}

function fmtReductionPct(reductionPct) {
    if (Math.abs(reductionPct) < 0.05) return '0.0%';
    return reductionPct >= 0 ? `-${reductionPct.toFixed(1)}%` : `+${Math.abs(reductionPct).toFixed(1)}%`;
}

function getGitMetadata() {
    try {
        const commit = execSync('git rev-parse --short HEAD', { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'ignore'] })
            .toString()
            .trim();
        const branch = execSync('git rev-parse --abbrev-ref HEAD', { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'ignore'] })
            .toString()
            .trim();
        return { branch, commit };
    } catch {
        return { branch: 'unknown', commit: 'unknown' };
    }
}

function printBenchmarkReport(report) {
    console.log('\n========================================================================================');
    console.log(` Arc-like Chrome Sidebar — JSDOM Hot-Path Benchmark (${report.git.branch} @ ${report.git.commit})`);
    console.log(` Node ${report.environment.nodeVersion} | ${report.environment.platform}-${report.environment.arch} | Warmup=${report.environment.warmupIterations}, Iterations=${report.environment.measuredIterations}`);
    console.log('========================================================================================');
    console.log(
        [
            'Workload'.padEnd(46),
            'Median (ms)'.padStart(12),
            'P95 (ms)'.padStart(10),
            'Ops/sec'.padStart(11),
            'DOM Nodes'.padStart(11),
            'DOM Mut'.padStart(10),
        ].join(' | ')
    );
    console.log('-'.repeat(115));

    for (const w of report.workloads) {
        console.log(
            [
                w.name.slice(0, 46).padEnd(46),
                w.medianMs.toFixed(2).padStart(12),
                w.p95Ms.toFixed(2).padStart(10),
                w.opsPerSec.toFixed(1).padStart(11),
                String(w.domNodesCreated).padStart(11),
                String(w.domMutations).padStart(10),
            ].join(' | ')
        );
    }

    console.log('-'.repeat(115));
    console.log(
        [
            'TOTAL / WEIGHTED GEOMEAN'.padEnd(46),
            report.summary.totalMedianMs.toFixed(2).padStart(12),
            report.summary.totalP95Ms.toFixed(2).padStart(10),
            report.summary.weightedGeoMeanOpsPerSec.toFixed(1).padStart(11),
            String(report.summary.totalDomNodesCreated).padStart(11),
            String(report.summary.totalDomMutations).padStart(10),
        ].join(' | ')
    );
    console.log('========================================================================================\n');
}

function printComparisonReport(comparison) {
    console.log('================================================================================================================');
    console.log(
        ` BEFORE vs AFTER PERFORMANCE COMPARISON (${comparison.baselineGit?.commit || 'baseline'} -> ${comparison.afterGit?.commit || 'after'})`
    );
    console.log('================================================================================================================');
    console.log(
        [
            'Workload'.padEnd(42),
            'Before ms'.padStart(10),
            'After ms'.padStart(10),
            'Speedup %'.padStart(11),
            'Multiplier'.padStart(10),
            'Lat. Red %'.padStart(10),
            'DOM Nodes (B -> A)'.padStart(20),
        ].join(' | ')
    );
    console.log('-'.repeat(131));

    for (const w of comparison.workloads) {
        const domLabel = `${w.baselineDomNodesCreated} -> ${w.afterDomNodesCreated}`;
        console.log(
            [
                w.name.slice(0, 42).padEnd(42),
                w.baselineMedianMs.toFixed(2).padStart(10),
                w.afterMedianMs.toFixed(2).padStart(10),
                fmtSignedPct(w.throughputGainPct).padStart(11),
                `${w.speedupMultiplier.toFixed(2)}x`.padStart(10),
                fmtReductionPct(w.latencyReductionPct).padStart(10),
                domLabel.padStart(20),
            ].join(' | ')
        );
    }

    console.log('-'.repeat(131));
    const ov = comparison.overall;
    console.log(
        [
            'TOTAL WORKLOAD TIME'.padEnd(42),
            ov.baselineTotalMedianMs.toFixed(2).padStart(10),
            ov.afterTotalMedianMs.toFixed(2).padStart(10),
            fmtSignedPct(ov.totalThroughputGainPct).padStart(11),
            `${ov.totalSpeedupMultiplier.toFixed(2)}x`.padStart(10),
            fmtReductionPct(ov.totalLatencyReductionPct).padStart(10),
            `${ov.baselineTotalDomNodesCreated} -> ${ov.afterTotalDomNodesCreated}`.padStart(20),
        ].join(' | ')
    );
    console.log(
        [
            'WEIGHTED GEOMEAN THROUGHPUT (ops/sec)'.padEnd(42),
            ov.baselineGeoMeanOpsPerSec.toFixed(1).padStart(10),
            ov.afterGeoMeanOpsPerSec.toFixed(1).padStart(10),
            fmtSignedPct(ov.geoMeanThroughputGainPct).padStart(11),
            `${ov.geoMeanSpeedupMultiplier.toFixed(2)}x`.padStart(10),
            fmtReductionPct(ov.geoMeanLatencyReductionPct).padStart(10),
            `${fmtReductionPct(ov.totalDomNodesReductionPct)} nodes`.padStart(20),
        ].join(' | ')
    );
    console.log('================================================================================================================\n');
}

// ---------------------------------------------------------------------------
// 7. Main Execution
// ---------------------------------------------------------------------------

async function main() {
    const opts = parseArgs(process.argv);
    const { JSDOM } = await loadJsdom();

    const baseNow = Date.now();
    const fixtures = buildFixtures(baseNow);
    const env = await setupBenchEnvironment(JSDOM, fixtures);
    const workloads = buildWorkloads(env, fixtures);

    const workloadResults = [];

    for (const workload of workloads) {
        // Settle any trailing debounce timers from previous workload
        await settleTimers(340);

        // Warm-up passes (JIT compilation & IC stabilization)
        for (let w = 0; w < opts.warmup; w++) {
            await workload.beforeEach();
            await workload.run();
            if (w === 0 && workload.verify) {
                workload.verify();
            }
        }

        const samplesMs = [];
        const domSnapshots = [];

        // Measured iterations
        for (let iter = 0; iter < opts.iterations; iter++) {
            await workload.beforeEach();
            if (globalThis.gc) globalThis.gc();

            env.domCounters.reset();
            const t0 = performance.now();
            await workload.run();
            const elapsedMs = performance.now() - t0;

            samplesMs.push(elapsedMs);
            domSnapshots.push(env.domCounters.snapshot());
        }

        const stats = computeStats(samplesMs, workload.opsPerIteration, domSnapshots);
        workloadResults.push({
            id: workload.id,
            name: workload.name,
            description: workload.description,
            weight: workload.weight,
            opsPerIteration: workload.opsPerIteration,
            opsUnit: workload.opsUnit,
            ...stats,
        });
    }

    const summary = computeOverallSummary(workloadResults);
    const workloadsById = Object.fromEntries(workloadResults.map((w) => [w.id, w]));

    const report = {
        benchmarkVersion: '1.0.0',
        timestamp: new Date().toISOString(),
        git: getGitMetadata(),
        environment: {
            nodeVersion: process.version,
            platform: process.platform,
            arch: process.arch,
            cpuModel: os.cpus()[0]?.model || 'unknown',
            warmupIterations: opts.warmup,
            measuredIterations: opts.iterations,
        },
        workloads: workloadResults,
        workloadsById,
        summary,
    };

    printBenchmarkReport(report);

    if (opts.comparePath) {
        const resolvedCompare = path.resolve(process.cwd(), opts.comparePath);
        const baselineReport = JSON.parse(fs.readFileSync(resolvedCompare, 'utf8'));
        const comparison = buildComparison(baselineReport, report);
        report.comparison = comparison;
        printComparisonReport(comparison);
    }

    if (opts.jsonOut) {
        const resolvedOut = path.resolve(process.cwd(), opts.jsonOut);
        fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
        fs.writeFileSync(resolvedOut, JSON.stringify(report, null, 2) + '\n', 'utf8');
        console.log(`Saved benchmark JSON report to: ${resolvedOut}`);
    }

    // Close JSDOM window timers cleanly so Node exits immediately
    await settleTimers(340);
    env.window.close();
}

main().catch((err) => {
    console.error('[perf-benchmark] Fatal error:', err);
    process.exit(1);
});

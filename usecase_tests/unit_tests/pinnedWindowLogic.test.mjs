import {
    selectPinWorkingSetTabs,
    resolveMergeTarget,
    sanitizePinnedGroupTitle,
    formatWindowPickerLabel,
} from '../../modules/window/pinnedWindowLogic.js';

describe('pinnedWindowLogic.selectPinWorkingSetTabs', () => {
    it('extracts visible non-pinned tabs in index order and excludes Chrome native pinned tabs (FR-1.01 / FR-1.02)', () => {
        const tabs = [
            { id: 1, index: 0, pinned: true },   // matches search, but native pinned -> excluded
            { id: 2, index: 1, pinned: false },  // matches search
            { id: 3, index: 2, pinned: false },  // non-matching tab left in origin window
            { id: 4, index: 3, pinned: false },  // matches search (or search-exempt)
        ];
        const res = selectPinWorkingSetTabs(tabs, new Set([1, 2, 4]));
        expect(res).toEqual({
            tabIdsToExtract: [2, 4],
            canExtract: true,
            remainingCount: 2, // tab 1 (pinned) + tab 3
        });
    });

    it('includes non-pinned Split View peers when one side matches (FR-1.03)', () => {
        const tabs = [
            { id: 10, index: 0, pinned: false },
            { id: 11, index: 1, pinned: false, splitViewId: 77 }, // visible hit
            { id: 12, index: 2, pinned: false, splitViewId: 77 }, // split peer (not in visibleSet)
        ];
        const res = selectPinWorkingSetTabs(tabs, new Set([11]));
        expect(res).toEqual({
            tabIdsToExtract: [11, 12],
            canExtract: true,
            remainingCount: 1,
        });
    });

    it('disables extraction when every tab in the window would be moved out (remainingCount === 0)', () => {
        const tabs = [
            { id: 21, index: 0, pinned: false },
            { id: 22, index: 1, pinned: false },
        ];
        const res = selectPinWorkingSetTabs(tabs, new Set([21, 22]));
        expect(res.canExtract).toBe(false);
        expect(res.remainingCount).toBe(0);
    });

    it('disables extraction when no non-pinned tabs match', () => {
        const tabs = [
            { id: 31, index: 0, pinned: true },
            { id: 32, index: 1, pinned: false },
        ];
        expect(selectPinWorkingSetTabs(tabs, new Set([31])).canExtract).toBe(false);
        expect(selectPinWorkingSetTabs([], new Set([1])).canExtract).toBe(false);
    });
});

describe('pinnedWindowLogic.resolveMergeTarget', () => {
    it('routes directly to originWindowId when still alive and matching incognito', () => {
        const openWindows = [
            { id: 100, type: 'normal', incognito: false },
            { id: 200, type: 'normal', incognito: false },
            { id: 300, type: 'normal', incognito: false },
        ];
        expect(resolveMergeTarget({ query: 'react', originWindowId: 200 }, 300, openWindows, false))
            .toEqual({ mode: 'direct', targetWindowId: 200 });
    });

    it('falls back directly to the sole remaining normal window if originWindowId was closed', () => {
        const openWindows = [
            { id: 150, type: 'normal', incognito: false },
            { id: 300, type: 'normal', incognito: false },
            { id: 999, type: 'popup', incognito: false }, // Spotlight popup ignored
        ];
        expect(resolveMergeTarget({ query: 'react', originWindowId: 100 }, 300, openWindows, false))
            .toEqual({ mode: 'direct', targetWindowId: 150 });
    });

    it('returns pick mode when originWindowId was closed and 2+ normal windows exist', () => {
        const openWindows = [
            { id: 150, type: 'normal', incognito: false },
            { id: 160, type: 'normal', incognito: false },
            { id: 300, type: 'normal', incognito: false },
        ];
        const res = resolveMergeTarget({ query: 'react', originWindowId: 100 }, 300, openWindows, false);
        expect(res.mode).toBe('pick');
        expect(res.candidates.map(w => w.id)).toEqual([150, 160]);
    });

    it('never crosses incognito boundary and returns none when no eligible window remains', () => {
        const openWindows = [
            { id: 100, type: 'normal', incognito: true },
            { id: 300, type: 'normal', incognito: false },
        ];
        expect(resolveMergeTarget({ query: 'react', originWindowId: 100 }, 300, openWindows, false))
            .toEqual({ mode: 'none' });
    });
});

describe('pinnedWindowLogic formatting helpers', () => {
    it('sanitizes and caps group titles', () => {
        expect(sanitizePinnedGroupTitle('  react hooks  ')).toBe('react hooks');
        expect(sanitizePinnedGroupTitle('x'.repeat(90))).toHaveLength(60);
        expect(sanitizePinnedGroupTitle(null)).toBe('');
    });

    it('formats window picker labels with precedence customName > pinnedQuery > workspaceName > fallback', () => {
        const win = { id: 10, tabs: [{}, {}, {}] };
        expect(formatWindowPickerLabel(win, 0, {
            customName: 'My Custom',
            pinnedQuery: 'react',
            workspaceName: 'Work',
        })).toBe('My Custom (3)');

        expect(formatWindowPickerLabel(win, 0, {
            pinnedQuery: 'react',
            workspaceName: 'Work',
        })).toBe('📌 react (3)');

        expect(formatWindowPickerLabel(win, 1, {
            workspaceName: 'Work',
        })).toBe('Work (3)');

        expect(formatWindowPickerLabel(win, 1, {
            fallbackPrefix: '視窗',
        })).toBe('視窗 2 (3)');
    });
});

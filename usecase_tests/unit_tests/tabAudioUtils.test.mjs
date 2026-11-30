import { getTabAudioState, hasPlayingAudio } from '../../modules/utils/tabAudioUtils.js';

describe('tabAudioUtils.getTabAudioState', () => {
    it('returns silent for null/undefined or plain tab without audio', () => {
        expect(getTabAudioState(null)).toBe('silent');
        expect(getTabAudioState(undefined)).toBe('silent');
        expect(getTabAudioState({})).toBe('silent');
        expect(getTabAudioState({ audible: false, mutedInfo: { muted: false } })).toBe('silent');
    });

    it('returns playing when audible is true and not muted', () => {
        expect(getTabAudioState({ audible: true })).toBe('playing');
        expect(getTabAudioState({ audible: true, mutedInfo: { muted: false } })).toBe('playing');
    });

    it('prioritizes muted over audible so paused/audible muted tabs remain unmutable', () => {
        expect(getTabAudioState({ audible: true, mutedInfo: { muted: true } })).toBe('muted');
        expect(getTabAudioState({ audible: false, mutedInfo: { muted: true } })).toBe('muted');
    });
});

describe('tabAudioUtils.hasPlayingAudio', () => {
    it('returns false for empty, null, or all-silent/muted tab collections', () => {
        expect(hasPlayingAudio(null)).toBe(false);
        expect(hasPlayingAudio([])).toBe(false);
        expect(hasPlayingAudio([
            { audible: false },
            { audible: true, mutedInfo: { muted: true } },
            { audible: false, mutedInfo: { muted: true } },
        ])).toBe(false);
    });

    it('returns true as soon as at least one tab is actively playing unmuted audio', () => {
        expect(hasPlayingAudio([
            { audible: false },
            { audible: true, mutedInfo: { muted: false } },
        ])).toBe(true);
    });
});

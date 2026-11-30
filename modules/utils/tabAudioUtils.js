/**
 * Pure audio-state helpers for Chrome tab objects.
 * Zero DOM / chrome.* dependencies so unit tests can import directly in Node.
 */

/**
 * Resolves the audio indicator state for a Chrome tab.
 * Precedence: muted > playing > silent.
 * Keeping 'muted' visible even when playback pauses lets the user see why a tab
 * produces no sound and unmute it with a single click.
 *
 * @param {{audible?: boolean, mutedInfo?: {muted?: boolean}}|null|undefined} tab
 * @returns {'playing'|'muted'|'silent'}
 */
export function getTabAudioState(tab) {
    if (!tab) return 'silent';
    if (tab.mutedInfo && tab.mutedInfo.muted === true) return 'muted';
    if (tab.audible === true) return 'playing';
    return 'silent';
}

/**
 * Returns true if any tab in the collection is actively outputting unmuted audio.
 * Used to surface a speaker badge on collapsed tab groups and collapsed window rows.
 *
 * @param {Iterable<{audible?: boolean, mutedInfo?: {muted?: boolean}}>|null|undefined} tabs
 * @returns {boolean}
 */
export function hasPlayingAudio(tabs) {
    if (!tabs) return false;
    for (const tab of tabs) {
        if (getTabAudioState(tab) === 'playing') return true;
    }
    return false;
}

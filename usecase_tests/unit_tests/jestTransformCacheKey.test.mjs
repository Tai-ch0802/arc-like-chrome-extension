// Jest transform-cache guard. When a transformer defines getCacheKey, Jest keys
// its on-disk transform cache on that value alone, not on the file's contents.
// The key used to be `${filename}:${src.length}:${src.slice(0, 64)}`, so an edit
// that kept a file's length and first 64 characters (toBe(2) → toBe(3)) reused
// the stale compiled output: a false green on the self-hosted CI runner, whose
// cache and rootDir persist between jobs. Same trap for a changed Jest config,
// and for --coverage runs (Jest instruments after process() and caches that).
import transformer from '../../jest.esbuild-transform.cjs';

const FILE = '/repo/usecase_tests/unit_tests/demo.test.mjs';
const HEADER = '// a header comment that is longer than sixty-four characters in total\n';
const SRC = `${HEADER}test('v', () => { expect(1 + 1).toBe(2); });\n`;
const EDITED = `${HEADER}test('v', () => { expect(1 + 1).toBe(3); });\n`;
const OPTS = { configString: '{"rootDir":"/repo"}', instrument: false };

const key = (src = SRC, opts = OPTS) => transformer.getCacheKey(src, FILE, opts);

describe('jest.esbuild-transform getCacheKey', () => {
    test('is the same for identical input', () => {
        expect(key()).toBe(key());
    });

    test('changes when an edit keeps the length and first 64 chars', () => {
        expect(EDITED).toHaveLength(SRC.length);
        expect(EDITED.slice(0, 64)).toBe(SRC.slice(0, 64));
        expect(key(EDITED)).not.toBe(key());
    });

    test.each([
        ['the Jest config', { ...OPTS, configString: '{"rootDir":"/other"}' }],
        ['coverage instrumentation', { ...OPTS, instrument: true }],
    ])('changes with %s', (_, opts) => {
        expect(key(SRC, opts)).not.toBe(key());
    });
});

/**
 * @fileoverview Pure search helpers, compiled query plans, and highlight interval
 * computation (zero DOM, zero Chrome API dependencies).
 * @module searchUtils
 */

const REGEXP_SPECIAL_RE = /[.*+?^${}()|[\]\\]/g;
const TAG_TOKEN_TEST_RE = /(?:^|\s)tag[:：]/i;
const TAG_TOKEN_EXTRACT_RE = /(^|\s)tag[:：]"([^"]*)"|(^|\s)tag[:：](\S+)/gi;

const DOMAIN_CACHE_MAX = 4096;
/** @type {Map<string, string>} */
const domainCache = new Map();

const QUERY_PLAN_CACHE_MAX = 128;
/** @type {Map<string, CompiledQueryPlan>} */
const queryPlanCache = new Map();

/** @type {WeakMap<RegExp, RegExp>} */
const globalRegexCache = new WeakMap();

/**
 * @typedef {Object} CompiledQueryPlan
 * @property {string} raw
 * @property {string} trimmed
 * @property {string} lowerQuery
 * @property {readonly string[]} keywords
 * @property {readonly string[]} uniqueKeywords
 * @property {readonly string[]} tags
 * @property {boolean} filterPanelSections
 * @property {boolean} isEmpty
 * @property {boolean} hasKeywords
 * @property {boolean} hasTags
 * @property {RegExp[]} regexes
 * @property {RegExp|null} combinedRegex
 * @property {string} highlightKey
 */

const EMPTY_FROZEN_ARRAY = Object.freeze([]);
/** @type {CompiledQueryPlan} */
const EMPTY_QUERY_PLAN = Object.freeze({
    raw: '',
    trimmed: '',
    lowerQuery: '',
    keywords: EMPTY_FROZEN_ARRAY,
    uniqueKeywords: EMPTY_FROZEN_ARRAY,
    tags: EMPTY_FROZEN_ARRAY,
    filterPanelSections: true,
    isEmpty: true,
    hasKeywords: false,
    hasTags: false,
    regexes: [],
    bookmarkHighlightRegexes: EMPTY_FROZEN_ARRAY,
    canUseCombinedForHighlight: true,
    combinedRegex: null,
    highlightKey: '',
});

/**
 * Escapes RegExp metacharacters so user keywords match literally.
 * @param {string} str
 * @returns {string}
 */
export function escapeRegExp(str) {
    if (typeof str !== 'string' || str.length === 0) return '';
    return str.replace(REGEXP_SPECIAL_RE, '\\$&');
}

/**
 * Fast OR matcher when both haystack and keywords are already lowercased.
 * @param {string} lowerText
 * @param {readonly string[]} lowerKeywords
 * @returns {boolean}
 */
export function matchesLowerKeywords(lowerText, lowerKeywords) {
    const len = lowerKeywords.length;
    if (len === 0) return true;
    if (!lowerText) return false;
    if (len === 1) return lowerText.includes(lowerKeywords[0]);
    for (let i = 0; i < len; i++) {
        if (lowerText.includes(lowerKeywords[i])) return true;
    }
    return false;
}

/**
 * Multi-keyword substring check (OR semantics).
 * Preserves full defensive type-handling for external callers and tests.
 * @param {string} text
 * @param {string[]|string|any} keywords
 * @returns {boolean}
 */
export function matchesAnyKeyword(text, keywords) {
    if (typeof text !== 'string') return false;

    if (Array.isArray(keywords)) {
        const len = keywords.length;
        if (len === 0) return true;
        let hasValidKeyword = false;
        let lowerText = null;
        for (let i = 0; i < len; i++) {
            const k = keywords[i];
            if (typeof k === 'string' && k.length > 0) {
                hasValidKeyword = true;
                if (lowerText === null) lowerText = text.toLowerCase();
                if (lowerText.includes(k.toLowerCase())) return true;
            }
        }
        return !hasValidKeyword;
    }

    if (typeof keywords === 'string') {
        const trimmed = keywords.trim();
        if (trimmed.length === 0) return true;
        const parts = trimmed.toLowerCase().split(/\s+/);
        return matchesLowerKeywords(text.toLowerCase(), parts);
    }

    return true;
}

/**
 * Extracts hostname from a URL with bounded LRU memoization to avoid
 * repeated URL parsing across thousands of rows on every keystroke.
 * @param {string} url
 * @returns {string}
 */
export function extractDomain(url) {
    if (!url || typeof url !== 'string') return '';
    const cached = domainCache.get(url);
    if (cached !== undefined) {
        return cached;
    }

    let domain = '';
    try {
        domain = new URL(url).hostname;
    } catch {
        const match = url.match(/^(?:https?:\/\/)?([^/:?#]+)/);
        domain = match ? match[1] : '';
    }

    if (domainCache.size >= DOMAIN_CACHE_MAX) {
        const oldestKey = domainCache.keys().next().value;
        domainCache.delete(oldestKey);
    }
    domainCache.set(url, domain);
    return domain;
}

/**
 * Internal raw parser for search queries without array-cloning overhead.
 * @param {string} trimmed
 * @returns {{keywords: string[], tags: string[]}}
 */
function parseTrimmedQuery(trimmed) {
    if (trimmed.length === 0) {
        return { keywords: [], tags: [] };
    }

    if (!TAG_TOKEN_TEST_RE.test(trimmed)) {
        return {
            keywords: trimmed.toLowerCase().split(/\s+/).filter(Boolean),
            tags: [],
        };
    }

    const tags = [];
    TAG_TOKEN_EXTRACT_RE.lastIndex = 0;
    const rest = trimmed.replace(
        TAG_TOKEN_EXTRACT_RE,
        (_, _sep1, quoted, _sep2, bare) => {
            const name = (quoted !== undefined ? quoted : bare).trim().toLowerCase();
            if (name) tags.push(name);
            return ' ';
        }
    );
    const keywords = rest.toLowerCase().split(/\s+/).filter((k) => k.length > 0);
    return { keywords, tags };
}

/**
 * Checks whether any pair of lowercase literal keywords could partially overlap
 * in a target string (which would make single-pass alternation differ from
 * unioned multi-pass interval merging, e.g. 'ab' + 'bc' on 'abc').
 * @param {readonly string[]} kws
 * @returns {boolean}
 */
function keywordsCanPartiallyOverlap(kws) {
    const n = kws.length;
    if (n <= 1) return false;
    for (let i = 0; i < n; i++) {
        const a = kws[i];
        for (let j = 0; j < n; j++) {
            if (i === j) continue;
            const b = kws[j];
            // If b is contained inside a (not strictly at index 0 with equal length),
            // or a non-empty proper suffix of a matches a prefix of b, intervals can overlap.
            if (a.length >= b.length && a.indexOf(b, 1) !== -1) {
                return true;
            }
            const maxOverlap = Math.min(a.length, b.length) - 1;
            for (let len = 1; len <= maxOverlap; len++) {
                if (a.endsWith(b.slice(0, len))) {
                    return true;
                }
            }
        }
    }
    return false;
}

/**
 * Compiles and memoizes an immutable query execution plan (parsed tokens,
 * scope, deduplicated pre-compiled RegExps, and single-pass alternation RegExp).
 * @param {string} rawQuery
 * @returns {CompiledQueryPlan}
 */
export function compileSearchQueryPlan(rawQuery) {
    if (typeof rawQuery !== 'string') return EMPTY_QUERY_PLAN;
    const trimmed = rawQuery.trim();
    if (trimmed.length === 0) return EMPTY_QUERY_PLAN;

    const existing = queryPlanCache.get(trimmed);
    if (existing !== undefined) {
        // Refresh LRU position
        queryPlanCache.delete(trimmed);
        queryPlanCache.set(trimmed, existing);
        return existing;
    }

    const { keywords, tags } = parseTrimmedQuery(trimmed);
    if (keywords.length === 0 && tags.length === 0) {
        return EMPTY_QUERY_PLAN;
    }

    const uniqueKeywords = keywords.length <= 1 ? keywords : Array.from(new Set(keywords));
    const regexes = uniqueKeywords.map((kw) => new RegExp(`(${escapeRegExp(kw)})`, 'gi'));

    let combinedRegex = null;
    if (uniqueKeywords.length === 1) {
        combinedRegex = regexes[0];
    } else if (uniqueKeywords.length > 1) {
        // Longest-first alternation for fast SIMD pre-filtering
        const sortedEscaped = uniqueKeywords
            .slice()
            .sort((a, b) => b.length - a.length)
            .map(escapeRegExp);
        combinedRegex = new RegExp(`(${sortedEscaped.join('|')})`, 'gi');
    }

    const canUseCombinedForHighlight = uniqueKeywords.length <= 1
        || (combinedRegex !== null && !keywordsCanPartiallyOverlap(uniqueKeywords));
    const bookmarkHighlightRegexes = uniqueKeywords.length === 0
        ? EMPTY_FROZEN_ARRAY
        : (canUseCombinedForHighlight && combinedRegex ? [combinedRegex] : regexes);

    const plan = Object.freeze({
        raw: rawQuery,
        trimmed,
        lowerQuery: trimmed.toLowerCase(),
        keywords: Object.freeze(keywords),
        uniqueKeywords: Object.freeze(uniqueKeywords),
        tags: Object.freeze(tags),
        filterPanelSections: tags.length === 0,
        isEmpty: false,
        hasKeywords: uniqueKeywords.length > 0,
        hasTags: tags.length > 0,
        regexes,
        bookmarkHighlightRegexes,
        canUseCombinedForHighlight,
        combinedRegex,
        highlightKey: uniqueKeywords.join('\u0001'),
    });

    if (queryPlanCache.size >= QUERY_PLAN_CACHE_MAX) {
        const oldestKey = queryPlanCache.keys().next().value;
        queryPlanCache.delete(oldestKey);
    }
    queryPlanCache.set(trimmed, plan);
    return plan;
}

/**
 * Splits a search query into general keywords and `tag:` filters.
 * Anchors `tag:` / `tag：` to start-of-string or whitespace so pasted URLs
 * (`https://x.com/hashtag:foo`) or words (`montag:9`) do not trigger tag mode.
 * @param {string} query
 * @returns {{keywords: string[], tags: string[]}}
 */
export function parseSearchQuery(query) {
    if (typeof query !== 'string') return { keywords: [], tags: [] };
    const plan = compileSearchQueryPlan(query);
    if (plan.isEmpty) return { keywords: [], tags: [] };
    return {
        keywords: plan.keywords.slice(),
        tags: plan.tags.slice(),
    };
}

/**
 * Ensures a RegExp carries the global flag without re-allocating on every row.
 * @param {RegExp} rx
 * @returns {RegExp}
 */
function ensureGlobalRegex(rx) {
    if (rx.global) return rx;
    let cached = globalRegexCache.get(rx);
    if (!cached) {
        cached = new RegExp(rx.source, rx.flags + 'g');
        globalRegexCache.set(rx, cached);
    }
    return cached;
}

/**
 * Computes merged `[start, end)` match intervals for `text` against `matcher`
 * without allocating new RegExps per row. Returns `null` when no match exists.
 *
 * @param {string} text
 * @param {CompiledQueryPlan|RegExp[]|RegExp|string|null|undefined} matcher
 * @returns {Array<{start: number, end: number}>|null}
 */
export function findHighlightIntervals(text, matcher) {
    if (typeof text !== 'string' || text.length === 0 || !matcher) return null;

    let regexList = null;
    let combinedRegex = null;

    if (typeof matcher === 'string') {
        const plan = compileSearchQueryPlan(matcher);
        regexList = (plan.canUseCombinedForHighlight && plan.combinedRegex)
            ? [plan.combinedRegex]
            : plan.regexes;
        combinedRegex = plan.combinedRegex;
    } else if (Array.isArray(matcher)) {
        regexList = matcher;
    } else if (matcher instanceof RegExp) {
        regexList = [matcher];
    } else if (Array.isArray(matcher.regexes)) {
        regexList = (matcher.canUseCombinedForHighlight && matcher.combinedRegex)
            ? [matcher.combinedRegex]
            : matcher.regexes;
        combinedRegex = matcher.combinedRegex || null;
    }

    if (!regexList || regexList.length === 0) return null;

    // Fast path for single RegExp (single keyword or non-overlapping combined alternation):
    // matches are already sorted; merge adjacent/touching intervals so e.g. 'o' in 'oo'
    // produces a single `<mark>oo</mark>` matching the multi-regex path.
    if (regexList.length === 1) {
        const rx = ensureGlobalRegex(regexList[0]);
        rx.lastIndex = 0;
        let match = rx.exec(text);
        if (match === null) return null;

        const intervals = [];
        let lastInterval = null;
        while (match !== null) {
            const start = match.index;
            const matchLen = match[0].length;
            if (matchLen === 0) {
                rx.lastIndex++;
                match = rx.exec(text);
                continue;
            }
            const end = start + matchLen;
            if (lastInterval !== null && start <= lastInterval.end) {
                if (end > lastInterval.end) {
                    lastInterval.end = end;
                }
            } else {
                lastInterval = { start, end };
                intervals.push(lastInterval);
            }
            match = rx.exec(text);
        }
        return intervals.length > 0 ? intervals : null;
    }

    if (combinedRegex) {
        combinedRegex.lastIndex = 0;
        if (!combinedRegex.test(text)) {
            return null;
        }
    }

    const matches = [];
    for (let i = 0; i < regexList.length; i++) {
        const rx = ensureGlobalRegex(regexList[i]);
        rx.lastIndex = 0;
        let match;
        while ((match = rx.exec(text)) !== null) {
            const matchLen = match[0].length;
            if (matchLen === 0) {
                rx.lastIndex++;
                continue;
            }
            matches.push({ start: match.index, end: match.index + matchLen });
        }
    }

    if (matches.length === 0) return null;

    matches.sort((a, b) => a.start - b.start);
    const merged = [matches[0]];
    for (let i = 1; i < matches.length; i++) {
        const m = matches[i];
        const prev = merged[merged.length - 1];
        if (m.start > prev.end) {
            merged.push(m);
        } else if (m.end > prev.end) {
            prev.end = m.end;
        }
    }
    return merged;
}

/**
 * Checks if a bookmark contains ALL required tags (AND, case-insensitive, exact match).
 * @param {string[]} bookmarkTagNames
 * @param {string[]} requiredTagNames
 * @returns {boolean}
 */
export function bookmarkMatchesTags(bookmarkTagNames, requiredTagNames) {
    if (!requiredTagNames || requiredTagNames.length === 0) return true;
    if (!bookmarkTagNames || bookmarkTagNames.length === 0) return false;

    if (requiredTagNames.length === 1) {
        const req = String(requiredTagNames[0]).toLowerCase();
        for (let i = 0; i < bookmarkTagNames.length; i++) {
            if (String(bookmarkTagNames[i]).toLowerCase() === req) return true;
        }
        return false;
    }

    const have = new Set();
    for (let i = 0; i < bookmarkTagNames.length; i++) {
        have.add(String(bookmarkTagNames[i]).toLowerCase());
    }
    for (let i = 0; i < requiredTagNames.length; i++) {
        if (!have.has(String(requiredTagNames[i]).toLowerCase())) return false;
    }
    return true;
}

/**
 * Determines whether non-bookmark panel sections should be filtered (true)
 * or hidden wholesale when `tag:` tokens are present (false).
 * @param {{keywords?: readonly string[], tags?: readonly string[]}} [parsed]
 * @returns {{filterPanelSections: boolean}}
 */
export function searchScope({ keywords = [], tags = [] } = {}) {
    void keywords;
    return { filterPanelSections: tags.length === 0 };
}

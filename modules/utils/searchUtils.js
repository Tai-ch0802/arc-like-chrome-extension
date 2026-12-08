/**
 * @fileoverview Pure search helpers, compiled query plans, XSS-safe highlighter,
 * and multi-signal relevance scoring (zero DOM, zero Chrome API dependencies).
 * @module searchUtils
 */

const HTML_ESCAPE_TEST_RE = /[&<>"']/;
const HTML_ESCAPE_REPLACE_RE = /[&<>"']/g;
const HTML_ESCAPE_MAP = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#039;',
};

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
 * Escapes HTML special characters in a single pass (fast no-op when clean).
 * @param {string} text
 * @returns {string}
 */
export function escapeHtml(text) {
    if (typeof text !== 'string' || text.length === 0) return '';
    if (!HTML_ESCAPE_TEST_RE.test(text)) return text;
    return text.replace(HTML_ESCAPE_REPLACE_RE, (ch) => HTML_ESCAPE_MAP[ch]);
}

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
 * Fast AND matcher when both haystack and keywords are already lowercased.
 * @param {string} lowerText
 * @param {readonly string[]} lowerKeywords
 * @returns {boolean}
 */
export function matchesAllLowerKeywords(lowerText, lowerKeywords) {
    const len = lowerKeywords.length;
    if (len === 0) return true;
    if (!lowerText) return false;
    if (len === 1) return lowerText.includes(lowerKeywords[0]);
    for (let i = 0; i < len; i++) {
        if (!lowerText.includes(lowerKeywords[i])) return false;
    }
    return true;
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
 * Highlights matches in text using `<mark>` tags while escaping every matched
 * and unmatched segment via `escapeHtml` (100% XSS-safe).
 * Accepts a `CompiledQueryPlan`, `RegExp[]`, single `RegExp`, or query string.
 *
 * @param {string} text
 * @param {CompiledQueryPlan|RegExp[]|RegExp|string|null|undefined} matcher
 * @param {'title'|'url'} [type='title']
 * @returns {string}
 */
export function highlightText(text, matcher, type = 'title') {
    if (typeof text !== 'string' || text.length === 0) return '';
    const merged = findHighlightIntervals(text, matcher);
    if (!merged) {
        return escapeHtml(text);
    }

    const markClass = type === 'url' ? 'url-match' : 'title-match';
    let result = '';
    let lastIndex = 0;
    for (let i = 0; i < merged.length; i++) {
        const { start, end } = merged[i];
        if (start > lastIndex) {
            result += escapeHtml(text.slice(lastIndex, start));
        }
        result += `<mark class="${markClass}">${escapeHtml(text.slice(start, end))}</mark>`;
        lastIndex = end;
    }
    if (lastIndex < text.length) {
        result += escapeHtml(text.slice(lastIndex));
    }
    return result;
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

/**
 * Checks whether a UTF-16 code unit acts as a word boundary separator.
 * Treats ASCII punctuation/whitespace as word boundaries without allocating RegExps.
 * @param {number} code
 * @returns {boolean}
 */
function isWordBoundaryCode(code) {
    // 0-9 (48..57), A-Z (65..90), a-z (97..122) are word chars; ASCII non-alnum are boundaries
    if (code <= 127) {
        const isDigit = code >= 48 && code <= 57;
        const isUpper = code >= 65 && code <= 90;
        const isLower = code >= 97 && code <= 122;
        return !(isDigit || isUpper || isLower);
    }
    // Common CJK/fullwidth punctuation & spaces
    return code === 0x3000 || (code >= 0x3001 && code <= 0x303f) || (code >= 0xff01 && code <= 0xff0f);
}

/**
 * Finds the earliest word-boundary match index > 0 of `term` inside `lowerText`, or -1.
 * @param {string} lowerText
 * @param {string} term
 * @param {number} firstIdx
 * @returns {number}
 */
function findWordBoundaryMatch(lowerText, term, firstIdx) {
    let idx = firstIdx;
    while (idx > 0) {
        if (isWordBoundaryCode(lowerText.charCodeAt(idx - 1))) {
            return idx;
        }
        idx = lowerText.indexOf(term, idx + 1);
    }
    return -1;
}

/**
 * Scores a single lowercase search token against pre-normalized candidate fields.
 * Strict tier hierarchy:
 *   exact title (1000) > title prefix (810..850) > word-boundary prefix (620..700)
 *   > title substring (450..550) > hostname prefix (410..460) > hostname substring (310..350)
 *   > URL substring (150..250) > no match (0).
 *
 * @param {string} q
 * @param {string} lowerTitle
 * @param {string} lowerDomain
 * @param {string} lowerUrl
 * @returns {number}
 */
function scoreSingleTerm(q, lowerTitle, lowerDomain, lowerUrl) {
    if (lowerTitle) {
        if (lowerTitle === q) {
            return 1000;
        }
        const titleIdx = lowerTitle.indexOf(q);
        if (titleIdx === 0) {
            return 850 - Math.min(40, lowerTitle.length - q.length);
        }
        if (titleIdx > 0) {
            const boundaryIdx = findWordBoundaryMatch(lowerTitle, q, titleIdx);
            if (boundaryIdx > 0) {
                return 700 - Math.min(80, boundaryIdx);
            }
            return 550 - Math.min(100, titleIdx);
        }
    }

    if (lowerDomain) {
        if (lowerDomain === q || lowerDomain === `www.${q}`) {
            return 460;
        }
        const domIdx = lowerDomain.indexOf(q);
        if (domIdx === 0) {
            return 435 - Math.min(20, lowerDomain.length - q.length);
        }
        if (domIdx > 0) {
            if (lowerDomain.charCodeAt(domIdx - 1) === 46 /* '.' */) {
                return 420 - Math.min(15, domIdx);
            }
            return 350 - Math.min(40, domIdx);
        }
    }

    if (lowerUrl) {
        const urlIdx = lowerUrl.indexOf(q);
        if (urlIdx >= 0) {
            return 250 - Math.min(100, urlIdx);
        }
    }

    return 0;
}

/**
 * Zero-allocation fast path for scoring pre-normalized corpus entries with optional
 * branch-and-bound Top-K cutoff (`minBaseScore` skips domain/URL scans when Top-K
 * is already filled with higher-tier title matches).
 *
 * @param {string} lowerQuery
 * @param {readonly string[]} tokens
 * @param {string} lowerTitle
 * @param {string} lowerDomain
 * @param {string} lowerUrl
 * @param {number} [minBaseScore=0]
 * @returns {number}
 */
export function scoreNormalizedCandidate(lowerQuery, tokens, lowerTitle, lowerDomain, lowerUrl, minBaseScore = 0) {
    if (!lowerQuery) return 0;

    if (tokens.length <= 1) {
        // Branch-and-bound cutoff: domain/URL matches never exceed 460; mid-title never exceeds 700
        if (minBaseScore > 700) {
            if (!lowerTitle || !lowerTitle.startsWith(lowerQuery)) return 0;
            return lowerTitle === lowerQuery
                ? 1000
                : (850 - Math.min(40, lowerTitle.length - lowerQuery.length));
        }
        if (minBaseScore > 460) {
            if (!lowerTitle) return 0;
            if (lowerTitle === lowerQuery) return 1000;
            const titleIdx = lowerTitle.indexOf(lowerQuery);
            if (titleIdx < 0) return 0;
            if (titleIdx === 0) return 850 - Math.min(40, lowerTitle.length - lowerQuery.length);
            const boundaryIdx = findWordBoundaryMatch(lowerTitle, lowerQuery, titleIdx);
            return boundaryIdx > 0
                ? (700 - Math.min(80, boundaryIdx))
                : (550 - Math.min(100, titleIdx));
        }
        return scoreSingleTerm(lowerQuery, lowerTitle, lowerDomain, lowerUrl);
    }

    const phraseScore = scoreSingleTerm(lowerQuery, lowerTitle, lowerDomain, lowerUrl);
    if (phraseScore > 0) return phraseScore;

    let sum = 0;
    for (let i = 0; i < tokens.length; i++) {
        const tokenScore = scoreSingleTerm(tokens[i], lowerTitle, lowerDomain, lowerUrl);
        if (tokenScore === 0) return 0;
        sum += tokenScore;
    }
    return Math.max(100, Math.round((sum / tokens.length) * 0.88));
}

/**
 * Multi-signal relevance scorer for Spotlight and search ranking.
 * Supports pre-normalized fields (`lowerTitle`, `lowerUrl`, `lowerDomain` / `_lowerTitle`, `_lowerUrl`, `_domain`)
 * or raw strings (`title`, `url`, `domain`), multi-word AND matching with contiguous phrase priority,
 * and bounded context signals (`active`, `inOriginWindow`, `lastAccessed`, `now`).
 *
 * Returns `0` when the candidate does not match; higher positive numbers indicate stronger relevance.
 *
 * @param {string} query
 * @param {{
 *   title?: string,
 *   url?: string,
 *   domain?: string,
 *   lowerTitle?: string,
 *   lowerUrl?: string,
 *   lowerDomain?: string,
 *   _lowerTitle?: string,
 *   _lowerUrl?: string,
 *   _domain?: string,
 *   active?: boolean,
 *   inOriginWindow?: boolean,
 *   lastAccessed?: number,
 *   now?: number,
 * }} candidate
 * @returns {number}
 */
export function scoreSearchMatch(query, candidate) {
    if (typeof query !== 'string' || !candidate) return 0;
    const q = query.trim().toLowerCase();
    if (q.length === 0) return 0;

    const lowerTitle = candidate.lowerTitle
        ?? candidate._lowerTitle
        ?? (candidate.title ? String(candidate.title).toLowerCase() : '');
    const lowerUrl = candidate.lowerUrl
        ?? candidate._lowerUrl
        ?? (candidate.url ? String(candidate.url).toLowerCase() : '');
    let lowerDomain = candidate.lowerDomain ?? candidate._domain;
    if (lowerDomain === undefined) {
        const rawDomain = candidate.domain !== undefined
            ? candidate.domain
            : (candidate.url ? extractDomain(candidate.url) : (lowerUrl ? extractDomain(lowerUrl) : ''));
        lowerDomain = rawDomain ? String(rawDomain).toLowerCase() : '';
    }

    let baseScore = scoreSingleTerm(q, lowerTitle, lowerDomain, lowerUrl);

    // Multi-word AND fallback when query contains spaces and didn't match as an exact contiguous phrase
    if (baseScore === 0 && q.includes(' ')) {
        const tokens = q.split(/\s+/).filter(Boolean);
        if (tokens.length > 1) {
            let sum = 0;
            for (let i = 0; i < tokens.length; i++) {
                const tokenScore = scoreSingleTerm(tokens[i], lowerTitle, lowerDomain, lowerUrl);
                if (tokenScore === 0) return 0;
                sum += tokenScore;
            }
            // Discount slightly relative to contiguous phrase matches of the same tier
            baseScore = Math.max(100, Math.round((sum / tokens.length) * 0.88));
        }
    }

    if (baseScore === 0) return 0;

    // Bounded contextual tie-break / recency signals
    let bonus = 0;
    if (candidate.active) bonus += 25;
    if (candidate.inOriginWindow) bonus += 12;
    if (typeof candidate.lastAccessed === 'number' && candidate.lastAccessed > 0) {
        const refNow = typeof candidate.now === 'number' ? candidate.now : Date.now();
        const ageMs = Math.max(0, refNow - candidate.lastAccessed);
        if (ageMs <= 5 * 60 * 1000) bonus += 14;
        else if (ageMs <= 60 * 60 * 1000) bonus += 7;
    }

    return baseScore + bonus;
}

// Guards web/oauth/callback.html + web/_headers (BASE-033). The page handles access
// tokens on the same host as pages that load third-party scripts, so its isolation
// headers and fixed target are security properties, not styling.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { OAUTH_RELAY } from '../../modules/sync/oauthConfig.js';

const read = (p) => fs.readFileSync(path.join(process.cwd(), p), 'utf8');
const html = read('web/oauth/callback.html');
const headers = read('web/_headers');
const inline = (tag) => [...html.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))].map((m) => m[1]);
const hash = (s) => `'sha256-${createHash('sha256').update(s).digest('base64')}'`;
const block = headers.slice(headers.indexOf('\n/oauth/*\n'));
const headerCsp = /^ {2}Content-Security-Policy: (.*)$/m.exec(block)[1];
const metaCsp = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)[1];
const directive = (csp, name) => csp.split(';').map((d) => d.trim()).find((d) => d.startsWith(`${name} `));

/** Run the page script against a fake location; returns the navigation target or null. */
function relay({ hash: h = '', search = '' }) {
    let target = null;
    vm.runInNewContext(inline('script')[0], {
        URLSearchParams,
        location: { hash: h, search, replace: (u) => { target = u; } }
    });
    return target && new URL(target);
}

describe('relay page isolation', () => {
    test('exactly one inline script and style, both matching the CSP hashes', () => {
        expect(html.match(/<script/g)).toHaveLength(1);
        expect(inline('style')).toHaveLength(1);
        for (const csp of [headerCsp, metaCsp]) {
            expect(directive(csp, 'script-src')).toBe(`script-src ${hash(inline('script')[0])}`);
            expect(directive(csp, 'style-src')).toBe(`style-src ${hash(inline('style')[0])}`);
            expect(directive(csp, 'default-src')).toBe("default-src 'none'");
        }
    });

    test('response is sandboxed into an opaque origin, unframeable, uncached and untransformed', () => {
        expect(directive(headerCsp, 'sandbox')).toBe('sandbox allow-scripts');
        expect(directive(headerCsp, 'frame-ancestors')).toBe("frame-ancestors 'none'");
        expect(block).toMatch(/^ {2}Cache-Control: no-store, no-transform$/m);
        expect(block).toMatch(/^ {2}Referrer-Policy: no-referrer$/m);
    });

    test('loads nothing external', () => {
        expect(html).not.toMatch(/\s(?:src|href)=/);
    });

    test('the deployed path matches the registered redirect URI', () => {
        expect(new URL(OAUTH_RELAY.redirectUri).pathname).toBe('/oauth/callback');
    });
});

describe('relay page behaviour', () => {
    test('forwards only the needed fields to the fixed target', () => {
        const u = relay({ hash: '#state=s&access_token=T&expires_in=3599&token_type=Bearer&scope=x&authuser=0' });
        expect(u.origin).toBe(OAUTH_RELAY.interceptedOrigin);
        expect(u.search).toBe('');
        expect(Object.fromEntries(new URLSearchParams(u.hash.slice(1))))
            .toEqual({ access_token: 'T', expires_in: '3599', state: 's' });
    });

    test('nothing in the URL can change the target', () => {
        const u = relay({ hash: '#state=https://evil.example&access_token=T&target=https://evil.example', search: '?ext=aaaa&redirect=//evil.example' });
        expect(u.origin).toBe(OAUTH_RELAY.interceptedOrigin);
    });

    test('forwards errors from fragment or query', () => {
        expect(relay({ hash: '#error=access_denied&state=s' }).hash).toContain('error=access_denied');
        expect(relay({ search: '?error=access_denied&state=s' }).hash).toContain('error=access_denied');
    });

    test('ignores a token in the query and does not navigate without a result', () => {
        expect(relay({ search: '?access_token=T&state=s' })).toBeNull();
        expect(relay({ hash: '#access_token=T' })).toBeNull();
        expect(relay({})).toBeNull();
    });
});

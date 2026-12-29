/**
 * @file oauthConfig.js
 * OAuth client configuration for the non-Chrome (launchWebAuthFlow) path.
 *
 * `manifest.json`'s `oauth2.client_id` is a "Chrome Extension" client that
 * only works with `chrome.identity.getAuthToken` (Google Chrome's own account
 * layer). Other Chromium brands (Dia) authenticate through the implicit grant
 * in a popup, which Google only accepts for a **Web application** client whose
 * authorised redirect URI is this extension's
 * `https://<extension-id>.chromiumapp.org/` — registered for the Chrome Web
 * Store id `beoonblekmppafnjppedgpgfngghebji`. Unpacked dev builds get a
 * different id and therefore `redirect_uri_mismatch` (same constraint the
 * getAuthToken path has always had).
 *
 * ungoogled-chromium and its derivatives rewrite `chromiumapp.org` at build
 * time, so their redirect URL is one Google can never accept. They go through
 * {@link OAUTH_RELAY} instead (BASE-033).
 *
 * A web client id is public by design; there is no secret anywhere in the
 * extension (implicit grant, no refresh token).
 */

/** Web application OAuth client (same Google Cloud project as manifest oauth2.client_id). */
export const WEB_CLIENT_ID = '849720332841-242ebrlflepmcg8ejn6fed8i3dg4n5s1.apps.googleusercontent.com';

/**
 * Requested ONLY on the web path, in the authorisation URL — never added to
 * manifest `oauth2.scopes`: changing that set invalidates every existing
 * Chrome user's cached grant (PRD FR-2.07). Provides the account email used
 * for `login_hint` on silent refresh and for the options "connected as" row.
 */
export const USERINFO_EMAIL_SCOPE = 'https://www.googleapis.com/auth/userinfo.email';

/** Chrome Web Store id; the only id the relay page hands results to. */
export const STORE_EXTENSION_ID = 'beoonblekmppafnjppedgpgfngghebji';

/**
 * Relay for browsers whose domain substitution breaks `chromiumapp.org`
 * (BASE-033). Google redirects to `redirectUri` (registered on
 * {@link WEB_CLIENT_ID}); that static page (web/oauth/callback.html) forwards the
 * fragment to `interceptedOrigin`, which the browser's own launchWebAuthFlow
 * intercepts. `redirectUri` must match the Google Cloud entry exactly.
 */
export const OAUTH_RELAY = Object.freeze({
    substitutedHostSuffix: '.ch40m1umapp.qjz9zk',
    interceptedOrigin: `https://${STORE_EXTENSION_ID}.ch40m1umapp.qjz9zk`,
    redirectUri: 'https://sidebar-for-tabs-bookmarks.taislife.work/oauth/callback'
});

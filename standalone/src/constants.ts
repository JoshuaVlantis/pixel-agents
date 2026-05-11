/** Default port for the standalone Pixel Agents host (HTTP + WebSocket + hook ingress). */
export const DEFAULT_PORT = 7777;

/** WebSocket upgrade path for the webview client. */
export const WS_PATH = '/ws';

/** Hook ingress prefix expected by the bundled claude-hook.js script. */
export const HOOK_PATH_PREFIX = '/api/hooks';

/** Max body bytes accepted for a single hook POST. Matches server/src/constants.MAX_HOOK_BODY_SIZE. */
export const MAX_HOOK_BODY_SIZE = 65_536;

/** Default bind host. Loopback-only by default so the auth token isn't reachable from LAN. */
export const DEFAULT_HOST = '127.0.0.1';

/** Display name surfaced to the webview via settingsLoaded.extensionVersion. */
export const STANDALONE_VERSION = '0.1.0-standalone';

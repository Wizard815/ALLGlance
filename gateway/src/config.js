// Runtime configuration for the AllGLANCE gateway.
//
// Values resolve from environment variables with sensible defaults so the
// gateway runs out of the box against the standard docker/ compose network
// (service names as hostnames). Override via .env or the container
// environment (e.g. Unraid appdata config).

import { applyOverrides } from './adminSettings.js';

// Settings saved on the admin page (/admin) win over the environment. Applied before anything
// below reads process.env.
applyOverrides(process.env.ALLGLANCE_ADMIN_CONFIG || '/data/admin-config.json');

function env(name, fallback) {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

const enabled = (v) =>
  v === undefined
    ? true
    : /^(1|yes|true|on)$/i.test(String(v));

export const config = {
  server: {
    port: Number(env('GATEWAY_PORT', 8090)),
    host: env('GATEWAY_HOST', '0.0.0.0'),
    // When set, /api/allglance/* and /mcp require `Authorization: Bearer <token>`.
    token: env('GATEWAY_TOKEN', ''),
  },
  // Scoped tokens and what counts as private (src/access.js). GATEWAY_TOKEN above stays the
  // admin token; household and person tokens are made with scripts/tokens.mjs.
  access: {
    // Scoped tokens, stored as sha-256 hashes. On the data volume, never in git.
    tokensFile: env('ALLGLANCE_TOKENS_FILE', '/data/tokens.json'),
    // A Vikunja label with this title, or a dayGLANCE #tag with this name, marks an item private.
    privateLabel: env('PRIVATE_LABEL', 'private'),
    // Vikunja projects whose every task is private to one member: "<project id>:<owner id>,...".
    privateProjects: env('VIKUNJA_PRIVATE_PROJECTS', ''),
    // The roster id of the person who wears the Omi. Only they (and admin) see omi_* tools and
    // Omi's day summary. Empty: Omi is admin-only.
    omiOwner: env('OMI_OWNER_ID', ''),
  },
  vikunja: {
    url: env('VIKUNJA_URL', 'http://vikunja:3456'),
    token: env('VIKUNJA_TOKEN', ''),
    caldavUrl: env('VIKUNJA_CALDAV_URL', ''),
    enabled: enabled(env('ENABLE_VIKUNJA', 'true')),
    // Vikunja's built-in MCP (Vikunja 2.7+, /api/v2/mcp). Its tools are exposed
    // through the gateway as vikunja_native_*. The token needs the `mcp.access`
    // permission; it defaults to VIKUNJA_TOKEN, so one token with that scope is enough.
    mcp: {
      enabled: enabled(env('ENABLE_VIKUNJA_MCP', 'true')),
      token: env('VIKUNJA_MCP_TOKEN', ''),
      // Which native tools to expose: 'meta' = find_action / do_action /
      // filter_syntax only (default; reaches everything without 11 extra tools),
      // 'all' = every native tool, 'off' = none.
      tools: env('VIKUNJA_NATIVE_TOOLS', 'meta'),
    },
    // Project new tasks land in when the caller names none (id). Empty = the
    // first project Vikunja lists (normally Inbox).
    defaultProjectId: env('VIKUNJA_DEFAULT_PROJECT_ID', ''),
  },
  dayglance: {
    // Host of dayGLANCE's MCP listener. In the container stack this is the
    // dayglance-mcp service; for the desktop app it is 127.0.0.1 (loopback).
    mcpHost: env('DAYGLANCE_MCP_HOST', '127.0.0.1'),
    // MCP listener port (electron/mcpPort.ts DEFAULT_MCP_PORT = 7893).
    mcpPort: Number(env('DAYGLANCE_MCP_PORT', 7893)),
    // dayGLANCE's MCP is bearer-token gated (electron/mcpAuth.ts; the
    // container port mirrors it). Set DAYGLANCE_MCP_TOKEN in .env.allglance so
    // both the dayglance-mcp service and this gateway share it. When empty the
    // client falls back to the desktop discovery file (electron/mcpDiscovery.ts).
    mcpToken: env('DAYGLANCE_MCP_TOKEN', ''),
    // Docker web build base URL used by the Playwright reader fallback.
    webUrl: env('DAYGLANCE_WEB_URL', 'http://dayglance:6767'),
    enabled: enabled(env('ENABLE_DAYGLANCE', 'true')),
  },
  lastglance: {
    webUrl: env('LASTGLANCE_WEB_URL', 'http://lastglance:3000'),
    enabled: enabled(env('ENABLE_LASTGLANCE', 'true')),
  },
  lifeglance: {
    webUrl: env('LIFELANCE_WEB_URL', 'http://lifeglance:6868'),
    enabled: enabled(env('ENABLE_LIFELANCE', 'true')),
  },
  // Omi (Wizard815/omi-local): the wearable's own MCP server, surfaced as omi_* tools and
  // the day summary in allglance_get_day. Off until OMI_URL is set.
  omi: {
    url: env('OMI_URL', ''),
    // An Omi MCP key (omi_mcp_...): Omi app -> Settings -> Developer -> MCP -> Create Key.
    token: env('OMI_MCP_TOKEN', ''),
    enabled: enabled(env('ENABLE_OMI', 'true')),
    // core (default, read-only): summaries, conversations, memories, action items;
    // all: every tool the key allows; off: only the day summary in allglance_get_day.
    tools: env('OMI_TOOLS', 'core'),
  },
  // Mealie: the meal plan in allglance_get_day (read-only, household-wide). Off until both are set.
  mealie: {
    url: env('MEALIE_URL', ''),
    // A Mealie API token: Mealie -> your profile -> API Tokens.
    token: env('MEALIE_TOKEN', ''),
    enabled: enabled(env('ENABLE_MEALIE', 'true')),
  },
  // CalDAV front door: serve Vikunja's /dav through the gateway (ENABLE_CALDAV_PROXY=false to turn off).
  caldav: {
    proxy: enabled(env('ENABLE_CALDAV_PROXY', 'true')),
    // Apps may use the admin token or a household alg_ token as their CalDAV password; the gateway
    // signs in to Vikunja with VIKUNJA_USERNAME / VIKUNJA_PASSWORD (src/caldavProxy.js).
    tokenLogin: enabled(env('CALDAV_TOKEN_LOGIN', 'true')),
  },
  // The gateway's own CalDAV server for events at /caldav (src/caldav/server.js): dayGLANCE's
  // planner plus calendars kept here (Household, Family…; scripts/calendars.mjs).
  events: {
    enabled: enabled(env('ENABLE_CALDAV_EVENTS', 'true')),
    dir: env('ALLGLANCE_CALDAV_DIR', '/data/caldav'),
    // Who sees and changes the dayGLANCE calendar over CalDAV (access terms as in
    // calendars.json: person, household, *, owner:<id>, a token name). Admin always does.
    dayglanceRead: env('CALDAV_DAYGLANCE_READ', 'person').split(',').map((s) => s.trim()).filter(Boolean),
    dayglanceWrite: env('CALDAV_DAYGLANCE_WRITE', 'person').split(',').map((s) => s.trim()).filter(Boolean),
  },
  // Shared WebDAV sync directory (the dayglance-sync service's data dir, mounted
  // read-only). Every GLANCE app syncs a snapshot file here; with the shared
  // sync passphrase the gateway reads lastGLANCE and lifeGLANCE (and could read
  // dayGLANCE) straight from it. Empty dir = snapshot reading disabled and the
  // adapters fall back to the Playwright reader.
  sync: {
    dir: env('GLANCE_SYNC_DIR', ''),
    passphrase: env('GLANCE_SYNC_PASSPHRASE', ''),
    // Exact path of dayGLANCE's snapshot (same value the dayglance-mcp service uses).
    // Optional: without it the file is searched for under `dir`.
    dayglanceFile: env('DAYGLANCE_SYNC_FILE', ''),
  },
  playwright: {
    // Launch the browser once and reuse it; GC between runs for cleanliness.
    headless: enabled(env('PLAYWRIGHT_HEADLESS', 'true')),
    timeoutMs: Number(env('PLAYWRIGHT_TIMEOUT_MS', 30000)),
  },
};

/** Resolve the effective enabled-set of adapters for logging/health. */
export function enabledAdapters() {
  return Object.entries({
    vikunja: config.vikunja.enabled,
    dayglance: config.dayglance.enabled,
    lastglance: config.lastglance.enabled,
    lifeglance: config.lifeglance.enabled,
    omi: config.omi.enabled && Boolean(config.omi.url),
    mealie: config.mealie.enabled && Boolean(config.mealie.url) && Boolean(config.mealie.token),
  })
    .filter(([, v]) => v)
    .map(([name]) => name);
}

export default config;

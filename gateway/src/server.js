// AllGLANCE gateway entry point.
//
// Starts the Express REST server + MCP server, registers the gateway's REST
// routes and MCP router, and boots the dayGLANCE transport (MCP when available,
// otherwise the Playwright fallback). See DESIGN.md §6-8.

import { startGroceryBridge } from "./groceryBridge.js";
import { startChangeNotifier, gatewayProbes } from './changeNotifier.js';
import express from 'express';
import config, { enabledAdapters } from './config.js';
import Gateway from './gateway.js';
import { createCaldavProxy } from './caldavProxy.js';
import { createCaldavServer } from './caldav/server.js';
import { createMcpRouter } from './mcp/server.js';
import { createAdminRouter } from './admin.js';
import DayglanceMcpClient from './transport/DayglanceMcpClient.js';
import { TokenStore, authenticate, scopeOf, ADMIN, credentialOf, davScope } from './access.js';
import { VikunjaTokenKeeper } from './vikunjaTokenKeeper.js';

import { timingSafeEqual } from 'node:crypto';

export function requireToken(token) {
  const want = Buffer.from(token);
  return (req, res, next) => {
    const got = Buffer.from(String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''));
    if (got.length === want.length && timingSafeEqual(got, want)) return next();
    res.status(401).json({ error: 'Send Authorization: Bearer <GATEWAY_TOKEN>.' });
  };
}

const sameSecret = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };

function buildServer({ settingsFile = process.env.ALLGLANCE_ADMIN_CONFIG || '/data/admin-config.json', keeper: keeperOpt } = {}) {
  const gateway = new Gateway();
  const app = express();
  const tokens = new TokenStore(config.access.tokensFile);
  // Keeps the Vikunja API token renewed (needs a Vikunja login saved on the admin page).
  const keeper = keeperOpt === undefined && config.vikunja.enabled ? new VikunjaTokenKeeper({ config, settingsFile }) : (keeperOpt ?? null);
  // CalDAV passes straight through to Vikunja BEFORE any body parsing or the
  // gateway token check: CalDAV clients use Basic auth, which Vikunja validates.
  // An app may instead sign in with a gateway token; the gateway then uses the saved Vikunja login.
  if (config.vikunja.enabled && config.caldav.proxy) {
    const isAdmin = (secret) => Boolean(config.server.token) && sameSecret(secret, config.server.token);
    app.use(createCaldavProxy({
      target: config.vikunja.url,
      tokenLogin: {
        enabled: () => config.caldav.tokenLogin,
        isAdmin,
        resolve: (secret) => davScope(secret, { isAdmin, tokens }),
        credentials: () => (process.env.VIKUNJA_USERNAME && process.env.VIKUNJA_PASSWORD ? { username: process.env.VIKUNJA_USERNAME, password: process.env.VIKUNJA_PASSWORD } : null),
      },
    }));
    console.log(`[gateway] CalDAV served at /dav (proxied to ${config.vikunja.url}/dav; clients log in with their Vikunja credentials${config.caldav.tokenLogin ? ', or with the admin or a household token' : ''})`);
  }
  // Events over CalDAV at /caldav (dayGLANCE + the gateway's own calendars), also before body
  // parsing. Any username, a gateway token as the password. With no GATEWAY_TOKEN set only
  // scoped tokens get in: an open gateway does not mean open calendars.
  let caldav = null;
  if (config.events.enabled) {
    app.use(caldav = createCaldavServer({
      dir: config.events.dir,
      gateway,
      timeZone: () => process.env.TZ || 'UTC',
      dayglanceAccess: { read: config.events.dayglanceRead, write: config.events.dayglanceWrite },
      resolveScope: (req) => {
        const secret = credentialOf(req);
        if (!secret) return null;
        if (config.server.token && sameSecret(secret, config.server.token)) return ADMIN;
        const r = tokens.lookup(secret);
        return r ? scopeOf(r) : null;
      },
    }));
    console.log(`[gateway] CalDAV events served at /caldav (calendars in ${config.events.dir}; sign in with a gateway token as the password)`);
  }
  if (caldav) gateway.lists = caldav.lists;
  app.use(express.json({ limit: '5mb' }));

  // Wire dayGLANCE's transport onto its adapter.
  const dayAdapter = gateway.adapters().find((a) => a.source === 'dayglance');
  if (dayAdapter) {
    const mcp = new DayglanceMcpClient({
      host: config.dayglance.mcpHost,
      port: config.dayglance.mcpPort,
      token: config.dayglance.mcpToken || undefined,
    });
    const mcpTransport = { read: (date) => mcp.read(date), call: (name, args) => mcp.call(name, args) };
    if (process.env.DAYGLANCE_MCP_HOST) {
      // Deployed with a dayglance-mcp service (the compose stack): always use it
      // and connect lazily on each call. Deciding once at boot made dayGLANCE
      // permanently unavailable whenever the MCP was not listening in that
      // instant (startup order, an MCP restart or upgrade).
      console.log(`[gateway] dayGLANCE via MCP at ${config.dayglance.mcpHost}:${config.dayglance.mcpPort} (connects on demand)`);
      dayAdapter.setTransport(mcpTransport, 'mcp');
    } else {
      // Desktop app on this host: prefer its MCP, else the legacy browser reader.
      mcp.status().then((s) => {
        if (s?.ok) {
          console.log('[gateway] dayGLANCE MCP reachable on', config.dayglance.mcpPort, '- using transport A');
          dayAdapter.setTransport(mcpTransport, 'mcp');
        } else {
          console.log('[gateway] dayGLANCE MCP unavailable - Playwright fallback active');
          dayAdapter.setTransport({ read: () => dayAdapter.readLocalStorage() }, 'playwright');
        }
      });
    }
  }

  // The bare address (glance.<domain>) used to answer Express's "Cannot GET /": send people
  // to the admin page. CalDAV clients PROPFIND /, which the CalDAV proxy above still handles.
  app.get('/', (_req, res) => res.redirect(302, '/admin'));

  // Health + introspection.
  app.get('/health', async (_req, res) => {
    const out = await gateway.health();
    // Inside the single allglance container the WebDAV server is a sibling process;
    // report whether it is answering (any HTTP reply, including 401, means it is up).
    if (process.env.SYNC_WEBDAV_PORT) {
      const ok = await fetch(`http://127.0.0.1:${process.env.SYNC_WEBDAV_PORT}/`, { method: 'OPTIONS', signal: AbortSignal.timeout(2000) }).then(() => true, () => false);
      out.services = { sync: { ok } };
    }
    if (keeper) out.vikunjaToken = keeper.status();      // state and expiry only, never the token
    res.json(out);
  });

  // Bearer tokens for everything except /health: GATEWAY_TOKEN is admin; household and person
  // alg_ tokens (scripts/tokens.mjs) see less. Without GATEWAY_TOKEN anyone who can reach the
  // port can read and create the family's tasks, private ones included.
  app.use(['/api/allglance', '/mcp'], authenticate({ adminToken: config.server.token, store: tokens, authentikSecret: process.env.ALLGLANCE_AUTHENTIK_GATE_SECRET || '' }));
  if (!config.server.token) {
    console.warn('[gateway] GATEWAY_TOKEN is not set: /api/allglance and /mcp are open to anyone who can reach this port');
    if (tokens.size()) console.warn('[gateway] scoped tokens exist but GATEWAY_TOKEN is not set: a caller can leave the token out and see everything, private items included');
  } else {
    console.log(`[gateway] ${tokens.size()} scoped token(s) in ${config.access.tokensFile}`);
  }

  // The admin page (/admin) and its API; the API uses the same token as everything else.
  app.use(createAdminRouter({
    gateway, config,
    settingsFile,
    keeper,
    guard: config.server.token ? requireToken(config.server.token) : undefined,
    tokensFile: config.access.tokensFile,
  }));

  // Calendar approvals, change log, undo and move (/api/allglance/caldav/*), for HA's card.
  caldav?.routes(app);

  // REST gateway routes.
  gateway.registerRoutes(app);

  // MCP front door.
  app.use(createMcpRouter(gateway));

  return { app, gateway, keeper };
}

async function main() {
  const { app, gateway, keeper } = buildServer();
  keeper?.start();
  // Family/Household groceries <-> Mealie shopping lists, both ways (needs MEALIE_URL + MEALIE_TOKEN).
  // Then tell Home Assistant (HA_WEBHOOK_URL) and Mealie about any change as it happens.
  if (config.events.enabled) {
    const groceries = startGroceryBridge({ dir: config.events.dir, timeZone: process.env.TZ || "UTC" });
    const notifier = startChangeNotifier({ dir: config.events.dir, probes: gatewayProbes(gateway, config), onChange: groceries && ((ids) => groceries.nudge(ids)) });
    if (groceries && notifier) groceries.onSynced = () => notifier.mark('mealie:lists');
  }
  const { port, host } = config.server;
  app.listen(port, host, () => {
    console.log(`[gateway] AllGLANCE gateway listening on http://${host}:${port}`);
    console.log(`[gateway] enabled adapters: ${enabledAdapters().join(', ') || 'none'}`);
  });
}

if (process.argv[1] && process.argv[1].endsWith('server.js')) {
  main().catch((err) => {
    console.error('[gateway] fatal:', err);
    process.exit(1);
  });
}

export { buildServer };

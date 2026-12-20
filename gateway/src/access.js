// Who is calling, and what they may see.
//
//   admin      GATEWAY_TOKEN: everything, as before. With no GATEWAY_TOKEN set, a caller
//              without a token is admin too (the open gateway the start-up log warns about).
//   household  a blanket family token: shared items and every member's non-private items.
//   person     one roster member's token: what household sees, plus their own private items.
//   guest      a calendars-only token (the Family tablet, the family Authentik login): no tasks,
//              days, chores, milestones, Omi or MCP tools; only the /caldav calendars and lists
//              that name it (or the term "guest"), and their approvals. Never dayGLANCE.
//
// Scoped tokens are made with scripts/tokens.mjs, printed once, and kept here only as
// sha-256 hashes in a JSON file on the data volume (ALLGLANCE_TOKENS_FILE).
//
// What counts as private (see README "Per-person scoping"):
//   Vikunja     a label titled PRIVATE_LABEL ("private"), or a project listed in
//               VIKUNJA_PRIVATE_PROJECTS. It belongs to its assignees (and the project's owner).
//   dayGLANCE   a #private tag in the title. It belongs to its assignees.
//   lastGLANCE / lifeGLANCE   no marker exists: everything is household-visible.
//   Omi         all of it is one person's (OMI_OWNER_ID); without that, admin-only.
//   vikunja_native_*  cannot be scoped: admin-only.
// A private item with no known owner is hidden from every scoped token.
//
// The gateway applies these rules in one place (Gateway.as(scope)); every REST route and
// MCP tool goes through it.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, mkdirSync, chmodSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export const TOKEN_PREFIX = 'alg_';
export const KINDS = ['household', 'person', 'guest'];
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;

export const ADMIN = Object.freeze({ kind: 'admin', name: null, owner_id: null, ids: Object.freeze([]) });

const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');

/* ------------------------------------------------------------------ token file */

/** The scoped tokens in `file` (records, hashes included). A missing file is no tokens. */
export function readTokens(file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new Error(`cannot read the token file ${file}: ${err.message}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`the token file ${file} is not valid JSON; fix or remove it`);
  }
  return Array.isArray(data?.tokens) ? data.tokens : [];
}

function writeTokens(file, tokens) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ tokens }, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, file);
  try { chmodSync(file, 0o600); } catch { /* not ours to change */ }
}

/**
 * Make a scoped token, store its hash, and return the token (the only time it exists in clear).
 * @param {string} file
 * @param {{ kind: 'household'|'person', name: string, owner_id?: string, also?: string[] }} spec
 */
export function issueToken(file, { kind, name, owner_id = null, also = [], authentik = null }) {
  if (!KINDS.includes(kind)) throw new Error(`kind must be household, person or guest, got "${kind}"`);
  if (!NAME_RE.test(String(name ?? ''))) throw new Error(`give the token a short name (letters, digits, . _ -), e.g. kitchen-tablet; got "${name ?? ''}"`);
  if (kind === 'person' && !String(owner_id ?? '').trim()) throw new Error('a person token needs the owner_id it belongs to (see GET /api/allglance/users)');
  const tokens = readTokens(file);
  if (tokens.some((t) => t.name === name)) throw new Error(`a token named "${name}" already exists; pick another name or revoke it first`);
  const token = `${TOKEN_PREFIX}${randomBytes(24).toString('base64url')}`;
  const record = {
    name,
    kind,
    owner_id: kind === 'person' ? String(owner_id).trim() : null,
    ...(kind === 'person' && also.length ? { also: [...new Set(also.map((x) => String(x).trim()).filter(Boolean))] } : {}),
    ...(kind !== 'household' && String(authentik ?? '').trim() ? { authentik: String(authentik).trim().toLowerCase() } : {}),
    hash: sha256(token),
    created: new Date().toISOString().slice(0, 10),
  };
  writeTokens(file, [...tokens, record]);
  return { token, record };
}

/** Remove the token called `name`. Returns how many were removed (0 or 1). */
export function revokeToken(file, name) {
  const before = readTokens(file);
  const after = before.filter((t) => t.name !== name);
  if (after.length !== before.length) writeTokens(file, after);
  return before.length - after.length;
}

/** Records without their hashes: safe to show. */
export const describeTokens = (tokens) => tokens.map(({ hash: _h, ...rest }) => ({ also: [], ...rest }));

/** The caller scope a stored record grants. */
export function scopeOf(record) {
  if (record.kind === 'person') {
    const ids = [String(record.owner_id), ...(record.also ?? []).map(String)];
    return Object.freeze({ kind: 'person', name: record.name, owner_id: String(record.owner_id), ids: Object.freeze([...new Set(ids)]) });
  }
  if (record.kind === 'guest') return Object.freeze({ kind: 'guest', name: record.name, owner_id: null, ids: Object.freeze([]) });
  return Object.freeze({ kind: 'household', name: record.name, owner_id: null, ids: Object.freeze([]) });
}

/**
 * Reads the token file on demand and re-reads it when it changes, so `tokens.mjs add` and
 * `revoke` take effect without a restart. An unreadable file means no scoped token works.
 */
export class TokenStore {
  #file;
  #seen = null; // mtime + size of the file last read
  #byHash = new Map();
  #warned = false;

  constructor(file) {
    this.#file = file;
  }

  get file() {
    return this.#file;
  }

  #load() {
    let st = null;
    try { st = statSync(this.#file); } catch { /* no file: no tokens */ }
    const key = st ? `${st.mtimeMs}:${st.size}` : 'none';
    if (key === this.#seen) return;
    this.#seen = key;
    this.#byHash = new Map();
    if (!st) return;
    try {
      for (const t of readTokens(this.#file)) {
        if (typeof t?.hash === 'string' && KINDS.includes(t.kind) && (t.kind !== 'person' || t.owner_id)) this.#byHash.set(t.hash, t);
      }
      this.#warned = false;
    } catch (err) {
      if (!this.#warned) console.warn(`[gateway] scoped tokens disabled: ${err.message}`);
      this.#warned = true;
    }
  }

  /** The stored record for a presented token, or null. */
  lookup(token) {
    if (!String(token ?? '').startsWith(TOKEN_PREFIX)) return null;
    this.#load();
    return this.#byHash.get(sha256(token)) ?? null;
  }

  size() {
    this.#load();
    return this.#byHash.size;
  }

  /** The person or guest record an Authentik username maps to (its `authentik`, else its name), or null. */
  byAuthentik(username) {
    const u = String(username ?? '').trim().toLowerCase();
    if (!u) return null;
    this.#load();
    for (const t of this.#byHash.values()) {
      if ((t.kind === 'person' || t.kind === 'guest') && String(t.authentik ?? t.name).toLowerCase() === u) return t;
    }
    return null;
  }
}

/* ------------------------------------------------------------------ requests */

// Bearer <token>, or Basic with the token as the password (any username): calendar apps
// such as Home Assistant's Remote Calendar and ICSx5 can only send a username and password.
export const credentialOf = (req) => bearer(req);

const bearer = (req) => {
  const h = String(req.headers?.authorization ?? '').trim();
  const basic = /^Basic\s+(\S+)$/i.exec(h);
  if (basic) {
    const decoded = Buffer.from(basic[1], 'base64').toString('utf8');
    const i = decoded.indexOf(':');
    return i >= 0 ? decoded.slice(i + 1).trim() : '';
  }
  return h.replace(/^Bearer\s+/i, '').trim();
};

function sameSecret(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Express middleware for /api/allglance and /mcp: sets req.scope, or answers 401.
 * @param {{ adminToken: string, store?: TokenStore }} opts
 */
export function authenticate({ adminToken, store, authentikSecret = '' }) {
  return (req, res, next) => {
    const got = bearer(req);
    // Signed in to Authentik in front of the gateway (the gated proxy): the person's own
    // scope, exactly as their alg_ token would give. Never admin. See authentikScope().
    if (!got) {
      const scope = authentikScope(req, store, authentikSecret);
      if (scope) {
        req.scope = scope;
        return guestFence(req, res, next);
      }
    }
    if (adminToken && got && sameSecret(got, adminToken)) {
      req.scope = ADMIN;
      return next();
    }
    if (got.startsWith(TOKEN_PREFIX)) {
      const record = store?.lookup(got);
      if (record) {
        req.scope = scopeOf(record);
        return guestFence(req, res, next);
      }
      return res.status(401).json({ error: 'This alg_ token is not known here: it was revoked, mistyped, or made for another gateway.' });
    }
    if (!adminToken) {
      req.scope = ADMIN; // open gateway, as before GATEWAY_TOKEN was set
      return next();
    }
    // Calendar apps only ask for a username and password after a Basic challenge.
    if (/\.ics$/.test(String(req.path ?? req.url ?? '').split('?')[0]) && typeof res.set === 'function') res.set('WWW-Authenticate', 'Basic realm="ALLGlance calendar", charset="UTF-8"');
    res.status(401).json({ error: 'Send Authorization: Bearer <token>: GATEWAY_TOKEN, or a household or person alg_ token (calendar apps: any username, the token as the password).' });
  };
}

// What a guest token may reach on /api/allglance: who it is, and the calendar approvals
// (which themselves only show the calendars it may change). Everything else, /mcp included,
// is refused: tasks, days, chores and milestones are Household's, not the guest's.
const GUEST_PATHS = [/^\/whoami$/, /^\/caldav(\/|$)/];

function guestFence(req, res, next) {
  if (req.scope?.kind !== 'guest') return next();
  const base = String(req.baseUrl ?? '');
  const path = String(req.path ?? req.url ?? '').split('?')[0];
  if (base === '/api/allglance' && GUEST_PATHS.some((re) => re.test(path))) return next();
  return res.status(403).json({ error: 'This is a calendars-only (guest) token. It reads the Family calendars and lists over CalDAV (/caldav/) and nothing else here.' });
}

/**
 * Behind the reverse proxy's Authentik gate the proxy sends X-authentik-username and a
 * shared secret, X-Authentik-Gate. With the right secret (ALLGLANCE_AUTHENTIK_GATE_SECRET)
 * the caller gets the scope of the person token made for that Authentik user
 * (`tokens.mjs add-person ... --authentik <user>`, else the token's name). Otherwise null.
 */
export function authentikScope(req, store, secret) {
  if (!secret || !store) return null;
  const gate = String(req.headers?.['x-authentik-gate'] ?? '');
  if (!gate || !sameSecret(gate, secret)) return null;
  const record = store.byAuthentik(req.headers?.['x-authentik-username']);
  return record ? scopeOf(record) : null;
}

/** The scope a token signs in to Vikunja's /dav with, or null. That CalDAV is all of
 *  Vikunja and cannot be filtered, so a guest (calendars-only) token never gets it. */
export function davScope(secret, { isAdmin, tokens }) {
  if (isAdmin(secret)) return ADMIN;
  const r = tokens?.lookup(secret);
  return r && r.kind !== 'guest' ? scopeOf(r) : null;
}

/* ------------------------------------------------------------------ privacy */

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Parse VIKUNJA_PRIVATE_PROJECTS ("12:3,14:5") into project id -> owner id. Throws on a typo. */
export function parsePrivateProjects(text) {
  const out = new Map();
  for (const part of String(text ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = /^(\d+)\s*:\s*(\S+)$/.exec(part);
    if (!m) throw new Error(`VIKUNJA_PRIVATE_PROJECTS: "${part}" should be <project id>:<owner id>, e.g. 12:3`);
    out.set(m[1], m[2]);
  }
  return out;
}

/** The privacy rules for one gateway, from config.access. */
export function policyFrom(access = {}) {
  const label = String(access.privateLabel ?? 'private').trim().toLowerCase() || 'private';
  return {
    label,
    tag: new RegExp(`#${escapeRe(label)}(?![\\p{L}\\p{N}_/-])`, 'iu'),
    projects: parsePrivateProjects(access.privateProjects),
    omiOwner: String(access.omiOwner ?? '').trim(),
  };
}

/** Every id an item belongs to: all assignees the source records, not only the first. */
export function ownersOf(item) {
  const ids = new Set();
  for (const x of [item ?? {}, item?.extra ?? {}]) {
    if (x.owner_id != null && x.owner_id !== '') ids.add(String(x.owner_id));
    if (x.assignee_id != null && x.assignee_id !== '') ids.add(String(x.assignee_id));
    for (const a of Array.isArray(x.assignees) ? x.assignees : []) if (a?.id != null) ids.add(String(a.id));
    for (const id of Array.isArray(x.assignedUserSyncIds) ? x.assignedUserSyncIds : []) if (id) ids.add(String(id));
    for (const id of Array.isArray(x.assigned_user_sync_ids) ? x.assigned_user_sync_ids : []) if (id) ids.add(String(id));
  }
  return ids;
}

/**
 * Who a private item belongs to, or null when it is not private.
 * @param {object} item  a canonical task, a dayGLANCE block, a chore or a milestone
 * @param {string} source  'vikunja' | 'dayglance' | 'lastglance' | 'lifeglance'
 * @param {ReturnType<typeof policyFrom>} policy
 * @returns {Set<string>|null}
 */
export function privateOwners(item, source, policy) {
  if (source === 'vikunja') {
    const x = item?.extra ?? item ?? {};
    const labelled = (Array.isArray(x.labels) ? x.labels : []).some((l) => String(l?.title ?? '').trim().toLowerCase() === policy.label);
    const projectOwner = policy.projects.get(String(item?.project_id ?? x.project_id ?? ''));
    if (!labelled && !projectOwner) return null;
    const owners = ownersOf(item);
    if (projectOwner) owners.add(projectOwner);
    return owners;
  }
  if (source === 'dayglance') {
    return policy.tag.test(String(item?.title ?? '')) ? ownersOf(item) : null;
  }
  return null; // lastGLANCE and lifeGLANCE carry no privacy marker
}

/** Whether `scope` may see `item`. A guest sees no task, block, chore or milestone. */
export function canSee(scope, item, source, policy) {
  if (scope.kind === 'admin') return true;
  if (scope.kind === 'guest') return false;
  const owners = privateOwners(item, source, policy);
  if (!owners) return true;
  return scope.kind === 'person' && scope.ids.some((id) => owners.has(id));
}

/** Omi is one person's wearable: admin, or a person token of OMI_OWNER_ID. */
export function omiAllowed(scope, policy) {
  if (scope.kind === 'admin') return true;
  return scope.kind === 'person' && Boolean(policy.omiOwner) && scope.ids.includes(policy.omiOwner);
}

/** Why `scope` may not call tool `name`, or null when it may. */
export function toolRefusal(scope, name, policy) {
  if (scope.kind === 'admin') return null;
  if (scope.kind === 'guest' && name !== 'allglance_whoami') return `${name}: this is a calendars-only (guest) token; it reads its calendars over CalDAV (/caldav/), not tools.`;
  if (name.startsWith('vikunja_native_')) {
    return `${name} is Vikunja's own tool and cannot hide private tasks, so only the admin token (GATEWAY_TOKEN) may use it. Use the allglance_* tools.`;
  }
  if (name.startsWith('omi_') && !omiAllowed(scope, policy)) {
    return `${name} reads one person's Omi wearable. Only the admin token${policy.omiOwner ? ` and ${policy.omiOwner}'s person token` : ''} may use it${policy.omiOwner ? '' : ' (OMI_OWNER_ID is not set)'}.`;
  }
  return null;
}

/** What GET /api/allglance/whoami and allglance_whoami answer. */
export function whoami(scope, policy, { omiEnabled = false } = {}) {
  return {
    scope: scope.kind,
    owner_id: scope.owner_id ?? null,
    ...(scope.kind === 'person' ? { also: scope.ids.filter((id) => id !== scope.owner_id) } : {}),
    name: scope.name ?? null,
    sees_private: scope.kind === 'admin' ? 'all' : scope.kind === 'person' ? 'own' : 'none',
    ...(scope.kind === 'guest' ? { calendars_only: true } : {}),
    omi: omiEnabled && omiAllowed(scope, policy),
  };
}

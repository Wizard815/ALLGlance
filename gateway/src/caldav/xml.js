// A small namespace-aware XML reader for WebDAV request bodies (PROPFIND, REPORT). Bodies are
// a few hundred bytes from calendar apps; this reads elements and text, resolves prefixes to
// namespace URIs, and ignores comments, processing instructions and DOCTYPEs (no entities are
// expanded beyond the five XML ones, so there is nothing to blow up).

export const NS = {
  DAV: 'DAV:',
  CAL: 'urn:ietf:params:xml:ns:caldav',
  CS: 'http://calendarserver.org/ns/',
  APPLE: 'http://apple.com/ns/ical/',
};

const ENT = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const decode = (s) => s.replace(/&(lt|gt|amp|quot|apos);|&#(\d+);|&#x([0-9a-f]+);/gi, (m, n, d, h) => (n ? ENT[n] : String.fromCodePoint(d ? Number(d) : parseInt(h, 16))));

/** Parse into { ns, name, attrs, children, text }. Throws on badly nested input. */
export function parseXml(text) {
  const src = String(text ?? '').replace(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>/g, '');
  const root = { ns: null, name: '#root', attrs: {}, children: [], text: '', scope: { xml: 'http://www.w3.org/XML/1998/namespace' } };
  const stack = [root];
  const re = /<(\/?)([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)|<!\[CDATA\[([\s\S]*?)\]\]>/g;
  let m;
  while ((m = re.exec(src))) {
    const top = stack.at(-1);
    if (m[5] !== undefined || m[6] !== undefined) { top.text += m[6] ?? decode(m[5]); continue; }
    const [, close, qname, rawAttrs, selfClose] = m;
    if (close) {
      const done = stack.pop();
      if (!done || done.qname !== qname) throw new Error(`badly nested XML near </${qname}>`);
      continue;
    }
    const attrs = {};
    const scope = { ...top.scope };
    for (const a of rawAttrs.matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      const v = decode(a[2] ?? a[3] ?? '');
      if (a[1] === 'xmlns') scope[''] = v;
      else if (a[1].startsWith('xmlns:')) scope[a[1].slice(6)] = v;
      else attrs[a[1]] = v;
    }
    const i = qname.indexOf(':');
    const prefix = i < 0 ? '' : qname.slice(0, i);
    const el = { ns: scope[prefix] ?? null, name: i < 0 ? qname : qname.slice(i + 1), qname, attrs, children: [], text: '', scope };
    top.children.push(el);
    if (!selfClose) stack.push(el);
  }
  if (stack.length !== 1) throw new Error('unclosed XML element');
  return root.children[0] ?? null;
}

export const kids = (el, ns, name) => (el?.children ?? []).filter((c) => (ns == null || c.ns === ns) && (name == null || c.name === name));
export const kid = (el, ns, name) => kids(el, ns, name)[0] ?? null;

/** Find the first descendant (depth-first) with this name. */
export function find(el, ns, name) {
  for (const c of el?.children ?? []) {
    if (c.ns === ns && c.name === name) return c;
    const deeper = find(c, ns, name);
    if (deeper) return deeper;
  }
  return null;
}

export const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const PREFIX = { [NS.DAV]: 'd', [NS.CAL]: 'cal', [NS.CS]: 'cs', [NS.APPLE]: 'ical' };

/** Qualified name for a property element we write back. Unknown namespaces get their own xmlns. */
export function tag(ns, name, inner = null) {
  const p = PREFIX[ns];
  const open = p ? `${p}:${name}` : `x:${name} xmlns:x="${esc(ns ?? '')}"`;
  const close = p ? `${p}:${name}` : `x:${name}`;
  return inner === null || inner === '' ? `<${open}/>` : `<${open}>${inner}</${close}>`;
}

export const multistatus = (responses) => `<?xml version="1.0" encoding="utf-8"?>\n<d:multistatus xmlns:d="DAV:" xmlns:cal="${NS.CAL}" xmlns:cs="${NS.CS}" xmlns:ical="${NS.APPLE}">${responses.join('')}</d:multistatus>\n`;

/** One <response>: found props (array of xml strings) as 200, missing ones (ns/name pairs) as 404. */
export function response(href, found, missing = []) {
  let out = `<d:response><d:href>${esc(href)}</d:href>`;
  if (found.length) out += `<d:propstat><d:prop>${found.join('')}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`;
  if (missing.length) out += `<d:propstat><d:prop>${missing.map(([ns, n]) => tag(ns, n)).join('')}</d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>`;
  if (!found.length && !missing.length) out += '<d:propstat><d:prop/><d:status>HTTP/1.1 200 OK</d:status></d:propstat>';
  return out + '</d:response>';
}

export const statusResponse = (href, status) => `<d:response><d:href>${esc(href)}</d:href><d:status>HTTP/1.1 ${status}</d:status></d:response>`;

/** A DAV:error body with one precondition element (RFC 4791 section 1.3). */
export const errorBody = (ns, name, message = '') => `<?xml version="1.0" encoding="utf-8"?>\n<d:error xmlns:d="DAV:" xmlns:cal="${NS.CAL}">${tag(ns, name)}${message ? `<d:responsedescription>${esc(message)}</d:responsedescription>` : ''}</d:error>\n`;

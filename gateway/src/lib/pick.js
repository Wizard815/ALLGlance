// Find one thing by its id or by how a person says its name.

export const low = (s) => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * The entry whose `id` is `which`, else the one with that title, else the only one whose title
 * contains it. `prefer` breaks ties (open items before ticked ones). Throws with the choices.
 */
export function pickOne(entries, which, { where, prefer = () => true, fail }) {
  const byId = entries.find((x) => x.id === which);
  if (byId) return byId;
  const w = low(which);
  for (const found of w ? [entries.filter((x) => low(x.title) === w), entries.filter((x) => low(x.title).includes(w))] : []) {
    const first = found.filter(prefer);
    const hits = first.length ? first : found;
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) throw fail(`Several on ${where} match "${which}": ${hits.slice(0, 8).map((x) => `${x.title} (id ${x.id})`).join('; ')}. Pass the id.`, 409);
  }
  throw fail(`Nothing called "${which}" on ${where}.`, 404);
}

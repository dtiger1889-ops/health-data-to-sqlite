// Mood-tracker glue: the ONLY module analyses import to learn activity names, the
// mood metric, or the entry tables. It reads config/mood_tracker.mjs (the file you
// edit) and loads the adapter named there (adapters/<name>.mjs).
//
// Internal names: the database keeps the historical prefix `daylio` for the mood
// source -- tables daylio_entry / daylio_tag / daylio_entry_tag and metrics
// daylio.mood_score / daylio.tag.<key>. Whatever adapter you plug in writes to these
// same names, so every analysis keeps working. Treat the prefix as an internal label,
// not as "this only works with Daylio". New code should reach it through NS /
// MOOD_METRIC / tagMetric() below rather than as a string literal.
import {
  TRACKER, MOOD_SCALE, ACTIVITIES, GROUPS, DOCTOR_CATEGORIES, DRIVER_ROLES, DASHBOARD_SOCIAL,
} from './config/mood_tracker.mjs';

export { TRACKER, MOOD_SCALE, ACTIVITIES, GROUPS, DOCTOR_CATEGORIES, DRIVER_ROLES, DASHBOARD_SOCIAL };

export const NS = 'daylio';
export const MOOD_METRIC = `${NS}.mood_score`;
export const ENTRY_COUNT_METRIC = `${NS}.entry_count`;

// tag name -> stable key ("Movies & TV" -> "movies_tv"); keys feed metric names, so keep the rule stable
export const tagKey = (s) => String(s).replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase() || 'col';
export const tagMetric = (name) => `${NS}.tag.${tagKey(name)}`;

export function roleNames(role) {
  if (!(role in ACTIVITIES)) throw new Error(`unknown activity role '${role}' -- add it to ACTIVITIES in config/mood_tracker.mjs`);
  return ACTIVITIES[role];
}
export const roleMetrics = (role) => roleNames(role).map(tagMetric);
export function groupRoles(group) {
  if (!(group in GROUPS)) throw new Error(`unknown activity group '${group}' -- add it to GROUPS in config/mood_tracker.mjs`);
  return GROUPS[group];
}
export const groupNames = (group) => [...new Set(groupRoles(group).flatMap(roleNames))];
export const groupMetrics = (group) => [...new Set(groupNames(group).map(tagMetric))];

// predicate: does a raw tag name belong to this list of names? (case/punctuation-insensitive)
export function nameMatcher(names) {
  const keys = new Set(names.map(tagKey));
  return (n) => keys.has(tagKey(n));
}
// SQL placeholder list for `metric IN (...)`; an empty list becomes IN (NULL), which matches nothing
export const sqlIn = (list) => (list.length ? list.map(() => '?').join(',') : 'NULL');

// linear rescale of a tracker's own score range onto MOOD_SCALE (for adapters)
export function rescale(v, lo, hi, { higherIsBetter = true } = {}) {
  if (v == null || !Number.isFinite(Number(v))) return null;
  let t = (Number(v) - lo) / (hi - lo);
  if (!higherIsBetter) t = 1 - t;
  return MOOD_SCALE.min + t * (MOOD_SCALE.max - MOOD_SCALE.min);
}

export async function loadAdapter(name = TRACKER.adapter) {
  const mod = await import(new URL(`./adapters/${name}.mjs`, import.meta.url));
  if (typeof mod.normalize !== 'function') throw new Error(`adapters/${name}.mjs must export normalize(raw)`);
  return mod;
}

// Validate an adapter's output against the contract (see adapters/_template.mjs).
export function checkNormalized(n) {
  const errs = [];
  if (!n || !Array.isArray(n.entries)) errs.push('entries must be an array');
  if (!n || !Array.isArray(n.tags)) errs.push('tags must be an array');
  const tagIds = new Set((n?.tags || []).map((t) => String(t.id)));
  for (const e of n?.entries || []) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(e.date ?? '')) { errs.push(`entry ${e.id}: date must be YYYY-MM-DD`); break; }
    if (e.score != null && (e.score < MOOD_SCALE.min || e.score > MOOD_SCALE.max)) { errs.push(`entry ${e.id}: score ${e.score} outside ${MOOD_SCALE.min}..${MOOD_SCALE.max}`); break; }
    const bad = (e.tagIds || []).find((t) => !tagIds.has(String(t)));
    if (bad !== undefined) { errs.push(`entry ${e.id}: tag id ${bad} not in tags[]`); break; }
  }
  if (errs.length) throw new Error('adapter output failed the contract:\n  ' + errs.join('\n  '));
  return n;
}

// Write normalized entries into the mood tables + daily facts. build.mjs passes its own
// dumpRaw/addFact so this module stays storage-agnostic.
export function ingestMood(n, { dumpRaw, addFact }) {
  checkNormalized(n);
  const tagName = new Map(n.tags.map((t) => [String(t.id), t.name]));
  dumpRaw(`${NS}_entry`, n.entries.map((e) => ({
    id: e.id, datetime: e.datetime ?? null, date: e.date, score: e.score ?? null, raw_mood: e.rawMood ?? null, note: e.note ?? null,
  })));
  dumpRaw(`${NS}_tag`, n.tags.map((t) => ({ id: t.id, name: t.name })));
  const dayMood = new Map(), dayTagCnt = new Map(), links = [];
  for (const e of n.entries) {
    if (e.score != null) (dayMood.get(e.date) || dayMood.set(e.date, []).get(e.date)).push(Number(e.score));
    for (const t of e.tagIds || []) {
      const nm = tagName.get(String(t)) ?? String(t);
      links.push({ entry_id: e.id, date: e.date, tag_id: t, tag: nm });
      const m = dayTagCnt.get(e.date) || dayTagCnt.set(e.date, new Map()).get(e.date);
      m.set(nm, (m.get(nm) ?? 0) + 1);
    }
  }
  dumpRaw(`${NS}_entry_tag`, links);
  for (const [date, scores] of dayMood) {
    addFact(date, NS, MOOD_METRIC, Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 1000) / 1000);
    addFact(date, NS, ENTRY_COUNT_METRIC, scores.length);
  }
  for (const [date, m] of dayTagCnt) for (const [nm, c] of m) addFact(date, NS, tagMetric(nm), c, nm);
  return { entries: n.entries.length, tags: n.tags.length, links: links.length, moodDays: dayMood.size };
}

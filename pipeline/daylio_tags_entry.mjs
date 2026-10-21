// Tag -> mood at the entry level: each activity tag is paired with the mood of the entry
// it was logged on (not the day's average mood). For every tag with >= 30 entries,
// prints its mean mood and the difference from entries without it; top 12 and bottom 12.
// Tags and mood are logged together, so this shows association, not cause.
// Reads daylio_entry / daylio_entry_tag from health.db; prints to stdout.
// Usage: node daylio_tags_entry.mjs
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const db = new DatabaseSync(join(dirname(fileURLToPath(import.meta.url)), 'health.db'));

// entry mood (score 5=best..1=worst) and its tags
const entries = db.prepare('SELECT id, score FROM daylio_entry WHERE score IS NOT NULL').all();
const moodOf = new Map(entries.map((r) => [r.id, Number(r.score)]));
const allMoods = [...moodOf.values()];
const base = allMoods.reduce((a, b) => a + b, 0) / allMoods.length;
const links = db.prepare('SELECT entry_id, tag FROM daylio_entry_tag').all();
const byTag = new Map();
for (const l of links) { if (!moodOf.has(l.entry_id)) continue; if (!byTag.has(l.tag)) byTag.set(l.tag, []); byTag.get(l.tag).push(moodOf.get(l.entry_id)); }
const taggedEntryIds = new Map(); // tag -> Set(entry ids)
for (const l of links) { if (!taggedEntryIds.has(l.tag)) taggedEntryIds.set(l.tag, new Set()); taggedEntryIds.get(l.tag).add(l.entry_id); }

const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const res = [];
for (const [tag, moods] of byTag) {
  if (moods.length < 30) continue;
  const withSet = taggedEntryIds.get(tag);
  const without = entries.filter((r) => !withSet.has(r.id)).map((r) => Number(r.score));
  res.push({ tag, n: moods.length, withM: mean(moods), delta: mean(moods) - mean(without) });
}
res.sort((a, b) => b.delta - a.delta);
console.log(`Entry-level tag -> mood (mood 5=best, baseline ${base.toFixed(3)}, n=${entries.length} entries)\n`);
console.log('  BOOSTERS                 delta   mean   n');
for (const t of res.slice(0, 12)) console.log(`  ${t.tag.padEnd(24)} ${(t.delta >= 0 ? '+' : '') + t.delta.toFixed(2)}  ${t.withM.toFixed(2)}  ${t.n}`);
console.log('  DRAGGERS:');
for (const t of res.slice(-12).reverse()) console.log(`  ${t.tag.padEnd(24)} ${(t.delta >= 0 ? '+' : '') + t.delta.toFixed(2)}  ${t.withM.toFixed(2)}  ${t.n}`);
db.close();

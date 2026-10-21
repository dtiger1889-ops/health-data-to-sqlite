// Tag free-text mood-tracker notes with symptom categories using the regexes in CATS,
// write one {date, category} row per flagged day to raw/notes_flags.json, then compare
// flagged days against mood, anxiety, sleep and bowel-log metrics from health.db.
// CATS is plain keyword matching with a small set of generic starter words; replace them
// with the words you actually use, or the flags will miss most of your notes.
// crash_drivers.mjs and lag_drivers.mjs read the med_gap category, so keep that name.
// Usage: node notes_flags.mjs
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const root = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(join(root, 'health.db'));
const di = (d) => Math.round(new Date(d + 'T00:00:00Z').getTime() / 86400000);

// Generic starter categories. Replace the words with the ones you actually use in your notes.
const CATS = {
  anxiety: /anxious|anxiety|worried|panic/,
  low_mood: /\bsad\b|low mood|feeling down|depressed|hopeless/,
  poor_sleep: /slept badly|bad sleep|couldn'?t sleep|insomnia|woke up at night/,
  pain: /pain|hurts|ache|sore/,
  illness: /\b(sick|ill|fever|flu|nausea|vomit\w*)\b/,
  fatigue: /tired|exhausted|fatigue|no energy/,
  med_gap: /missed (my )?(meds?|dose)|forgot (my )?(meds?|dose)|ran out of (my )?meds?/,
};
const notes = db.prepare("SELECT date, note FROM daylio_entry WHERE note IS NOT NULL AND trim(note)!=''").all();
const dayCats = new Map(); // 'YYYY-MM-DD' -> Set(cat)
const flat = [];
for (const r of notes) {
  const t = r.note.toLowerCase();
  for (const [c, re] of Object.entries(CATS)) if (re.test(t)) {
    if (!dayCats.has(r.date)) dayCats.set(r.date, new Set());
    if (!dayCats.get(r.date).has(c)) { dayCats.get(r.date).add(c); flat.push({ date: r.date, category: c }); }
  }
}
writeFileSync(join(root, 'raw', 'notes_flags.json'), JSON.stringify(flat, null, 0));
console.log('flag counts (days):');
const counts = {}; for (const f of flat) counts[f.category] = (counts[f.category] || 0) + 1;
console.log('  ' + Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([c, n]) => `${c}:${n}`).join('  '));

// ---- load daily metrics from health.db + GI flare days ----
const metric = (m) => new Map(db.prepare('SELECT date,value_num FROM fact_daily WHERE metric=? AND value_num IS NOT NULL').all(m).map((r) => [di(r.date), r.value_num]));
const mood = metric('daylio.mood_score'), anx = metric('emoods.anxiety'), dep = metric('emoods.depressed'), sleep = metric('saa.sleep_hours'), pcount = metric('pooplog.count');
const ev = db.prepare('SELECT date,type,color,blood FROM pooplog_event').all();
const gid = new Map();
for (const r of ev) { const k = di(r.date.slice(0, 10)); const b = Number(String(r.type).replace(/\D/g, '')) || 0; if (!gid.has(k)) gid.set(k, { n: 0, mx: 0, bad: false }); const o = gid.get(k); o.n++; o.mx = Math.max(o.mx, b); if (/black|maroon/i.test(r.color) || /yes/i.test(r.blood)) o.bad = true; }
const flareSet = new Set([...gid.keys()].filter((k) => { const o = gid.get(k); return o.mx >= 6 || o.bad || o.n >= 4; }));
const giDays = new Set(gid.keys());
const baseFlare = flareSet.size / giDays.size;
const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const base = { mood: mean([...mood.values()]), anx: mean([...anx.values()]), dep: mean([...dep.values()]), sleep: mean([...sleep.values()]) };
console.log(`\nbaselines: mood ${base.mood.toFixed(2)} anx ${base.anx.toFixed(2)} dep ${base.dep.toFixed(2)} sleep ${base.sleep.toFixed(2)} | GI flare rate ${(100 * baseFlare).toFixed(1)}%\n`);

const dayIdxOf = (cat) => [...dayCats].filter(([, s]) => s.has(cat)).map(([d]) => di(d));
function deltaAt(idxs, map, b, lag = 0) { const v = idxs.map((i) => map.get(i + lag)).filter((x) => x !== undefined); return v.length ? { d: mean(v) - b, n: v.length } : { d: null, n: 0 }; }
const fmt = (o) => o.d == null ? ' n/a   ' : `${(o.d >= 0 ? '+' : '') + o.d.toFixed(2)} (n=${o.n})`;

// illness-note days -> GI flare rate, sleep and mood on the same and next 2 days
const gl = dayIdxOf('illness');
console.log(`=== illness note days (n=${gl.length}) ===`);
for (const lag of [0, 1, 2]) {
  const fr = gl.map((i) => flareSet.has(i + lag) ? 1 : 0); const giN = gl.filter((i) => giDays.has(i + lag)).length;
  const inFlare = gl.filter((i) => flareSet.has(i + lag)).length;
  console.log(`  +${lag}d: GI-flare ${(100 * inFlare / Math.max(giN, 1)).toFixed(0)}% of logged days (${inFlare}/${giN}, base ${(100 * baseFlare).toFixed(0)}%) | mood ${fmt(deltaAt(gl, mood, base.mood, lag))} | sleep ${fmt(deltaAt(gl, sleep, base.sleep, lag))}`);
}

// pain-note days -> mood, sleep, and how many are also fatigue-flagged
const painDays = dayIdxOf('pain');
const fatigueDays = new Set(dayIdxOf('fatigue'));
console.log(`\n=== pain note days (n=${painDays.length}) ===`);
console.log(`  mood ${fmt(deltaAt(painDays, mood, base.mood))} | sleep ${fmt(deltaAt(painDays, sleep, base.sleep))} | depressed ${fmt(deltaAt(painDays, dep, base.dep))} | also-fatigue-flagged: ${painDays.filter((i) => fatigueDays.has(i)).length}`);

// missed-medication-note days -> mood, anxiety, depression on the same and next day
const mg = dayIdxOf('med_gap');
console.log(`\n=== missed-medication note days (n=${mg.length}) ===`);
for (const lag of [0, 1]) console.log(`  +${lag}d: mood ${fmt(deltaAt(mg, mood, base.mood, lag))} | anxiety ${fmt(deltaAt(mg, anx, base.anx, lag))} | depressed ${fmt(deltaAt(mg, dep, base.dep, lag))}`);

// fatigue-note days -> was sleep actually short? (mean sleep on and before those days)
const fa = dayIdxOf('fatigue');
console.log(`\n=== fatigue note days (n=${fa.length}) -- test "fatigue despite sleep" ===`);
console.log(`  sleep same-night ${fmt(deltaAt(fa, sleep, base.sleep, 0))} | prior-night ${fmt(deltaAt(fa, sleep, base.sleep, -1))} | mood ${fmt(deltaAt(fa, mood, base.mood))}`);
db.close();

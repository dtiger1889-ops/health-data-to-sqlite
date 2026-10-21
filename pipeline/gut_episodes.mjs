// Flare-aligned gut analysis: find GI flare episodes in the bowel log and average mood,
// sleep and anxiety on the days before and after each flare starts. A daily correlation
// can miss effects that only happen around episodes; this lines the episodes up instead.
// A flare day = Bristol type >= 6, black/maroon colour, blood, or >= 4 events that day.
// Reads pooplog_event and fact_daily from health.db; prints to stdout.
// Usage: node gut_episodes.mjs
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const db = new DatabaseSync(join(dirname(fileURLToPath(import.meta.url)), 'health.db'));
const di = (d) => Math.round(new Date(d + 'T00:00:00Z').getTime() / 86400000);
const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;

// --- per-day flare flags from the raw events ---
const ev = db.prepare('SELECT date,type,color,blood FROM pooplog_event').all();
const day = new Map();
for (const r of ev) {
  const k = di(r.date.slice(0, 10));
  const b = Number(String(r.type).replace(/\D/g, '')) || 0;
  if (!day.has(k)) day.set(k, { n: 0, maxB: 0, black: false, blood: false });
  const o = day.get(k); o.n++; o.maxB = Math.max(o.maxB, b);
  if (/black|maroon/i.test(r.color)) o.black = true;
  if (/yes/i.test(r.blood)) o.blood = true;
}
const isFlare = (o) => o && (o.maxB >= 6 || o.black || o.blood || o.n >= 4);
const flareDays = [...day.keys()].filter((k) => isFlare(day.get(k))).sort((a, b) => a - b);
// group into episodes: an onset is a flare day with no flare in the previous 4 days
const onsets = flareDays.filter((k) => ![1, 2, 3, 4].some((g) => day.has(k - g) && isFlare(day.get(k - g))));
console.log(`flare-days: ${flareDays.length} | distinct episodes (onsets): ${onsets.length}\n`);

// --- target metrics ---
const metrics = { mood: 'daylio.mood_score', anxiety: 'emoods.anxiety', depressed: 'emoods.depressed', elevated: 'emoods.elevated', sleep: 'saa.sleep_hours' };
const M = {}; const base = {};
for (const [lab, m] of Object.entries(metrics)) {
  const rows = db.prepare('SELECT date,value_num FROM fact_daily WHERE metric=? AND value_num IS NOT NULL').all(m);
  const map = new Map(rows.map((r) => [di(r.date), r.value_num]));
  M[lab] = map; base[lab] = mean([...map.values()]);
}
console.log('baseline means: ' + Object.entries(base).map(([k, v]) => `${k} ${v.toFixed(2)}`).join('  ') + '\n');

// --- align: for each offset, mean across episodes (delta vs baseline) ---
const offsets = [-3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7];
console.log('Δ vs baseline, averaged across episodes (offset 0 = flare onset):');
console.log('  off  ' + Object.keys(metrics).map((k) => k.padStart(9)).join('') + '     n(mood)');
for (const off of offsets) {
  let line = `  ${String(off).padStart(3)}  `;
  let nm = 0;
  for (const lab of Object.keys(metrics)) {
    const vals = onsets.map((k) => M[lab].get(k + off)).filter((v) => v !== undefined);
    if (lab === 'mood') nm = vals.length;
    const d = vals.length ? mean(vals) - base[lab] : null;
    line += (d == null ? 'n/a' : (d >= 0 ? '+' : '') + d.toFixed(2)).padStart(9);
  }
  console.log(line + `      ${nm}`);
}
db.close();

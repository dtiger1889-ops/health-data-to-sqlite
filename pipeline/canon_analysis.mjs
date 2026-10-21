// Quick correlation overview on the canonical series (canon.* = one value per day merged across
// devices): same-day and best-lag (-3..+3 days) correlations of resting HR, sleep and steps with
// mood/anxiety/depressed/elevated; next-day mood after short (<6h) vs long (>=7h) sleep; yearly means.
// Correlations need at least 90 overlapping days. Reads pipeline/health.db. Run: node canon_analysis.mjs
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const db = new DatabaseSync(join(dirname(fileURLToPath(import.meta.url)), 'health.db'));
const di = (d) => Math.round(new Date(d + 'T00:00:00Z').getTime() / 86400000);
const M = (m) => new Map(db.prepare('SELECT date,value_num FROM fact_daily WHERE metric=? AND value_num IS NOT NULL').all(m).map((r) => [di(r.date), r.value_num]));
const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
function corrLag(a, b, lag, minN = 90) {
  let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  for (const [t, x] of a) { const y = b.get(t + lag); if (y === undefined) continue; n++; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y; }
  if (n < minN) return null;
  const cov = sxy - sx * sy / n, vx = sxx - sx * sx / n, vy = syy - sy * sy / n;
  if (vx <= 0 || vy <= 0) return null;
  return { r: cov / Math.sqrt(vx * vy), n };
}
const hr = M('canon.resting_hr'), sl = M('canon.sleep_hours'), st = M('canon.steps');
const mood = M('daylio.mood_score'), anx = M('emoods.anxiety'), dep = M('emoods.depressed'), elev = M('emoods.elevated');
const targets = { mood: mood, anxiety: anx, depressed: dep, elevated: elev };
const drivers = { 'canon.resting_hr': hr, 'canon.sleep_hours': sl, 'canon.steps': st };

console.log('=== same-day + best-lag(-3..+3) correlation, canonical drivers vs mood/emoods (minN=90) ===');
console.log('  driver            target      r@0      best-lag');
for (const [dn, dm] of Object.entries(drivers)) for (const [tn, tm] of Object.entries(targets)) {
  const r0 = corrLag(dm, tm, 0); let best = null;
  for (let k = -3; k <= 3; k++) { const r = corrLag(dm, tm, k); if (r && (!best || Math.abs(r.r) > Math.abs(best.r))) best = { ...r, k }; }
  if (r0) console.log(`  ${dn.padEnd(18)}${tn.padEnd(10)} ${(r0.r >= 0 ? '+' : '') + r0.r.toFixed(3)} (n=${r0.n})   ${best.r >= 0 ? '+' : ''}${best.r.toFixed(3)} @${best.k}d`);
}

console.log('\n=== canon.sleep_hours -> NEXT-DAY mood & elevated (full span) ===');
const nd = (cond, tgt) => { const idx = new Set([...sl.keys()].filter((d) => cond(sl.get(d))).map(Number)); const v = []; for (const d of tgt.keys()) if (idx.has(d - 1)) v.push(tgt.get(d)); return { m: mean(v), n: v.length }; };
const sm = nd((v) => v < 6, mood), lm = nd((v) => v >= 7, mood), se = nd((v) => v < 6, elev), le = nd((v) => v >= 7, elev);
console.log(`  baseline: mood ${mean([...mood.values()]).toFixed(3)}, elevated ${mean([...elev.values()]).toFixed(3)}`);
console.log(`  after SHORT(<6h): mood ${sm.m.toFixed(3)} (n=${sm.n}), elevated ${se.m.toFixed(3)} (n=${se.n})`);
console.log(`  after LONG(>=7h): mood ${lm.m.toFixed(3)} (n=${lm.n}), elevated ${le.m.toFixed(3)} (n=${le.n})`);

console.log('\n=== year-over-year (canonical) ===');
const yr = (map) => { const y = new Map(); for (const [t, v] of map) { const Y = new Date(t * 86400000).getUTCFullYear(); if (!y.has(Y)) y.set(Y, []); y.get(Y).push(v); } return y; };
const series = { rHR: yr(hr), sleep: yr(sl), steps: yr(st), mood: yr(mood), anx: yr(anx), dep: yr(dep) };
const years = [...new Set([...hr.keys(), ...mood.keys()].map((t) => new Date(t * 86400000).getUTCFullYear()))].sort();
console.log('  year   rHR   sleep   steps    mood   anx   dep');
for (const Y of years) {
  const g = (s, dp = 2) => { const a = series[s].get(Y); return a ? mean(a).toFixed(dp) : '-'; };
  console.log(`  ${Y}  ${String(g('rHR', 0)).padStart(4)}  ${String(g('sleep')).padStart(5)}  ${String(g('steps', 0)).padStart(5)}   ${String(g('mood')).padStart(4)}  ${String(g('anx')).padStart(4)}  ${String(g('dep')).padStart(4)}`);
}
db.close();

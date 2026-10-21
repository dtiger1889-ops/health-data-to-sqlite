// Lagged correlations between bowel-log metrics (Poop PLog) and mood, sleep and activity,
// at lags of -7..+7 days. Sign convention: k > 0 means the GI metric LEADS the target by
// k days (GI on day t vs target on day t+k).
// Correlations only: a lead in time does not show that one causes the other.
// Reads fact_daily from health.db; prints to stdout.
// Usage: node gut_lag.mjs
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const db = new DatabaseSync(join(dirname(fileURLToPath(import.meta.url)), 'health.db'));
const rows = db.prepare('SELECT date,metric,value_num FROM fact_daily WHERE value_num IS NOT NULL').all();
const M = new Map();
const di = (d) => Math.round(new Date(d + 'T00:00:00Z').getTime() / 86400000);
for (const r of rows) { if (!M.has(r.metric)) M.set(r.metric, new Map()); M.get(r.metric).set(di(d2(r.date)), r.value_num); }
function d2(s) { return s; }
const MAXLAG = 7, MINN = 60;
function corrAtLag(a, b, lag) {
  let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  for (const [t, x] of a) { const y = b.get(t + lag); if (y === undefined) continue; n++; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y; }
  if (n < MINN) return null;
  const cov = sxy - sx * sy / n, vx = sxx - sx * sx / n, vy = syy - sy * sy / n;
  if (vx <= 0 || vy <= 0) return null;
  return { r: cov / Math.sqrt(vx * vy), n };
}
const gi = ['pooplog.count', 'pooplog.bristol_mean', 'pooplog.urgent_any'];
const targets = ['daylio.mood_score', 'emoods.anxiety', 'emoods.depressed', 'emoods.irritability', 'emoods.elevated', 'saa.sleep_hours', 'fitbit.steps'];
const lags = []; for (let k = -MAXLAG; k <= MAXLAG; k++) lags.push(k);
console.log(`GI lagged cross-correlation. k>0 => GI LEADS target by k days. minN=${MINN}.\n`);
for (const g of gi) {
  const A = M.get(g); if (!A) continue;
  console.log(`### ${g} (n=${A.size} days)`);
  console.log('  target              ' + lags.map((k) => String(k).padStart(6)).join('') + '   | best');
  for (const t of targets) {
    const B = M.get(t); if (!B) continue;
    let best = null; const cells = [];
    for (const k of lags) { const res = corrAtLag(A, B, k); cells.push(res ? res.r : null); if (res && (!best || Math.abs(res.r) > Math.abs(best.r))) best = { ...res, k }; }
    const line = cells.map((r) => (r == null ? '     -' : (r >= 0 ? ' ' : '') + r.toFixed(3))).join('');
    const bestStr = best ? `${best.r >= 0 ? '+' : ''}${best.r.toFixed(3)} @${best.k}d (n=${best.n})` : '-';
    console.log(`  ${t.replace(/^(daylio|emoods|saa|fitbit)\./, '').padEnd(18)}${line}   | ${bestStr}`);
  }
  console.log('');
}
// Rare yes/no events: mean mood/anxiety 1-3 days after the event vs the overall mean.
// Few events means large noise; treat as a lead to look into, not a finding.
console.log('=== Rare GI events -> following-days mood/anxiety (event-window, small n) ===');
const mood = M.get('daylio.mood_score'), anx = M.get('emoods.anxiety');
const bmood = [...mood.values()].reduce((a, b) => a + b, 0) / mood.size;
const banx = [...anx.values()].reduce((a, b) => a + b, 0) / anx.size;
for (const ev of ['pooplog.blood_any', 'pooplog.pain_any']) {
  const m = M.get(ev); if (!m) continue;
  const days = [...m.keys()].filter((t) => m.get(t) === 1);
  for (const lag of [1, 2, 3]) {
    const mv = days.map((t) => mood.get(t + lag)).filter((v) => v !== undefined);
    const av = days.map((t) => anx.get(t + lag)).filter((v) => v !== undefined);
    const mm = mv.length ? (mv.reduce((a, b) => a + b, 0) / mv.length - bmood) : null;
    const am = av.length ? (av.reduce((a, b) => a + b, 0) / av.length - banx) : null;
    console.log(`  ${ev.replace('pooplog.', '').padEnd(10)} +${lag}d: mood ${mm == null ? 'n/a' : (mm >= 0 ? '+' : '') + mm.toFixed(2)} (n=${mv.length}), anxiety ${am == null ? 'n/a' : (am >= 0 ? '+' : '') + am.toFixed(2)} (n=${av.length})`);
  }
}
db.close();

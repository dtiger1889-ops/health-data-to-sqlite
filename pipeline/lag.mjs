// Lagged cross-correlation over fact_daily.
// For each metric pair, find the day-shift (lag) that maximizes |Pearson r|.
// Convention: lag k>0 means metric A LEADS metric B by k days (A_t vs B_{t+k}).
// Usage: node lag.mjs [maxLag=3] [minN=60] [metricSubstr...]
//        node lag.mjs profile <metricA> <metricB> [maxLag=7]   # full lag curve for one pair
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(join(root, 'health.db'));
const argv = process.argv.slice(2);

const rows = db.prepare('SELECT date, metric, value_num FROM fact_daily WHERE value_num IS NOT NULL').all();
const M = new Map(); // metric -> Map(dateIndex -> value), dateIndex = days since epoch
const dayIdx = (d) => Math.round(new Date(d + 'T00:00:00Z').getTime() / 86400000);
for (const r of rows) {
  if (!M.has(r.metric)) M.set(r.metric, new Map());
  M.get(r.metric).set(dayIdx(r.date), r.value_num);
}

// Pearson of A_t vs B_{t+lag}
function corrAtLag(a, b, lag, minN) {
  let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  for (const [t, x] of a) {
    const y = b.get(t + lag);
    if (y === undefined) continue;
    n++; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
  }
  if (n < minN) return null;
  const cov = sxy - (sx * sy) / n, vx = sxx - (sx * sx) / n, vy = syy - (sy * sy) / n;
  if (vx <= 0 || vy <= 0) return null;
  return { r: cov / Math.sqrt(vx * vy), n };
}

if (argv[0] === 'profile') {
  const [, A, B] = argv;
  const maxLag = Number(argv[3]) || 7;
  if (!M.has(A) || !M.has(B)) { console.error('unknown metric(s)'); process.exit(1); }
  console.log(`Lag profile: "${A}" leads "${B}" (k>0 => ${A} precedes ${B})\n  lag    r      n`);
  for (let k = -maxLag; k <= maxLag; k++) {
    const res = corrAtLag(M.get(A), M.get(B), k, 30);
    if (res) console.log(`  ${String(k).padStart(3)}  ${res.r >= 0 ? ' ' : ''}${res.r.toFixed(3)}  ${String(res.n).padStart(5)}`);
  }
  db.close();
} else {
  const maxLag = Number(argv[0]) || 3;
  const minN = Number(argv[1]) || 60;
  const filters = argv.slice(2);
  const metrics = [...M.keys()].filter((m) => (!filters.length || filters.some((f) => m.includes(f))) && M.get(m).size >= minN);
  const out = [];
  for (let i = 0; i < metrics.length; i++)
    for (let j = i + 1; j < metrics.length; j++) {
      let best = null;
      for (let k = -maxLag; k <= maxLag; k++) {
        const res = corrAtLag(M.get(metrics[i]), M.get(metrics[j]), k, minN);
        if (res && (!best || Math.abs(res.r) > Math.abs(best.r))) best = { ...res, lag: k };
      }
      if (best) out.push({ a: metrics[i], b: metrics[j], ...best });
    }
  out.sort((x, y) => Math.abs(y.r) - Math.abs(x.r));
  console.log(`metrics: ${metrics.length}  maxLag: +/-${maxLag}  minN: ${minN}\n`);
  console.log('   r    lag    n    leader -> follower');
  for (const o of out.slice(0, 35)) {
    const lead = o.lag > 0 ? `${o.a} -> ${o.b}` : o.lag < 0 ? `${o.b} -> ${o.a}` : `${o.a} ~ ${o.b} (same day)`;
    console.log(`${o.r >= 0 ? ' ' : ''}${o.r.toFixed(3)}  ${String(Math.abs(o.lag)).padStart(3)}d  ${String(o.n).padStart(4)}  ${lead}`);
  }
  db.close();
}

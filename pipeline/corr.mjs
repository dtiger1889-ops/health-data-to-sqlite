// Pairwise correlation over fact_daily. Usage: node corr.mjs [minN] [metricSubstr...]
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(join(root, 'health.db'));
const args = process.argv.slice(2);
const minN = Number(args[0]) || 60;
const filters = args.slice(1);

const rows = db.prepare('SELECT date, metric, value_num FROM fact_daily WHERE value_num IS NOT NULL').all();
const byMetric = new Map();
for (const r of rows) {
  if (filters.length && !filters.some((f) => r.metric.includes(f))) continue;
  if (!byMetric.has(r.metric)) byMetric.set(r.metric, new Map());
  byMetric.get(r.metric).set(r.date, r.value_num);
}
const metrics = [...byMetric.keys()].filter((m) => byMetric.get(m).size >= minN);

function pearson(a, b) {
  const dates = [...a.keys()].filter((d) => b.has(d));
  const n = dates.length;
  if (n < minN) return null;
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  for (const d of dates) { const x = a.get(d), y = b.get(d); sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y; }
  const cov = sxy - (sx * sy) / n;
  const vx = sxx - (sx * sx) / n, vy = syy - (sy * sy) / n;
  if (vx <= 0 || vy <= 0) return null;
  return { r: cov / Math.sqrt(vx * vy), n };
}

const out = [];
for (let i = 0; i < metrics.length; i++)
  for (let j = i + 1; j < metrics.length; j++) {
    const res = pearson(byMetric.get(metrics[i]), byMetric.get(metrics[j]));
    if (res) out.push({ a: metrics[i], b: metrics[j], ...res });
  }
out.sort((x, y) => Math.abs(y.r) - Math.abs(x.r));
console.log(`metrics: ${metrics.length}  pairs with n>=${minN}: ${out.length}\n`);
console.log('   r     n    metric A                          metric B');
for (const o of out.slice(0, 30))
  console.log(`${o.r >= 0 ? ' ' : ''}${o.r.toFixed(3)}  ${String(o.n).padStart(4)}  ${o.a.padEnd(32)}  ${o.b}`);
db.close();

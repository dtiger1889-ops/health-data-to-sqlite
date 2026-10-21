// Diagnostic to run before using within-day mood swings as an outcome (crash_drivers.mjs,
// crash_revalidate.mjs). Those scripts assume Daylio is logged on a fixed two-prompt schedule
// (one daytime entry, one evening entry), so a day's "swing" is the signed evening-minus-daytime
// difference rather than volatility from when you happened to log.
// This script checks that assumption against your data:
//   (1) hour-of-day histogram: are there two clear logging clusters?
//   (2) entries per day by year: from when is exactly-two-per-day the norm?
//   (3-4) on exactly-2-entry days: is the PM-AM difference structured (direction, weekday vs
//         weekend) or symmetric noise?
// Reads pipeline/health.db (read-only); prints a report. Run: node lability_diag.mjs
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const root = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(join(root, 'health.db'));

// entry score is already on the 1..5 (5=best) scale -- the tracker adapter converts it
const rows = db.prepare('SELECT date, datetime, score FROM daylio_entry').all()
  .filter((r) => r.score != null && r.datetime != null)
  .map((r) => ({ date: r.date, t: Number(r.datetime), s: Number(r.score) }))
  .filter((r) => Number.isFinite(r.t));

// ---------- 1. entry hour-of-day histogram (UTC hours; the time-zone offset does not matter, only the two-cluster shape) ----------
const hist = Array.from({ length: 24 }, () => 0);
for (const r of rows) hist[new Date(r.t).getUTCHours()]++;
console.log('=== 1. entry hour-of-day histogram (UTC hours from epoch; looking for two scheduled clusters) ===');
console.log(hist.map((c, h) => `${String(h).padStart(2)}:${c}`).join('  '));
const top2 = hist.map((c, h) => [h, c]).sort((a, b) => b[1] - a[1]).slice(0, 2).map((x) => x[0]).sort((a, b) => a - b);
console.log(`two modal hours: ${top2[0]}h and ${top2[1]}h\n`);

// ---------- 2. per-year entries-per-day distribution -> schedule onset ----------
const byDay = new Map();
for (const r of rows) { if (!byDay.has(r.date)) byDay.set(r.date, []); byDay.get(r.date).push(r); }
const yearAgg = new Map(); // year -> {days, n1, n2, n3plus}
for (const [date, arr] of byDay) {
  const y = date.slice(0, 4);
  if (!yearAgg.has(y)) yearAgg.set(y, { days: 0, n1: 0, n2: 0, n3: 0 });
  const a = yearAgg.get(y); a.days++;
  if (arr.length === 1) a.n1++; else if (arr.length === 2) a.n2++; else a.n3++;
}
console.log('=== 2. entries-per-day by year (schedule onset = when exactly-2 becomes dominant) ===');
console.log('year   days   1-entry   2-entry   3+entry   %2-entry');
for (const [y, a] of [...yearAgg].sort()) {
  console.log(`${y}   ${String(a.days).padStart(4)}   ${String(a.n1).padStart(6)}   ${String(a.n2).padStart(6)}   ${String(a.n3).padStart(6)}   ${(100 * a.n2 / a.days).toFixed(0)}%`);
}
console.log('');

// ---------- 3 & 4. exactly-2-entry days: signed PM-AM delta, weekday vs weekend, direction ----------
const dow = (d) => new Date(d + 'T12:00:00Z').getUTCDay(); // 0=Sun..6=Sat
const clean2 = [];
for (const [date, arr] of byDay) {
  if (arr.length !== 2) continue;
  const sorted = arr.slice().sort((a, b) => a.t - b.t);
  const am = sorted[0].s, pm = sorted[1].s; // earlier = AM block, later = PM block
  const wk = dow(date); const weekend = wk === 0 || wk === 6;
  clean2.push({ date, am, pm, delta: pm - am, mid: (am + pm) / 2, weekend });
}
const summ = (xs) => {
  const n = xs.length; if (!n) return null;
  const m = xs.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / n);
  return { n, mean: m, sd };
};
const deltas = clean2.map((d) => d.delta);
const wkday = clean2.filter((d) => !d.weekend), wkend = clean2.filter((d) => d.weekend);
console.log('=== 3-4. exactly-2-entry days: signed PM-AM delta (score units; + = evening BETTER than morning) ===');
console.log(`clean 2-entry days: ${clean2.length}`);
const allS = summ(deltas);
console.log(`overall delta: mean ${allS.mean.toFixed(3)}  sd ${allS.sd.toFixed(3)}`);
const wd = summ(wkday.map((d) => d.delta)), we = summ(wkend.map((d) => d.delta));
console.log(`weekday (n=${wd.n}): mean ${wd.mean.toFixed(3)}  sd ${wd.sd.toFixed(3)}`);
console.log(`weekend (n=${we.n}): mean ${we.mean.toFixed(3)}  sd ${we.sd.toFixed(3)}`);

// delta distribution
const distOf = (xs) => {
  const buckets = {};
  for (const d of xs) buckets[d] = (buckets[d] || 0) + 1;
  return Object.entries(buckets).map(([k, v]) => [Number(k), v]).sort((a, b) => a[0] - b[0]);
};
console.log('\ndelta distribution (value: count  [pct]):');
for (const [v, c] of distOf(deltas)) console.log(`  ${v >= 0 ? '+' : ''}${v}: ${String(c).padStart(4)}  [${(100 * c / deltas.length).toFixed(1)}%]`);

// direction breakdown
const recovery = deltas.filter((d) => d > 0).length;
const crash = deltas.filter((d) => d < 0).length;
const flat = deltas.filter((d) => d === 0).length;
const big = deltas.filter((d) => Math.abs(d) >= 2).length;
console.log(`\ndirection: recovery (PM>AM) ${recovery} (${(100 * recovery / deltas.length).toFixed(0)}%)  |  crash (PM<AM) ${crash} (${(100 * crash / deltas.length).toFixed(0)}%)  |  flat ${flat} (${(100 * flat / deltas.length).toFixed(0)}%)`);
console.log(`|delta|>=2 (swing days: mood moved 2+ points between morning and evening): ${big} (${(100 * big / deltas.length).toFixed(1)}%)`);
console.log(`asymmetry check -- mean |crash| ${(crash ? Math.abs(deltas.filter((d) => d < 0).reduce((a, b) => a + b, 0) / crash) : 0).toFixed(2)} vs mean recovery ${(recovery ? deltas.filter((d) => d > 0).reduce((a, b) => a + b, 0) / recovery : 0).toFixed(2)}`);

// weekday-vs-weekend big-swing direction (do weekdays crash more?)
const wdCrash = wkday.filter((d) => d.delta <= -2).length, wdRec = wkday.filter((d) => d.delta >= 2).length;
const weCrash = wkend.filter((d) => d.delta <= -2).length, weRec = wkend.filter((d) => d.delta >= 2).length;
console.log(`\nbig swings by day type:  weekday crash>=2: ${wdCrash}  recovery>=2: ${wdRec}  |  weekend crash>=2: ${weCrash}  recovery>=2: ${weRec}`);

db.close();

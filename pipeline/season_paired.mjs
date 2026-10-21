// Seasonal profile of mood and eMoods scores (winter / spring / summer / autumn), with
// each calendar year as its own control. A season's anomaly = its mean minus that year's
// baseline (the mean of the year's season-means), so anything that drifts slower than a
// year (long-term trends, life changes, switching devices) cancels out and only
// position-in-year is left.
// Statistical unit: the independent sample is the year, not the day. A few years of data
// means only a handful of independent observations, however many days are logged.
// Seasons: winter = Dec-Feb (December counts toward the FOLLOWING year's winter so a
// winter is never split), spring = Mar-May, summer = Jun-Aug, autumn = Sep-Nov.
// Reads fact_daily from health.db; prints to stdout.
// Usage: node season_paired.mjs [metric ...]   (default: mood + the three eMoods axes)
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const db = new DatabaseSync(join(dirname(fileURLToPath(import.meta.url)), 'health.db'));
const args = process.argv.slice(2);
const METRICS = args.length ? args : ['daylio.mood_score', 'emoods.anxiety', 'emoods.depressed', 'emoods.elevated'];
// Optional: EXCLUDE="YYYY-MM-DD..YYYY-MM-DD,..." drops days inside any listed [start,end]
// window before bucketing (unset = use all days). Use it to check whether one period of
// your life is carrying the seasonal shape. Each affected year is re-baselined on the
// days that remain.
const EXCLUDE = (process.env.EXCLUDE || '').split(',').map((s) => s.trim()).filter(Boolean)
  .map((r) => { const [a, b] = r.split('..'); return { a, b }; });
const excluded = (date) => EXCLUDE.some((w) => date >= w.a && date <= w.b);
if (EXCLUDE.length) console.log(`[EXCLUDE active] dropping days in: ${EXCLUDE.map((w) => w.a + '..' + w.b).join(', ')}`);
const MIN_DAYS = 45;           // minimum logged days for a season-year to count (~half of ~90)
const SEASONS = ['winter', 'spring', 'summer', 'autumn'];
const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;

// month -> {season, yearShift}: Dec belongs to next year's winter
function seasonOf(month) {
  if (month === 12) return ['winter', 1];
  if (month <= 2) return ['winter', 0];
  if (month <= 5) return ['spring', 0];
  if (month <= 8) return ['summer', 0];
  return ['autumn', 0];
}

// exact two-sided sign test on m non-zero signs, k of them positive
function signTestP(k, m) {
  if (m === 0) return null;
  const C = (n, r) => { let v = 1; for (let i = 0; i < r; i++) v = v * (n - i) / (i + 1); return v; };
  let tail = 0;
  const kk = Math.min(k, m - k);
  for (let i = 0; i <= kk; i++) tail += C(m, i);
  return Math.min(1, 2 * tail / 2 ** m);
}

for (const metric of METRICS) {
  const rowsAll = db.prepare('SELECT date, value_num FROM fact_daily WHERE metric=? AND value_num IS NOT NULL').all(metric);
  const rows = EXCLUDE.length ? rowsAll.filter((r) => !excluded(r.date)) : rowsAll;
  if (!rows.length) { console.log(`\n### ${metric}: NO DATA\n`); continue; }

  // bucket raw daily values by season-year -> per-(year,season) list
  const bucket = new Map();  // year -> season -> [values]
  for (const r of rows) {
    const y0 = Number(r.date.slice(0, 4)), mo = Number(r.date.slice(5, 7));
    const [s, shift] = seasonOf(mo);
    const y = y0 + shift;
    if (!bucket.has(y)) bucket.set(y, {});
    (bucket.get(y)[s] ||= []).push(r.value_num);
  }

  // per-(year,season): mean + n, dropped if below MIN_DAYS
  const cell = new Map();   // year -> season -> {m, n, gated}
  for (const [y, seas] of bucket) {
    cell.set(y, {});
    for (const s of SEASONS) {
      const v = seas[s] || [];
      cell.get(y)[s] = { m: v.length ? mean(v) : null, n: v.length, gated: v.length >= MIN_DAYS };
    }
  }

  // within-year anomalies: season mean minus the mean of that year's qualifying season-means
  const years = [...cell.keys()].sort();
  const anomaly = new Map();  // year -> season -> anomaly (only for years with >=2 qualifying seasons)
  for (const y of years) {
    const gated = SEASONS.filter((s) => cell.get(y)[s].gated);
    if (gated.length < 2) continue;  // need >=2 seasons to form a within-year contrast
    const baseline = mean(gated.map((s) => cell.get(y)[s].m));
    anomaly.set(y, {});
    for (const s of gated) anomaly.get(y)[s] = cell.get(y)[s].m - baseline;
  }

  // ---- output: grid of within-year anomalies ----
  console.log(`\n### ${metric}  (within-year anomaly = season mean - year's balanced baseline; "." = below coverage gate of ${MIN_DAYS}d)`);
  console.log(`  year    winter   spring   summer   autumn     (n per season)`);
  for (const y of years) {
    const a = anomaly.get(y);
    const cells = SEASONS.map((s) => {
      if (!a || a[s] === undefined) return '   .   ';
      const v = a[s];
      return ((v >= 0 ? '+' : '') + v.toFixed(2)).padStart(7);
    });
    const ns = SEASONS.map((s) => cell.get(y)[s].n).join('/');
    console.log(`  ${y}  ${cells.join('  ')}     (${ns})`);
  }

  // ---- cross-year average profile (mean of per-year anomalies; n = number of years) ----
  const profile = {}, profileN = {};
  for (const s of SEASONS) {
    const vals = years.map((y) => anomaly.get(y)?.[s]).filter((v) => v !== undefined);
    profile[s] = vals.length ? mean(vals) : null;
    profileN[s] = vals.length;
  }
  console.log(`  ----`);
  console.log(`  AVG    ${SEASONS.map((s) => (profile[s] == null ? '   .   ' : ((profile[s] >= 0 ? '+' : '') + profile[s].toFixed(2)).padStart(7))).join('  ')}     (year-level n: ${SEASONS.map((s) => profileN[s]).join('/')})`);

  // ---- key contrasts across years + sign test (year is the independent unit) ----
  const contrast = (sa, sb) => {
    const diffs = years.map((y) => { const a = anomaly.get(y); return (a && a[sa] !== undefined && a[sb] !== undefined) ? a[sa] - a[sb] : null; }).filter((v) => v !== null);
    const pos = diffs.filter((d) => d > 0).length, neg = diffs.filter((d) => d < 0).length;
    return { diffs, m: mean(diffs), pos, neg, p: signTestP(pos, pos + neg) };
  };
  console.log(`  contrasts (sign consistency across years; honest n = #years):`);
  for (const [sa, sb] of [['autumn', 'winter'], ['summer', 'winter'], ['autumn', 'summer'], ['spring', 'winter']]) {
    const c = contrast(sa, sb);
    if (c.m == null) { console.log(`    ${sa}-${sb}: no overlap`); continue; }
    console.log(`    ${(sa + '-' + sb).padEnd(15)} mean ${(c.m >= 0 ? '+' : '') + c.m.toFixed(2)}   ${c.pos}+ / ${c.neg}-   sign-test p=${c.p == null ? '-' : c.p.toFixed(3)}`);
  }

  // ---- leave-one-year-out on the AVG profile: does any single year carry it? ----
  console.log(`  leave-one-year-out (autumn-winter contrast; watch for one year carrying it):`);
  const awYears = years.filter((y) => { const a = anomaly.get(y); return a && a.autumn !== undefined && a.winter !== undefined; });
  const full = mean(awYears.map((y) => anomaly.get(y).autumn - anomaly.get(y).winter));
  for (const drop of awYears) {
    const kept = awYears.filter((y) => y !== drop);
    const m = mean(kept.map((y) => anomaly.get(y).autumn - anomaly.get(y).winter));
    const flag = (full > 0) !== (m > 0) ? '  <-- SIGN FLIPS without this year' : (Math.abs(m - full) > Math.abs(full) * 0.5 ? '  <-- shifts >50%' : '');
    console.log(`    drop ${drop}: autumn-winter = ${(m >= 0 ? '+' : '') + m.toFixed(2)} (full ${(full >= 0 ? '+' : '') + full.toFixed(2)})${flag}`);
  }
}
db.close();

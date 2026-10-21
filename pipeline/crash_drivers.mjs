// What precedes an evening CRASH vs an evening RECOVERY?
// Uses only Daylio days with exactly two entries: the earlier one is treated as the morning/daytime
// check-in (AM), the later one as the evening check-in (PM). DV = PM score - AM score
// (positive = evening better than morning).
// Because the DV is a within-day difference, it already removes multi-year drift and each day's
// overall level, so no within-year demeaning is needed.
// Predictors, by whether they could be caused by the evening mood:
//   - AM-entry tags = predictive: they are logged before the evening mood, so it cannot cause them.
//   - lagged daily  = also safe: last night's sleep vs the trailing-7-day median; the med_gap note flag.
//   - PM-entry tags = concurrent: they describe the evening rather than predict it; reported separately.
// Regression to the mean: a morning tag that lowers the AM score leaves more room to rise, which
// inflates the raw PM-AM gap. The effect to trust is the tag coefficient in  PM ~ AM + tag
// (holding the morning level fixed). Both are printed.
// Tag rankings here are exploratory (many tags tested); crash_revalidate.mjs is the corrected test.
// Reads pipeline/health.db (read-only); prints a report.
// Run: node crash_drivers.mjs
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const root = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(join(root, 'health.db'));

const MIN_TAG = 40;   // min AM-tag occurrences to estimate
const BOOT = 300;     // block-bootstrap reps (resample whole days)

// ---------- load clean exactly-2-entry days ----------
// entry score is already on the 1..5 (5=best) scale -- the tracker adapter converts it
const ents = db.prepare('SELECT id, date, datetime, score FROM daylio_entry').all()
  .filter((r) => r.score != null && r.datetime != null)
  .map((r) => ({ id: String(r.id), date: r.date, t: Number(r.datetime), s: Number(r.score) }))
  .filter((r) => Number.isFinite(r.t));
const byDay = new Map();
for (const r of ents) { if (!byDay.has(r.date)) byDay.set(r.date, []); byDay.get(r.date).push(r); }

const entryTags = new Map(); // entry_id -> Set(tag)
for (const r of db.prepare('SELECT entry_id, tag FROM daylio_entry_tag').all()) {
  const k = String(r.entry_id); if (!entryTags.has(k)) entryTags.set(k, new Set()); entryTags.get(k).add(r.tag);
}
const dow = (d) => new Date(d + 'T12:00:00Z').getUTCDay();

const days = []; // {date, am, pm, delta, weekend, amTags:Set, pmTags:Set}
for (const [date, arr] of byDay) {
  if (arr.length !== 2) continue;
  const [a, b] = arr.slice().sort((x, y) => x.t - y.t);
  const wk = dow(date);
  days.push({ date, am: a.s, pm: b.s, delta: b.s - a.s, weekend: wk === 0 || wk === 6,
    amTags: entryTags.get(a.id) || new Set(), pmTags: entryTags.get(b.id) || new Set() });
}
console.log(`clean exactly-2-entry days: ${days.length}`);

// ---------- tiny OLS via normal equations (Gaussian elimination); X includes intercept col ----------
function ols(X, y) {
  const n = X.length, p = X[0].length;
  const XtX = Array.from({ length: p }, () => new Array(p).fill(0));
  const Xty = new Array(p).fill(0);
  for (let i = 0; i < n; i++) { for (let j = 0; j < p; j++) { Xty[j] += X[i][j] * y[i]; for (let k = 0; k < p; k++) XtX[j][k] += X[i][j] * X[i][k]; } }
  // solve XtX b = Xty
  const M = XtX.map((row, i) => [...row, Xty[i]]);
  for (let c = 0; c < p; c++) {
    let piv = c; for (let r = c + 1; r < p; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    [M[c], M[piv]] = [M[piv], M[c]];
    if (Math.abs(M[c][c]) < 1e-12) return null;
    for (let r = 0; r < p; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let k = c; k <= p; k++) M[r][k] -= f * M[c][k]; }
  }
  return M.map((row, i) => row[p] / row[i]); // beta vector (diagonalized: beta_i = aug / pivot)
}
// mulberry32 fixed-seed RNG (reproducible bootstrap)
function rng(seed) { return function () { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

// ---------- 0. baseline: how much does the evening revert toward / away from morning ----------
const bAB = ols(days.map((d) => [1, d.am]), days.map((d) => d.pm));
console.log(`\n=== baseline  PM = a + b*AM ===`);
console.log(`b(AM->PM) = ${bAB[1].toFixed(3)}  (b<1 => regression toward the middle; the room-to-recover that fakes delta-vs-AM-tag effects)`);
console.log(`weekday mean delta ${mean(days.filter(d=>!d.weekend).map(d=>d.delta)).toFixed(3)}  |  weekend ${mean(days.filter(d=>d.weekend).map(d=>d.delta)).toFixed(3)}`);

// ---------- 1. AM-block tags: conditional evening effect (PM ~ AM + tag) with day block-bootstrap CI ----------
const amTagCounts = new Map();
for (const d of days) for (const t of d.amTags) amTagCounts.set(t, (amTagCounts.get(t) || 0) + 1);
const cands = [...amTagCounts].filter(([, c]) => c >= MIN_TAG).map(([t]) => t);

function condEffect(rows, tag) {
  const X = rows.map((d) => [1, d.am, d.amTags.has(tag) ? 1 : 0]);
  const b = ols(X, rows.map((d) => d.pm));
  return b ? b[2] : null; // coeff on tag, holding AM level fixed
}
const results = [];
for (const tag of cands) {
  const with_ = days.filter((d) => d.amTags.has(tag)), wo = days.filter((d) => !d.amTags.has(tag));
  const rawGap = mean(with_.map((d) => d.delta)) - mean(wo.map((d) => d.delta));
  const cond = condEffect(days, tag);
  // block bootstrap (resample days) for cond CI
  const rand = rng(1337); const boots = [];
  for (let r = 0; r < BOOT; r++) {
    const samp = new Array(days.length); for (let i = 0; i < days.length; i++) samp[i] = days[(rand() * days.length) | 0];
    const c = condEffect(samp, tag); if (c != null) boots.push(c);
  }
  boots.sort((a, b) => a - b);
  const lo = boots[Math.floor(0.025 * boots.length)], hi = boots[Math.floor(0.975 * boots.length)];
  results.push({ tag, n: with_.length, amMean: mean(with_.map((d) => d.am)), rawGap, cond, lo, hi,
    wd: mean(with_.filter(d=>!d.weekend).map(d=>d.delta)), we: with_.some(d=>d.weekend)?mean(with_.filter(d=>d.weekend).map(d=>d.delta)):NaN });
}
results.sort((a, b) => a.cond - b.cond); // most negative (evening-suppressing) first
console.log(`\n=== AM-block tags: conditional evening effect (PM ~ AM + tag), n>=${MIN_TAG}, sorted evening-SUPPRESSING first ===`);
console.log('tag                         n    AMlvl  rawDelta  condPM[95% CI]            wkdayDelta');
for (const r of results) {
  const ci = `[${r.lo.toFixed(2)},${r.hi.toFixed(2)}]`;
  const sig = (r.lo > 0 || r.hi < 0) ? '*' : ' ';
  console.log(`${r.tag.padEnd(26)} ${String(r.n).padStart(4)}  ${r.amMean.toFixed(2)}   ${r.rawGap>=0?'+':''}${r.rawGap.toFixed(2)}    ${sig}${r.cond>=0?'+':''}${r.cond.toFixed(3)} ${ci.padEnd(18)} ${r.wd>=0?'+':''}${r.wd.toFixed(2)}`);
}
console.log('* = bootstrap 95% CI excludes 0.  condPM<0 => given the same morning level, this morning context predicts a WORSE-than-expected evening (a crash signal).');

// ---------- 2. crash vs recovery: AM-tag prevalence enrichment ----------
const crash = days.filter((d) => d.delta < 0), recov = days.filter((d) => d.delta > 0);
console.log(`\n=== AM-tag enrichment: crash days (delta<0, n=${crash.length}) vs recovery days (delta>0, n=${recov.length}) ===`);
console.log('tag                         crash%   recov%   ratio');
const enr = cands.map((t) => {
  const cp = crash.filter((d) => d.amTags.has(t)).length / crash.length;
  const rp = recov.filter((d) => d.amTags.has(t)).length / recov.length;
  return { t, cp, rp, ratio: rp > 0 ? cp / rp : Infinity };
}).sort((a, b) => b.ratio - a.ratio);
for (const e of enr) console.log(`${e.t.padEnd(26)} ${(100*e.cp).toFixed(1).padStart(5)}   ${(100*e.rp).toFixed(1).padStart(5)}   ${e.ratio.toFixed(2)}`);

// ---------- 3. lagged predictors: acute sleep drop, med_gap ----------
const sleep = new Map();
for (const r of db.prepare("SELECT date, value_num FROM fact_daily WHERE metric='canon.sleep_hours'").all()) sleep.set(r.date, r.value_num);
const dayMs = 86400000;
const sleepDrop = (date) => {
  const today = sleep.get(date); if (today == null) return null;
  const base = new Date(date + 'T12:00:00Z').getTime();
  const prior = []; for (let k = 1; k <= 7; k++) { const dd = new Date(base - k * dayMs).toISOString().slice(0, 10); if (sleep.has(dd)) prior.push(sleep.get(dd)); }
  if (prior.length < 4) return null; prior.sort((a, b) => a - b);
  const med = prior.length % 2 ? prior[(prior.length - 1) / 2] : (prior[prior.length/2-1]+prior[prior.length/2])/2;
  return today - med;
};
const withDrop = days.map((d) => ({ ...d, drop: sleepDrop(d.date) })).filter((d) => d.drop != null);
const pear = (xs, ys) => { const mx = mean(xs), my = mean(ys); let n=0,dx=0,dy=0; for(let i=0;i<xs.length;i++){n+=(xs[i]-mx)*(ys[i]-my);dx+=(xs[i]-mx)**2;dy+=(ys[i]-my)**2;} return n/Math.sqrt(dx*dy); };
console.log(`\n=== lagged: acute sleep drop (last night - trailing-7 median), n=${withDrop.length} clean days with sleep ===`);
console.log(`corr(sleep_drop, delta) = ${pear(withDrop.map(d=>d.drop), withDrop.map(d=>d.delta)).toFixed(3)}  (delta=PM-AM; tests whether a short night differentially drags the EVENING)`);
console.log(`mean sleep_drop on crash days ${mean(withDrop.filter(d=>d.delta<0).map(d=>d.drop)).toFixed(2)}h vs recovery days ${mean(withDrop.filter(d=>d.delta>0).map(d=>d.drop)).toFixed(2)}h`);

const medGap = new Set(db.prepare("SELECT date FROM note_flag WHERE category='med_gap'").all().map((r) => r.date));
const mg = days.filter((d) => medGap.has(d.date)), nmg = days.filter((d) => !medGap.has(d.date));
console.log(`\n=== lagged: med_gap day flag (from notes_flags.mjs) ===`);
console.log(`med_gap clean-2 days: ${mg.length}  mean delta ${mg.length?mean(mg.map(d=>d.delta)).toFixed(3):'n/a'}  vs others ${mean(nmg.map(d=>d.delta)).toFixed(3)}  (descriptive only; check the day count before reading the mean)`);

// ---------- 4. PM-block tags on crash evenings (CONCURRENT, not predictive) ----------
console.log(`\n=== PM-block tags on crash evenings (delta<0) -- CONCURRENT description, NOT a predictor ===`);
const pmCounts = new Map();
for (const d of crash) for (const t of d.pmTags) pmCounts.set(t, (pmCounts.get(t) || 0) + 1);
const pmTop = [...pmCounts].sort((a, b) => b[1] - a[1]).slice(0, 12);
console.log(pmTop.map(([t, c]) => `${t}:${c}`).join('  '));

console.log(`\nNOTE: tag rankings here are EXPLORATORY (multiple comparisons across ${cands.length} tags). For the corrected test run crash_revalidate.mjs.`);
db.close();

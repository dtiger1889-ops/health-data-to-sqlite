// Entry-grain mood drivers: mood_drivers.mjs repeated at the level of individual Daylio entries
// instead of daily means.
//
// Two panels, because variables live at two grains:
//   DAILY variables (sleep, steps, weather, HR, meds) are constant within a day. Copying them onto
//   each of a day's entries is pseudoreplication: it counts one observation several times and
//   overstates precision. Those belong in mood_drivers.mjs (between-day, daily-mean mood).
//   ENTRY variables (tags, time of day) vary within a day. This script tests them against each
//   entry's deviation from that day's mean mood ("Panel W"). Daily variables cancel to 0 there by
//   construction, so the within-day demeaning acts as a day fixed effect.
//   A Panel W effect means "entries with this tag sit above/below that day's own baseline": what
//   moves a moment, not what makes a day good. Do not compare Panel W and daily coefficients.
//
// It first reports the variance budget (ICC): if little of the variance is within-day, the
// entry-level results add little beyond the daily model and are mostly noise.
//
// Time of day uses TIME_ZONE from pipeline/config/settings.mjs (null = this computer's zone).
// Reads pipeline/health.db. Prints a report; writes nothing.
// Usage: node entry_drivers.mjs
import { DatabaseSync } from 'node:sqlite';
import { TIME_ZONE } from './config/settings.mjs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { DRIVER_ROLES, ACTIVITIES, roleNames, tagKey } from './tracker.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(join(here, 'health.db'));
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const sd = (a) => { if (a.length < 2) return null; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
const varc = (a) => { const s = sd(a); return s == null ? null : s * s; };
// raw activity name -> the config ROLES it belongs to (config/mood_tracker.mjs ACTIVITIES)
const rolesByKey = new Map();
for (const role of Object.keys(ACTIVITIES)) for (const nm of roleNames(role)) (rolesByKey.get(tagKey(nm)) || rolesByKey.set(tagKey(nm), []).get(tagKey(nm))).push(role);
function pearson(xs, ys) {
  const n = xs.length; if (n < 3) return null;
  const mx = mean(xs), my = mean(ys); let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const dx = xs[i] - mx, dy = ys[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
  return (sxx && syy) ? sxy / Math.sqrt(sxx * syy) : null;
}
// deterministic RNG so bootstrap CIs are bit-reproducible across reruns
function mulberry32(seed) { return function () { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

// ---- load entries (day = Daylio's own stored local `date`; time of day from the timestamp in todFmt's zone) ----
const todFmt = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE ?? undefined, hour: 'numeric', hour12: false });
function todBin(epochMs) {
  let h = Number(todFmt.format(new Date(Number(epochMs)))); if (h === 24) h = 0; // local hour
  return h < 6 ? 'night' : h < 12 ? 'morning' : h < 18 ? 'afternoon' : 'evening';
}
const rawEntries = db.prepare('SELECT id, datetime, date, score FROM daylio_entry WHERE score IS NOT NULL').all();
const tagRows = db.prepare('SELECT entry_id, tag FROM daylio_entry_tag').all();
const tagsByEntry = new Map();
for (const r of tagRows) { const set = tagsByEntry.get(r.entry_id) || tagsByEntry.set(r.entry_id, new Set()).get(r.entry_id); for (const role of rolesByKey.get(tagKey(r.tag)) || []) set.add(role); }

const entries = rawEntries.map((e) => ({
  id: e.id, date: e.date, score: Number(e.score), // 5=best .. 1=worst (set by the tracker adapter)
  tod: todBin(e.datetime), tags: tagsByEntry.get(e.id) || new Set(),
}));

// group by day
const byDay = new Map();
for (const e of entries) (byDay.get(e.date) || byDay.set(e.date, []).get(e.date)).push(e);
const days = [...byDay.keys()].sort();
const grandMean = mean(entries.map((e) => e.score));

// the entry-level activity ROLES tested (config/mood_tracker.mjs DRIVER_ROLES.entry). Each entry's
// tags were mapped to roles at load time.
const TAGS = DRIVER_ROLES.entry;
// Time of day is a single `evening` indicator (reference = daytime). If your entries are almost all
// afternoon/evening, separate morning/night bins would be near-empty and unstable. If you log
// throughout the day, you can add more bins here.
const TODS = ['evening'];

console.log(`ENTRY-GRAIN MOOD DRIVERS  (DV = per-entry mood 1-5, 5=best; ${entries.length} entries / ${days.length} days ${days[0]}..${days[days.length - 1]})`);
console.log(`Full rationale for the two-panel design: design/why-this-way.md\n`);

// =========================================================================================
// Variance budget (ICC). How much of mood variance is within-day at all?
// =========================================================================================
let ssBetween = 0, ssWithin = 0, nMulti = 0, nSingle = 0;
const dayMeans = new Map(), withinRanges = [];
for (const d of days) {
  const es = byDay.get(d); const dm = mean(es.map((e) => e.score)); dayMeans.set(d, dm);
  ssBetween += es.length * (dm - grandMean) ** 2;
  for (const e of es) ssWithin += (e.score - dm) ** 2;
  if (es.length === 1) nSingle++; else { nMulti++; withinRanges.push(Math.max(...es.map((e) => e.score)) - Math.min(...es.map((e) => e.score))); }
}
const N = entries.length, k = days.length;
const msBetween = ssBetween / (k - 1), msWithin = ssWithin / (N - k);
const n0 = (N - days.reduce((s, d) => s + byDay.get(d).length ** 2, 0) / N) / (k - 1); // avg cluster size (ANOVA)
const icc1 = (msBetween - msWithin) / (msBetween + (n0 - 1) * msWithin);
const totVar = varc(entries.map((e) => e.score));
const withinShare = ssWithin / (ssBetween + ssWithin);
console.log(`### CHECK -- variance budget (read before believing any "sharpening")`);
console.log(`  entries/day: ${(N / k).toFixed(2)} avg; ${nMulti} multi-entry days, ${nSingle} singletons (${(100 * nSingle / k).toFixed(0)}%)`);
console.log(`  total entry-mood variance      ${totVar.toFixed(3)}`);
console.log(`  SS between-day / SS within-day ${ssBetween.toFixed(0)} / ${ssWithin.toFixed(0)}`);
console.log(`  WITHIN-DAY share of variance   ${(100 * withinShare).toFixed(1)}%   <- the entire budget any ENTRY IV can explain`);
console.log(`  ICC(1) (day clustering)        ${icc1.toFixed(3)}   (share of variance that is between-day; high => entries within a day are redundant)`);
console.log(`  within-day mood RANGE on multi-entry days: mean ${mean(withinRanges).toFixed(2)}, ` +
  `>=2 groups on ${withinRanges.filter((r) => r >= 2).length} days`);
if (withinShare < 0.12) console.log(`  VERDICT: within-day variance is small -- entry grain buys little; daily model was already ~honest.`);
else console.log(`  VERDICT: within-day variance is substantial -- entry-grain Panel W is worth estimating.`);

// =========================================================================================
// PANEL W -- within-day demeaning. entry IVs vs (entry_mood - day_mean_mood).
//   daily IVs cancel to 0 here; this is the clean, pseudoreplication-proof entry estimand.
// =========================================================================================
// build within-day-demeaned rows (multi-entry days only; singletons -> dev=0, contribute nothing)
const W = []; // {day, devMood, tags:Set, tod}
for (const d of days) {
  const es = byDay.get(d); if (es.length < 2) continue;
  const dm = dayMeans.get(d);
  for (const e of es) W.push({ day: d, devMood: e.score - dm, tags: e.tags, tod: e.tod });
}
console.log(`\n### PANEL W -- within-day deviation effects  (n=${W.length} entries on ${nMulti} multi-entry days)`);
console.log(`  Estimand: mood ABOVE/BELOW that day's own baseline. NOT comparable to between-day (daily) effects.`);

// univariate within-day effect per tag: present-vs-absent diff on devMood, + demeaned slope (same thing here)
function withinTagEffect(rows, tag) {
  const on = [], off = [];
  for (const r of rows) (r.tags.has(tag) ? on : off).push(r.devMood);
  if (on.length < 15) return null;
  return { effect: mean(on) - mean(off), nOn: on.length, nDaysOn: new Set(rows.filter((r) => r.tags.has(tag)).map((r) => r.day)).size };
}
// daily-grain comparison effect (mirror mood_drivers: within-YEAR demeaned, present-vs-absent on DAILY-mean mood)
const yr = (d) => d.slice(0, 4);
function deYear(items) { const ym = new Map(); for (const i of items) (ym.get(yr(i.date)) || ym.set(yr(i.date), []).get(yr(i.date))).push(i.v); const m = new Map([...ym].map(([y, a]) => [y, mean(a)])); return items.map((i) => ({ date: i.date, v: i.v - m.get(yr(i.date)) })); }
const dayTagged = new Map(); // tag -> Set(date) where ANY entry that day carried it
for (const tg of TAGS) dayTagged.set(tg, new Set());
for (const e of entries) for (const tg of e.tags) if (dayTagged.has(tg)) dayTagged.get(tg).add(e.date);
function dailyTagEffect(tag) {
  const items = days.map((d) => ({ date: d, v: dayMeans.get(d), on: dayTagged.get(tag).has(d) }));
  const dem = deYear(items.map((i) => ({ date: i.date, v: i.v })));
  const on = [], off = [];
  for (let i = 0; i < items.length; i++) (items[i].on ? on : off).push(dem[i].v);
  if (on.length < 15) return null;
  return mean(on) - mean(off);
}

// ---- day-level bootstrap of the within-day effects (resamples whole days, so CIs account for
//      entries from the same day not being independent) ----
const B = 2000, rng = mulberry32(20260603);
const dayList = days.filter((d) => byDay.get(d).length >= 2);
const dayRows = new Map(dayList.map((d) => [d, W.filter((r) => r.day === d)]));
function bootCI(tag) {
  const samples = [];
  for (let b = 0; b < B; b++) {
    const on = [], off = [];
    for (let i = 0; i < dayList.length; i++) {
      const d = dayList[(rng() * dayList.length) | 0];
      for (const r of dayRows.get(d)) (r.tags.has(tag) ? on : off).push(r.devMood);
    }
    if (on.length >= 5 && off.length >= 5) samples.push(mean(on) - mean(off));
  }
  if (samples.length < B * 0.9) return { lo: null, hi: null, fail: 1 - samples.length / B };
  samples.sort((a, b) => a - b);
  return { lo: samples[Math.floor(0.025 * samples.length)], hi: samples[Math.floor(0.975 * samples.length)], fail: 1 - samples.length / B };
}

// ---- reconciliation table: the headline deliverable ----
console.log(`\n### RECONCILIATION -- daily-mean vs within-day, per tag  (ratio = the "sharpening")`);
console.log(`  ${'tag'.padEnd(16)} ${'daily_b'.padStart(8)} ${'within_b'.padStart(9)} ${'ratio'.padStart(6)} ${'95% boot CI'.padStart(18)} ${'n_dayOn'.padStart(7)} also_daily`);
const recon = [];
for (const tg of TAGS) {
  const w = withinTagEffect(W, tg); if (!w) continue;
  const db_ = dailyTagEffect(tg);
  const ci = bootCI(tg);
  const ratio = (db_ && Math.abs(db_) > 0.01) ? w.effect / db_ : null;
  const alsoDaily = db_ != null && Math.sign(db_) === Math.sign(w.effect) && Math.abs(db_) >= 0.03;
  const sig = ci.lo != null && (ci.lo > 0) === (ci.hi > 0); // CI excludes 0
  recon.push({ tg, db_, w: w.effect, ratio, ci, nDaysOn: w.nDaysOn, alsoDaily, sig });
}
recon.sort((a, b) => Math.abs(b.w) - Math.abs(a.w));
for (const r of recon) {
  const f = (x, p = 3) => (x == null ? '   n/a' : (x >= 0 ? '+' : '') + x.toFixed(p));
  const ciStr = r.ci.lo == null ? '   (boot failed)' : `[${f(r.ci.lo)},${f(r.ci.hi)}]`;
  console.log(`  ${r.tg.padEnd(16)} ${f(r.db_).padStart(8)} ${(f(r.w) + (r.sig ? '*' : ' ')).padStart(9)} ${(r.ratio == null ? 'n/a' : r.ratio.toFixed(2) + 'x').padStart(6)} ${ciStr.padStart(18)} ${String(r.nDaysOn).padStart(7)} ${r.alsoDaily ? 'yes' : 'NO <-flag'}`);
}
console.log(`  * = bootstrap 95% CI excludes 0 (survives honest, effective-N clustering).  ratio>1 = entry grain sharper.`);
console.log(`  also_daily=NO => effect appears ONLY per-entry, not in daily means: treat as suspect (noise/selection/diurnal).`);

// =========================================================================================
// JOINT Panel W (multivariate within-day) WITH vs WITHOUT time-of-day controls.
//   tod-collapse diagnostic: tags that shrink when tod bins are added were diurnal artifacts.
// =========================================================================================
function ols(rowsX, y) { // rowsX: array of feature-arrays (each length p), y: array. returns {beta, r2}
  const n = y.length, p = rowsX[0].length;
  const A = Array.from({ length: p }, () => new Array(p).fill(0)), bvec = new Array(p).fill(0);
  for (let kk = 0; kk < n; kk++) { const x = rowsX[kk]; for (let i = 0; i < p; i++) { bvec[i] += x[i] * y[kk]; for (let j = 0; j < p; j++) A[i][j] += x[i] * x[j]; } }
  const M = A.map((row, i) => [...row, bvec[i]]);
  for (let i = 0; i < p; i++) {
    let piv = i; for (let r = i + 1; r < p; r++) if (Math.abs(M[r][i]) > Math.abs(M[piv][i])) piv = r;
    [M[i], M[piv]] = [M[piv], M[i]]; if (Math.abs(M[i][i]) < 1e-12) continue;
    for (let r = 0; r < p; r++) if (r !== i) { const f = M[r][i] / M[i][i]; for (let c = i; c <= p; c++) M[r][c] -= f * M[i][c]; }
  }
  const beta = M.map((row, i) => (Math.abs(M[i][i]) < 1e-12 ? 0 : row[p] / M[i][i]));
  const my = mean(y); let sst = 0, ssr = 0;
  for (let kk = 0; kk < n; kk++) { const yh = beta.reduce((s, bb, j) => s + bb * rowsX[kk][j], 0); ssr += (y[kk] - yh) ** 2; sst += (y[kk] - my) ** 2; }
  return { beta, r2: 1 - ssr / sst };
}
// within-demean each tag/tod indicator within its day, then OLS (no intercept -- all demeaned to mean 0)
const jointTags = recon.map((r) => r.tg); // use the tags that had enough support, in ranked order
function buildDemeanedMatrix(includeTod) {
  const feats = [...jointTags, ...(includeTod ? TODS : [])];
  const X = [], Y = [];
  for (const d of dayList) {
    const es = byDay.get(d); const dm = dayMeans.get(d);
    // day means of each indicator
    const colMean = feats.map((f) => mean(es.map((e) => (TODS.includes(f) ? (e.tod === f ? 1 : 0) : (e.tags.has(f) ? 1 : 0)))));
    for (const e of es) {
      Y.push(e.score - dm);
      X.push(feats.map((f, j) => (TODS.includes(f) ? (e.tod === f ? 1 : 0) : (e.tags.has(f) ? 1 : 0)) - colMean[j]));
    }
  }
  return { feats, X, Y };
}
const noTod = buildDemeanedMatrix(false), wTod = buildDemeanedMatrix(true);
const fitNo = ols(noTod.X, noTod.Y), fitW = ols(wTod.X, wTod.Y);
console.log(`\n### JOINT Panel W -- multivariate within-day, tags only vs +time-of-day controls`);
console.log(`  R^2 (within-day mood explained): tags-only ${fitNo.r2.toFixed(3)}  |  +tod ${fitW.r2.toFixed(3)}   (n=${noTod.Y.length})`);
console.log(`  ${'tag'.padEnd(16)} ${'b(tags)'.padStart(8)} ${'b(+tod)'.padStart(8)}  shift (collapse => diurnal artifact)`);
for (let j = 0; j < jointTags.length; j++) {
  const b0 = fitNo.beta[j], b1 = fitW.beta[j]; const shift = b1 - b0;
  const flag = (Math.abs(b0) > 0.03 && Math.abs(b1) < Math.abs(b0) * 0.6) ? '  <- collapses w/ tod' : '';
  console.log(`  ${jointTags[j].padEnd(16)} ${(b0 >= 0 ? '+' : '') + b0.toFixed(3)} ${(b1 >= 0 ? '+' : '') + b1.toFixed(3)}  ${(shift >= 0 ? '+' : '') + shift.toFixed(3)}${flag}`);
}
const todIdx = jointTags.length;
const todCounts = { night: 0, morning: 0, afternoon: 0, evening: 0 }; for (const e of entries) todCounts[e.tod]++;
console.log(`  time-of-day within-day effect (ref=daytime): ${TODS.map((t, i) => `${t} ${(fitW.beta[todIdx + i] >= 0 ? '+' : '') + fitW.beta[todIdx + i].toFixed(3)}`).join('  ')}`);
console.log(`  (entries by time of day: morning ${todCounts.morning} / afternoon ${todCounts.afternoon} / evening ${todCounts.evening} / night ${todCounts.night}; bins with few entries give unstable estimates)`);
console.log(`  if tag betas barely move when tod is added, time of day is not what drives the tag effects.`);

// =========================================================================================
// SELECTION diagnostic -- is entry COUNT a function of mood? (bad days log more => reweighting artifact)
// =========================================================================================
const cnts = days.map((d) => byDay.get(d).length), dms = days.map((d) => dayMeans.get(d));
const rngs = days.map((d) => { const es = byDay.get(d); return Math.max(...es.map((e) => e.score)) - Math.min(...es.map((e) => e.score)); });
console.log(`\n### SELECTION diagnostic -- does entry count depend on mood?`);
console.log(`  corr(entry_count, day_mean_mood) = ${pearson(cnts, dms).toFixed(3)}  (strong negative => bad days oversampled => entry-grain reweights toward them)`);
console.log(`  corr(entry_count, within_day_range) = ${pearson(cnts, rngs).toFixed(3)}  (positive is mechanical: more entries can span more)`);

db.close();

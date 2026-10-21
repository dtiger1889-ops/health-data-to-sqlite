// What moves daily mood? Regresses daylio.mood_score (1-5) against a panel of variables from
// every domain in health.db (sleep, activity, heart rate, gut, weather, daylight, calendar,
// meds, activity tags).
//
// Caveat: much of mood's variance is usually a slow multi-year drift, and anything else that
// drifts over years will correlate with it spuriously. Every effect here is therefore measured
// after WITHIN-YEAR demeaning (subtract each year's mean from both mood and the variable).
//
// Output: (1) variance decomposition (how much of mood is between-year drift),
// (2) univariate within-year effects, ranked, (3) two joint OLS models.
//
// Reads: pipeline/health.db, pipeline/raw/weather_local.json.
// Env:   LAT_DEG (latitude for daylight hours, default 40); MED_A_ID / MED_B_ID (your
//        emoods_medication ids, optional).
//
// Usage (CLI report):   node mood_drivers.mjs
// Usage (as a module):  import { computeMoodDrivers } from './mood_drivers.mjs'
//   -> returns the structured result, so a dashboard can recompute these numbers without
//      duplicating the demean/OLS logic. Importing has no side effects.
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import { DRIVER_ROLES, roleMetrics } from './tracker.mjs';

const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const sd = (a) => { if (a.length < 2) return null; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
const yr = (d) => d.slice(0, 4);
function pearson(xs, ys) {
  const n = xs.length; if (n < 3) return null;
  const mx = mean(xs), my = mean(ys); let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const dx = xs[i] - mx, dy = ys[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
  return (sxx && syy) ? sxy / Math.sqrt(sxx * syy) : null;
}
// Within-year demean a list of {date,v}: subtract that year's mean, removing between-year drift.
function deYear(items) {
  const ym = new Map();
  for (const i of items) (ym.get(yr(i.date)) || ym.set(yr(i.date), []).get(yr(i.date))).push(i.v);
  const m = new Map([...ym].map(([y, a]) => [y, mean(a)]));
  return items.map((i) => ({ date: i.date, v: i.v - m.get(yr(i.date)) }));
}

// Compute the full mood-drivers result from an open db. `here` is the pipeline dir (for raw/weather_local.json).
// Returns { dv, nDays, spanLo, spanHi, variance, univariate[], joints[] } -- pure data, no I/O beyond reads.
export function computeMoodDrivers(db, here) {
  const series = (m) => new Map(db.prepare('SELECT date,value_num FROM fact_daily WHERE metric=? AND value_num IS NOT NULL').all(m).map((r) => [r.date, r.value_num]));
  const mood = series('daylio.mood_score');
  const moodDays = [...mood.keys()].sort();

  // ---- weather + computed daylight, keyed by date -----------------------------------------
  const wx = new Map(JSON.parse(readFileSync(join(here, 'raw', 'weather_local.json'), 'utf8')).map((r) => [r.date, r]));
  const D2R = Math.PI / 180;
  function daylightHours(doy) {
    const g = 2 * Math.PI / 365 * (doy - 1);
    const dec = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
    let c = -Math.tan(Number(process.env.LAT_DEG ?? 40) * D2R) * Math.tan(dec); c = Math.max(-1, Math.min(1, c));
    return 2 * Math.acos(c) / D2R / 15;
  }
  const doy = (d) => Math.round((Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) - Date.UTC(+d.slice(0, 4), 0, 0)) / 86400000);
  const dow = (d) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10))).getUTCDay();

  // ---- resting HR z-scored WITHIN each device era (value_text), because different wearables
  //      report systematically different resting HR and a device switch would look like a trend.
  const hrZ = new Map();
  {
    const rows = db.prepare("SELECT date,value_num,value_text FROM fact_daily WHERE metric='canon.resting_hr' AND value_num IS NOT NULL").all();
    const byEra = new Map();
    for (const r of rows) (byEra.get(r.value_text) || byEra.set(r.value_text, []).get(r.value_text)).push(r);
    for (const [, rs] of byEra) { const m = mean(rs.map((r) => r.value_num)), s = sd(rs.map((r) => r.value_num)) || 1; for (const r of rs) hrZ.set(r.date, (r.value_num - m) / s); }
  }

  // ---- med dose-day flags (1 = taken, eMoods TOOK='2'), only between the first and last
  //      logged dose so days before/after the med was in use are not counted as "missed".
  function medFlag(medId) {
    const eDate = new Map(db.prepare('SELECT ID,DATE_YYYY_MM_DD d FROM emoods_entry').all().map((r) => [r.ID, r.d]));
    const taken = new Set(db.prepare("SELECT ENTRY e FROM emoods_entry_medication WHERE MEDICATION=? AND TOOK='2'").all(medId).map((r) => r.e));
    const tDates = [...taken].map((e) => eDate.get(e)).filter(Boolean).sort();
    if (!tDates.length) return null;
    const lo = tDates[0], hi = tDates[tDates.length - 1];
    const tset = new Set(tDates);
    const m = new Map();
    for (const [, d] of eDate) if (d >= lo && d <= hi) m.set(d, tset.has(d) ? 1 : 0);
    return m;
  }
  const medA = medFlag(process.env.MED_A_ID ?? ''), medB = medFlag(process.env.MED_B_ID ?? '');  // your emoods_medication ids

  // ---- assemble IV definitions -------------------------------------------------------------
  // each: {name, group, map(date)->value or null, binary?}
  const fromMap = (mp) => (d) => mp.has(d) ? mp.get(d) : null;
  // 1 if any of the role's activity names was logged that day, else 0 on mood days
  const tag = (role) => { const days = new Set(roleMetrics(role).flatMap((m) => [...series(m).keys()])); return (d) => days.has(d) ? 1 : (mood.has(d) ? 0 : null); };
  const IVs = [
    ['canon.sleep_hours', 'sleep', fromMap(series('canon.sleep_hours'))],
    ['saa.rating', 'sleep', fromMap(series('saa.rating'))],
    ['saa.deep_frac', 'sleep', fromMap(series('saa.deep_frac'))],
    ['fitbit.sleep_efficiency', 'sleep', fromMap(series('fitbit.sleep_efficiency'))],
    ['canon.steps', 'activity', fromMap(series('canon.steps'))],
    ['fitbit.very_active_min', 'activity', fromMap(series('fitbit.very_active_min'))],
    ['fitbit.sedentary_min', 'activity', fromMap(series('fitbit.sedentary_min'))],
    ['resting_hr_z(era)', 'physiology', fromMap(hrZ)],
    ['hc.spo2_avg', 'physiology', fromMap(series('hc.spo2_avg'))],
    ['pooplog.bristol_mean', 'gut', fromMap(series('pooplog.bristol_mean'))],
    ['pooplog.count', 'gut', fromMap(series('pooplog.count'))],
    ['pooplog.pain_any', 'gut', fromMap(series('pooplog.pain_any'))],
    ['wx.sun_fraction', 'weather', (d) => wx.get(d)?.sun_fraction ?? null],
    ['wx.shortwave_mj', 'weather', (d) => wx.get(d)?.shortwave_mj ?? null],
    ['wx.temp_c', 'weather', (d) => wx.get(d)?.temp_c ?? null],
    ['wx.precip_mm', 'weather', (d) => wx.get(d)?.precip_mm ?? null],
    ['daylight_hours', 'light', (d) => daylightHours(doy(d))],
    ['weekend', 'calendar', (d) => (dow(d) === 0 || dow(d) === 6 ? 1 : 0)],
    ['daylio.entry_count', 'instrument', fromMap(series('daylio.entry_count'))],
    ['strong.volume_kg', 'strength', fromMap(series('strong.volume_kg'))],
    ['medA_dose(window)', 'meds', medA ? fromMap(medA) : () => null],
    ['medB_dose(window)', 'meds', medB ? fromMap(medB) : () => null],
    // activity-role flags (1 on tagged mood-days, else 0); roles + names: config/mood_tracker.mjs
    ...DRIVER_ROLES.daily.map(([role, family]) => ['tag:' + role, family, tag(role)]),
  ];

  // ---- 1. variance decomposition: how much of mood is between-year drift? ------------------
  const all = moodDays.map((d) => ({ date: d, v: mood.get(d) }));
  const totalSD = sd(all.map((x) => x.v));
  const ym = new Map(); for (const x of all) (ym.get(yr(x.date)) || ym.set(yr(x.date), []).get(yr(x.date))).push(x.v);
  const yearMeans = [...ym].map(([y, m]) => [y, mean(m)]).sort();
  const betweenYearSD = sd(yearMeans.map(([, m]) => m));
  const withinSD = sd(deYear(all).map((x) => x.v));
  const pctArc = 100 * betweenYearSD ** 2 / totalSD ** 2;
  const variance = { totalSD, betweenYearSD, withinSD, pctArc, pctWithin: 100 - pctArc, yearMeans };

  // ---- 2. univariate within-year effects, ranked -------------------------------------------
  const univariate = [];
  for (const [name, group, fn] of IVs) {
    const pairs = [];
    for (const d of moodDays) { const v = fn(d); if (v == null || Number.isNaN(v)) continue; pairs.push({ date: d, mv: mood.get(d), iv: v }); }
    if (pairs.length < 60) continue;
    const md = deYear(pairs.map((p) => ({ date: p.date, v: p.mv })));
    const id = deYear(pairs.map((p) => ({ date: p.date, v: p.iv })));
    const mvArr = md.map((x) => x.v), ivArr = id.map((x) => x.v);
    const r = pearson(ivArr, mvArr);
    if (r == null) continue;
    const isBin = pairs.every((p) => p.iv === 0 || p.iv === 1);
    let delta;
    if (isBin) { // present-vs-absent diff on within-year-demeaned mood
      const on = [], off = []; for (let i = 0; i < pairs.length; i++) (pairs[i].iv === 1 ? on : off).push(mvArr[i]);
      delta = (mean(on) ?? 0) - (mean(off) ?? 0);
    } else { delta = r * sd(mvArr); }
    univariate.push({ name, group, n: pairs.length, r, delta, isBin });
  }
  univariate.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));

  // ---- 3. joint OLS (standardized betas, within-year demeaned) ------------------------------
  function jointModel(label, names) {
    const jdefs = IVs.filter(([n]) => names.includes(n));
    const complete = [];
    for (const d of moodDays) {
      const vals = jdefs.map(([, , fn]) => fn(d));
      if (vals.some((v) => v == null || Number.isNaN(v))) continue;
      complete.push({ date: d, mv: mood.get(d), x: vals });
    }
    if (complete.length < jdefs.length + 10) return { label, n: complete.length, r2: null, betas: [], sparse: true };
    const mdv = deYear(complete.map((c) => ({ date: c.date, v: c.mv }))).map((x) => x.v);
    const cols = jdefs.map((_, j) => {
      const dem = deYear(complete.map((c) => ({ date: c.date, v: c.x[j] }))).map((x) => x.v);
      const s = sd(dem) || 1, m = mean(dem);
      return dem.map((v) => (v - m) / s);
    });
    const my = mean(mdv), yc = mdv.map((v) => v - my);
    const p = cols.length, A = Array.from({ length: p }, () => new Array(p).fill(0)), bvec = new Array(p).fill(0);
    for (let i = 0; i < p; i++) { for (let j = 0; j < p; j++) for (let k = 0; k < yc.length; k++) A[i][j] += cols[i][k] * cols[j][k]; for (let k = 0; k < yc.length; k++) bvec[i] += cols[i][k] * yc[k]; }
    const M = A.map((row, i) => [...row, bvec[i]]);
    for (let i = 0; i < p; i++) {
      let piv = i; for (let r = i + 1; r < p; r++) if (Math.abs(M[r][i]) > Math.abs(M[piv][i])) piv = r;
      [M[i], M[piv]] = [M[piv], M[i]];
      for (let r = 0; r < p; r++) if (r !== i) { const f = M[r][i] / M[i][i]; for (let c = i; c <= p; c++) M[r][c] -= f * M[i][c]; }
    }
    const beta = M.map((row, i) => row[p] / M[i][i]);
    const yhat = yc.map((_, k) => beta.reduce((s, b, j) => s + b * cols[j][k], 0));
    const sst = yc.reduce((s, v) => s + v * v, 0); let ssr = 0; for (let k = 0; k < yc.length; k++) ssr += (yc[k] - yhat[k]) ** 2;
    const betas = jdefs.map(([n], j) => ({ name: n, b: beta[j] })).sort((a, b) => Math.abs(b.b) - Math.abs(a.b));
    return { label, n: complete.length, r2: 1 - ssr / sst, betas, sparse: false };
  }
  const joints = [
    // A: activity tags + weekend -- available on every mood day, so the largest n
    jointModel('lifestyle & social (full coverage)', [...DRIVER_ROLES.joint.map((r) => 'tag:' + r), 'weekend']),
    // B: physiology & weather -- only days with wearable data, so a smaller n
    jointModel('physiology & weather (device-gated)', ['canon.sleep_hours', 'canon.steps', 'fitbit.very_active_min', 'fitbit.sedentary_min', 'resting_hr_z(era)', 'wx.sun_fraction', 'wx.temp_c', 'weekend']),
  ];

  return { dv: 'daylio.mood_score', nDays: all.length, spanLo: moodDays[0], spanHi: moodDays[moodDays.length - 1], variance, univariate, joints };
}

// ---- CLI report (runs only when this file is executed directly) ----
function printReport(R) {
  console.log(`MOOD DRIVERS  (DV = daylio.mood_score, 1-5; ${R.nDays} days ${R.spanLo}..${R.spanHi})\n`);
  console.log(`### Variance decomposition -- is mood mostly the slow life-arc or day-to-day?`);
  console.log(`  total day-level SD            ${R.variance.totalSD.toFixed(3)}`);
  console.log(`  between-YEAR SD (the arc)     ${R.variance.betweenYearSD.toFixed(3)}   ${R.variance.pctArc.toFixed(0)}% of variance is slow yearly drift`);
  console.log(`  within-year residual SD       ${R.variance.withinSD.toFixed(3)}   <- the part any daily IV can hope to explain`);
  console.log(`  yearly means: ${R.variance.yearMeans.map(([y, m]) => `${y}:${m.toFixed(2)}`).join('  ')}`);
  console.log(`\n### Univariate effect on mood (WITHIN-YEAR demeaned, arc removed), ranked by |effect|`);
  console.log(`  Delta = mood-points per +1SD of IV (or present-vs-absent for binary). n = overlap days.`);
  console.log(`  ${'IV'.padEnd(26)} ${'group'.padEnd(11)} ${'n'.padStart(5)}  ${'r'.padStart(7)}  Delta_mood`);
  for (const x of R.univariate) {
    console.log(`  ${x.name.padEnd(26)} ${x.group.padEnd(11)} ${String(x.n).padStart(5)}  ${(x.r >= 0 ? '+' : '') + x.r.toFixed(3)}  ${(x.delta >= 0 ? '+' : '') + x.delta.toFixed(3)}${x.isBin ? ' (binary)' : ''}`);
  }
  for (const J of R.joints) {
    console.log(`\n### Joint model -- ${J.label}  (within-year demeaned, standardized betas)`);
    if (J.sparse) { console.log(`  only ${J.n} listwise-complete days -- too sparse.`); continue; }
    console.log(`  n=${J.n} complete days; R^2 = ${J.r2.toFixed(3)} (within-year mood variance explained jointly)`);
    for (const o of J.betas) console.log(`    ${o.name.padEnd(24)} std-beta ${(o.b >= 0 ? '+' : '') + o.b.toFixed(3)}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const here = dirname(fileURLToPath(import.meta.url));
  const db = new DatabaseSync(join(here, 'health.db'));
  printReport(computeMoodDrivers(db, here));
  db.close();
}

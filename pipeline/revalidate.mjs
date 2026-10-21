// Split-half consistency check: re-tests each claim listed in revalidation_manifest.json
// separately on odd and even calendar years and marks it CONFIRMED / WEAKENED / FAILED / UNTESTABLE.
// This is not a true held-out test (the claims were found on the full date range). Interleaved
// years each cover the whole span, so an effect that is stable over time should appear in BOTH halves.
// Each manifest claim id must match a runner function below; unknown ids are marked UNTESTABLE.
// Env: MED_A_ID (your emoods_medication id, for med_dose_contrast).
// Reads pipeline/health.db and pipeline/revalidation_manifest.json. Usage: node revalidate.mjs
//
// revalidation_manifest.json is yours to write (it lists claims from your own analyses, so it is
// not shipped, and git ignores it). If it is missing, the script explains this and exits. Shape:
//   {
//     "block_scheme": "short text describing the split, printed in the header",
//     "claims": [
//       { "id": "one of: steps_mood_corr, weekend_mood, yoy_trend, hr_mood_within_era, med_dose_contrast",
//         "tag": "short label printed next to the id",
//         "desc": "one line saying what the claim is",
//         "effect": "the effect size you found on the full data, printed for comparison",
//         "expect_sign": 1 or -1, the direction you found (steps_mood_corr, weekend_mood, med_dose_contrast),
//         "expect": { "mood": 1 or -1, "anxiety": 1 or -1 } (yoy_trend only: the yearly trend directions you found),
//         "min_effect": optional; the smallest effect in each half that counts as CONFIRMED (default 0) }
//     ]
//   }
// A claim missing the direction it needs is marked UNTESTABLE.
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { TREND_YEARS } from './config/settings.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const manifestPath = join(here, 'revalidation_manifest.json');
if (!existsSync(manifestPath)) {
  console.log(`No revalidation_manifest.json in ${here}.
This script re-tests claims you list in that file; it is not shipped because the claims come from
your own results. Create it with this shape, then run this again:
  { "block_scheme": "text for the header",
    "claims": [ { "id": "steps_mood_corr | weekend_mood | yoy_trend | hr_mood_within_era | med_dose_contrast",
                  "tag": "short label", "desc": "what the claim is", "effect": "full-data effect size",
                  "expect_sign": 1 or -1, "min_effect": 0 } ] }
yoy_trend takes "expect": { "mood": 1 or -1, "anxiety": 1 or -1 } instead of expect_sign.`);
  process.exit(0);
}
const db = new DatabaseSync(join(here, 'health.db'));
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const di = (d) => Math.round(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86400000);
const dow = (d) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10))).getUTCDay(); // 0=Sun..6=Sat
const block = (d) => (+d.slice(0, 4) % 2 === 0 ? 'even' : 'odd');
function pearson(xs, ys) {
  const n = xs.length; if (n < 3) return null;
  const mx = mean(xs), my = mean(ys); let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const dx = xs[i] - mx, dy = ys[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
  return (sxx && syy) ? sxy / Math.sqrt(sxx * syy) : null;
}
const series = (metric) => new Map(
  db.prepare('SELECT date, value_num FROM fact_daily WHERE metric=? AND value_num IS NOT NULL').all(metric).map((r) => [r.date, r.value_num]));
const verdictMark = (v) => `[${v}]`;
// Direction and threshold for a claim, from its manifest entry. null sign = not set.
const signOf = (x) => (x === 1 || x === -1 ? x : null);
const minEffect = (c) => Number(c.min_effect ?? 0);
// Both halves in the expected direction and at least min_effect -> CONFIRMED; both in the expected
// direction but one or both below it -> WEAKENED; halves disagree or both go the other way -> FAILED.
function splitVerdict(odd, even, sign, min) {
  if (odd == null || even == null || !Number.isFinite(odd) || !Number.isFinite(even)) return 'UNTESTABLE';
  const so = odd * sign, se = even * sign;
  if (so > 0 && se > 0) return (so >= min && se >= min) ? 'CONFIRMED' : 'WEAKENED';
  return 'FAILED';
}
const needSign = (c) => { console.log(`  expect_sign (1 or -1) is not set for ${c.id} in the manifest`); return 'UNTESTABLE'; };

console.log(`SPLIT-HALF CONSISTENCY CHECK  (blocks: ${manifest.block_scheme})\n`);

// ---- steps_mood_corr -------------------------------------------------------
function steps_mood_corr(c) {
  const steps = series('canon.steps'), mood = series('daylio.mood_score');
  const pack = { odd: { x: [], y: [] }, even: { x: [], y: [] } };
  for (const [d, s] of steps) { const m = mood.get(d); if (m == null) continue; const b = pack[block(d)]; b.x.push(s); b.y.push(m); }
  const ro = pearson(pack.odd.x, pack.odd.y), re = pearson(pack.even.x, pack.even.y);
  console.log(`  odd-years  r=${ro?.toFixed(3)} (n=${pack.odd.x.length})   even-years r=${re?.toFixed(3)} (n=${pack.even.x.length})   discovery ${c.effect}`);
  const sign = signOf(c.expect_sign); if (!sign) return needSign(c);
  return splitVerdict(ro, re, sign, minEffect(c));
}

// ---- weekend_mood ----------------------------------------------------------
function weekend_mood(c) {
  const mood = series('daylio.mood_score');
  const acc = { odd: { we: [], wd: [] }, even: { we: [], wd: [] } };
  for (const [d, m] of mood) { const a = acc[block(d)]; (dow(d) === 0 || dow(d) === 6 ? a.we : a.wd).push(m); }
  const diffs = {};
  for (const k of ['odd', 'even']) diffs[k] = mean(acc[k].we) - mean(acc[k].wd);
  console.log(`  odd-years  weekend-weekday=${(diffs.odd >= 0 ? '+' : '') + diffs.odd.toFixed(3)}   even-years=${(diffs.even >= 0 ? '+' : '') + diffs.even.toFixed(3)}`);
  const sign = signOf(c.expect_sign); if (!sign) return needSign(c);
  return splitVerdict(diffs.odd, diffs.even, sign, minEffect(c));
}

// ---- yoy_trend (year-over-year trend of mood and anxiety in the directions given by the claim's
// "expect"; UNTESTABLE if logging frequency trends as strongly) ----
// Year range: TREND_YEARS in pipeline/config/settings.mjs, or every year in the mood data when null.
function yoy_trend(c) {
  const yearMean = (metric) => {
    const by = new Map();
    for (const [d, val] of series(metric)) { const y = +d.slice(0, 4); (by.get(y) || by.set(y, []).get(y)).push(val); }
    return by;
  };
  const trend = (metric, ylo, yhi) => {
    const by = yearMean(metric); const ys = [], ms = [];
    for (let y = ylo; y <= yhi; y++) if (by.has(y)) { ys.push(y); ms.push(mean(by.get(y))); }
    return { r: pearson(ys, ms), pairs: ys.map((y, i) => `${y}:${ms[i].toFixed(2)}`) };
  };
  const moodYears = [...yearMean('daylio.mood_score').keys()];
  const [ylo, yhi] = TREND_YEARS ?? [Math.min(...moodYears), Math.max(...moodYears)];
  const mood = trend('daylio.mood_score', ylo, yhi);
  const anx = trend('emoods.anxiety', ylo, yhi);
  const dep = trend('emoods.depressed', ylo, yhi);
  const ec = trend('daylio.entry_count', ylo, yhi);
  console.log(`  mood ${mood.pairs.join(' ')}  trend r=${mood.r?.toFixed(2)}`);
  console.log(`  anxiety ${anx.pairs.join(' ')}  trend r=${anx.r?.toFixed(2)}`);
  console.log(`  depressed ${dep.pairs.join(' ')}  trend r=${dep.r?.toFixed(2)}`);
  console.log(`  INSTRUMENT daylio.entry_count ${ec.pairs.join(' ')}  trend r=${ec.r?.toFixed(2)}  (logging-habit drift null)`);
  if (Math.abs(ec.r ?? 0) >= 0.7) return 'UNTESTABLE';   // instrument co-trends -> can't separate habit from mood
  const sm = signOf(c.expect?.mood), sa = signOf(c.expect?.anxiety);
  if (!sm || !sa) { console.log('  expect.mood and expect.anxiety (1 or -1) are not set for yoy_trend in the manifest'); return 'UNTESTABLE'; }
  const moodOK = (mood.r ?? 0) * sm > 0, anxOK = (anx.r ?? 0) * sa > 0;
  if (moodOK && anxOK) return 'CONFIRMED';
  if (moodOK || anxOK) return 'WEAKENED';
  return 'FAILED';
}

// ---- hr_mood_within_era: is a pooled resting-HR <-> anxiety correlation just a device switch? ----
// CONFIRMED here means the device-confound caveat holds (the pooled effect does not survive within each device era).
function hr_mood_within_era() {
  const anx = series('emoods.anxiety');
  const rows = db.prepare("SELECT date, value_num, value_text FROM fact_daily WHERE metric='canon.resting_hr' AND value_num IS NOT NULL").all();
  const eras = {};   // one entry per source device, from the value_text each canon.resting_hr row carries
  const pooled = { x: [], y: [] };
  for (const r of rows) { const a = anx.get(r.date); if (a == null) continue; pooled.x.push(r.value_num); pooled.y.push(a); const e = (eras[r.value_text] ??= { x: [], y: [] }); e.x.push(r.value_num); e.y.push(a); }
  const rp = pearson(pooled.x, pooled.y);
  console.log(`  POOLED (${Object.keys(eras).length} device eras)  r=${rp?.toFixed(3)} (n=${pooled.x.length})  [discovery ${manifest.claims.find((c) => c.id === 'hr_mood_within_era').effect}]`);
  const erRs = {};
  for (const [name, e] of Object.entries(eras)) { erRs[name] = pearson(e.x, e.y); console.log(`    within ${name.padEnd(18)} r=${erRs[name] == null ? 'n/a' : erRs[name].toFixed(3)} (n=${e.x.length})`); }
  // confound CONFIRMED if the meaningful within-era effects are weaker than pooled OR disagree in sign
  const usable = Object.values(erRs).filter((r) => r != null);
  const signs = usable.filter((r) => Math.abs(r) > 0.05).map((r) => Math.sign(r));
  const disagree = signs.length >= 2 && new Set(signs).size > 1;
  const allWeaker = usable.every((r) => Math.abs(r) < Math.abs(rp) - 0.05);
  if (disagree || allWeaker) return 'CONFIRMED';   // caveat holds: pooled effect was era-driven
  return 'WEAKENED';                                // within-era effect survives -> caveat overstated
}

// ---- med_dose_contrast: dose days vs non-dose days, between first and last logged dose, per half ----
function med_dose_contrast(c) {
  const MED = process.env.MED_A_ID ?? '';
  const eDate = new Map(db.prepare('SELECT ID, DATE_YYYY_MM_DD d, ELEVATED e FROM emoods_entry').all().map((r) => [r.ID, { date: r.d, elev: Number(r.e) }]));
  const taken = new Set(db.prepare("SELECT ENTRY e FROM emoods_entry_medication WHERE MEDICATION=? AND TOOK='2'").all(MED).map((r) => r.e));
  const mood = series('daylio.mood_score');
  const tDates = [...taken].map((e) => eDate.get(e)?.date).filter(Boolean).sort();
  if (!tDates.length) return 'UNTESTABLE';
  const lo = tDates[0], hi = tDates[tDates.length - 1];
  console.log(`  dosing window ${lo} .. ${hi}`);
  const acc = { odd: { tE: [], nE: [], tM: [], nM: [] }, even: { tE: [], nE: [], tM: [], nM: [] }, all: { tE: [], nE: [], tM: [], nM: [] } };
  for (const [id, o] of eDate) {
    if (!o.date || o.date < lo || o.date > hi) continue;
    const isT = taken.has(id), b = acc[block(o.date)], A = acc.all;
    if (Number.isFinite(o.elev)) { (isT ? b.tE : b.nE).push(o.elev); (isT ? A.tE : A.nE).push(o.elev); }
    const m = mood.get(o.date); if (m != null) { (isT ? b.tM : b.nM).push(m); (isT ? A.tM : A.nM).push(m); }
  }
  const contrast = (g) => ({ elev: (mean(g.tE) ?? NaN) - (mean(g.nE) ?? NaN), mood: (mean(g.tM) ?? NaN) - (mean(g.nM) ?? NaN), nT: g.tE.length });
  const ca = contrast(acc.all), co = contrast(acc.odd), ce = contrast(acc.even);
  console.log(`  full-window  elevated ${(ca.elev >= 0 ? '+' : '') + ca.elev.toFixed(3)}  mood ${(ca.mood >= 0 ? '+' : '') + ca.mood.toFixed(3)}  (discovery ${c.effect ?? 'n/a'}; ${ca.nT} dose-days)`);
  console.log(`  odd-years    elevated ${(co.elev >= 0 ? '+' : '') + co.elev.toFixed(3)}  mood ${(co.mood >= 0 ? '+' : '') + co.mood.toFixed(3)}  (${co.nT} dose-days)`);
  console.log(`  even-years   elevated ${(ce.elev >= 0 ? '+' : '') + ce.elev.toFixed(3)}  mood ${(ce.mood >= 0 ? '+' : '') + ce.mood.toFixed(3)}  (${ce.nT} dose-days)`);
  // CONFIRMED if the dose-day minus non-dose-day ELEVATED contrast has the expected sign in every
  // half that has >= 20 dose days
  const sign = signOf(c.expect_sign); if (!sign) return needSign(c);
  const blocksOK = [co, ce].filter((h) => h.nT >= 20);
  if (!blocksOK.length) return 'UNTESTABLE';
  return blocksOK.every((h) => h.elev * sign > 0) ? 'CONFIRMED' : 'WEAKENED';
}

const runners = { steps_mood_corr, weekend_mood, yoy_trend, hr_mood_within_era, med_dose_contrast };
const results = [];
for (const c of manifest.claims) {
  console.log(`### ${c.id}  (tag: ${c.tag})`);
  console.log(`  ${c.desc}`);
  const v = runners[c.id] ? runners[c.id](c) : 'UNTESTABLE';
  console.log(`  => ${verdictMark(v)}\n`);
  results.push([c.id, v]);
}
console.log('SUMMARY');
for (const [id, v] of results) console.log(`  ${verdictMark(v).padEnd(13)} ${id}`);
db.close();

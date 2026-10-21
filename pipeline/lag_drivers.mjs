// Does X on day t move mood on day t+1? Companion to mood_drivers.mjs (same-day effects) and
// crash_drivers.mjs (within-day morning -> evening drops).
//
// Why today's mood is in the model: mood is autocorrelated and most X correlate with same-day
// mood, so a raw mood[t+1] ~ X[t] regression mostly measures today's mood carrying over to
// tomorrow. But today's mood may also be the path X works through, so controlling for it can
// hide a real effect. Each effect is therefore reported as a bracket:
//   controlled   = coeff on X in  mood[t+1] ~ mood[t] + X[t]   (too small if X acts via today's mood)
//   uncontrolled = coeff on X in  mood[t+1] ~ X[t]             (too large if it is just carry-over)
// The true effect is somewhere between; neither number is causal.
//
// Pairing: only truly adjacent calendar days are paired (a logging gap never becomes a fake
// 1-day lag). Mood is within-year demeaned to remove multi-year drift. Each row holds
// {mood[t], mood[t+1], X[t]}, so permuting X in whole-week blocks keeps X's own autocorrelation
// and never breaks the t/t+1 pairing.
//
// Primary test: every Daylio tag with >= MIN_TAG days, controlled coefficient, whole-week
// block-permutation null with a max-statistic correction across all tags tested.
// Secondary: a short fixed list of non-tag variables (steps, sleep, med A on/off, med_gap
// note flag, GI flare onset), each its own single test with its own permutation p-value.
// Weather is not included. Add it as a secondary variable if mood_drivers.mjs shows a same-day
// weather effect on your data.
//
// Biases resampling cannot remove: the bracket above; days are only paired when mood was logged
// on both, and logging itself may depend on mood; a tag may be a marker of mood rather than a
// cause; a shared underlying state can span both days. A CONFIRMED verdict means the effect is
// stable and survives multiple-testing correction, not that it is unbiased or causal.
//
// Reads pipeline/health.db (read-only). Writes pipeline/lag_drivers_results.json.
// Env: MED_A_ID (your emoods_medication id, optional).
// Run: node lag_drivers.mjs
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { writeFileSync } from 'node:fs';

const root = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(join(root, 'health.db'));

const MIN_TAG = 40;       // a tag enters the corrected family at >=40 valid pair-rows
const MIN_SEC = 60;       // min valid pairs to estimate a secondary IV
const PERM = 5000;        // permutation reps
const SEED = 20260603;    // fixed RNG seed so results are reproducible run to run
const ALPHA = 0.05;
const BLOCK = 7;          // whole-week permutation blocks (respect serial autocorrelation)
const DAY = 86400000;

// ---------- helpers ----------
const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const sd = (a) => { if (a.length < 2) return null; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
const yr = (d) => d.slice(0, 4);
const epoch = (d) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
const fromEpoch = (ms) => new Date(ms).toISOString().slice(0, 10);
const round = (x, k = 3) => (x == null || !Number.isFinite(x)) ? null : Math.round(x * 10 ** k) / 10 ** k;
const fmt = (x) => (x == null || !Number.isFinite(x)) ? 'n/a' : (x >= 0 ? '+' : '') + x.toFixed(3);
const series = (m) => new Map(db.prepare('SELECT date,value_num FROM fact_daily WHERE metric=? AND value_num IS NOT NULL').all(m).map((r) => [r.date, r.value_num]));
// within-year demean a Map(date->v) -> Map(date->v - yearmean)
function deYearMap(mp) {
  const ym = new Map();
  for (const [d, v] of mp) (ym.get(yr(d)) || ym.set(yr(d), []).get(yr(d))).push(v);
  const m = new Map([...ym].map(([y, a]) => [y, mean(a)]));
  return new Map([...mp].map(([d, v]) => [d, v - m.get(yr(d))]));
}
// mulberry32 seeded RNG
function rng(seed) { return function () { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

// coeff on the LAST column of a [1, ...cols] design via normal equations + Gaussian elimination.
// cols = array of column-arrays (each length n); reads the LAST col through idx if given. null if singular.
function lastCoef(pmArr, cols, idx) {
  const n = pmArr.length, p = cols.length + 1; // +1 intercept
  const X = (i) => { const row = [1]; for (let j = 0; j < cols.length; j++) row.push(j === cols.length - 1 && idx ? cols[j][idx[i]] : cols[j][i]); return row; };
  const A = Array.from({ length: p }, () => new Array(p).fill(0)); const b = new Array(p).fill(0);
  for (let i = 0; i < n; i++) { const r = X(i), y = pmArr[i]; for (let j = 0; j < p; j++) { b[j] += r[j] * y; for (let k = 0; k < p; k++) A[j][k] += r[j] * r[k]; } }
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < p; c++) {
    let piv = c; for (let r = c + 1; r < p; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    [M[c], M[piv]] = [M[piv], M[c]];
    if (Math.abs(M[c][c]) < 1e-9) return null;
    for (let r = 0; r < p; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let k = c; k <= p; k++) M[r][k] -= f * M[c][k]; }
  }
  return M[p - 1][p] / M[p - 1][p - 1];
}

// ---------- load + within-year-demean daily mood, build dense-spine adjacent pairs ----------
const moodRaw = series('daylio.mood_score');
const moodDays = [...moodRaw.keys()].sort();
const mood = deYearMap(moodRaw); // within-year demeaned
const spanDays = moodDays.length ? Math.round((epoch(moodDays[moodDays.length - 1]) - epoch(moodDays[0])) / DAY) + 1 : 0;

// each pair row: { t, tmrw, year, am=mood[t], pm=mood[t+1] }  -- INTRA-row pairing, sorted by t
const pairs = [];
let gaps = 0, yearCross = 0;
for (const d of moodDays) {
  const tmrw = fromEpoch(epoch(d) + DAY);
  if (!mood.has(tmrw)) { gaps++; continue; }
  if (yr(d) !== yr(tmrw)) yearCross++;
  pairs.push({ t: d, tmrw, year: +yr(d), am: mood.get(d), pm: mood.get(tmrw) });
}
const N = pairs.length;
const AM = pairs.map((r) => r.am), PM = pairs.map((r) => r.pm);

// AR(1): regress pm ~ am  -> coeff on am = day-to-day persistence (after within-year demeaning)
const rho = lastCoef(PM, [AM], null);

// ---------- block-permutation index over the N date-sorted pair rows (shuffle whole-week block ORDER) ----------
const blocks = []; for (let i = 0; i < N; i += BLOCK) blocks.push([i, Math.min(i + BLOCK, N)]);
function blockPermIndex(rand) {
  const order = blocks.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) { const j = (rand() * (i + 1)) | 0; [order[i], order[j]] = [order[j], order[i]]; }
  const idx = new Int32Array(N); let p = 0;
  for (const bi of order) for (let k = blocks[bi][0]; k < blocks[bi][1]; k++) idx[p++] = k;
  return idx;
}

console.log(`LAGGED NEXT-DAY MOOD  (DV = daylio.mood_score within-year demeaned; does X[t] move mood[t+1]?)`);
console.log(`  mood days ${moodDays[0]}..${moodDays[moodDays.length - 1]} = ${moodDays.length} logged over ${spanDays} calendar days`);
console.log(`  adjacent (lag===1) pairs: ${N}   |   mood gaps (no tomorrow): ${gaps}   |   year-crossing pairs: ${yearCross}`);
console.log(`  AR(1) persistence  rho(mood[t]->mood[t+1]) = ${fmt(rho)}  (the floor every lag effect must beat)`);
console.log(`  PRIMARY = tag family, full-span block-perm + max-stat correction (seed ${SEED}, ${PERM} perms, block ${BLOCK}d).`);
console.log(`  Each effect reported as a BRACKET [controlled | uncontrolled]; certifies stable and not an artifact of screening many tags, NEVER causal.\n`);

// ---------- TAG family: presence on day t (0/1 on every pair row -> shared support) ----------
const tagNames = db.prepare("SELECT DISTINCT metric FROM fact_daily WHERE metric LIKE 'daylio.tag.%'").all().map((r) => r.metric.slice('daylio.tag.'.length));
const tagDates = new Map(); // tag -> Set(date)
for (const t of tagNames) tagDates.set(t, new Set(series('daylio.tag.' + t).keys()));

const tagCol = new Map(), tagNext = new Map(), tagCount = new Map();
for (const t of tagNames) {
  const set = tagDates.get(t); const col = new Float64Array(N); const nxt = new Float64Array(N); let c = 0;
  for (let i = 0; i < N; i++) { const on = set.has(pairs[i].t) ? 1 : 0; col[i] = on; nxt[i] = set.has(pairs[i].tmrw) ? 1 : 0; c += on; }
  tagCol.set(t, col); tagNext.set(t, nxt); tagCount.set(t, c);
}
const SCREEN = tagNames.filter((t) => tagCount.get(t) >= MIN_TAG);

// observed controlled / uncontrolled / reverse-direction-placebo coeffs
const obsCtrl = new Map(), obsUnc = new Map(), obsRev = new Map();
for (const t of SCREEN) {
  obsCtrl.set(t, lastCoef(PM, [AM, tagCol.get(t)], null));      // pm ~ am + tag    (controlled)
  obsUnc.set(t, lastCoef(PM, [tagCol.get(t)], null));           // pm ~ tag         (uncontrolled / total)
  // reverse: does mood[t] predict tomorrow being tagged?  x_next ~ am  -> coeff on am
  obsRev.set(t, lastCoef(Array.from(tagNext.get(t)), [AM], null));
}

// max-stat permutation: one joint block-perm of the tag column per rep, max|controlled c| over the family
const rand = rng(SEED);
const geRaw = new Map(SCREEN.map((t) => [t, 0]));
const geMax = new Map(SCREEN.map((t) => [t, 0]));
for (let r = 0; r < PERM; r++) {
  const idx = blockPermIndex(rand);
  let mx = 0;
  for (const t of SCREEN) {
    const c = lastCoef(PM, [AM, tagCol.get(t)], idx); if (c == null) continue;
    const ac = Math.abs(c); if (ac > mx) mx = ac;
    if (ac >= Math.abs(obsCtrl.get(t)) - 1e-12) geRaw.set(t, geRaw.get(t) + 1);
  }
  for (const t of SCREEN) if (mx >= Math.abs(obsCtrl.get(t)) - 1e-12) geMax.set(t, geMax.get(t) + 1);
}
const pRaw = (t) => (geRaw.get(t) + 1) / (PERM + 1);
const pMax = (t) => (geMax.get(t) + 1) / (PERM + 1);

const tagResults = SCREEN.map((t) => {
  const c = obsCtrl.get(t), praw = pRaw(t), pmax = pMax(t);
  let verdict = 'NULL';
  if (pmax <= ALPHA) verdict = 'CONFIRMED';        // beats the family-wise max-stat null
  else if (praw <= ALPHA) verdict = 'SUGGESTIVE';  // nominally signif, does not survive the many-tag correction (winner's curse)
  const rev = obsRev.get(t);
  // direction-of-time flag: forward controlled |c| should beat the reverse placebo |c|
  const revFlag = (rev != null && Math.abs(rev) >= Math.abs(c) - 1e-9) ? 'REV>=FWD?' : 'ok';
  return { tag: t, n: tagCount.get(t), c_controlled: round(c), c_uncontrolled: round(obsUnc.get(t)),
    p_raw: round(praw, 4), p_maxstat: round(pmax, 4), verdict, c_reverse: round(rev), rev_flag: revFlag };
}).sort((a, b) => Math.abs(b.c_controlled) - Math.abs(a.c_controlled));

console.log(`### TAG family -- does today's tag move TOMORROW's mood? (n>=${MIN_TAG}; ${SCREEN.length} tags = the max-stat family)`);
console.log(`  ${'tag'.padEnd(22)} ${'n'.padStart(4)}  ${'ctrl'.padStart(7)} ${'unctrl'.padStart(7)}  ${'p_raw'.padStart(6)} ${'p_max'.padStart(6)}  verdict     rev(t->X)`);
for (const r of tagResults) {
  console.log(`  ${r.tag.padEnd(22)} ${String(r.n).padStart(4)}  ${fmt(r.c_controlled).padStart(7)} ${fmt(r.c_uncontrolled).padStart(7)}  ${r.p_raw.toFixed(4)} ${r.p_maxstat.toFixed(4)}  ${r.verdict.padEnd(10)} ${fmt(r.c_reverse)} ${r.rev_flag === 'ok' ? '' : r.rev_flag}`);
}
console.log(`  ctrl = mood[t+1]~mood[t]+tag (adds beyond persistence; over-controls if tag routes thru today).`);
console.log(`  unctrl = mood[t+1]~tag (total next-day assoc; laundered if pure backdoor). Truth is bracketed between them.`);
console.log(`  rev(t->X) = does today's mood predict tomorrow being tagged; if |rev|>=|ctrl| (REV>=FWD?) suspect a straddling confounder.`);

// ---------- SECONDARY IVs (each ONE test, own block-perm p, NOT in the tag max-stat family) ----------
// value on day t -> mood[t+1]. controlled/uncontrolled bracket + own block-perm p_raw on its valid-pair subset.
function secondary(label, note, dayVal) {
  // dayVal: (date)->number|null  (value of X on day t)
  const sub = []; for (let i = 0; i < N; i++) { const v = dayVal(pairs[i].t); if (v == null || Number.isNaN(v)) continue; sub.push({ i, v }); }
  if (sub.length < MIN_SEC) return { label, note, n: sub.length, skipped: true };
  const pm = sub.map((s) => PM[s.i]), am = sub.map((s) => AM[s.i]);
  // continuous IVs -> z-score so coeff is mood-points per +1 SD (comparable to mood_drivers); binary 0/1 left as-is.
  const isBin = sub.every((s) => s.v === 0 || s.v === 1);
  const xs = sub.map((s) => s.v); const xm = mean(xs), xsd = sd(xs) || 1;
  const x = isBin ? xs : xs.map((v) => (v - xm) / xsd);
  const unit = isBin ? 'present-vs-absent' : 'per +1 SD';
  const ctrl = lastCoef(pm, [am, x], null), unc = lastCoef(pm, [x], null);
  // own block-perm: shuffle x in whole-week blocks of the (date-sorted) subset, recompute controlled c
  const sN = sub.length; const sBlocks = []; for (let i = 0; i < sN; i += BLOCK) sBlocks.push([i, Math.min(i + BLOCK, sN)]);
  const r = rng(SEED + 7); let ge = 0;
  for (let rep = 0; rep < PERM; rep++) {
    const order = sBlocks.map((_, i) => i);
    for (let i = order.length - 1; i > 0; i--) { const j = (r() * (i + 1)) | 0; [order[i], order[j]] = [order[j], order[i]]; }
    const idx = new Int32Array(sN); let p = 0; for (const bi of order) for (let k = sBlocks[bi][0]; k < sBlocks[bi][1]; k++) idx[p++] = k;
    const c = lastCoef(pm, [am, x], idx); if (c != null && Math.abs(c) >= Math.abs(ctrl) - 1e-12) ge++;
  }
  const praw = (ge + 1) / (PERM + 1);
  return { label, note, n: sub.length, unit, c_controlled: round(ctrl), c_uncontrolled: round(unc), p_raw: round(praw, 4), skipped: false };
}

// build secondary day-value functions
const steps = series('canon.steps');     const stepsDem = deYearMap(steps);
const sleep = series('canon.sleep_hours'); const sleepDem = deYearMap(sleep);
// med A on/off between its first and last logged dose (same logic as mood_drivers.mjs medFlag)
function medFlag(medId) {
  const eDate = new Map(db.prepare('SELECT ID,DATE_YYYY_MM_DD d FROM emoods_entry').all().map((r) => [r.ID, r.d]));
  const taken = new Set(db.prepare("SELECT ENTRY e FROM emoods_entry_medication WHERE MEDICATION=? AND TOOK='2'").all(medId).map((r) => r.e));
  const tDates = [...taken].map((e) => eDate.get(e)).filter(Boolean).sort();
  if (!tDates.length) return null;
  const lo = tDates[0], hi = tDates[tDates.length - 1], tset = new Set(tDates), m = new Map();
  for (const [, d] of eDate) if (d >= lo && d <= hi) m.set(d, tset.has(d) ? 1 : 0);
  return m;
}
const medA = medFlag(process.env.MED_A_ID ?? '');  // your emoods_medication id for the regimen med
const medGap = new Set(db.prepare("SELECT date FROM note_flag WHERE category='med_gap'").all().map((r) => r.date));
// GI flare ONSET on day t: a flare day whose previous day was not a flare day (episode start only).
const bristol = series('pooplog.bristol_mean'), cnt = series('pooplog.count'), painAny = series('pooplog.pain_any');
const isFlare = (d) => ((bristol.get(d) ?? 0) >= 6) || ((cnt.get(d) ?? 0) >= 4) || ((painAny.get(d) ?? 0) >= 1);
const giOnset = (d) => { if (!(bristol.has(d) || cnt.has(d) || painAny.has(d))) return null; const prev = fromEpoch(epoch(d) - DAY); return (isFlare(d) && !isFlare(prev)) ? 1 : 0; };

const secResults = [
  secondary('canon.steps', 'continuous physiological predictor', (d) => stepsDem.has(d) ? stepsDem.get(d) : null),
  secondary('canon.sleep_hours', 'same-day sleep already overlaps the overnight lag', (d) => sleepDem.has(d) ? sleepDem.get(d) : null),
  secondary('medA_dose(window)', 'exogenous regimen on/off within dosing window', medA ? (d) => medA.has(d) ? medA.get(d) : null : () => null),
  secondary('med_gap', 'note-derived medication-access-gap day flag', (d) => medGap.has(d) ? 1 : (mood.has(d) ? 0 : null)),
  secondary('gi_flare_onset', 'rare-event onset (Bristol>=6 | count>=4 | pain), episode start only', giOnset),
];
console.log(`\n### SECONDARY IVs (each ONE test, own block-perm p; NOT in the tag max-stat family)`);
console.log(`  ${'IV'.padEnd(22)} ${'n'.padStart(5)}  ${'ctrl'.padStart(7)} ${'unctrl'.padStart(7)}  ${'p_raw'.padStart(6)}   note`);
for (const s of secResults) {
  if (s.skipped) { console.log(`  ${s.label.padEnd(22)} ${String(s.n).padStart(5)}  SKIPPED (n<${MIN_SEC})   -- ${s.note}`); continue; }
  console.log(`  ${s.label.padEnd(22)} ${String(s.n).padStart(5)}  ${fmt(s.c_controlled).padStart(7)} ${fmt(s.c_uncontrolled).padStart(7)}  ${s.p_raw.toFixed(4)}   [${s.unit}] ${s.note}`);
}
console.log(`  Bonferroni note: ${secResults.filter(s => !s.skipped).length} secondary tests -> a p_raw<~${(ALPHA / secResults.filter(s => !s.skipped).length).toFixed(3)} is family-wise-safe across the secondary set.`);
console.log(`  NOT INCLUDED: weather (add it as a secondary variable if your same-day analysis finds an effect).`);

// ---------- results file (read by dashboard.mjs) ----------
writeFileSync(join(root, 'lag_drivers_results.json'), JSON.stringify({
  _about: 'Lagged next-day mood analysis. PRIMARY = tag family, full-span block-permutation + max-stat correction; effects as a controlled/uncontrolled bracket. SECONDARY = fixed list of non-tag IVs, own block-perm p. See design/why-this-way.md.',
  dv: 'daylio.mood_score (within-year demeaned daily mean)',
  n_mood_days: moodDays.length, span_calendar_days: spanDays, n_adjacent_pairs: N, n_gaps: gaps, n_year_crossing_pairs: yearCross,
  ar1_rho: round(rho), seed: SEED, perms: PERM, block_days: BLOCK, min_tag: MIN_TAG, tag_family_size: SCREEN.length,
  standing_bias_caveat: 'autocorrelation-laundering vs mediator-over-control (bracketed, not removed); MNAR logging-selection; reverse causality. Certifies stable and not an artifact of screening many tags, NOT causal.',
  tag_family: tagResults,
  secondary: secResults,
  excluded: { weather: 'not included by default (add it if your same-day analysis finds an effect)' },
}, null, 2));

console.log(`\nSUMMARY  CONFIRMED (survives the many-tag correction): ${tagResults.filter(r => r.verdict === 'CONFIRMED').map(r => `${r.tag} ${fmt(r.c_controlled)}`).join(', ') || '(none)'}`);
console.log(`         SUGGESTIVE (nominal only): ${tagResults.filter(r => r.verdict === 'SUGGESTIVE').map(r => r.tag).join(', ') || '(none)'}`);
console.log(`wrote lag_drivers_results.json`);
db.close();

// Sleep-quality analysis, restricted to dates from ERA on: the first night your watch recorded the
// hc.* sleep metrics (WATCH_START in pipeline/config/settings.mjs, or found from the data when that
// is null). Three parts:
//   A1 perceived vs measured sleep -> next-day mood/anxiety (main test: max-stat over a fixed family,
//      lag placebo, reverse check)
//   A2 nightly blood-oxygen screen (descriptive ODI/T90 from Health Connect) + exploratory SpO2 -> mood
//   A3 activity -> deep sleep (effect-size estimate, compared with d~0.19, the small effect of
//      exercise on slow-wave sleep reported in Kredlow et al. 2015, J Behav Med meta-analysis)
//
// Measured deep sleep = hc.deep_frac_native (the watch's own sleep staging). The Sleep as Android
// sonar estimate saa.deep_frac is kept only as a labeled comparison: a sonar estimate is not
// physiological staging, so check it against an independent signal (such as overnight minimum
// heart rate) before trusting it.
//
// Date convention: the store dates sleep by WAKE date. This script re-keys every sleep metric to the
// FALL-ASLEEP date t = wake - 1, so sleep[t] -> mood[t+1] is a plain next-day join.
//
// Controls for slow drift and carry-over: within-month demeaning (primary), with within-quarter and
// no-demeaning as sensitivity checks; everything z-scored; mood[t+1] ~ mood[t] + X[t];
// block-permutation null with a max-statistic over the fixed family; lag placebo at offsets -3..+3;
// a reverse check (does mood predict the sleep measure?) that should come out near zero.
// Verdicts: SUGGESTIVE / UNDERPOWERED-NULL / ARTIFACT-DEMONSTRATED (see verdict3).
//
// Env: MED_A_NAME, MED_B_NAME, MED_SKIP_NAME (see medFlags below; optional).
// Reads health.db and writes sleep_quality_results.json, both relative to the current directory,
// so run it from pipeline/:  cd pipeline && node analysis_sleep_quality.mjs
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync } from 'node:fs';
import { WATCH_START } from './config/settings.mjs';
const db = new DatabaseSync('health.db');
const q = (s, ...p) => db.prepare(s).all(...p);
// first night of watch sleep data, unless WATCH_START overrides it
const ERA = WATCH_START ?? q("SELECT MIN(date) d FROM fact_daily WHERE metric='hc.deep_frac_native' AND value_num IS NOT NULL")[0].d;
if (!ERA) {
  console.log('No watch sleep data (hc.deep_frac_native) found in health.db. Build the database first, or set WATCH_START in pipeline/config/settings.mjs.');
  process.exit(1);
}
const NPERM = 3000, BLOCK = 14;

// ---------- seeded LCG (deterministic, so permutation p-values are reproducible run to run) ----------
let _seed = 20260605 >>> 0;
const rnd = () => { _seed = (_seed * 1664525 + 1013904223) >>> 0; return _seed / 4294967296; };

// ---------- series loaders ----------
const addDays = (d, n) => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
function series(metric) { const m = new Map(); for (const r of q('SELECT date,value_num v FROM fact_daily WHERE metric=? AND value_num IS NOT NULL AND date>=?', metric, addDays(ERA, -2))) m.set(r.date, r.v); return m; }
// sleep metrics: stored at wake-date -> re-key to fall-asleep date (wake-1)
function sleepSeries(metric) { const w = series(metric); const m = new Map(); for (const [d, v] of w) m.set(addDays(d, -1), v); return m; }
// SaA raw (rating/cycles/sonar-deep) keyed by wake-date -> fall-asleep date
function saaRaw() {
  const m = new Map();
  for (const r of q(`SELECT date, CAST(rating AS REAL) rating, CAST(deep_frac AS REAL) deep, CAST(cycles AS REAL) cycles FROM sleepandroid_night WHERE date >= ?`, ERA)) {
    const t = addDays(r.date, -1);
    m.set(t, { rating: r.rating, deep: (r.deep > 0 && r.deep <= 1) ? r.deep : null, cycles: r.cycles });
  }
  return m;
}
// eMoods per-day med flags (fall-asleep date t = the day's drugs). TOOK: 1=NO,2=YES.
// Med names come from env vars -- set them to YOUR emoods_medication NAME values:
//   MED_A_NAME (a "took it" signal), MED_B_NAME (a second "took it" signal),
//   MED_SKIP_NAME (the daily med whose explicit NO is the meaningful skip flag).
const MED_A = process.env.MED_A_NAME ?? '', MED_B = process.env.MED_B_NAME ?? '', MED_SKIP = process.env.MED_SKIP_NAME ?? '';
function medFlags() {
  const m = new Map();
  for (const r of q(`SELECT e.DATE_YYYY_MM_DD d, em.NAME name, m.TOOK took FROM emoods_entry_medication m JOIN emoods_medication em ON em.ID=m.MEDICATION JOIN emoods_entry e ON e.ID=m.ENTRY WHERE e.DATE_YYYY_MM_DD >= ?`, ERA)) {
    const o = m.get(r.d) || { medA: 0, medB: 0, med_skip: 0 };
    if (MED_A && r.name === MED_A && r.took === '2') o.medA = 1;      // YES = actively took (signal)
    if (MED_B && r.name === MED_B && r.took === '2') o.medB = 1;       // YES = took (signal)
    if (MED_SKIP && r.name === MED_SKIP && r.took === '1') o.med_skip = 1; // explicit NO = the meaningful skip
    m.set(r.d, o);
  }
  return m;
}

// ---------- stats ----------
const mean = a => a.reduce((s, x) => s + x, 0) / a.length;
const sd = a => { const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
function demean(mapIn, grain) { // grain: 'month'|'quarter'|'none'; returns new Map
  if (grain === 'none') return new Map(mapIn);
  const key = d => grain === 'month' ? d.slice(0, 7) : d.slice(0, 5) + Math.floor((+d.slice(5, 7) - 1) / 3);
  const groups = new Map();
  for (const [d, v] of mapIn) { (groups.get(key(d)) || groups.set(key(d), []).get(key(d))).push(v); }
  const gm = new Map(); for (const [k, arr] of groups) gm.set(k, mean(arr));
  const out = new Map(); for (const [d, v] of mapIn) out.set(d, v - gm.get(key(d))); return out;
}
function zmap(mapIn) { const vals = [...mapIn.values()]; const m = mean(vals), s = sd(vals) || 1; const out = new Map(); for (const [d, v] of mapIn) out.set(d, (v - m) / s); return out; }
// OLS via normal equations; X = array of column arrays (intercept added). returns {beta, r2, n}
function ols(Y, X) {
  const n = Y.length, k = X.length + 1;
  const M = []; for (let i = 0; i < n; i++) { const row = [1]; for (const c of X) row.push(c[i]); M.push(row); }
  const XtX = Array.from({ length: k }, () => new Array(k).fill(0)), XtY = new Array(k).fill(0);
  for (let i = 0; i < n; i++) for (let a = 0; a < k; a++) { XtY[a] += M[i][a] * Y[i]; for (let b = 0; b < k; b++) XtX[a][b] += M[i][a] * M[i][b]; }
  const A = XtX.map((r, i) => [...r, XtY[i]]);
  for (let c = 0; c < k; c++) { let p = c; for (let r = c + 1; r < k; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r; [A[c], A[p]] = [A[p], A[c]]; const d = A[c][c]; if (Math.abs(d) < 1e-12) continue; for (let j = c; j <= k; j++) A[c][j] /= d; for (let r = 0; r < k; r++) if (r !== c) { const f = A[r][c]; for (let j = c; j <= k; j++) A[r][j] -= f * A[c][j]; } }
  const beta = A.map(r => r[k]); const my = mean(Y); let ssr = 0, sst = 0;
  for (let i = 0; i < n; i++) { let yh = 0; for (let a = 0; a < k; a++) yh += beta[a] * M[i][a]; ssr += (Y[i] - yh) ** 2; sst += (Y[i] - my) ** 2; }
  return { beta, r2: 1 - ssr / sst, n };
}
// block-permutation of row order (chunks of BLOCK, shuffled) -> breaks X<->Y while keeping within-block autocorr
function blockPerm(n) {
  const blocks = []; for (let i = 0; i < n; i += BLOCK) blocks.push([i, Math.min(i + BLOCK, n)]);
  for (let i = blocks.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [blocks[i], blocks[j]] = [blocks[j], blocks[i]]; }
  const idx = []; for (const [a, b] of blocks) for (let i = a; i < b; i++) idx.push(i); return idx;
}
// focal beta of predictor col 0, given Y and [focal, ...controls]
const focalBeta = (Y, focal, controls) => ols(Y, [focal, ...controls]).beta[1];

// ============================ build the common A1 panel ============================
const moodAll = series('daylio.mood_score'), anxAll = series('emoods.anxiety');
const saa = saaRaw(), meds = medFlags();
const deepNative = sleepSeries('hc.deep_frac_native');   // measured architecture (physiological)
const deepSonar = new Map([...saa].map(([t, o]) => [t, o.deep]).filter(([, v]) => v != null));
const ratingS = new Map([...saa].map(([t, o]) => [t, o.rating]).filter(([, v]) => v != null));
const cyclesS = new Map([...saa].map(([t, o]) => [t, o.cycles]).filter(([, v]) => v != null));
const sleepHrs = sleepSeries('canon.sleep_hours');

// A1 rows: fall-asleep date t with rating, deep_native, cycles, sleep_hours, mood[t], mood[t+1], anx[t+1], meds[t]
function buildA1(grain) {
  // demean+z each predictor/outcome over era, then align
  const R = zmap(demean(ratingS, grain)), DN = zmap(demean(deepNative, grain)), DS = zmap(demean(deepSonar, grain)),
    CY = zmap(demean(cyclesS, grain)), SH = zmap(demean(sleepHrs, grain)),
    MO = zmap(demean(moodAll, grain)), AX = zmap(demean(anxAll, grain));
  const rows = [];
  for (const t of R.keys()) {
    const t1 = addDays(t, 1);
    if (![DN, CY, SH].every(m => m.has(t))) continue;          // require core predictors (native deep, cycles, hours)
    if (!MO.has(t) || !MO.has(t1)) continue;                    // AR + outcome
    const md = meds.get(t) || { medA: 0, medB: 0, med_skip: 0 };
    rows.push({
      t, rating: R.get(t), deepN: DN.get(t), deepS: DS.has(t) ? DS.get(t) : 0, cycles: CY.get(t), hours: SH.get(t),
      moodT: MO.get(t), moodT1: MO.get(t1), anxT1: AX.has(t1) ? AX.get(t1) : null,
      medA: md.medA, medB: md.medB, medSkip: md.med_skip,
      dow: new Date(t1 + 'T00:00:00Z').getUTCDay(),
    });
  }
  return rows;
}
const A1rows = buildA1('month');
// design pieces
const col = (rows, f) => rows.map(f);
const dowDummies = rows => { const out = []; for (let d = 1; d <= 6; d++) out.push(rows.map(r => r.dow === d ? 1 : 0)); return out; };
const medCols = rows => [col(rows, r => r.medA), col(rows, r => r.medB), col(rows, r => r.medSkip)];

// ---- A1 primary tests (lag +1, mood outcome) ----
function a1Test(rows, predKey, outKey, withRatingControl) {
  const Y = col(rows, r => r[outKey]);
  const focal = col(rows, r => r[predKey]);
  const controls = [col(rows, r => r.moodT), ...medCols(rows), ...dowDummies(rows)];
  if (withRatingControl && predKey !== 'rating') controls.push(col(rows, r => r.rating));
  return { beta: focalBeta(Y, focal, controls), n: rows.length };
}
// Fixed test family = {rating, deepN, cycles} x {mood, anx} = 6. Keep it fixed: adding tests after
// seeing results makes the max-stat correction too lenient.
const FAMILY = [];
for (const pred of ['rating', 'deepN', 'cycles']) for (const out of ['moodT1', 'anxT1']) FAMILY.push({ pred, out, label: `${pred}->${out === 'moodT1' ? 'mood' : 'anx'}` });
// observed betas, controlling for mood[t] + meds + day of week. deepN/cycles are NOT controlled for
// rating here; the rating-controlled version is the separate (ii) test.
function familyBetas(rows) {
  return FAMILY.map(f => {
    const valid = f.out === 'anxT1' ? rows.filter(r => r.anxT1 != null) : rows;
    const Y = col(valid, r => r[f.out]); const focal = col(valid, r => r[f.pred]);
    const controls = [col(valid, r => r.moodT), ...medCols(valid), ...dowDummies(valid)];
    return { ...f, beta: focalBeta(Y, focal, controls), n: valid.length };
  });
}
const obs = familyBetas(A1rows);
// max-stat permutation p-values for the three mood-outcome tests (rating/deepN/cycles -> mood) on the
// common A1 rows. The anxiety outcomes are reported as observed betas only (family_all), without p-values.
function maxStatP(rows) {
  const moodFam = ['rating', 'deepN', 'cycles'];
  const Ymood = col(rows, r => r.moodT1);
  const controlsBase = [col(rows, r => r.moodT), ...medCols(rows), ...dowDummies(rows)];
  const focals = moodFam.map(p => col(rows, r => r[p]));
  const obsB = focals.map(f => Math.abs(focalBeta(Ymood, f, controlsBase)));
  let ge = obsB.map(() => 0);
  for (let p = 0; p < NPERM; p++) {
    const idx = blockPerm(rows.length);
    const Yp = idx.map(i => Ymood[i]); // permute the outcome and its lag (mood[t]) together, so their link is kept
    const arP = idx.map(i => controlsBase[0][i]);
    const ctrl = [arP, ...controlsBase.slice(1)];
    let mx = 0; for (const f of focals) mx = Math.max(mx, Math.abs(focalBeta(Yp, f, ctrl)));
    for (let k = 0; k < focals.length; k++) if (mx >= obsB[k]) ge[k]++;
  }
  return moodFam.map((p, k) => ({ pred: p, beta: focalBeta(Ymood, focals[k], controlsBase), pMaxStat: (ge[k] + 1) / (NPERM + 1) }));
}
const a1Mood = maxStatP(A1rows);
// A1(ii) -- deepN controlling for rating: does measured deep sleep matter beyond how the night felt?
// Only interpretable if rating and deepN are not strongly correlated; check that on your data.
const a1ii_native = a1Test(A1rows, 'deepN', 'moodT1', true);
const a1ii_sonar = a1Test(A1rows, 'deepS', 'moodT1', true);
const a1i_perceived = a1Test(A1rows, 'rating', 'moodT1', false);

// ---- A1 lag placebo (forward) + reverse arm ----
function lagProfile(predKey) {
  // outcome date = t+1+o; AR = t+o ; o in -3..+3. Rebuild minimal rows from z'd month-demeaned maps.
  const MO = zmap(demean(moodAll, 'month'));
  const P = predKey === 'deepN' ? zmap(demean(deepNative, 'month')) : zmap(demean(ratingS, 'month'));
  const prof = [];
  for (let o = -3; o <= 3; o++) {
    const Y = [], ar = [], x = [];
    for (const t of P.keys()) { const od = addDays(t, 1 + o), ad = addDays(t, o); if (MO.has(od) && MO.has(ad)) { Y.push(MO.get(od)); ar.push(MO.get(ad)); x.push(P.get(t)); } }
    prof.push({ offset: o, beta: x.length > 30 ? focalBeta(Y, x, [ar]) : null, n: x.length });
  }
  return prof;
}
function reverseArm(predKey) { // does mood[t] lead the sleep predictor[t]? X[t]~X[t-1]+mood[t]
  const MO = zmap(demean(moodAll, 'month'));
  const P = predKey === 'deepN' ? zmap(demean(deepNative, 'month')) : zmap(demean(ratingS, 'month'));
  const Y = [], lag = [], m = [];
  for (const t of P.keys()) { const tm1 = addDays(t, -1); if (P.has(tm1) && MO.has(t)) { Y.push(P.get(t)); lag.push(P.get(tm1)); m.push(MO.get(t)); } }
  return { beta: m.length > 30 ? focalBeta(Y, m, [lag]) : null, n: m.length };
}
// ---- A1 demean sensitivity (sign stability) ----
const sens = {};
for (const g of ['month', 'quarter', 'none']) { const rws = buildA1(g); sens[g] = { perceived: a1Test(rws, 'rating', 'moodT1', false).beta, deepN_raw: a1Test(rws, 'deepN', 'moodT1', false).beta, deepN_ctrlRating: a1Test(rws, 'deepN', 'moodT1', true).beta, n: rws.length }; }

// ============================ A2 -- SpO2 screen + exploratory ============================
function describe(map) { const a = [...map.values()].sort((x, y) => x - y); const Q = p => a[Math.floor(p * (a.length - 1))]; return { n: a.length, med: Q(.5), p10: Q(.1), p90: Q(.9), max: a[a.length - 1] }; }
const odi = sleepSeries('hc.spo2_odi'), t90 = sleepSeries('hc.spo2_t90'), spMin = sleepSeries('hc.sleep_spo2_min'), spAvg = sleepSeries('hc.sleep_spo2_avg'), shrMin = sleepSeries('hc.sleep_hr_min');
const odiVals = [...odi.values()], t90Vals = [...t90.values()];
const A2screen = {
  odi: describe(odi), t90: describe(t90), spo2_min: describe(spMin), spo2_avg: describe(spAvg),
  nights_total: odi.size,
  odi_gt5: odiVals.filter(v => v > 5).length, odi_gt5_pct: 100 * odiVals.filter(v => v > 5).length / odiVals.length,
  odi_gt15: odiVals.filter(v => v > 15).length,
  t90_gt2: t90Vals.filter(v => v > 2).length, t90_gt2_pct: 100 * t90Vals.filter(v => v > 2).length / t90Vals.length,
};
// corroboration: do high-ODI nights co-occur with elevated sleeping HR (motion-INDEPENDENT autonomic signature)?
function corr(mapA, mapB) { const xs = [], ys = []; for (const [d, v] of mapA) if (mapB.has(d)) { xs.push(v); ys.push(mapB.get(d)); } if (xs.length < 20) return { r: null, n: xs.length }; const mx = mean(xs), my = mean(ys); let sxy = 0, sxx = 0, syy = 0; for (let i = 0; i < xs.length; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; syy += (ys[i] - my) ** 2; } return { r: sxy / Math.sqrt(sxx * syy), n: xs.length }; }
A2screen.odi_vs_sleepHRmin = corr(odi, shrMin); // +r => high desat nights have higher min-HR (autonomic), supports real desat
// exploratory: SpO2 metrics[t] -> mood[t+1], condition on rating (priming caveat)
function a2Explore(predMap) {
  const P = zmap(demean(predMap, 'month')), MO = zmap(demean(moodAll, 'month')), R = zmap(demean(ratingS, 'month'));
  const Y = [], x = [], ar = [], rc = [];
  for (const t of P.keys()) { const t1 = addDays(t, 1); if (MO.has(t1) && MO.has(t) && R.has(t)) { Y.push(MO.get(t1)); x.push(P.get(t)); ar.push(MO.get(t)); rc.push(R.get(t)); } }
  return { beta_raw: x.length > 30 ? focalBeta(Y, x, [ar]) : null, beta_ctrlRating: x.length > 30 ? focalBeta(Y, x, [ar, rc]) : null, n: x.length };
}
const A2explore = { odi_to_mood: a2Explore(odi), t90_to_mood: a2Explore(t90), spo2avg_to_mood: a2Explore(spAvg) };

// ============================ A3 -- activity -> deep sleep ============================
// predictor day t (load_z + intent), outcome = deep that night (fall-asleep date t) -> hc.deep_frac_native[t]
const loadZ = series('activity.load_z');
// training-intent flag from activity_day.day_type: 1 for cardio / strength / both / active_untyped
const intentRows = q(`SELECT date, day_type FROM activity_day WHERE date >= ?`, ERA);
const intent = new Map(); for (const r of intentRows) intent.set(r.date, ['cardio', 'strength', 'both', 'active_untyped'].includes(r.day_type) ? 1 : 0);
function a3Test(outMap, lag) {
  const L = zmap(demean(loadZ, 'month')), O = zmap(demean(outMap, 'month'));
  const Y = [], x = [], ix = [], medA = [], medB = [];
  for (const t of L.keys()) {
    const od = addDays(t, lag);
    if (!O.has(od)) continue;
    const md = meds.get(t) || { medA: 0, medB: 0 };
    Y.push(O.get(od)); x.push(L.get(t)); ix.push(intent.get(t) || 0); medA.push(md.medA); medB.push(md.medB);
  }
  if (x.length < 30) return { n: x.length };
  const betaLoad = focalBeta(Y, x, [medA, medB]);
  const betaIntent = focalBeta(Y, ix, [medA, medB]);
  // block-perm p for load (same-night)
  let ge = 0; const ctrl = [medA, medB];
  const obsAbs = Math.abs(betaLoad);
  for (let p = 0; p < NPERM; p++) { const idx = blockPerm(Y.length); const Yp = idx.map(i => Y[i]); if (Math.abs(focalBeta(Yp, x, ctrl)) >= obsAbs) ge++; }
  return { n: x.length, beta_load: betaLoad, beta_intent: betaIntent, pPerm_load: (ge + 1) / (NPERM + 1) };
}
const A3 = {
  native_samenight: a3Test(deepNative, 0), native_nextnight: a3Test(deepNative, 1),
  deepmin_samenight: a3Test(sleepSeries('hc.deep_min'), 0),
  sonar_samenight: a3Test(new Map([...deepSonar]), 0), // labeled comparison (sonar outcome)
  prior_d: 0.19,
};

// ============================ verdict helpers ============================
const SD_FLOOR = 2.8 / Math.sqrt(A1rows.length); // rough detectable |beta| floor
function verdict3(beta, p, reverseBeta, signPrior) {
  if (p == null) return 'INSUFFICIENT';
  const signOK = signPrior === 0 || Math.sign(beta) === signPrior;
  if (reverseBeta != null && Math.abs(reverseBeta) >= Math.abs(beta)) return 'ARTIFACT-DEMONSTRATED (reverse>=forward)';
  if (p < 0.05 && signOK && Math.abs(beta) >= SD_FLOOR) return 'SUGGESTIVE';
  if (p < 0.05 && !signOK) return 'NULL (sign-discordant with prior)';
  return `UNDERPOWERED-NULL (|b|=${beta.toFixed(3)} vs floor ${SD_FLOOR.toFixed(3)})`;
}

// ============================ assemble + print ============================
const results = {
  meta: { era: ERA, generated_note: 'sleep-quality A1/A2/A3', nperm: NPERM, block: BLOCK, a1_n: A1rows.length, sd_floor: SD_FLOOR,
    date_convention: 'each night is filed under the date you fell asleep (the wake date minus one day); night t is compared with mood on day t+1, the next day',
    measured_predictor: 'hc.deep_frac_native (watch-native sleep staging); sonar saa.deep_frac = labeled comparison only' },
  A1: {
    perceived_to_mood: a1i_perceived, // rating -> mood (the rating is given after waking, so it may itself be colored by mood)
    measured_native_raw: a1Test(A1rows, 'deepN', 'moodT1', false),
    measured_native_ctrlRating: a1ii_native,   // the (ii) test
    measured_sonar_ctrlRating: a1ii_sonar,     // comparison
    family_maxstat: a1Mood,
    family_all: obs,
    lag_profile_perceived: lagProfile('rating'),
    lag_profile_deepNative: lagProfile('deepN'),
    reverse_perceived: reverseArm('rating'),
    reverse_deepNative: reverseArm('deepN'),
    demean_sensitivity: sens,
  },
  A2: { screen: A2screen, exploratory: A2explore },
  A3,
};
writeFileSync('sleep_quality_results.json', JSON.stringify(results, null, 1));

// ---- console summary ----
const f = x => x == null ? ' n/a ' : (x >= 0 ? '+' : '') + x.toFixed(3);
console.log(`\n===== SLEEP-QUALITY ANALYSIS (era ${ERA}->, A1 n=${A1rows.length}, perm=${NPERM}, |beta| floor~${SD_FLOOR.toFixed(3)}) =====`);
console.log(`Note: sleep re-keyed to fall-asleep date; measured deep = hc.deep_frac_native (physiological), sonar = comparison only.\n`);
console.log('--- A1: perceived vs measured sleep -> next-day mood (mood higher=better) ---');
console.log(`  (i)  perceived rating[t] -> mood[t+1]            beta=${f(a1i_perceived.beta)}  (max-stat p=${f(a1Mood.find(r => r.pred === 'rating').pMaxStat)})`);
console.log(`  (ii) measured deep_native -> mood, NO control    beta=${f(results.A1.measured_native_raw.beta)}  (max-stat p=${f(a1Mood.find(r => r.pred === 'deepN').pMaxStat)})`);
console.log(`  (ii) measured deep_native -> mood, CTRL rating   beta=${f(a1ii_native.beta)}   <- does measured deep sleep matter beyond perception?`);
console.log(`       (sonar deep, ctrl rating, comparison)       beta=${f(a1ii_sonar.beta)}`);
console.log(`  reverse check (mood that day -> sleep that night; should be near zero): perceived=${f(results.A1.reverse_perceived.beta)}  deep_native=${f(results.A1.reverse_deepNative.beta)}`);
console.log('  lag placebo perceived (offset:beta, primary o=0):', results.A1.lag_profile_perceived.map(p => `${p.offset}:${f(p.beta)}`).join(' '));
console.log('  lag placebo deepNative:', results.A1.lag_profile_deepNative.map(p => `${p.offset}:${f(p.beta)}`).join(' '));
console.log('  demean sensitivity (perceived / deepN-raw / deepN-ctrlRating):');
for (const g of ['month', 'quarter', 'none']) console.log(`    ${g.padEnd(8)} ${f(sens[g].perceived)} / ${f(sens[g].deepN_raw)} / ${f(sens[g].deepN_ctrlRating)}  (n=${sens[g].n})`);
console.log(`  VERDICT perceived->mood: ${verdict3(a1i_perceived.beta, a1Mood.find(r => r.pred === 'rating').pMaxStat, results.A1.reverse_perceived.beta, +1)}`);
console.log(`  VERDICT measured-deep beyond perception: ${verdict3(a1ii_native.beta, a1Mood.find(r => r.pred === 'deepN').pMaxStat, results.A1.reverse_deepNative.beta, +1)}`);

console.log('\n--- A2: SpO2 nightly-oxygen SCREEN (sleep-window, ODI/T90 from the watch) ---');
console.log(`  nights=${A2screen.nights_total}  ODI med=${A2screen.odi.med.toFixed(1)}/hr p90=${A2screen.odi.p90.toFixed(1)} max=${A2screen.odi.max.toFixed(1)}`);
console.log(`  ODI>5: ${A2screen.odi_gt5} nights (${A2screen.odi_gt5_pct.toFixed(0)}%)   ODI>15: ${A2screen.odi_gt15}`);
console.log(`  T90 med=${A2screen.t90.med.toFixed(2)}% p90=${A2screen.t90.p90.toFixed(1)}%  T90>2%: ${A2screen.t90_gt2} nights (${A2screen.t90_gt2_pct.toFixed(0)}%)`);
console.log(`  sleep SpO2 avg med=${A2screen.spo2_avg.med.toFixed(1)}  min med=${A2screen.spo2_min.med.toFixed(0)}`);
console.log(`  corroboration ODI vs sleeping-HR-min r=${f(A2screen.odi_vs_sleepHRmin.r)} (n=${A2screen.odi_vs_sleepHRmin.n}; +ve => autonomic signature, supports real desat over pure motion artifact)`);
console.log(`  exploratory ODI->mood beta_raw=${f(A2explore.odi_to_mood.beta_raw)} ctrlRating=${f(A2explore.odi_to_mood.beta_ctrlRating)} (descriptive)`);

console.log('\n--- A3: activity -> deep sleep (outcome = hc.deep_frac_native; ESTIMATION vs d~0.19) ---');
for (const [k, v] of Object.entries(A3)) { if (k === 'prior_d') continue; console.log(`  ${k.padEnd(20)} load beta=${f(v.beta_load)} (pPerm=${f(v.pPerm_load)})  intent beta=${f(v.beta_intent)}  n=${v.n}`);}
console.log(`  prior d~0.19 (small). If the load and intent betas disagree, suspect a routine/expectancy confound rather than a load effect.`);
console.log('\nwrote sleep_quality_results.json');

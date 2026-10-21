// Training-lapse hazard: which conditions make a break from training turn into a long lapse?
// Discrete-time survival model, a day-by-day logistic regression over the gaps between training days.
// Run the power check (phase2_powergate.mjs) first; it checks that there are enough lapse events for this model.
//
// Model: for each day j of a gap, still_dormant = 1 if training did NOT resume that day. Rows stop
// at horizon G; a gap of length g >= G is a LAPSE. POSITIVE beta = the predictor makes a lapse more likely.
//   logit P(still_dormant) = b0 + b_logj*log(j) + sum_k b_k*pred_k  (+ quarter fixed effects in the primary)
// Inference: permutation within calendar-year blocks, with a max-statistic correction over the
// 5 predictor betas.
//
// The analysis choices are fixed in advance and should stay fixed: G=5 with quarter fixed effects
// is the primary test; G=7, predictors lagged one day, and G=5 without quarter effects are
// sensitivity/diagnostic runs; the 5 predictors, SEED and NPERM are set below. Changing any of
// these after seeing results invalidates the p-values.
//
// Reads health.db and writes lapse_hazard_results.json, both relative to the current directory,
// so run it from pipeline/:  cd pipeline && node analysis_lapse_hazard.mjs
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { roleMetrics, MOOD_METRIC } from './tracker.mjs';

const SEED = 20260603;            // fixed RNG seed so results are reproducible
const NPERM = 2500;               // permutation reps (keep >= 2000)
const db = new DatabaseSync('health.db');
const q = (s, ...p) => db.prepare(s).all(...p);
const addDay = (d, n = 1) => { const dt = new Date(d + 'T00:00:00Z'); dt.setUTCDate(dt.getUTCDate() + n); return dt.toISOString().slice(0, 10); };
const diffDays = (a, b) => Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000);
const yearOf = (d) => +d.slice(0, 4);
const quarterOf = (d) => Math.floor((+d.slice(5, 7) - 1) / 3) + 1; // 1..4

// ---- seeded RNG (mulberry32) ----
function rng(seed) { let a = seed >>> 0; return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

// ---- days with training-intent data, with a trained flag (same definition as phase2_powergate.mjs) ----
const ad = q("SELECT date,coverage,strength_intent,cardio_intent FROM activity_day ORDER BY date");
const trained = new Map(), observed = new Set();
for (const r of ad) {
  if (r.coverage === 'full' || r.coverage === 'intent_only') {
    observed.add(r.date);
    trained.set(r.date, (r.strength_intent || r.cardio_intent) ? 1 : 0);
  }
}

// ---- predictor source sets + tag-availability window ----
// A tag cannot be logged before you started using it, so days before its first appearance would
// count as false 0s. The analysis therefore starts at availStart: the LATEST of the first dates on
// which the travel, sick, injury_pain and bad_sleep tags (any of each role's names) and a mood
// score appear in the data. Gaps whose training days fall before that date are dropped.
const tagSet = (t) => new Set(q('SELECT date FROM fact_daily WHERE metric=? AND value_num>0', t).map((r) => r.date));
// activity roles from config/mood_tracker.mjs (each role may list several raw names)
const roleSet = (role) => new Set(roleMetrics(role).flatMap((m) => [...tagSet(m)]));
const travel = roleSet('travel');
const sick = roleSet('sick');
const injury = roleSet('injury_pain');
const badSleep = roleSet('bad_sleep');
const firstApp = (s) => [...s].sort()[0];
// availStart = latest first appearance among the four tag predictors and the mood series
const moodRows = q('SELECT date,value_num v FROM fact_daily WHERE metric=? AND value_num IS NOT NULL', MOOD_METRIC);
const availStart = [firstApp(travel), firstApp(sick), firstApp(injury), firstApp(badSleep), moodRows.map(r=>r.date).sort()[0]]
  .filter(Boolean).sort().slice(-1)[0];

// ---- mood z-scored within each calendar year (removes multi-year drift) -> mood-dip days (z < -0.5) ----
const moodByYear = new Map();
for (const r of moodRows) { (moodByYear.get(yearOf(r.date)) || moodByYear.set(yearOf(r.date), []).get(yearOf(r.date))).push(r.v); }
const yStat = new Map();
for (const [y, arr] of moodByYear) { const m = arr.reduce((a, b) => a + b, 0) / arr.length; const sd = Math.sqrt(arr.reduce((a, b) => a + (b - m) ** 2, 0) / arr.length) || 1; yStat.set(y, { m, sd }); }
const moodDip = new Set();
for (const r of moodRows) { const s = yStat.get(yearOf(r.date)); if ((r.v - s.m) / s.sd < -0.5) moodDip.add(r.date); }
// poor-sleep run: bad_sleep on >=2 of last 3 days incl. d (same as phase2_powergate.mjs)
const poorRun = (d) => { let c = 0; for (let k = 0; k < 3; k++) if (badSleep.has(addDay(d, -k))) c++; return c >= 2 ? 1 : 0; };

const PREDS = ['travel', 'sick', 'injury', 'moodDip', 'poorRun'];
const predAt = (name, d) => name === 'travel' ? (travel.has(d) ? 1 : 0)
  : name === 'sick' ? (sick.has(d) ? 1 : 0)
  : name === 'injury' ? (injury.has(d) ? 1 : 0)
  : name === 'moodDip' ? (moodDip.has(d) ? 1 : 0)
  : poorRun(d);

// ---- build clean gaps (a gap containing a day with no data is censored and dropped), from availStart on ----
const tdays = [...observed].filter((d) => trained.get(d) === 1 && d >= availStart).sort();
const gaps = []; let censoredGaps = 0;
for (let i = 1; i < tdays.length; i++) {
  const t0 = tdays[i - 1], t1 = tdays[i], g = diffDays(t0, t1);
  let clean = true; for (let k = 1; k < g; k++) if (!observed.has(addDay(t0, k))) { clean = false; break; }
  if (!clean) { censoredGaps++; continue; }
  gaps.push({ t0, g });
}

// ---- person-day expansion for a given horizon G + lag (rows: {x:[...], y, year, predRaw:{name->0/1 on the modeled date}}) ----
function expand(G, useQuarter, lag) {
  const rows = [];
  let lapseCount = 0;
  for (const { t0, g } of gaps) {
    const lapse = g >= G;
    if (lapse) lapseCount++;
    const last = lapse ? (G - 1) : g;        // rows j=1..last
    for (let j = 1; j <= last; j++) {
      const date = addDay(t0, j);             // dormancy-day calendar date
      const md = addDay(date, -lag);          // measurement date (lag=0 -> same day; lag=1 -> day before)
      const y = still(j, g, G);
      const pr = {}; for (const p of PREDS) pr[p] = predAt(p, md);
      const x = [1, Math.log(j)];
      for (const p of PREDS) x.push(pr[p]);
      if (useQuarter) { const Q = quarterOf(date); x.push(Q === 2 ? 1 : 0, Q === 3 ? 1 : 0, Q === 4 ? 1 : 0); }
      rows.push({ x, y, year: yearOf(date), pr });
    }
  }
  return { rows, lapseCount };
}
function still(j, g, G) { const lapse = g >= G; const last = lapse ? (G - 1) : g; return (j < last || lapse) ? 1 : 0; }

// ---- IRLS logistic (tiny ridge) ----
function fitLogit(rows, predIdx) {
  const n = rows.length, p = rows[0].x.length;
  let b = new Array(p).fill(0); const ridge = 1e-6;
  for (let it = 0; it < 60; it++) {
    const XtWX = Array.from({ length: p }, () => new Array(p).fill(0));
    const XtWz = new Array(p).fill(0);
    for (const r of rows) {
      let eta = 0; for (let k = 0; k < p; k++) eta += b[k] * r.x[k];
      const mu = 1 / (1 + Math.exp(-eta)); const w = Math.max(mu * (1 - mu), 1e-8);
      const z = eta + (r.y - mu) / w;
      for (let a = 0; a < p; a++) { XtWz[a] += r.x[a] * w * z; for (let c = 0; c < p; c++) XtWX[a][c] += r.x[a] * w * r.x[c]; }
    }
    for (let k = 0; k < p; k++) XtWX[k][k] += ridge;
    const nb = solve(XtWX, XtWz); if (!nb) break;
    let d = 0; for (let k = 0; k < p; k++) d += Math.abs(nb[k] - b[k]); b = nb; if (d < 1e-9) break;
  }
  // SEs from inverse information (secondary check only)
  const I = Array.from({ length: p }, () => new Array(p).fill(0));
  for (const r of rows) { let eta = 0; for (let k = 0; k < p; k++) eta += b[k] * r.x[k]; const mu = 1 / (1 + Math.exp(-eta)); const w = mu * (1 - mu); for (let a = 0; a < p; a++) for (let c = 0; c < p; c++) I[a][c] += r.x[a] * w * r.x[c]; }
  for (let k = 0; k < p; k++) I[k][k] += ridge;
  const Inv = invert(I); const se = Inv ? predIdx.map((i) => Math.sqrt(Math.max(Inv[i][i], 0))) : predIdx.map(() => NaN);
  return { b, beta: predIdx.map((i) => b[i]), se };
}
function solve(A, y) { const n = y.length; const M = A.map((r, i) => [...r, y[i]]); for (let c = 0; c < n; c++) { let piv = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;[M[c], M[piv]] = [M[piv], M[c]]; if (Math.abs(M[c][c]) < 1e-14) return null; for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; } } return M.map((r, i) => r[n] / r[i]); }
function invert(A) { const n = A.length; const M = A.map((r, i) => [...r, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]); for (let c = 0; c < n; c++) { let piv = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;[M[c], M[piv]] = [M[piv], M[c]]; if (Math.abs(M[c][c]) < 1e-14) return null; const d = M[c][c]; for (let k = 0; k < 2 * n; k++) M[c][k] /= d; for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c]; for (let k = 0; k < 2 * n; k++) M[r][k] -= f * M[c][k]; } } return M.map((r) => r.slice(n)); }

// predictor column indices in x: [1, logj, travel, sick, injury, moodDip, poorRun, (Q2,Q3,Q4)]
const PRED_IDX = [2, 3, 4, 5, 6];

// ---- fit + block-permutation (year blocks) with max-stat over the 5 predictor betas ----
function analyze(G, useQuarter, lag, label) {
  const { rows, lapseCount } = expand(G, useQuarter, lag);
  const obs = fitLogit(rows, PRED_IDX);
  const z = obs.beta.map((b, i) => b / obs.se[i]);
  // permutation: within year-block, shuffle each predictor's day-values across rows (destroys assoc, keeps base rate + duration)
  const byYear = new Map(); rows.forEach((r, idx) => { (byYear.get(r.year) || byYear.set(r.year, []).get(r.year)).push(idx); });
  const rnd = rng(SEED);
  const ge = obs.beta.map(() => 0);        // |beta_perm| >= |beta_obs| count (per-predictor)
  const maxge = obs.beta.map(() => 0);     // max|z|_perm >= |z_obs| count (max-stat)
  for (let pm = 0; pm < NPERM; pm++) {
    const permRows = rows.map((r) => ({ x: r.x.slice(), y: r.y, year: r.year }));
    for (let pi = 0; pi < PREDS.length; pi++) {
      const col = PRED_IDX[pi];
      for (const idxs of byYear.values()) { // Fisher-Yates within year-block on this predictor's column
        const vals = idxs.map((i) => rows[i].x[col]);
        for (let a = vals.length - 1; a > 0; a--) { const b2 = Math.floor(rnd() * (a + 1)); [vals[a], vals[b2]] = [vals[b2], vals[a]]; }
        idxs.forEach((i, k) => { permRows[i].x[col] = vals[k]; });
      }
    }
    const pf = fitLogit(permRows, PRED_IDX);
    const pz = pf.beta.map((b, i) => b / pf.se[i]);
    const maxAbsZ = Math.max(...pz.map((v) => Math.abs(v)));
    for (let i = 0; i < obs.beta.length; i++) { if (Math.abs(pf.beta[i]) >= Math.abs(obs.beta[i])) ge[i]++; if (maxAbsZ >= Math.abs(z[i])) maxge[i]++; }
  }
  const result = {};
  PREDS.forEach((nm, i) => {
    result[nm] = {
      beta: +obs.beta[i].toFixed(4), OR: +Math.exp(obs.beta[i]).toFixed(3), se: +obs.se[i].toFixed(4), z: +z[i].toFixed(3),
      p_perm: +((ge[i] + 1) / (NPERM + 1)).toFixed(4),
      p_maxstat: +((maxge[i] + 1) / (NPERM + 1)).toFixed(4),
    };
  });
  return { label, G, useQuarter, lag, n_rows: rows.length, n_lapses: lapseCount, params: rows[0].x.length, epv: +(lapseCount / rows[0].x.length).toFixed(1), predictors: result };
}

// ---- the four fixed specifications ----
const primary = analyze(5, true, 0, 'G=5 PRIMARY (+quarter FE, full common-cause block)');
const sensG7 = analyze(7, false, 0, 'G=7 SENSITIVITY (parsimonious, no quarter FE -- EPV budget)');
const sensLag = analyze(5, true, 1, 'G=5 LAG (predictors measured day j-1; reverse-causation guard)');
const sensNoQ = analyze(5, false, 0, 'G=5 NO-QUARTER (common-cause block on/off diagnostic)');

// ---- verdicts: significant in the G=5 primary after max-stat correction, same sign and
//      significant at G=7, and same sign when predictors are lagged one day ----
const ALPHA = 0.05;
function verdict(nm) {
  const pr = primary.predictors[nm], s7 = sensG7.predictors[nm], lg = sensLag.predictors[nm];
  const sigPrimary = pr.p_maxstat < ALPHA;
  const agreeG7 = Math.sign(s7.beta) === Math.sign(pr.beta) && s7.p_perm < ALPHA; // G=7 uses per-pred p (max-stat thinner there)
  const lagStable = Math.sign(lg.beta) === Math.sign(pr.beta);
  if (!sigPrimary) return 'NULL (not max-stat-significant in G=5 primary)';
  if (!agreeG7) return `WEAKENED (G=5 primary sig but G=7 disagrees: beta ${s7.beta}, p_perm ${s7.p_perm})`;
  if (!lagStable) return `WEAKENED (sign flips under lag sensitivity: lag beta ${lg.beta})`;
  return pr.beta > 0 ? 'LAPSE-PROMOTING (confirmed across G=5 + G=7 + lag)' : 'RESUMPTION-PROMOTING (confirmed across G=5 + G=7 + lag)';
}
const verdicts = Object.fromEntries(PREDS.map((nm) => [nm, verdict(nm)]));

// lapse counts phase2_powergate.mjs projected (read from its results file when present)
const pgFile = 'phase2_powergate_results.json';
const pgPower = existsSync(pgFile) ? JSON.parse(readFileSync(pgFile, 'utf8'))?.lapse_construct?.power_by_threshold : null;
const expected = { 'G>=5': pgPower?.['G>=5']?.lapse_events ?? null, 'G>=7': pgPower?.['G>=7']?.lapse_events ?? null };

// build_meta: database build info, copied into the results for provenance
const meta = q("SELECT key,value FROM build_meta").reduce((o, r) => (o[r.key] = r.value, o), {});

const out = {
  analysis: 'Dormancy-gap lapse hazard (discrete-time continuation hazard; POSITIVE beta = lapse-promoting)',
  settings_fixed_in_advance: 'the model settings below were chosen before the data was analysed; see design/why-this-way.md',
  power_check: 'phase2_powergate_results.json (the power check recommended the gap-based lapse definition used here)',
  gap_lengths_days: { primary: 5, sensitivity: 7 },
  seed: SEED, nperm: NPERM,
  availability_window_start: availStart,
  gaps: { clean_gaps_in_window: gaps.length, censored_device_absent: censoredGaps },
  lapse_count_check: { 'G>=5': primary.n_lapses, 'G>=7': sensG7.n_lapses, power_check_expected: expected },
  specs: { primary, sensitivity_G7: sensG7, sensitivity_lag: sensLag, diagnostic_noquarter: sensNoQ },
  verdicts,
  caveats: [
    'Continuation hazard = complement of the discrete-time resumption hazard; positive beta = the predictor raises the per-day chance of staying dormant = raises P(reaching G) = lapse-promoting.',
    'log(j) duration baseline is a BRACKET (conditioning on elapsed dormancy), not a causal term.',
    'The analyst is also the person whose data this is, with no blinding; the guard is that the model settings, including both gap lengths (G=5 and G=7), were fixed before the data was analysed.',
    'Associational, not causal: a latent context block (depressive/illness episode) can drive BOTH a predictor and the dormancy; quarter FE + within-year demean reduce but do not remove this.',
    'Same-day reverse causation (training lifts mood / ends travel) addressed by the lag-1 sensitivity; mood-dip is the most exposed.',
    'Tag-availability guard: analysis restricted to dates >= ' + availStart + ' (latest predictor-tag first-appearance); pre-existence 0s excluded.',
    'Device-absent gap interiors CENSORED (dropped), not imputed.',
    'Person-days within a gap are clustered -> block-permutation (year blocks) is the primary inference; model SEs are a secondary check.',
    'G=7 uses per-predictor permutation p (not max-stat): the max-stat correction is underpowered there; G=7 only checks that the results agree with G=5, it is not the primary test.',
    'Realized EPV: G=5 primary ' + primary.epv + ' (' + (primary.epv >= 10 ? 'clears' : 'below') + ' the >=10 floor), G=7 ' + sensG7.epv + ' (' + (sensG7.epv >= 10 ? 'clears' : 'below') + ' the floor). Realized EPV can fall below the power check projection because the tag-availability guard (window >= ' + availStart + ') drops rows from before each tag existed, which the power check kept. Conclusions rest on the G=5 primary; G=7 is corroboration only.',
  ],
  build_meta: meta,
};
writeFileSync('lapse_hazard_results.json', JSON.stringify(out, null, 2));
// console summary
console.log('availability window start:', availStart, '| clean gaps:', gaps.length, '| censored:', censoredGaps);
console.log('lapse-count check  G>=5:', primary.n_lapses, '(exp ' + (expected['G>=5'] ?? 'n/a') + ')  G>=7:', sensG7.n_lapses, '(exp ' + (expected['G>=7'] ?? 'n/a') + ')');
for (const sp of [primary, sensG7, sensLag, sensNoQ]) {
  console.log(`\n[${sp.label}]  rows=${sp.n_rows} lapses=${sp.n_lapses} params=${sp.params} EPV=${sp.epv}`);
  for (const nm of PREDS) { const r = sp.predictors[nm]; console.log(`  ${nm.padEnd(8)} beta=${r.beta>=0?' ':''}${r.beta}  OR=${r.OR}  z=${r.z}  p_perm=${r.p_perm}  p_maxstat=${r.p_maxstat}`); }
}
console.log('\nVERDICTS:'); for (const nm of PREDS) console.log(`  ${nm.padEnd(8)} ${verdicts[nm]}`);

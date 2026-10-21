// Two-way sleep <-> activity: does sleep predict the next day's activity load, activity predict that
// night's sleep, or both? Both directions get the same treatment, so neither is favored.
//
// As in lag_drivers.mjs, each outcome is autocorrelated, so each direction controls for the
// outcome's own previous value. The coefficient is a bracket-style association, NOT a causal estimate:
//   sleep->activity:  A[d]   ~ A[d-1] + block + S[d]      (coef beta_S, last col)
//   activity->sleep:  S[d+1] ~ S[d]   + block + A[d]      (coef beta_A, last col)
// block = disruption flag (travel/sick tags, config GROUPS.disruption) + calendar-quarter dummies.
// These guard against shared causes that last weeks, which within-year demeaning does not remove.
// y, the lag, and the predictor are all z-scored, so beta_S and beta_A are directly comparable.
// Only strictly adjacent days are paired; a day with no device data is skipped, never treated as 0.
//
// Verdict per direction: CONFIRMED only if the primary max-stat p <= ALPHA AND every sensitivity
// variant 1-4b keeps the same sign, p <= ALPHA, and at least half the primary |beta|.
// A = activity.load_z, computed against a fixed reference (see build_meta z_frozen).
//
// Reads pipeline/health.db (read-only). Writes pipeline/sleep_load_results.json.
// Run: node analysis_sleep_load.mjs
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { groupMetrics } from './tracker.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(join(root, 'health.db'));

const PERM = 2000, SEED = 20260603, ALPHA = 0.05, BLOCK = 7, DAY = 86400000;

const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const sd = (a) => { if (a.length < 2) return null; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
const yr = (d) => d.slice(0, 4);
const quarter = (d) => Math.floor((+d.slice(5, 7) - 1) / 3); // 0..3
const epoch = (d) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
const fromEpoch = (ms) => new Date(ms).toISOString().slice(0, 10);
const round = (x, k = 3) => (x == null || !Number.isFinite(x)) ? null : Math.round(x * 10 ** k) / 10 ** k;
const fmt = (x) => (x == null || !Number.isFinite(x)) ? 'n/a' : (x >= 0 ? '+' : '') + x.toFixed(3);
const series = (m) => new Map(db.prepare('SELECT date,value_num FROM fact_daily WHERE metric=? AND value_num IS NOT NULL').all(m).map((r) => [r.date, r.value_num]));
function deYearMap(mp) {
  const ym = new Map();
  for (const [d, v] of mp) (ym.get(yr(d)) || ym.set(yr(d), []).get(yr(d))).push(v);
  const m = new Map([...ym].map(([y, a]) => [y, mean(a)]));
  return new Map([...mp].map(([d, v]) => [d, v - m.get(yr(d))]));
}
const z = (a) => { const m = mean(a), s = sd(a) || 1; return a.map((v) => (v - m) / s); };
function rng(seed) { return function () { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
// coeff on LAST column of design [1, ...cols]; cols[last] reindexed by idx when given (permutes IV only).
function lastCoef(yArr, cols, idx) {
  const n = yArr.length, p = cols.length + 1;
  const A = Array.from({ length: p }, () => new Array(p).fill(0)); const b = new Array(p).fill(0);
  for (let i = 0; i < n; i++) {
    const row = [1]; for (let j = 0; j < cols.length; j++) row.push(j === cols.length - 1 && idx ? cols[j][idx[i]] : cols[j][i]);
    const yv = yArr[i]; for (let j = 0; j < p; j++) { b[j] += row[j] * yv; for (let k = 0; k < p; k++) A[j][k] += row[j] * row[k]; }
  }
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < p; c++) {
    let piv = c; for (let r = c + 1; r < p; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    [M[c], M[piv]] = [M[piv], M[c]];
    if (Math.abs(M[c][c]) < 1e-9) return null;
    for (let r = 0; r < p; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let k = c; k <= p; k++) M[r][k] -= f * M[c][k]; }
  }
  return M[p - 1][p] / M[p - 1][p - 1];
}
function blockPerm(n, rand) {
  const blocks = []; for (let i = 0; i < n; i += BLOCK) blocks.push([i, Math.min(i + BLOCK, n)]);
  const order = blocks.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) { const j = (rand() * (i + 1)) | 0; [order[i], order[j]] = [order[j], order[i]]; }
  const idx = new Int32Array(n); let p = 0;
  for (const bi of order) for (let k = blocks[bi][0]; k < blocks[bi][1]; k++) idx[p++] = k;
  return idx;
}

// ---------- shared signals ----------
const disruptSet = new Set();
for (const t of groupMetrics('disruption'))  // config/mood_tracker.mjs GROUPS.disruption
  for (const d of series(t).keys()) disruptSet.add(d);
const eraOf = new Map(db.prepare('SELECT date,load_era FROM activity_day WHERE load_era IS NOT NULL').all().map((r) => [r.date, r.load_era]));
const shiftMap = (mp, k) => k === 0 ? mp : new Map([...mp].map(([d, v]) => [fromEpoch(epoch(d) + k * DAY), v]));

// Build the two adjacency designs for a given (activity map A, sleep map S), both within-year demeaned
// upstream. opts.seamFilter drops pairs crossing a device-era boundary. Returns per-direction row arrays.
function buildDesigns(A, S, { seamFilter = false } = {}) {
  const dir1 = [], dir2 = []; // dir1 = sleep->activity (y=A[d]); dir2 = activity->sleep (y=S[d+1])
  for (const d of A.keys()) {                       // dir1: A[d] ~ A[d-1] + block + S[d]
    const prev = fromEpoch(epoch(d) - DAY);
    if (!A.has(prev) || !S.has(d)) continue;
    if (seamFilter && eraOf.get(d) && eraOf.get(prev) && eraOf.get(d) !== eraOf.get(prev)) continue;
    dir1.push({ d, y: A.get(d), ar: A.get(prev), iv: S.get(d), disr: disruptSet.has(d) ? 1 : 0, q: quarter(d) });
  }
  for (const d of S.keys()) {                       // dir2: S[d+1] ~ S[d] + block + A[d]
    const nxt = fromEpoch(epoch(d) + DAY);
    if (!S.has(nxt) || !A.has(d)) continue;
    if (seamFilter && eraOf.get(d) && eraOf.get(nxt) && eraOf.get(d) !== eraOf.get(nxt)) continue;
    dir2.push({ d, y: S.get(nxt), ar: S.get(d), iv: A.get(d), disr: (disruptSet.has(d) || disruptSet.has(nxt)) ? 1 : 0, q: quarter(d) });
  }
  dir1.sort((a, b) => a.d < b.d ? -1 : 1); dir2.sort((a, b) => a.d < b.d ? -1 : 1);
  return { dir1, dir2 };
}

// Estimate one direction's standardized AR-bracket beta on the IV (last col) + own block-perm null.
// Quarter dummies Q2/Q3/Q4 and disruption added only when they vary (zero-variance cols are dropped to
// keep the normal equations non-singular). Returns { n, beta, p_raw, ivZ (for joint max-stat) , yCols }.
function prep(rows, { withBlock = true } = {}) {
  if (rows.length < 60) return null;
  const y = z(rows.map((r) => r.y)), ar = z(rows.map((r) => r.ar)), iv = z(rows.map((r) => r.iv));
  const cols = [ar];
  if (withBlock) {
    const disr = rows.map((r) => r.disr); if (sd(disr)) cols.push(disr);
    for (const qq of [1, 2, 3]) { const c = rows.map((r) => r.q === qq ? 1 : 0); if (sd(c)) cols.push(c); }
  }
  cols.push(iv); // IV always last
  return { n: rows.length, y, cols, iv };
}
function estimate(rows, opts) {
  const P = prep(rows, opts); if (!P) return { n: rows ? rows.length : 0, skipped: true };
  const beta = lastCoef(P.y, P.cols, null);
  const rand = rng(SEED); let ge = 0;
  for (let r = 0; r < PERM; r++) { const c = lastCoef(P.y, P.cols, blockPerm(P.n, rand)); if (c != null && Math.abs(c) >= Math.abs(beta) - 1e-12) ge++; }
  return { n: P.n, beta, p_raw: (ge + 1) / (PERM + 1), _P: P };
}

// ---------- PRIMARY: max-stat over the two directions (joint block-perm of both IVs per rep) ----------
const Aprimary = deYearMap(series('activity.load_z'));
const Sprimary = deYearMap(series('canon.sleep_hours'));
const { dir1, dir2 } = buildDesigns(Aprimary, Sprimary);
const e1 = estimate(dir1), e2 = estimate(dir2);
let pMax1 = null, pMax2 = null;
if (!e1.skipped && !e2.skipped) {
  const rand = rng(SEED + 99); let ge1 = 0, ge2 = 0;
  for (let r = 0; r < PERM; r++) {
    const b1 = lastCoef(e1._P.y, e1._P.cols, blockPerm(e1._P.n, rand));
    const b2 = lastCoef(e2._P.y, e2._P.cols, blockPerm(e2._P.n, rand));
    const mx = Math.max(b1 == null ? 0 : Math.abs(b1), b2 == null ? 0 : Math.abs(b2));
    if (mx >= Math.abs(e1.beta) - 1e-12) ge1++;
    if (mx >= Math.abs(e2.beta) - 1e-12) ge2++;
  }
  pMax1 = (ge1 + 1) / (PERM + 1); pMax2 = (ge2 + 1) / (PERM + 1);
}

console.log('sleep <-> activity (symmetric AR-bracket; model settings fixed before the data was analysed)');
console.log(`  A = activity.load_z (stored z reference), S = canon.sleep_hours, both within-year demeaned. seed ${SEED}, ${PERM} perms, block ${BLOCK}d.`);
console.log(`  sleep->activity  A[d]~A[d-1]+block+S[d]   beta_S = ${fmt(e1.beta)}  n=${e1.n}  p_raw=${e1.p_raw?.toFixed(4)}  p_maxstat=${pMax1?.toFixed(4)}`);
console.log(`  activity->sleep  S[d+1]~S[d]+block+A[d]   beta_A = ${fmt(e2.beta)}  n=${e2.n}  p_raw=${e2.p_raw?.toFixed(4)}  p_maxstat=${pMax2?.toFixed(4)}`);
const asym = (e1.beta != null && e2.beta != null) ? Math.abs(e1.beta) - Math.abs(e2.beta) : null;
console.log(`  precedence asymmetry |beta_S|-|beta_A| = ${fmt(asym)}  (>0 => sleep leads activity more than the reverse)`);

// ---------- SENSITIVITY VARIANTS (a CONFIRMED verdict must hold in all of 1-4b) ----------
// 1 other sleep source; 2 steps instead of load; 3 drop pairs spanning a device change;
// 4a/4b sleep dated one day later/earlier (guards against the sleep-date convention).
const sens = [];
function runSens(label, A, S, opts) {
  const { dir1: d1, dir2: d2 } = buildDesigns(A, S, opts);
  const s1 = estimate(d1), s2 = estimate(d2);
  sens.push({ label, beta_S: round(s1.beta), n_S: s1.n, p_S: round(s1.p_raw, 4), beta_A: round(s2.beta), n_A: s2.n, p_A: round(s2.p_raw, 4) });
}
runSens('1.sleep=saa_only', deYearMap(series('activity.load_z')), deYearMap(series('saa.sleep_hours')), {});
runSens('2.activity=steps', deYearMap(series('canon.steps')), deYearMap(series('canon.sleep_hours')), {});
runSens('3.drop_seam_straddle', Aprimary, Sprimary, { seamFilter: true });
runSens('4a.shift_S_+1', deYearMap(series('activity.load_z')), shiftMap(deYearMap(series('canon.sleep_hours')), 1), {});
runSens('4b.shift_S_-1', deYearMap(series('activity.load_z')), shiftMap(deYearMap(series('canon.sleep_hours')), -1), {});
// 5. diagnostic: block on/off
const e1nb = estimate(dir1, { withBlock: false }), e2nb = estimate(dir2, { withBlock: false });

console.log('\n  SENSITIVITY SWEEP (verdict survives ALL of 1-4; sign+significance must hold):');
console.log(`  ${'variant'.padEnd(22)} ${'beta_S'.padStart(7)} ${'p_S'.padStart(6)} ${'n_S'.padStart(5)}   ${'beta_A'.padStart(7)} ${'p_A'.padStart(6)} ${'n_A'.padStart(5)}`);
console.log(`  ${'PRIMARY'.padEnd(22)} ${fmt(e1.beta).padStart(7)} ${e1.p_raw.toFixed(4)} ${String(e1.n).padStart(5)}   ${fmt(e2.beta).padStart(7)} ${e2.p_raw.toFixed(4)} ${String(e2.n).padStart(5)}`);
for (const s of sens)
  console.log(`  ${s.label.padEnd(22)} ${fmt(s.beta_S).padStart(7)} ${(s.p_S??1).toFixed(4)} ${String(s.n_S).padStart(5)}   ${fmt(s.beta_A).padStart(7)} ${(s.p_A??1).toFixed(4)} ${String(s.n_A).padStart(5)}`);
console.log(`  5.block on/off (diagnostic):  beta_S ${fmt(e1.beta)}->${fmt(e1nb.beta)} (no block) | beta_A ${fmt(e2.beta)}->${fmt(e2nb.beta)} (no block)`);

// ---------- verdict (rule in the header) ----------
function verdict(betaObs, pMax, dirKey) {
  if (betaObs == null) return 'UNTESTABLE';
  if (!(pMax <= ALPHA)) return 'NULL';                       // not sig in primary (max-stat)
  const checks = sens.filter((s) => ['1.sleep=saa_only', '2.activity=steps', '3.drop_seam_straddle', '4a.shift_S_+1', '4b.shift_S_-1'].includes(s.label));
  const beta = (s) => dirKey === 'S' ? s.beta_S : s.beta_A, pv = (s) => dirKey === 'S' ? s.p_S : s.p_A;
  const survives = checks.every((s) => beta(s) != null && Math.sign(beta(s)) === Math.sign(betaObs) && (pv(s) ?? 1) <= ALPHA && Math.abs(beta(s)) >= Math.abs(betaObs) * 0.5);
  return survives ? 'CONFIRMED' : 'WEAKENED';
}
const vS = verdict(e1.beta, pMax1, 'S'), vA = verdict(e2.beta, pMax2, 'A');
console.log(`\n  VERDICT  sleep->activity (beta_S): ${vS}   |   activity->sleep (beta_A): ${vA}`);

// ---------- results file (build provenance + caveats stored with the numbers) ----------
const bm = Object.fromEntries(db.prepare('SELECT key,value FROM build_meta').all().map((r) => [r.key, r.value]));
writeFileSync(join(root, 'sleep_load_results.json'), JSON.stringify({
  _about: 'Two-way sleep<->activity AR-bracket. Model settings fixed before the data was analysed; see design/why-this-way.md. Symmetric, no privileged direction; verdict per direction survives the full sensitivity sweep.',
  caveat_not_causal: 'AR-bracket conditions on the outcome\'s own lag (confounder AND mediator) -> a BRACKET, not a causal estimate. Standing biases: slow common-cause (partly blocked by disruption+quarter, NOT fully), sleep dating-convention (guarded by shift sensitivity), device-era seams (guarded by seam-straddle drop). The person analysing the data is also the person in it and the one who benefits from the answer, so the model settings were fixed before the data was analysed.',
  design: 'sleep->activity: A[d]~A[d-1]+disruption+quarterFE+S[d] (beta_S, last col); activity->sleep: S[d+1]~S[d]+disruption+quarterFE+A[d] (beta_A). y,ar,iv z-scored => standardized partial slopes (comparable). strict 1-day adjacency (device-absent CENSORS). within-year demean upstream.',
  seed: SEED, perms: PERM, block_days: BLOCK, alpha: ALPHA,
  build_provenance: { z_frozen: bm.z_frozen, z_reference_hash: bm.z_reference_hash, activity_built_at: bm.activity_built_at },
  primary: {
    sleep_to_activity: { beta_S: round(e1.beta), n: e1.n, p_raw: round(e1.p_raw, 4), p_maxstat: round(pMax1, 4), verdict: vS },
    activity_to_sleep: { beta_A: round(e2.beta), n: e2.n, p_raw: round(e2.p_raw, 4), p_maxstat: round(pMax2, 4), verdict: vA },
    precedence_asymmetry_absBetaS_minus_absBetaA: round(asym),
  },
  sensitivity: sens,
  block_on_off_diagnostic: { beta_S_block: round(e1.beta), beta_S_noblock: round(e1nb.beta), beta_A_block: round(e2.beta), beta_A_noblock: round(e2nb.beta) },
}, null, 2));
console.log('wrote sleep_load_results.json');
db.close();

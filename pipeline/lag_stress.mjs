// Follow-up check for a next-day tag effect found by lag_drivers.mjs: is it a real overnight
// carryover, or just the tag lasting several days? Tags such as travel or events often run on
// consecutive days, so tag[t]=1 predicts tag[t+1]=1, and an apparent next-day effect can simply
// be the same-day effect showing up again on day t+1.
//
// lag_drivers.mjs controls for mood[t] but not for tag[t+1], and its reverse check
// (mood[t] -> tag[t+1]) does not catch a tag's own autocorrelation. This script adds:
//   M0 baseline    : pm ~ am + tag_t              (what lag_drivers.mjs reports)
//   M1 +next       : pm ~ am + tag_t + tag_{t+1}  (does tag_t survive controlling for tomorrow's tag?)
//   M2 transition  : only rows where tag_t=1 & tag_{t+1}=0 vs untagged rows (the cleanest after-effect)
// Plus: persistence rate P(tag_{t+1}=1 | tag_t=1), the same-day effect of the tag, and a
// block-permutation p-value on M1's tag_t coefficient.
// The tags tested are the list in the loop below ('travel', 'event'); edit it to test your own.
// Reads pipeline/health.db (read-only); prints a table. Run: node lag_stress.mjs
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { roleMetrics } from './tracker.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(join(root, 'health.db'));

const PERM = 5000, SEED = 20260603, BLOCK = 7, DAY = 86400000;
const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const yr = (d) => d.slice(0, 4);
const epoch = (d) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
const fromEpoch = (ms) => new Date(ms).toISOString().slice(0, 10);
const fmt = (x) => (x == null || !Number.isFinite(x)) ? 'n/a' : (x >= 0 ? '+' : '') + x.toFixed(3);
const series = (m) => new Map(db.prepare('SELECT date,value_num FROM fact_daily WHERE metric=? AND value_num IS NOT NULL').all(m).map((r) => [r.date, r.value_num]));
function deYearMap(mp) {
  const ym = new Map();
  for (const [d, v] of mp) (ym.get(yr(d)) || ym.set(yr(d), []).get(yr(d))).push(v);
  const m = new Map([...ym].map(([y, a]) => [y, mean(a)]));
  return new Map([...mp].map(([d, v]) => [d, v - m.get(yr(d))]));
}
function rng(seed) { return function () { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
// coeff on LAST col of [1,...cols]; idx (optional) permutes ONLY the last col. null if singular.
function lastCoef(pmArr, cols, idx) {
  const n = pmArr.length, p = cols.length + 1;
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

// same adjacent-day pairs as lag_drivers.mjs
const moodRaw = series('daylio.mood_score');
const moodDays = [...moodRaw.keys()].sort();
const mood = deYearMap(moodRaw);
const pairs = [];
for (const d of moodDays) { const tmrw = fromEpoch(epoch(d) + DAY); if (!mood.has(tmrw)) continue; pairs.push({ t: d, tmrw, am: mood.get(d), pm: mood.get(tmrw) }); }
const N = pairs.length;
const AM = pairs.map((r) => r.am), PM = pairs.map((r) => r.pm);

// same-day effect of the tag on within-year-demeaned mood (the effect that would carry over if the tag persists)
function sameDay(tagSet) {
  const xs = [], ys = [];
  for (const d of moodDays) { xs.push(tagSet.has(d) ? 1 : 0); ys.push(mood.get(d)); }
  return lastCoef(ys, [xs], null);
}

// block-perm null for M1's tag_t partial coeff: relocate the (tag_t,tag_{t+1}) ROW PAIR jointly
// (whole-week blocks) vs the (am,pm) transition; recompute partial coeff on tag_t with tag_{t+1} held in the row.
const blocks = []; for (let i = 0; i < N; i += BLOCK) blocks.push([i, Math.min(i + BLOCK, N)]);
function blockPermIndex(rand) {
  const order = blocks.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) { const j = (rand() * (i + 1)) | 0; [order[i], order[j]] = [order[j], order[i]]; }
  const idx = new Int32Array(N); let p = 0;
  for (const bi of order) for (let k = blocks[bi][0]; k < blocks[bi][1]; k++) idx[p++] = k;
  return idx;
}
// partial coeff on col0 given an extra control col1, where BOTH cols are read through the permuted idx
function partialOf2Permuted(pm, am, c0, c1, idx) {
  // design [1, c1(perm), c0(perm)] regressed on pm(fixed), am(fixed control too): use [1,am,c1,c0]
  const n = pm.length, p = 4;
  const A = Array.from({ length: p }, () => new Array(p).fill(0)); const b = new Array(p).fill(0);
  for (let i = 0; i < n; i++) {
    const r = [1, am[i], idx ? c1[idx[i]] : c1[i], idx ? c0[idx[i]] : c0[i]];
    const y = pm[i];
    for (let j = 0; j < p; j++) { b[j] += r[j] * y; for (let k = 0; k < p; k++) A[j][k] += r[j] * r[k]; }
  }
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < p; c++) {
    let piv = c; for (let r = c + 1; r < p; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    [M[c], M[piv]] = [M[piv], M[c]];
    if (Math.abs(M[c][c]) < 1e-9) return null;
    for (let r = 0; r < p; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let k = c; k <= p; k++) M[r][k] -= f * M[c][k]; }
  }
  return M[p - 1][p] / M[p - 1][p - 1]; // coeff on c0 (last col)
}

console.log(`STRESS TEST: overnight carryover vs exposure persistence (N=${N} adjacent pairs)\n`);
console.log(`${'tag'.padEnd(8)} ${'n_t'.padStart(4)} ${'persist'.padStart(8)} | ${'sameday'.padStart(8)} | ${'M0 tag_t'.padStart(9)} | ${'M1 tag_t'.padStart(9)} ${'M1 tag_{t+1}'.padStart(12)} ${'p(M1)'.padStart(7)} | ${'M2 trans'.padStart(9)} ${'n_tr'.padStart(5)}`);
console.log('-'.repeat(110));

for (const tag of ['travel', 'event']) {   // activity roles, mapped to your tags in config/mood_tracker.mjs
  const set = new Set(roleMetrics(tag).flatMap((m) => [...series(m).keys()]));
  const c0 = new Float64Array(N), c1 = new Float64Array(N); let nt = 0, persist = 0, ntr = 0;
  for (let i = 0; i < N; i++) {
    const on = set.has(pairs[i].t) ? 1 : 0, onN = set.has(pairs[i].tmrw) ? 1 : 0;
    c0[i] = on; c1[i] = onN; if (on) { nt++; if (onN) persist++; else ntr++; }
  }
  const persistRate = nt ? persist / nt : null;
  const sd = sameDay(set);
  const m0 = lastCoef(PM, [AM, c0], null);                 // baseline (lag_drivers)
  const m1 = lastCoef(PM, [AM, Array.from(c1), Array.from(c0)], null); // +tag_{t+1}; coeff on tag_t (last)
  const m1next = lastCoef(PM, [AM, Array.from(c0), Array.from(c1)], null); // coeff on tag_{t+1}
  // M2: transition-out rows only (tag_t=1 & tag_{t+1}=0) vs all non-tag rows for contrast baseline
  const subPM = [], subAM = [], subX = [];
  for (let i = 0; i < N; i++) {
    const on = c0[i], onN = c1[i];
    if (on && onN) continue;            // drop the persistence rows (both days tagged)
    subPM.push(PM[i]); subAM.push(AM[i]); subX.push(on ? 1 : 0); // x=1 => transition-out day
  }
  const m2 = lastCoef(subPM, [subAM, subX], null);
  // block-perm p on M1 tag_t partial
  const rand = rng(SEED); let ge = 0;
  for (let r = 0; r < PERM; r++) { const idx = blockPermIndex(rand); const c = partialOf2Permuted(PM, AM, c0, c1, idx); if (c != null && Math.abs(c) >= Math.abs(m1) - 1e-12) ge++; }
  const pM1 = (ge + 1) / (PERM + 1);

  console.log(`${tag.padEnd(8)} ${String(nt).padStart(4)} ${(persistRate * 100).toFixed(0).padStart(6)}%  | ${fmt(sd).padStart(8)} | ${fmt(m0).padStart(9)} | ${fmt(m1).padStart(9)} ${fmt(m1next).padStart(12)} ${pM1.toFixed(4).padStart(7)} | ${fmt(m2).padStart(9)} ${String(ntr).padStart(5)}`);
}
console.log('-'.repeat(110));
console.log(`persist = P(tag on t+1 | tag on t); sameday = contemporaneous within-year mood effect of the tag.`);
console.log(`M0 = pm~am+tag_t (lag_drivers baseline).  M1 = pm~am+tag_t+tag_{t+1} (tag_t partial, p=block-perm).`);
console.log(`M1 tag_{t+1} = contemporaneous next-day-tag effect.  M2 = transition-out only (tag_t=1,tag_{t+1}=0): the clean afterglow.`);
console.log(`READ: if M1 tag_t collapses toward 0 while M1 tag_{t+1} carries the signal, and M2 ~ 0 -> it was EXPOSURE PERSISTENCE, not an overnight lag.`);
db.close();

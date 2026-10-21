// Corrected re-test of the evening crash/recovery tag effects that crash_drivers.mjs finds.
// crash_drivers.mjs screens every AM tag, so its strongest effects are partly selected by chance
// (winner's curse). This script re-tests a named list of tags (CLAIMS below) with:
//   PRIMARY   = whole-week block-permutation null on the full date range, with a max-statistic
//               correction across every AM tag that meets SCREEN_MIN (the number of tags screened,
//               not just the ones named, sets the multiple-testing penalty).
//   STABILITY = the same coefficient estimated separately on odd and even years, as a secondary
//               check for sign reversals or an effect confined to one period. A tag is marked
//               UNTESTABLE when more than 5% of its bootstrap resamples are degenerate (too few
//               tagged days to fit), rather than by a fixed minimum count.
// Every verdict is written with its counts, both split coefficients and its corrected p-value to
// pipeline/crash_revalidation_results.json (read by dashboard.mjs).
//
// Biases no resampling removes: two-entry days may be logged more on eventful days; a morning tag
// may reflect something that happened later; conditioning on the AM score can itself bias the
// tag coefficient. CONFIRMED means stable and not a multiple-testing artifact, not causal.
// Rare tags that pass carry the same caveat.
//
// Reads pipeline/health.db (read-only). Run: node crash_revalidate.mjs
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { writeFileSync } from 'node:fs';

const root = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(join(root, 'health.db'));

const SCREEN_MIN = 40;   // an AM tag enters the multiple-testing family at >=40 two-entry days
const PERM = 5000;       // permutation reps
const BOOT = 1000;       // block-bootstrap reps for the stability CI
const SEED = 20260603;   // fixed RNG seed so results are reproducible run to run
const ALPHA = 0.05;
// Tags to re-test. Ships empty: add the tags crash_drivers.mjs flagged in YOUR data.
// One entry per tag, in this shape:
//   { tag: '<tag name as your tracker stores it>', dir: -1 or +1, disc: <number>, role: 'suppressor' or 'lifter', primary: true or false }
// dir = expected sign (-1 = the tag suppresses the evening, +1 = it lifts it); disc = the
// coefficient crash_drivers.mjs reported for it; role = a label matching dir; primary = true
// for a main claim you committed to before re-testing, false to report it as secondary.
const CLAIMS = [];
if (!CLAIMS.length) {
  console.log('CLAIMS is empty: add the tags you want to re-test to CLAIMS in crash_revalidate.mjs (run crash_drivers.mjs first to find them).');
  process.exit(0);
}

// ---------- load clean exactly-2-entry days (same construction as crash_drivers.mjs) ----------
const ents = db.prepare('SELECT id, date, datetime, score FROM daylio_entry').all()
  .filter((r) => r.score != null && r.datetime != null)
  .map((r) => ({ id: String(r.id), date: r.date, t: Number(r.datetime), s: Number(r.score) }))
  .filter((r) => Number.isFinite(r.t));
const byDay = new Map();
for (const r of ents) { if (!byDay.has(r.date)) byDay.set(r.date, []); byDay.get(r.date).push(r); }
const entryTags = new Map();
for (const r of db.prepare('SELECT entry_id, tag FROM daylio_entry_tag').all()) {
  const k = String(r.entry_id); if (!entryTags.has(k)) entryTags.set(k, new Set()); entryTags.get(k).add(r.tag);
}
const days = []; // sorted by date ascending -> contiguous weeks for block permutation
for (const [date, arr] of [...byDay].sort((a, b) => a[0] < b[0] ? -1 : 1)) {
  if (arr.length !== 2) continue;
  const [a] = arr.slice().sort((x, y) => x.t - y.t);
  const [, b] = arr.slice().sort((x, y) => x.t - y.t);
  days.push({ date, year: +date.slice(0, 4), am: a.s, pm: b.s, amTags: entryTags.get(a.id) || new Set() });
}
const N = days.length;
const AM = days.map((d) => d.am), PM = days.map((d) => d.pm);

// ---------- screened AM tags (the multiple-testing family) ----------
const amCounts = new Map();
for (const d of days) for (const t of d.amTags) amCounts.set(t, (amCounts.get(t) || 0) + 1);
const SCREEN = [...amCounts].filter(([, c]) => c >= SCREEN_MIN).map(([t]) => t);

// per-day binary indicator for each screened tag (so permutation just reindexes these vectors)
const ind = new Map(); // tag -> Uint8Array over days
for (const t of SCREEN) { const v = new Uint8Array(N); for (let i = 0; i < N; i++) v[i] = days[i].amTags.has(t) ? 1 : 0; ind.set(t, v); }

// ---------- OLS coeff on tag in  PM = a + b*AM + c*tag  (returns c, or null if singular) ----------
// closed form for 3-col design via normal equations + Gaussian elimination
function cCoef(amArr, pmArr, tagArr, idx) {
  // idx = permuted order to read tagArr through (tag for row i = tagArr[idx[i]]); idx=null => identity
  let S11 = 0, S1a = 0, S1t = 0, Saa = 0, Sat = 0, Stt = 0, y1 = 0, ya = 0, yt = 0;
  for (let i = 0; i < amArr.length; i++) {
    const a = amArr[i], y = pmArr[i], t = tagArr[idx ? idx[i] : i];
    S11 += 1; S1a += a; S1t += t; Saa += a * a; Sat += a * t; Stt += t * t;
    y1 += y; ya += a * y; yt += t * y;
  }
  // solve [[S11,S1a,S1t],[S1a,Saa,Sat],[S1t,Sat,Stt]] beta = [y1,ya,yt]
  const M = [[S11, S1a, S1t, y1], [S1a, Saa, Sat, ya], [S1t, Sat, Stt, yt]];
  for (let c = 0; c < 3; c++) {
    let piv = c; for (let r = c + 1; r < 3; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    [M[c], M[piv]] = [M[piv], M[c]];
    if (Math.abs(M[c][c]) < 1e-9) return null; // near-singular (e.g. tag near-constant in a resample)
    for (let r = 0; r < 3; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let k = c; k <= 3; k++) M[r][k] -= f * M[c][k]; }
  }
  return M[2][3] / M[2][2]; // c = tag coefficient
}

// mulberry32 seeded RNG
function rng(seed) { return function () { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

// ---------- block-permutation index (whole-week blocks; shuffle block ORDER) ----------
const BLOCK = 7;
const blocks = []; for (let i = 0; i < N; i += BLOCK) blocks.push([i, Math.min(i + BLOCK, N)]);
function blockPermIndex(rand) {
  // Fisher-Yates on block order, then flatten to a length-N index permutation
  const order = blocks.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) { const j = (rand() * (i + 1)) | 0; [order[i], order[j]] = [order[j], order[i]]; }
  const idx = new Int32Array(N); let p = 0;
  for (const bi of order) { for (let k = blocks[bi][0]; k < blocks[bi][1]; k++) idx[p++] = k; }
  return idx;
}

// ---------- observed full-span coeffs ----------
const obs = new Map(); for (const t of SCREEN) obs.set(t, cCoef(AM, PM, ind.get(t), null));

// ---------- permutation: per rep, ONE joint block-permutation reused for every screened tag -> max|c| ----------
const rand = rng(SEED);
const targets = CLAIMS.map((c) => c.tag);
const geRaw = new Map(targets.map((t) => [t, 0]));   // count perm |c_tag| >= |c_obs_tag|
const geMax = new Map(targets.map((t) => [t, 0]));   // count max|c| over all screened tags >= |c_obs_tag|
for (let r = 0; r < PERM; r++) {
  const idx = blockPermIndex(rand);
  let mx = 0;
  for (const t of SCREEN) { const c = cCoef(AM, PM, ind.get(t), idx); if (c == null) continue; const ac = Math.abs(c); if (ac > mx) mx = ac; if (targets.includes(t) && ac >= Math.abs(obs.get(t)) - 1e-12) geRaw.set(t, geRaw.get(t) + 1); }
  for (const t of targets) if (mx >= Math.abs(obs.get(t)) - 1e-12) geMax.set(t, geMax.get(t) + 1);
}
const pRaw = (t) => (geRaw.get(t) + 1) / (PERM + 1);   // +1 add-one (never report p=0)
const pMax = (t) => (geMax.get(t) + 1) / (PERM + 1);

// ---------- stability probe: odd/even block coeff + block-bootstrap CI + degenerate fraction ----------
const oddIdx = [], evenIdx = []; for (let i = 0; i < N; i++) (days[i].year % 2 ? oddIdx : evenIdx).push(i);
function blockCoef(rowsIdx, tag) {
  const am = rowsIdx.map((i) => AM[i]), pm = rowsIdx.map((i) => PM[i]), tg = rowsIdx.map((i) => ind.get(tag)[i]);
  return cCoef(am, pm, tg, null);
}
function blockBootCI(rowsIdx, tag, seed) {
  // resample whole-week blocks WITHIN this parity-block to respect autocorrelation
  const localBlocks = []; for (let i = 0; i < rowsIdx.length; i += BLOCK) localBlocks.push(rowsIdx.slice(i, i + BLOCK));
  const r = rng(seed); const cs = []; let degen = 0;
  for (let b = 0; b < BOOT; b++) {
    const samp = []; for (let k = 0; k < localBlocks.length; k++) samp.push(...localBlocks[(r() * localBlocks.length) | 0]);
    const am = samp.map((i) => AM[i]), pm = samp.map((i) => PM[i]), tg = samp.map((i) => ind.get(tag)[i]);
    const c = cCoef(am, pm, tg, null); if (c == null || !Number.isFinite(c)) { degen++; continue; } cs.push(c);
  }
  cs.sort((a, b) => a - b);
  return { lo: cs.length ? cs[Math.floor(0.025 * cs.length)] : NaN, hi: cs.length ? cs[Math.floor(0.975 * cs.length)] : NaN, degen: degen / BOOT, n_ok: cs.length };
}

// ---------- verdicts ----------
console.log(`CRASH-DRIVER REVALIDATION  (clean exactly-2-entry days: ${N}; screen family: ${SCREEN.length} AM tags >=${SCREEN_MIN}; perms ${PERM} seed ${SEED})`);
console.log(`PRIMARY = full-span block-permutation + max-stat ${SCREEN.length}-tag correction. STABILITY = odd/even split (probe only).`);
console.log(`STANDING BIAS CAVEAT: certifies stable and not an artifact of screening many tags, NOT unbiased/causal (logging-selection / evening-exposure / AM-collider).\n`);

const results = [];
for (const cl of CLAIMS) {
  const t = cl.tag;
  const cObs = obs.get(t);
  const nTot = amCounts.get(t);
  const nOdd = oddIdx.reduce((s, i) => s + ind.get(t)[i], 0);
  const nEven = evenIdx.reduce((s, i) => s + ind.get(t)[i], 0);
  const cOdd = blockCoef(oddIdx, t), cEven = blockCoef(evenIdx, t);
  const ciOdd = blockBootCI(oddIdx, t, SEED + 1), ciEven = blockBootCI(evenIdx, t, SEED + 2);
  const praw = pRaw(t), pmax = pMax(t);

  // PRIMARY verdict, in the expected direction
  const dirOK = Math.sign(cObs) === cl.dir;
  let primary;
  if (!dirOK) primary = 'FAILED';                       // sign is opposite to the expected direction
  else if (pmax <= ALPHA) primary = 'CONFIRMED';        // survives the family-wise max-stat null
  else if (praw <= ALPHA) primary = 'WEAKENED';         // nominally significant, not after correction
  else primary = 'FAILED';                              // indistinguishable from chance

  // STABILITY flag: sign agreement across odd/even years; UNTESTABLE if resamples are too sparse
  let stability;
  const degenBad = ciOdd.degen > 0.05 || ciEven.degen > 0.05;
  if (degenBad) stability = 'UNTESTABLE';               // too many degenerate resamples to estimate
  else if (Math.sign(cOdd) === cl.dir && Math.sign(cEven) === cl.dir) stability = 'STABLE-BOTH-ERAS';
  else if (Math.sign(cOdd) !== Math.sign(cEven)) stability = 'ERA-REVERSAL';
  else stability = 'ONE-ERA-ONLY';                      // both halves share a sign, but it is not the expected one

  const rec = {
    tag: t, role: cl.role, primary_claim: cl.primary, discovered: cl.disc,
    primary_verdict: primary, c_fullspan: round(cObs), p_raw: round(praw, 4), p_maxstat: round(pmax, 4),
    stability_flag: stability,
    n_total: nTot, n_odd: nOdd, n_even: nEven,
    c_odd: round(cOdd), c_even: round(cEven),
    ci_odd: [round(ciOdd.lo), round(ciOdd.hi)], degen_frac_odd: round(ciOdd.degen, 3),
    ci_even: [round(ciEven.lo), round(ciEven.hi)], degen_frac_even: round(ciEven.degen, 3),
    bias_caveat: 'estimand is logging-selection/evening-exposure/AM-collider confounded; stable != causal',
  };
  results.push(rec);

  console.log(`### ${t}  (${cl.role}${cl.primary ? '' : ', secondary'})  discovered c=${fmt(cl.disc)}`);
  console.log(`  PRIMARY  full-span c=${fmt(cObs)}  p_raw=${praw.toFixed(4)}  p_maxstat(${SCREEN.length})=${pmax.toFixed(4)}  => [${primary}]`);
  console.log(`  STABILITY odd c=${fmt(cOdd)} (n=${nOdd}, CI[${fmt(ciOdd.lo)},${fmt(ciOdd.hi)}], degen ${(100*ciOdd.degen).toFixed(0)}%)  |  even c=${fmt(cEven)} (n=${nEven}, CI[${fmt(ciEven.lo)},${fmt(ciEven.hi)}], degen ${(100*ciEven.degen).toFixed(0)}%)  => [${stability}]\n`);
}

writeFileSync(join(root, 'crash_revalidation_results.json'), JSON.stringify({
  _about: 'Crash-driver revalidation results. PRIMARY = full-span block-permutation + max-stat correction across every screened tag (selection-aware); STABILITY = odd/even split as a probe only. See design/why-this-way.md.',
  generated_design: 'block-permutation + max-stat correction; odd/even stability check', screen_family_size: SCREEN.length, n_days: N, perms: PERM, seed: SEED,
  standing_bias_caveat: 'certifies stable and not an artifact of screening many tags, NOT unbiased/causal',
  claims: results,
}, null, 2));

console.log('SUMMARY  (primary / stability)');
for (const r of results) console.log(`  ${r.tag.padEnd(13)} ${('[' + r.primary_verdict + ']').padEnd(13)} ${r.stability_flag}${r.primary_claim ? '' : '   (secondary)'}`);
console.log(`\nwrote crash_revalidation_results.json`);
db.close();

function round(x, d = 3) { return (x == null || !Number.isFinite(x)) ? null : Math.round(x * 10 ** d) / 10 ** d; }
function fmt(x) { return (x == null || !Number.isFinite(x)) ? 'n/a' : (x >= 0 ? '+' : '') + x.toFixed(3); }

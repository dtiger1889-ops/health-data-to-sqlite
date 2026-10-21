// Photoperiod analysis: if a mood metric has a seasonal shape (see season_paired.mjs),
// does it follow the amount of daylight or the direction daylight is changing?
//   LEVEL -- hours of daylight. Symmetric around the solstices: early October has about
//            the same daylight as late February. If the metric tracks LEVEL, autumn and
//            the daylight-matched part of late winter/spring should look alike.
//   SLOPE -- change in daylight over the last SLOPE_WIN days. Negative while days shorten
//            (autumn), positive while they lengthen (spring), ~0 at the solstices. If the
//            metric tracks SLOPE, autumn and spring differ even at equal daylight.
// Each metric is compared against its own year's average (month anomalies within a year),
// so slow trends cancel. The statistical unit is the month within a year; the per-year
// sign test at the end uses the year.
//
// CAVEAT (location): daylight is computed for one fixed latitude (LAT_DEG). If you lived
// at a different latitude for part of the data span, daylight hours and effect sizes are
// wrong for that stretch. The direction results (which limb of the year, sign of the
// slope) hold at any latitude; only the magnitudes shift.
//
// Reads fact_daily from health.db; prints to stdout.
// Usage: LAT_DEG=<your latitude> node photoperiod.mjs [metric ...]
//        (default: anxiety first, then the other three mood axes for comparison)
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const LAT_DEG = Number(process.env.LAT_DEG ?? 40);  // set the LAT_DEG env var to your home latitude (default 40)
const SLOPE_WIN = 14;          // days over which daylight slope is measured
const MIN_DAYS_MONTH = 10;     // minimum logged days for a (year,month) cell to count
const MIN_MONTHS_YEAR = 6;     // need enough months in a year to form a within-year baseline

const db = new DatabaseSync(join(dirname(fileURLToPath(import.meta.url)), 'health.db'));
const args = process.argv.slice(2);
const METRICS = args.length ? args : ['emoods.anxiety', 'daylio.mood_score', 'emoods.depressed', 'emoods.elevated'];
const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const sd = (a) => { if (a.length < 2) return null; const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2)) * a.length / (a.length - 1)); };
const D2R = Math.PI / 180;

// --- Solar geometry ---------------------------------------------------------
// Spencer (1971) declination from fractional-year angle; daylight via sunrise hour angle.
function declinationRad(doy) {
  const g = 2 * Math.PI / 365 * (doy - 1);
  return 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g)
    - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g)
    - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
}
function daylightHours(latDeg, doy) {
  const phi = latDeg * D2R, dec = declinationRad(doy);
  let cosH = -Math.tan(phi) * Math.tan(dec);
  cosH = Math.max(-1, Math.min(1, cosH));   // clamp (guards polar day/night)
  const H = Math.acos(cosH);                // half-day hour angle, radians
  return 2 * H / D2R / 15;                  // -> hours
}
function dayOfYear(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(y, 0, 0)) / 86400000);
}
// daylight slope = hours gained/lost over the trailing SLOPE_WIN days (sign = limb)
function daylightSlope(latDeg, doy) {
  const prev = ((doy - SLOPE_WIN - 1 + 365) % 365) + 1;
  return daylightHours(latDeg, doy) - daylightHours(latDeg, prev);
}

// --- Pearson + 2-predictor standardized partial regression ------------------
function pearson(xs, ys) {
  const n = xs.length; if (n < 3) return null;
  const mx = mean(xs), my = mean(ys);
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const dx = xs[i] - mx, dy = ys[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
  return (sxx && syy) ? sxy / Math.sqrt(sxx * syy) : null;
}
// standardized partial betas for y ~ L + S, from the three pairwise correlations
function partialBetas(ryL, ryS, rLS) {
  const den = 1 - rLS * rLS;
  if (Math.abs(den) < 1e-9) return null;
  return { bL: (ryL - ryS * rLS) / den, bS: (ryS - ryL * rLS) / den };
}
// exact two-sided sign test (m non-zero signs, k positive)
function signTestP(k, m) {
  if (m === 0) return null;
  const C = (n, r) => { let v = 1; for (let i = 0; i < r; i++) v = v * (n - i) / (i + 1); return v; };
  let tail = 0; const kk = Math.min(k, m - k);
  for (let i = 0; i <= kk; i++) tail += C(m, i);
  return Math.min(1, 2 * tail / 2 ** m);
}

console.log(`PHOTOPERIOD ANALYSIS  (lat ${LAT_DEG}N, slope over ${SLOPE_WIN}d, month-cells gated at ${MIN_DAYS_MONTH}d)`);
console.log(`Solstice/equinox daylight check: Jun21=${daylightHours(LAT_DEG, 172).toFixed(2)}h  Dec21=${daylightHours(LAT_DEG, 355).toFixed(2)}h  equinoxes~12h`);

for (const metric of METRICS) {
  const rows = db.prepare('SELECT date, value_num FROM fact_daily WHERE metric=? AND value_num IS NOT NULL').all(metric);
  if (!rows.length) { console.log(`\n### ${metric}: NO DATA\n`); continue; }

  // bucket daily values into (year,month) cells, carrying daylight features per day
  const cells = new Map(); // "Y-M" -> {y, mo, vals:[], L:[], S:[]}
  for (const r of rows) {
    const y = Number(r.date.slice(0, 4)), mo = Number(r.date.slice(5, 7));
    const doy = dayOfYear(r.date);
    const key = `${y}-${mo}`;
    if (!cells.has(key)) cells.set(key, { y, mo, vals: [], L: [], S: [] });
    const c = cells.get(key);
    c.vals.push(r.value_num); c.L.push(daylightHours(LAT_DEG, doy)); c.S.push(daylightSlope(LAT_DEG, doy));
  }

  // collapse to monthly means, drop cells below MIN_DAYS_MONTH
  let monthly = [];
  for (const c of cells.values()) {
    if (c.vals.length < MIN_DAYS_MONTH) continue;
    monthly.push({ y: c.y, mo: c.mo, n: c.vals.length, v: mean(c.vals), L: mean(c.L), S: mean(c.S) });
  }
  // subtract each year's mean (cancels anything slower than a year); skip years with < MIN_MONTHS_YEAR months
  const byYear = new Map();
  for (const m of monthly) { (byYear.get(m.y) || byYear.set(m.y, []).get(m.y)).push(m); }
  const used = [];
  for (const [, ms] of byYear) {
    if (ms.length < MIN_MONTHS_YEAR) continue;
    const ybar = mean(ms.map((m) => m.v));
    for (const m of ms) used.push({ ...m, anom: m.v - ybar });
  }
  if (used.length < 8) { console.log(`\n### ${metric}: too few gated month-cells (${used.length})\n`); continue; }

  // ---- pooled: anomaly vs LEVEL, anomaly vs SLOPE, and partial (each controlling for the other) ----
  const anom = used.map((m) => m.anom), Ls = used.map((m) => m.L), Ss = used.map((m) => m.S);
  const ryL = pearson(Ls, anom), ryS = pearson(Ss, anom), rLS = pearson(Ls, Ss);
  const pb = partialBetas(ryL, ryS, rLS);

  console.log(`\n### ${metric}   (${used.length} month-cells across ${byYear.size} years; within-year demeaned)`);
  console.log(`  pooled correlations:`);
  console.log(`    anomaly vs daylight LEVEL : r = ${ryL.toFixed(3)}`);
  console.log(`    anomaly vs daylight SLOPE : r = ${ryS.toFixed(3)}   (negative slope = shortening/autumn limb)`);
  console.log(`    LEVEL vs SLOPE            : r = ${rLS.toFixed(3)}   (near-orthogonal over the annual cycle -> separable)`);
  if (pb) {
    console.log(`  partial (standardized betas, y ~ LEVEL + SLOPE -- the discriminator):`);
    console.log(`    LEVEL | SLOPE held : ${pb.bL >= 0 ? '+' : ''}${pb.bL.toFixed(3)}`);
    console.log(`    SLOPE | LEVEL held : ${pb.bS >= 0 ? '+' : ''}${pb.bS.toFixed(3)}`);
    const winner = Math.abs(pb.bS) > Math.abs(pb.bL) ? 'SLOPE (shortening-daylight limb -> autumn-onset SAD shape)' : 'LEVEL (symmetric daylight)';
    console.log(`    -> dominant predictor: ${winner}`);
  }

  // ---- monthly profile pooled across years: shows the level/slope/anomaly shape by calendar month ----
  console.log(`  monthly profile (pooled across years):`);
  console.log(`    mo   levelH   slope(${SLOPE_WIN}d)   anomaly   limb`);
  for (let mo = 1; mo <= 12; mo++) {
    const g = used.filter((m) => m.mo === mo);
    if (!g.length) { console.log(`    ${String(mo).padStart(2)}     .        .         .`); continue; }
    const L = mean(g.map((m) => m.L)), S = mean(g.map((m) => m.S)), A = mean(g.map((m) => m.anom));
    const limb = S > 0.05 ? 'rising' : S < -0.05 ? 'SHORTENING' : 'solstice';
    console.log(`    ${String(mo).padStart(2)}   ${L.toFixed(2).padStart(5)}   ${(S >= 0 ? '+' : '') + S.toFixed(2)}      ${(A >= 0 ? '+' : '') + A.toFixed(2).padStart(5)}   ${limb}`);
  }

  // ---- dates with equal day length (spring vs autumn): separates daylight LEVEL from SLOPE ---------------------------
  // For each spring month, find the autumn month with the closest daylight LEVEL; compare anomalies.
  // If the metric tracks LEVEL, matched pairs come out equal; if it tracks SLOPE, they differ.
  console.log(`  matched-LEVEL opposite-limb contrast (spring rising vs autumn shortening, ~equal daylight):`);
  const springMos = [3, 4, 5], autumnMos = [9, 10, 11];
  const moAgg = (mo) => { const g = used.filter((m) => m.mo === mo); return g.length ? { L: mean(g.map((m) => m.L)), A: mean(g.map((m) => m.anom)) } : null; };
  let diffs = [];
  for (const sm of springMos) {
    const sa = moAgg(sm); if (!sa) continue;
    let best = null, bestGap = Infinity;
    for (const am of autumnMos) { const aa = moAgg(am); if (!aa) continue; const gap = Math.abs(aa.L - sa.L); if (gap < bestGap) { bestGap = gap; best = { am, ...aa }; } }
    if (!best) continue;
    const d = best.A - sa.A;
    diffs.push(d);
    console.log(`    spring m${sm} (${sa.L.toFixed(2)}h, anom ${(sa.A >= 0 ? '+' : '') + sa.A.toFixed(2)})  vs  autumn m${best.am} (${best.L.toFixed(2)}h, anom ${(best.A >= 0 ? '+' : '') + best.A.toFixed(2)})   autumn-spring = ${(d >= 0 ? '+' : '') + d.toFixed(2)}  (level gap ${bestGap.toFixed(2)}h)`);
  }
  if (diffs.length) console.log(`    => mean autumn-minus-spring at matched daylight = ${(mean(diffs) >= 0 ? '+' : '') + mean(diffs).toFixed(2)}  (LEVEL theory predicts ~0; SLOPE theory predicts >0)`);

  // ---- per-year sign test on the SLOPE correlation (n = number of years) ----------------------------
  console.log(`  per-year anomaly-vs-SLOPE (sign consistency; honest n = #years):`);
  let pos = 0, neg = 0, perYear = [];
  for (const [y, ms] of byYear) {
    if (ms.length < MIN_MONTHS_YEAR) continue;
    const ybar = mean(ms.map((m) => m.v));
    const a = ms.map((m) => m.v - ybar), s = ms.map((m) => m.S);
    const r = pearson(s, a);
    if (r == null) continue;
    perYear.push([y, r]);
    if (r > 0) pos++; else if (r < 0) neg++;
  }
  perYear.sort((a, b) => a[0] - b[0]);
  console.log(`    ${perYear.map(([y, r]) => `${y}:${(r >= 0 ? '+' : '') + r.toFixed(2)}`).join('  ')}`);
  console.log(`    ${neg} of ${pos + neg} years show a NEGATIVE daylight-slope link with ${metric} (shortening days -> higher ${metric}); sign-test p=${(signTestP(neg, pos + neg) ?? NaN).toFixed(3)}`);
}
db.close();

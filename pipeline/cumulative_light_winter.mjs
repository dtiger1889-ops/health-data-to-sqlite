// Winter light and February symptoms: do darker winters (less total sunshine / solar
// radiation, from the ERA5 weather data) come before worse Februaries? Real radiation
// varies from year to year on the same date while the calendar doesn't, which is what
// lets this compare light against season.
// Predictor: radiation summed over a winter window ending Jan 31 (so it comes BEFORE the
// outcome). Outcome: that February's mean minus the same calendar year's mean.
// CAVEAT: one data point per winter, so with a handful of winters this is descriptive
// only -- the correlations are not evidence on their own. Anything else that differed
// between winters (life events) is not controlled; REL below lets you label each winter
// so you can see it next to the numbers.
// Reads health.db and raw/weather_local.json (written by weather_fetch.mjs); prints to stdout.
// Winters used: WINTER_YEARS in pipeline/config/settings.mjs, or (when that is null) every year
// with mood data and weather data back to the previous October.
// Usage: node cumulative_light_winter.mjs
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import { WINTER_YEARS } from './config/settings.mjs';
const here = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(join(here, 'health.db'));
const wx = JSON.parse(readFileSync(join(here, 'raw', 'weather_local.json'), 'utf8'));
const W = new Map(wx.map(r => [r.date, r]));
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const sd = a => { if (a.length < 2) return null; const m = mean(a); return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1)); };
function pearson(xs, ys) { const n = xs.length; if (n < 3) return null; const mx = mean(xs), my = mean(ys); let sxy = 0, sxx = 0, syy = 0; for (let i = 0; i < n; i++) { const dx = xs[i] - mx, dy = ys[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; } return (sxx && syy) ? sxy / Math.sqrt(sxx * syy) : null; }
function rank(a) { const idx = a.map((v, i) => [v, i]).sort((p, q) => p[0] - q[0]); const r = Array(a.length); for (let i = 0; i < idx.length;) { let j = i; while (j < idx.length && idx[j][0] === idx[i][0]) j++; const avg = (i + j - 1) / 2 + 1; for (let k = i; k < j; k++) r[idx[k][1]] = avg; i = j; } return r; }
const spearman = (xs, ys) => pearson(rank(xs), rank(ys));

// daily metric -> Map(date->val)
const md = m => new Map(db.prepare("SELECT date,value_num FROM fact_daily WHERE metric=? AND value_num IS NOT NULL").all(m).map(r => [r.date, r.value_num]));
const MOOD = md('daylio.mood_score'), DEP = md('emoods.depressed'), ANX = md('emoods.anxiety'), ELE = md('emoods.elevated'), SLP = md('canon.sleep_hours');

// Feb within-year anomaly for a metric in calendar year Y (Feb mean - year-Y mean)
function febAnom(map, Y) {
  const yr = [], feb = [];
  for (const [d, v] of map) { if (+d.slice(0, 4) !== Y) continue; yr.push(v); if (d.slice(5, 7) === '02') feb.push(v); }
  if (yr.length < 200 || feb.length < 15) return null;
  return mean(feb) - mean(yr);
}
// accumulate a weather field over [start,end] inclusive (ISO date strings)
function accum(field, start, end) {
  let s = 0, n = 0; for (const [d, r] of W) { if (d >= start && d <= end && r[field] != null) { s += r[field]; n++; } } return { sum: s, n };
}
// Optional per-winter labels (what was going on in your life that winter). Ships empty;
// form: { <year>: 'label', ... }. Unlabeled years print as '-'.
const REL = {};

const YEARS = WINTER_YEARS ?? [...new Set([...MOOD.keys()].map((d) => +d.slice(0, 4)))]
  .filter((Y) => W.has(`${Y - 1}-10-01`)).sort((a, b) => a - b);
if (YEARS.length < 2) {
  console.log('Fewer than 2 winters with both mood and weather data. Fetch more weather (weather_fetch.mjs) or set WINTER_YEARS in pipeline/config/settings.mjs.');
  process.exit(0);
}
// winter windows ending Jan 31 of year Y, so the predictor precedes the February outcome
const WINDOWS = [['ONDJ', y => [`${y-1}-10-01`, `${y}-01-31`]], ['NDJ', y => [`${y-1}-11-01`, `${y}-01-31`]], ['DJ', y => [`${y-1}-12-01`, `${y}-01-31`]]];

const rows = YEARS.map(Y => {
  const o = { Y, rel: REL[Y] ?? '-' };
  for (const [lbl, fn] of WINDOWS) { const [a, b] = fn(Y); const sw = accum('shortwave_mj', a, b); const sun = accum('sunshine_hours', a, b); o[lbl + '_sw'] = sw.sum; o[lbl + '_sun'] = sun.sum; o[lbl + '_n'] = sw.n; }
  o.mood = febAnom(MOOD, Y); o.dep = febAnom(DEP, Y); o.anx = febAnom(ANX, Y); o.ele = febAnom(ELE, Y); o.slp = febAnom(SLP, Y);
  return o;
});

console.log('Per-winter: accumulated ERA5 radiation (ONDJ shortwave MJ) + Feb within-year symptom anomalies\n');
console.log('year  ONDJ-MJ  deficit%  | Feb mood  dep   anx   energy  sleep(h) | life events');
const swAll = rows.map(r => r.ONDJ_sw), swMean = mean(swAll);
for (const r of rows) {
  const def = ((r.ONDJ_sw - swMean) / swMean * 100);
  const f = (v, d = 2) => v == null ? '  .  ' : ((v >= 0 ? '+' : '') + v.toFixed(d)).padStart(5);
  console.log(`${r.Y}  ${r.ONDJ_sw.toFixed(0).padStart(6)}  ${(def >= 0 ? '+' : '') + def.toFixed(0).padStart(3)}%   | ${f(r.mood)} ${f(r.dep)} ${f(r.anx)} ${f(r.ele)}  ${f(r.slp)}    | ${r.rel}`);
}
console.log(`  (ONDJ-MJ = total Oct-Jan shortwave radiation; deficit% vs the ${rows.length}-winter mean ${swMean.toFixed(0)} MJ. Lower MJ = darker winter.)`);

// correlations across winters; if light matters, a brighter winter (more MJ) goes with a better
// February: mood up, depression down, less oversleeping
console.log('\nCross-winter correlation (n=' + rows.length + '): accumulated radiation vs Feb symptom anomaly');
console.log('  predicted sign if LIGHT matters: mood +, depression -, anxiety -, energy +, sleep -(less hypersomnia)\n');
for (const [lbl] of WINDOWS) {
  const sw = rows.map(r => r[lbl + '_sw']);
  const line = ['mood', 'dep', 'anx', 'ele', 'slp'].map(k => {
    const pairs = rows.map((r, i) => [sw[i], r[k]]).filter(p => p[1] != null);
    if (pairs.length < 4) return `${k}: n/a`;
    const xs = pairs.map(p => p[0]), ys = pairs.map(p => p[1]);
    return `${k}: r=${(pearson(xs, ys) >= 0 ? '+' : '') + pearson(xs, ys).toFixed(2)} rho=${(spearman(xs, ys) >= 0 ? '+' : '') + spearman(xs, ys).toFixed(2)} (n=${pairs.length})`;
  });
  console.log(`  [${lbl}]  ${line.join('  ')}`);
}

// split: the darker half of winters vs the rest -> mean February anomalies
console.log('\nDark-half vs bright-half winters (median split on ONDJ radiation):');
const sorted = [...rows].sort((a, b) => a.ONDJ_sw - b.ONDJ_sw);
const half = Math.floor(sorted.length / 2);
const dark = sorted.slice(0, half), bright = sorted.slice(half);
for (const k of ['mood', 'dep', 'anx', 'ele', 'slp']) {
  const d = mean(dark.map(r => r[k]).filter(v => v != null)), b = mean(bright.map(r => r[k]).filter(v => v != null));
  console.log(`  ${k.padEnd(5)} dark-winters Feb ${(d >= 0 ? '+' : '') + d.toFixed(2)}  vs  bright-winters Feb ${(b >= 0 ? '+' : '') + b.toFixed(2)}   (dark-bright ${(d - b >= 0 ? '+' : '') + (d - b).toFixed(2)})`);
}
console.log(`\n  dark winters:   ${dark.map(r => r.Y + '(' + (r.rel ?? '-').split(' ')[0] + ')').join(', ')}`);
console.log(`  bright winters: ${bright.map(r => r.Y + '(' + (r.rel ?? '-').split(' ')[0] + ')').join(', ')}`);
db.close();

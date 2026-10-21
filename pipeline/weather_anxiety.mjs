// Does actual weather (sunshine, cloud, radiation) move anxiety, separately from the
// calendar? Astronomical daylight is the same every year on a given date, so it can't be
// told apart from the season itself (see photoperiod.mjs). Real sunshine varies from year
// to year on the same date, and that variation is what this script uses.
//
// Method: for each variable, remove the calendar-month average (season) and the year
// average (slow trends), leaving only "this month was sunnier / more anxious than usual
// for this month AND for this year". If leftover sunshine tracks leftover anxiety, real
// light is doing something beyond the calendar; if not, a seasonal pattern is more likely
// calendar-driven.
// Step count is also checked as a go-between (sunny days -> more walking -> better mood):
// the sunshine-anxiety correlation is recomputed with steps held constant.
//
// Reads health.db and raw/weather_local.json (written by weather_fetch.mjs); prints to stdout.
// Usage: node weather_anxiety.mjs
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';

const here = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(join(here, 'health.db'));
const wx = JSON.parse(readFileSync(join(here, 'raw', 'weather_local.json'), 'utf8'));
const W = new Map(wx.map((r) => [r.date, r]));
const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const series = (m) => new Map(db.prepare('SELECT date,value_num FROM fact_daily WHERE metric=? AND value_num IS NOT NULL').all(m).map((r) => [r.date, r.value_num]));
function pearson(xs, ys) {
  const n = xs.length; if (n < 3) return null;
  const mx = mean(xs), my = mean(ys); let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const dx = xs[i] - mx, dy = ys[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
  return (sxx && syy) ? sxy / Math.sqrt(sxx * syy) : null;
}
// residuals after removing month-of-year and year means, for an array of {mm,yy,v}
function residualize(items) {
  const gm = mean(items.map((i) => i.v));
  const rm = new Map(), cm = new Map(), rg = new Map(), cg = new Map();
  for (const i of items) { (rg.get(i.mm) || rg.set(i.mm, []).get(i.mm)).push(i.v); (cg.get(i.yy) || cg.set(i.yy, []).get(i.yy)).push(i.v); }
  for (const [k, a] of rg) rm.set(k, mean(a));
  for (const [k, a] of cg) cm.set(k, mean(a));
  return items.map((i) => i.v - rm.get(i.mm) - cm.get(i.yy) + gm);
}
const partial = (rxy, rxz, ryz) => (rxy - rxz * ryz) / Math.sqrt((1 - rxz * rxz) * (1 - ryz * ryz));

const anx = series('emoods.anxiety'), mood = series('daylio.mood_score'), steps = series('canon.steps');
const WX_VARS = [['sun_fraction', 'actual sun / available daylight'], ['sunshine_hours', 'actual sunshine hrs'], ['shortwave_mj', 'solar radiation MJ'], ['cloud_pct', 'cloud cover %'], ['temp_c', 'mean temp C'], ['precip_mm', 'precipitation mm']];

// ---- 0. does autumn get less real sun than spring at the same daylight length? ----
console.log('WEATHER OVERLAY (ERA5, local coords)\n');
console.log('### Calendar-month light profile (does autumn get less REAL sun than spring at equal daylight?)');
console.log('  mo  daylightH  sunshineH  sun_frac  cloud%  shortwaveMJ  tempC');
for (let mo = 1; mo <= 12; mo++) {
  const g = wx.filter((r) => +r.date.slice(5, 7) === mo);
  const f = (k) => mean(g.map((r) => r[k]));
  console.log(`  ${String(mo).padStart(2)}    ${f('daylight_hours').toFixed(2)}      ${f('sunshine_hours').toFixed(2)}      ${f('sun_fraction').toFixed(2)}    ${f('cloud_pct').toFixed(0).padStart(3)}     ${f('shortwave_mj').toFixed(1).padStart(4)}      ${f('temp_c').toFixed(1)}`);
}
const moAvg = (mo, k) => mean(wx.filter((r) => +r.date.slice(5, 7) === mo).map((r) => r[k]));
console.log(`  spring(MAM) sun_frac=${mean([3, 4, 5].map((m) => moAvg(m, 'sun_fraction'))).toFixed(2)}  vs  autumn(SON) sun_frac=${mean([9, 10, 11].map((m) => moAvg(m, 'sun_fraction'))).toFixed(2)}  (if autumn is lower, clouds could explain why autumn and spring differ at the same day length)`);
console.log(`  spring shortwaveMJ=${mean([3, 4, 5].map((m) => moAvg(m, 'shortwave_mj'))).toFixed(1)}  vs  autumn shortwaveMJ=${mean([9, 10, 11].map((m) => moAvg(m, 'shortwave_mj'))).toFixed(1)}`);

// ---- 1. residual weather vs residual anxiety, daily and monthly ----
function leverTest(target, label) {
  console.log(`\n### Weather test: residual ${label} vs residual weather  (two-way FE: calendar-month + year removed)`);
  console.log('  weather var            daily-r (n)        monthly-r (n cells)');
  for (const [k, desc] of WX_VARS) {
    // build joined daily sample
    const items = [];
    for (const [d, tv] of target) { const w = W.get(d); if (!w || w[k] == null) continue; items.push({ d, mm: +d.slice(5, 7), yy: +d.slice(0, 4), tv, wv: w[k] }); }
    if (items.length < 10) { console.log(`  ${k.padEnd(20)} insufficient`); continue; }
    const tr = residualize(items.map((i) => ({ mm: i.mm, yy: i.yy, v: i.tv })));
    const wr = residualize(items.map((i) => ({ mm: i.mm, yy: i.yy, v: i.wv })));
    const rd = pearson(wr, tr);
    // monthly panel
    const cells = new Map();
    for (const i of items) { const key = `${i.yy}-${i.mm}`; (cells.get(key) || cells.set(key, { mm: i.mm, yy: i.yy, t: [], w: [] }).get(key)).t.push(i.tv), cells.get(key).w.push(i.wv); }
    const cellArr = [...cells.values()].filter((c) => c.t.length >= 5);
    const ct = residualize(cellArr.map((c) => ({ mm: c.mm, yy: c.yy, v: mean(c.t) })));
    const cw = residualize(cellArr.map((c) => ({ mm: c.mm, yy: c.yy, v: mean(c.w) })));
    const rm = pearson(cw, ct);
    console.log(`  ${k.padEnd(20)} ${(rd >= 0 ? '+' : '') + rd.toFixed(3)} (${String(items.length).padStart(4)})        ${rm == null ? '  n/a' : (rm >= 0 ? '+' : '') + rm.toFixed(3)} (${cellArr.length})   ${desc}`);
  }
}
leverTest(anx, 'anxiety');
leverTest(mood, 'mood');

// ---- 2. is sun -> anxiety just sun -> steps -> mood? hold residual steps constant ----
console.log('\n### Is it just activity? sun_fraction vs anxiety, controlling for steps (two-way FE residuals, common-support days)');
{
  const items = [];
  for (const [d, a] of anx) { const w = W.get(d), s = steps.get(d); if (!w || w.sun_fraction == null || s == null) continue; items.push({ mm: +d.slice(5, 7), yy: +d.slice(0, 4), a, sun: w.sun_fraction, st: s }); }
  if (items.length >= 10) {
    const ra = residualize(items.map((i) => ({ mm: i.mm, yy: i.yy, v: i.a })));
    const rs = residualize(items.map((i) => ({ mm: i.mm, yy: i.yy, v: i.sun })));
    const rt = residualize(items.map((i) => ({ mm: i.mm, yy: i.yy, v: i.st })));
    const r_as = pearson(rs, ra), r_at = pearson(rt, ra), r_st = pearson(rs, rt);
    console.log(`  n=${items.length} days (anxiety+sun+steps all present)`);
    console.log(`  sun<->anxiety raw r = ${r_as.toFixed(3)};  sun<->steps r = ${r_st.toFixed(3)};  steps<->anxiety r = ${r_at.toFixed(3)}`);
    console.log(`  sun<->anxiety PARTIAL (steps held) = ${partial(r_as, r_st, r_at).toFixed(3)}  (if close to raw -> NOT activity-mediated)`);
  } else console.log('  insufficient common-support days');
}
db.close();

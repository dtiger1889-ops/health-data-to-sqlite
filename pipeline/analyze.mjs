// Exploratory cross-source summary over fact_daily: activity tags vs mood, sleep vs next-day
// mood, day-of-week, year-over-year, GI symptom days vs mood. Prints tables; correlation only,
// not causation. Run: node analyze.mjs
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const db = new DatabaseSync(join(dirname(fileURLToPath(import.meta.url)), 'health.db'));
const rows = db.prepare('SELECT date,metric,value_num,value_text FROM fact_daily WHERE value_num IS NOT NULL').all();
const M = new Map(), TXT = new Map();
for (const r of rows) {
  if (!M.has(r.metric)) M.set(r.metric, new Map());
  M.get(r.metric).set(r.date, r.value_num);
  if (r.value_text && !TXT.has(r.metric)) TXT.set(r.metric, r.value_text);
}
const di = (d) => Math.round(new Date(d + 'T00:00:00Z').getTime() / 86400000);
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const sd = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))); };
const f = (x, p = 2) => (x == null ? ' n/a' : (x >= 0 ? '+' : '') + x.toFixed(p));
const mood = M.get('daylio.mood_score');
const allMood = [...mood.values()];
const baseMood = mean(allMood);
console.log(`Daylio mood_score: mean ${baseMood.toFixed(3)} (1-5, higher=better), sd ${sd(allMood).toFixed(2)}, n=${mood.size} days\n`);

// ===== A. Activity tags -> mood (same-day & next-day) =====
const moodDates = [...mood.keys()];
const tagRes = [];
for (const tm of [...M.keys()].filter((m) => m.startsWith('daylio.tag.'))) {
  const present = M.get(tm); const presIdx = new Set([...present.keys()].map(di));
  const pres = [], abs = [];
  for (const d of moodDates) (present.has(d) ? pres : abs).push(mood.get(d));
  if (pres.length < 30) continue;
  const next = [];
  for (const d of moodDates) if (presIdx.has(di(d) - 1)) next.push(mood.get(d));
  tagRes.push({ tag: TXT.get(tm) || tm.slice(11), n: pres.length, same: mean(pres) - mean(abs), next: next.length >= 30 ? mean(next) - baseMood : null });
}
tagRes.sort((a, b) => b.same - a.same);
console.log('=== A. Daylio activity tags vs SAME-DAY mood (delta vs days without tag) ===');
console.log('  top mood-BOOSTERS:        delta   n     next-day');
for (const t of tagRes.slice(0, 10)) console.log(`  ${t.tag.padEnd(24)} ${f(t.same)}  ${String(t.n).padStart(4)}   ${f(t.next)}`);
console.log('  top mood-DRAGGERS:');
for (const t of tagRes.slice(-10).reverse()) console.log(`  ${t.tag.padEnd(24)} ${f(t.same)}  ${String(t.n).padStart(4)}   ${f(t.next)}`);

// ===== B. Sleep -> next-day mood & elevated mood (eMoods "elevated" scale) =====
console.log('\n=== B. Short vs long sleep -> NEXT-DAY mood & elevated ===');
const elev = M.get('emoods.elevated');
const g = (x, p = 3) => (x == null ? 'n/a' : x.toFixed(p));
function nextDayStats(predMap, cond, targetMap) {
  const idx = new Set([...predMap.keys()].filter((d) => cond(predMap.get(d))).map(di));
  const vals = [];
  for (const d of targetMap.keys()) if (idx.has(di(d) - 1)) vals.push(targetMap.get(d));
  return vals.length ? { m: mean(vals), n: vals.length } : { m: null, n: 0 };
}
// sleep sources: Sleep as Android hours, Fitbit minutes->hours
const sleepSources = [['SaA hours', M.get('saa.sleep_hours'), (v) => v],
  ['Fitbit hours', M.get('fitbit.sleep_asleep_min'), (v) => v / 60]];
console.log(`  baseline: mood ${baseMood.toFixed(3)}, elevated ${mean([...elev.values()]).toFixed(3)}`);
for (const [label, raw, conv] of sleepSources) {
  if (!raw) continue;
  const s = new Map([...raw].map(([d, v]) => [d, conv(v)]));
  const sm = nextDayStats(s, (v) => v < 6, mood), lm = nextDayStats(s, (v) => v >= 7, mood);
  const se = nextDayStats(s, (v) => v < 6, elev), le = nextDayStats(s, (v) => v >= 7, elev);
  console.log(`  [${label}] after SHORT(<6h): mood ${g(sm.m)} (n=${sm.n}), elevated ${g(se.m)} (n=${se.n})`);
  console.log(`  [${label}] after LONG(>=7h): mood ${g(lm.m)} (n=${lm.n}), elevated ${g(le.m)} (n=${le.n})`);
}

// ===== C. Day-of-week effects =====
console.log('\n=== C. Day-of-week means ===');
const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function byDow(map) { const b = Array.from({ length: 7 }, () => []); for (const [d, v] of map) b[new Date(d + 'T00:00:00Z').getUTCDay()].push(v); return b.map((a) => a.length ? mean(a) : null); }
for (const [label, m] of [['mood', mood], ['anxiety', M.get('emoods.anxiety')], ['pooplog.count', M.get('pooplog.count')], ['steps', M.get('fitbit.steps')]]) {
  if (!m) continue;
  console.log(`  ${label.padEnd(14)} ` + byDow(m).map((v, i) => `${dow[i]} ${v == null ? '-' : v.toFixed(label === 'steps' ? 0 : 2)}`).join('  '));
}

// ===== D. Year-over-year =====
console.log('\n=== D. Year-over-year means ===');
function byYear(map) { const y = new Map(); for (const [d, v] of map) { const yr = d.slice(0, 4); if (!y.has(yr)) y.set(yr, []); y.get(yr).push(v); } return y; }
const years = [...new Set(rows.map((r) => r.date.slice(0, 4)))].sort();
const ym = ['daylio.mood_score', 'emoods.depressed', 'emoods.anxiety', 'emoods.sleep_hours', 'fitbit.resting_hr', 'pooplog.count'].map((k) => [k, M.get(k) ? byYear(M.get(k)) : null]);
process.stdout.write('  year   ' + ym.map(([k]) => k.replace(/.*\./, '').padStart(9)).join('') + '\n');
for (const yr of years) {
  let line = `  ${yr}  `;
  for (const [, ymap] of ym) { const a = ymap?.get(yr); line += (a ? mean(a).toFixed(a[0] > 50 ? 0 : 2) : '-').padStart(9); }
  console.log(line);
}

// ===== E. GI symptom days vs mood (gut-brain) =====
console.log('\n=== E. GI symptom days vs mood (same-day / next-day delta vs baseline) ===');
for (const gi of ['pooplog.blood_any', 'pooplog.pain_any', 'pooplog.urgent_any']) {
  const m = M.get(gi); if (!m) continue;
  const flagDates = [...m.keys()].filter((d) => m.get(d) === 1);
  const same = flagDates.map((d) => mood.get(d)).filter((v) => v != null);
  const fidx = new Set(flagDates.map(di));
  const next = [...mood.keys()].filter((d) => fidx.has(di(d) - 1)).map((d) => mood.get(d));
  console.log(`  ${gi.replace('pooplog.', '').padEnd(12)} days=${String(flagDates.length).padStart(4)}  same-day mood ${f(same.length ? mean(same) - baseMood : null)} (n=${same.length})  next-day ${f(next.length ? mean(next) - baseMood : null)} (n=${next.length})`);
}
db.close();

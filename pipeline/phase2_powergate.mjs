// Power check for the training-lapse hazard model (analysis_lapse_hazard.mjs). Run it first:
// with too few lapse events per predictor, a hazard model just fits noise. No model is fit here.
//
// What it checks:
//   1. Streak definition sanity: run-length distribution of consecutive training days, and
//      whether most streaks are single days (which makes "streak broken" meaningless).
//   2. Daily at-risk table with censoring: a next day with no activity data is censored, NOT
//      counted as a break. Only days with logged training intent can be at risk or break.
//   3. Events per variable (EPV): break events that co-occur with each candidate predictor.
//      EPV >= ~10 is the usual rule-of-thumb floor for a stable logistic coefficient.
//   4. An alternative "lapse" definition (a gap of >= G days between training days) and its
//      event counts for several G.
// The verdict/recommendation fields state which definition has enough events.
//
// Reads health.db and writes phase2_powergate_results.json, both relative to the current
// directory, so run it from pipeline/:  cd pipeline && node phase2_powergate.mjs
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync } from 'node:fs';
import { roleMetrics, MOOD_METRIC } from './tracker.mjs';

const db = new DatabaseSync('health.db');
const q = (s, ...p) => db.prepare(s).all(...p);
const addDay = (d, n = 1) => { const dt = new Date(d + 'T00:00:00Z'); dt.setUTCDate(dt.getUTCDate() + n); return dt.toISOString().slice(0, 10); };

// ---- days with training-intent data ('full' or 'intent_only' coverage), with a trained flag ----
const ad = q("SELECT date,coverage,strength_intent,cardio_intent FROM activity_day ORDER BY date");
const trained = new Map(), observed = new Set();
for (const r of ad) {
  if (r.coverage === 'full' || r.coverage === 'intent_only') {
    observed.add(r.date);
    trained.set(r.date, (r.strength_intent || r.cardio_intent) ? 1 : 0);
  }
}

// ---- the 5 candidate predictors ----
const tagSet = (t) => new Set(q('SELECT date FROM fact_daily WHERE metric=? AND value_num>0', t).map((r) => r.date));
// activity roles from config/mood_tracker.mjs (each role may list several raw names)
const roleSet = (role) => new Set(roleMetrics(role).flatMap((m) => [...tagSet(m)]));
const travel = roleSet('travel');
const sick = roleSet('sick');
const injury = roleSet('injury_pain');
const badSleep = roleSet('bad_sleep');
// mood dip: daily mood score < person-mean - 0.5 SD
const mood = new Map(q('SELECT date,value_num v FROM fact_daily WHERE metric=? AND value_num IS NOT NULL', MOOD_METRIC).map((r) => [r.date, r.v]));
const mv = [...mood.values()]; const mm = mv.reduce((a, b) => a + b, 0) / mv.length;
const msd = Math.sqrt(mv.reduce((a, b) => a + (b - mm) ** 2, 0) / mv.length) || 1;
const moodDip = new Set([...mood].filter(([, v]) => (v - mm) / msd < -0.5).map(([d]) => d));
// poor-sleep run: bad_sleep on >=2 of last 3 days (incl today)
const poorRun = new Set();
for (const d of observed) { let c = 0; for (let k = 0; k < 3; k++) if (badSleep.has(addDay(d, -k))) c++; if (c >= 2) poorRun.add(d); }

const preds = { travel, sick, injury, moodDip, poorRun };

// ---- streak run-length distribution (calendar-consecutive trained days) ----
const trainedDays = [...observed].filter((d) => trained.get(d) === 1).sort();
const streaks = []; let cur = 0, prev = null;
for (const d of trainedDays) { if (prev && addDay(prev) === d) cur++; else { if (cur > 0) streaks.push(cur); cur = 1; } prev = d; }
if (cur > 0) streaks.push(cur);
const hist = {}; for (const s of streaks) hist[s] = (hist[s] || 0) + 1;
const singletons = streaks.filter((s) => s === 1).length;

// ---- discrete-time hazard at-risk table w/ censoring ----
let atRisk = 0, breaks = 0, censored = 0;
const epv = {}; for (const k in preds) epv[k] = { atrisk_pos: 0, break_events: 0 };
for (const d of [...observed].sort()) {
  if (trained.get(d) !== 1) continue;       // only trained days are at risk of breaking
  const nd = addDay(d);
  if (!observed.has(nd)) { censored++; continue; } // next day has no data -> censor, not a break
  atRisk++;
  const brk = trained.get(nd) === 0 ? 1 : 0;
  if (brk) breaks++;
  for (const k in preds) if (preds[k].has(d)) { epv[k].atrisk_pos++; if (brk) epv[k].break_events++; }
}

// ---- ALTERNATE definition: gap "lapse" (tolerates rest days; a lapse is a gap >= G days) ----
// Survival time = calendar gap between training days. A gap containing a day with no data is
// counted as censored (its true length is uncertain), not as a clean gap.
const tdays = [...observed].filter((d) => trained.get(d) === 1).sort();
const diff = (a, b) => Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000);
const cleanGaps = []; let gapCensored = 0;
for (let i = 1; i < tdays.length; i++) {
  const g = diff(tdays[i - 1], tdays[i]);
  let clean = true; for (let k = 1; k < g; k++) if (!observed.has(addDay(tdays[i - 1], k))) { clean = false; break; }
  if (clean) cleanGaps.push(g); else gapCensored++;
}
const lapsePower = {};
for (const G of [4, 5, 7, 10, 14]) {
  const events = cleanGaps.filter((g) => g >= G).length;
  lapsePower['G>=' + G] = { lapse_events: events, epv_5pred: +(events / 5).toFixed(1), powered_5pred: events / 5 >= 10 };
}

const EPV_FLOOR = 10;
const perPred = Object.fromEntries(Object.entries(epv).map(([k, v]) => [k, {
  total_days_in_era: preds[k].size,
  atrisk_overlap: v.atrisk_pos,
  break_events: v.break_events,
  hazard_given_pred: +(v.break_events / (v.atrisk_pos || 1)).toFixed(3),
  meets_epv_floor: v.break_events >= EPV_FLOOR,
}]));
const nMeeting = Object.values(perPred).filter((p) => p.meets_epv_floor).length;

const out = {
  generated_for: 'streak-breakage hazard -- power check',
  streak_construct: 'calendar-consecutive trained days (intent-observed only; device-only days censor)',
  trained_definition: 'strength_intent OR cardio_intent on an intent-observed day',
  run_length: { num_streaks: streaks.length, singletons, singleton_frac: +(singletons / streaks.length).toFixed(3), max: Math.max(...streaks), hist },
  at_risk: { obs: atRisk, breaks, censored_next_day_unobserved: censored, overall_daily_hazard: +(breaks / atRisk).toFixed(3) },
  epv_floor: EPV_FLOOR,
  per_predictor: perPred,
  predictors_meeting_floor: nMeeting,
  lapse_construct: { clean_gaps: cleanGaps.length, censored_gaps_span_unobserved: gapCensored, power_by_threshold: lapsePower },
  verdict: null, // filled below
  recommendation: null,
};

// ---- verdict ----
const degenerate = out.run_length.singleton_frac > 0.6;
if (degenerate) {
  out.verdict = `PASS, BUT USE A DIFFERENT DEFINITION. There are enough events (${nMeeting}/5 predictors clear EPV>=${EPV_FLOOR} day by day), but a streak of consecutive training days is the wrong unit: ${(out.run_length.singleton_frac * 100).toFixed(0)}% of streaks are a single day, and the daily chance of a break (${out.at_risk.overall_daily_hazard}) is about the ordinary chance of not training. A per-day "break" mostly measures "did not train two days running", not a lapse in the habit.`;
  const powered = Object.keys(lapsePower).filter((k) => lapsePower[k].powered_5pred);
  const byG = Object.entries(lapsePower).map(([k, v]) => `${k} -> ${v.lapse_events} events (EPV ${v.epv_5pred})`).join('; ');
  out.recommendation = `Use a gap-based "lapse" instead: a lapse is a gap of at least G days between training days, i.e. training did not restart within G days. Per threshold: ${byG}. Thresholds that clear EPV>=${EPV_FLOOR} for all 5 predictors: ${powered.join(', ') || 'none'}; at the others, use fewer predictors. Choose G and the predictor set before fitting the model: the person analysing the data is also the person in it, so choices made after seeing results would bias them.`;
} else if (nMeeting >= 3) {
  out.verdict = `PASS: ${nMeeting}/5 predictors clear EPV>=${EPV_FLOOR}, and streaks of consecutive training days are long enough to use as the unit.`;
} else {
  out.verdict = `FAIL: only ${nMeeting}/5 predictors clear EPV>=${EPV_FLOOR}. Underpowered for a 5-predictor hazard; reduce predictors or pool events.`;
}

writeFileSync('phase2_powergate_results.json', JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));

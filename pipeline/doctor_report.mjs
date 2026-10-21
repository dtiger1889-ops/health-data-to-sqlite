// doctor_report.mjs -- printable health report for a clinician, covering only dates from ERA on
// (the first night of the current watch's sleep/oxygen data: WATCH_START in
// pipeline/config/settings.mjs, or found from the data when that is null).
// Sections: sleep with the overnight-oxygen screen first, mood/anxiety, activity categories, labs,
// and an optional "Patterns in the data" section listing the findings you put in REPORT_PATTERNS
// (left out when that list is empty). The device name comes from DEVICE_NAME in the same file.
// Mood-tracker activities are rolled into neutral categories (see TAG_CATEGORY) so no raw
// activity name reaches the page. Single self-contained HTML; needs vendor/chart.umd.min.js.
// Run: node doctor_report.mjs   -> exports/health_report_for_doctor.html
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { DOCTOR_CATEGORIES, roleNames, MOOD_METRIC } from './tracker.mjs';
import { WATCH_START, DEVICE_NAME, REPORT_PATTERNS, REPORT_LABS } from './config/settings.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(join(root, 'health.db'));
const chartJs = readFileSync(join(root, 'vendor', 'chart.umd.min.js'), 'utf8');
// first night of watch sleep/oxygen data, unless WATCH_START overrides it
const ERA = WATCH_START ?? db.prepare(
  "SELECT MIN(date) d FROM fact_daily WHERE metric IN ('hc.tst_min','hc.spo2_odi','hc.deep_frac_native') AND value_num IS NOT NULL"
).get().d;
if (!ERA) {
  console.log('No watch sleep/oxygen data found in health.db. Build the database first, or set WATCH_START in pipeline/config/settings.mjs.');
  process.exit(1);
}
const escT = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const DEV = escT(DEVICE_NAME);
const devParen = DEVICE_NAME === 'the watch' ? '' : ` (${DEV})`; // name the device only when one is set

// ---------- pull nightly series (dates >= ERA) ----------
const pull = (metric) => {
  const rows = db.prepare(
    `SELECT date, value_num v FROM fact_daily WHERE metric=? AND value_num IS NOT NULL AND date>=? ORDER BY date`
  ).all(metric, ERA);
  const m = new Map();
  for (const r of rows) m.set(r.date, r.v);
  return m;
};
const M = {
  odi: pull('hc.spo2_odi'), t90: pull('hc.spo2_t90'),
  spo2min: pull('hc.sleep_spo2_min'), spo2avg: pull('hc.sleep_spo2_avg'),
  tst: pull('hc.tst_min'), tib: pull('hc.sleep_hours'), deep: pull('hc.deep_min'), rem: pull('hc.rem_min'), light: pull('hc.light_min'),
  eff: pull('hc.sleep_efficiency'), deepfrac: pull('hc.deep_frac_native'), remfrac: pull('hc.rem_frac_native'),
  shrMin: pull('hc.sleep_hr_min'), shrAvg: pull('hc.sleep_hr_avg'), rhr: pull('canon.resting_hr'),
};

// ---------- stats helpers ----------
const vals = (map) => [...map.values()].filter((x) => x != null && Number.isFinite(x));
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const i = Math.floor(s.length / 2); return s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2; };
const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))]; };
const mean = (a) => a.length ? a.reduce((s, x) => s + x, 0) / a.length : null;
const r1 = (x) => x == null ? null : Math.round(x * 10) / 10;
const r0 = (x) => x == null ? null : Math.round(x);

const odiA = vals(M.odi), t90A = vals(M.t90), spo2minA = vals(M.spo2min), spo2avgA = vals(M.spo2avg);
const nSpo2 = odiA.length;
const odiGt5 = odiA.filter((x) => x > 5).length, odiGt15 = odiA.filter((x) => x > 15).length;
const t90Gt2 = t90A.filter((x) => x > 2).length, t90Gt5 = t90A.filter((x) => x > 5).length;

const tstH = vals(M.tst).map((x) => x / 60);
const tibH = vals(M.tib);
const effA = vals(M.eff), deepFA = vals(M.deepfrac), remFA = vals(M.remfrac);
const rhrA = vals(M.rhr), shrMinA = vals(M.shrMin);

// date range actually covered
const allDates = [...new Set([...M.tst.keys(), ...M.odi.keys()])].sort();
const dFrom = allDates[0], dTo = allDates[allDates.length - 1];
const nNights = M.tst.size;

// ---------- monthly aggregation ----------
const months = [...new Set(allDates.map((d) => d.slice(0, 7)))].sort();
const monthlyMean = (map) => months.map((mo) => {
  const v = allDates.filter((d) => d.startsWith(mo)).map((d) => map.get(d)).filter((x) => x != null && Number.isFinite(x));
  return v.length ? mean(v) : null;
});
const monthlyMedian = (map) => months.map((mo) => {
  const v = allDates.filter((d) => d.startsWith(mo)).map((d) => map.get(d)).filter((x) => x != null && Number.isFinite(x));
  return v.length ? median(v) : null;
});
const moLabels = months.map((mo) => { const [y, m] = mo.split('-'); return ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][+m - 1] + " '" + y.slice(2); });

const CHARTS = {
  odiMonthly: monthlyMedian(M.odi),
  tibMonthly: monthlyMean(M.tib),
  tstMonthly: monthlyMean(M.tst).map((x) => x == null ? null : x / 60),
  deepMonthly: monthlyMean(M.deep),
  remMonthly: monthlyMean(M.rem),
  lightMonthly: monthlyMean(M.light),
  rhrMonthly: monthlyMean(M.rhr),
  shrMinMonthly: monthlyMean(M.shrMin),
};

// ODI histogram bins
const bins = [[0,2],[2,4],[4,6],[6,8],[8,10],[10,15],[15,100]];
const binLabels = ['0-2','2-4','4-6','6-8','8-10','10-15','15+'];
const binCounts = bins.map(([lo, hi]) => odiA.filter((x) => x >= lo && x < hi).length);

// ---------- summary payload ----------
const S = {
  dFrom, dTo, nNights, nSpo2,
  odiMed: r1(median(odiA)), odiP90: r1(pct(odiA, 90)), odiMax: r1(Math.max(...odiA)),
  odiGt5, odiGt5Pct: r0(odiGt5 / nSpo2 * 100), odiGt15,
  t90Med: r1(median(t90A)), t90Gt2, t90Gt2Pct: r0(t90Gt2 / nSpo2 * 100), t90Gt5,
  spo2minMed: r0(median(spo2minA)), spo2minP10: r0(pct(spo2minA, 10)), spo2avgMed: r1(median(spo2avgA)),
  tstMed: r1(median(tstH)),
  tibMed: r1(median(tibH)), tibP10: r1(pct(tibH, 10)), tibP90: r1(pct(tibH, 90)),
  tibUnder7: tibH.filter((x) => x < 7).length, tibUnder6: tibH.filter((x) => x < 6).length,
  tibUnder7Pct: r0(tibH.filter((x) => x < 7).length / tibH.length * 100),
  effMed: r0(median(effA) * 100),
  deepMed: r0(median(deepFA) * 100), remMed: r0(median(remFA) * 100),
  rhrMed: r0(median(rhrA)), shrMinMed: r0(median(shrMinA)),
};

const dateFmt = (d) => { const [y, m, day] = d.split('-'); return ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][+m - 1] + ' ' + (+day) + ', ' + y; };

// overlap of the two independent sensor outputs (staging vs oximetry) for the footnote
const _odiKeys = new Set([...M.odi.keys()]);
const bothN = [...M.tst.keys()].filter((d) => _odiKeys.has(d)).length;

// ============================================================================
// PRIVACY -- mood-tracker activities rolled into neutral clinical categories.
// The doctor sees ONLY the category name; individual activity names never render.
// The buckets live in config/mood_tracker.mjs DOCTOR_CATEGORIES (category -> activity roles);
// each role's raw names come from ACTIVITIES there. Edit that file, not this one.
// (raw names are matched case-insensitively to what is stored in daylio_tag)
// ============================================================================
const TAG_CATEGORY = Object.fromEntries(Object.entries(DOCTOR_CATEGORIES).map(([cat, roles]) => [cat, roles.flatMap(roleNames)]));
// which categories to plot (order = legend order); activities not in any category
// (work, leisure, chores, people's names, ...) are intentionally not charted.
const CAT_ORDER = Object.keys(DOCTOR_CATEGORIES);
const tag2cat = new Map();
for (const [cat, tags] of Object.entries(TAG_CATEGORY)) for (const t of tags) tag2cat.set(t.toLowerCase(), cat);

// pull mood-tracker tag-days since ERA, bucket to category-days per month (distinct days per category per month)
const tagRows = db.prepare(
  `SELECT DISTINCT et.date d, lower(dt.name) tag FROM daylio_entry_tag et JOIN daylio_tag dt ON et.tag_id=dt.id WHERE et.date>=?`
).all(ERA);
const catDaysByMonth = {}; // cat -> {month -> Set(dates)}
for (const cat of CAT_ORDER) catDaysByMonth[cat] = {};
for (const r of tagRows) {
  const cat = tag2cat.get(r.tag); if (!cat) continue;
  const mo = r.d.slice(0, 7);
  (catDaysByMonth[cat][mo] = catDaysByMonth[cat][mo] || new Set()).add(r.d);
}
const catMonthly = CAT_ORDER.map((cat) => months.map((mo) => (catDaysByMonth[cat][mo] ? catDaysByMonth[cat][mo].size : 0)));
const catTotals = CAT_ORDER.map((cat) => Object.values(catDaysByMonth[cat]).reduce((s, set) => s + set.size, 0));

// ---------- mood / anxiety / depression (numeric self-report, era) ----------
const mood = pull(MOOD_METRIC);   // 1..5, higher = better
const anx = pull('emoods.anxiety');        // 0..4 (eMoods: 0 = none, 4 = severe)
const dep = pull('emoods.depressed');      // 0..4
const moodMonthly = monthlyMean(mood);
const anxMonthly = monthlyMean(anx);
const depMonthly = monthlyMean(dep);
const moodMed = r1(median(vals(mood)));
const anxMed = r1(median(vals(anx)));

// device steps monthly (activity load context)
const stepsMonthly = monthlyMean(pull('canon.steps'));

// ---------- curated labs (most recent value each; sleep/mood/general relevance only) ----------
// Which labs to show: REPORT_LABS in config/settings.mjs (analyte names must match your raw/labs*.json).
const labs = REPORT_LABS.map(({ analyte: a, label, why }) => {
  const r = db.prepare(
    `SELECT value_num, value_text, unit, ref_low, ref_high, flag, date FROM lab_result WHERE analyte=? ORDER BY date DESC LIMIT 1`
  ).get(a);
  if (!r) return null;
  return { label, why, val: r.value_num ?? r.value_text, unit: r.unit || '', ref: (r.ref_low != null || r.ref_high != null) ? `${r.ref_low ?? ''}–${r.ref_high ?? ''}` : '', flag: r.flag || '', date: r.date };
}).filter(Boolean);
const labDate = labs.length ? labs[0].date : null;

CHARTS.moodMonthly = moodMonthly.map(r1);
CHARTS.anxMonthly = anxMonthly.map(r1);
CHARTS.depMonthly = depMonthly.map(r1);
CHARTS.stepsMonthly = stepsMonthly.map(r0);
CHARTS.catMonthly = catMonthly;

// ---------- HTML ----------
const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Health Summary for Clinician Review</title>
<script>${chartJs}</script>
<style>
  :root{--ink:#1a2230;--mut:#5b6572;--line:#dce1e8;--card:#f6f8fb;--accent:#2b6cb0;--warn:#b7791f;--flag:#c0392b;--ok:#2f855a;}
  *{box-sizing:border-box}
  body{font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:var(--ink);margin:0;background:#fff;line-height:1.5;font-size:15px}
  .wrap{max-width:860px;margin:0 auto;padding:32px 28px 60px}
  h1{font-size:24px;margin:0 0 4px}
  h2{font-size:18px;margin:34px 0 4px;padding-bottom:6px;border-bottom:2px solid var(--ink)}
  h3{font-size:15px;margin:18px 0 6px;color:var(--accent)}
  .sub{color:var(--mut);font-size:13.5px;margin:0}
  .meta{color:var(--mut);font-size:13px;margin:6px 0 0}
  p{margin:8px 0}
  .lead{background:var(--card);border:1px solid var(--line);border-left:4px solid var(--accent);border-radius:6px;padding:14px 18px;margin:18px 0}
  .lead ul{margin:8px 0 0;padding-left:20px}
  .lead li{margin:4px 0}
  .cards{display:flex;flex-wrap:wrap;gap:10px;margin:14px 0}
  .card{flex:1 1 150px;background:var(--card);border:1px solid var(--line);border-radius:6px;padding:12px 14px;min-width:140px}
  .card .big{font-size:26px;font-weight:700;line-height:1.1}
  .card .lbl{font-size:12px;color:var(--mut);margin-top:3px}
  .card.flag{border-left:4px solid var(--flag)} .card.warn{border-left:4px solid var(--warn)} .card.ok{border-left:4px solid var(--ok)}
  .chartbox{margin:16px 0;padding:12px 6px;border:1px solid var(--line);border-radius:6px}
  .chartbox .cap{font-size:12.5px;color:var(--mut);margin:2px 8px 10px}
  .note{background:#fffaf0;border:1px solid #f0e0c0;border-radius:6px;padding:12px 16px;margin:14px 0;font-size:13.5px}
  .note b{color:var(--warn)}
  table{border-collapse:collapse;width:100%;font-size:13.5px;margin:10px 0}
  th,td{text-align:left;padding:6px 10px;border-bottom:1px solid var(--line)}
  th{color:var(--mut);font-weight:600}
  .foot{color:var(--mut);font-size:12px;margin-top:34px;border-top:1px solid var(--line);padding-top:14px}
  canvas{max-height:260px}
  @media print{.wrap{max-width:100%;padding:0 6px}h2{page-break-after:avoid}.chartbox,.cards,.lead,.note{page-break-inside:avoid}}
</style></head><body><div class="wrap">

<h1>Health Summary for Clinician Review</h1>
<p class="sub">Sleep, mood, and lifestyle self-tracking prepared for discussion with a clinician. Sleep from a wrist wearable${devParen}; mood/lifestyle from a daily self-log.</p>
<p class="meta"><b>Window:</b> ${dateFmt(dFrom)} &ndash; ${dateFmt(dTo)} &nbsp;&middot;&nbsp; <b>Nights with sleep-stage data:</b> ${nNights} &nbsp;&middot;&nbsp; <b>Nights with overnight oxygen data:</b> ${nSpo2} <span style="cursor:help">&dagger;</span></p>
<p class="meta" style="font-size:12px">&dagger; These two counts differ because sleep-staging and blood-oxygen are <b>separate sensors</b> that can each succeed or fail independently on a given night. ${bothN} nights have both; ${nNights - bothN} have sleep stages but no usable oxygen trace; ${nSpo2 - bothN} have an oxygen trace but no sleep-stage breakdown. Neither is a subset of the other.</p>

<div class="lead">
<b>At a glance</b>
<ul>
<li><b>Overnight oxygen:</b> the <b>oxygen-desaturation index (ODI)</b> &mdash; the average number of times per hour that blood-oxygen dropped meaningfully during sleep, the pattern a sleep-apnea screen looks for &mdash; was above 5 per hour on <b>${S.odiGt5} of ${nSpo2} nights (${S.odiGt5Pct}%)</b>. Median ${S.odiMed} dips/hr, average oxygen ${S.spo2avgMed}%.${S.odiGt5Pct >= 25 ? ' Recurring dips on this share of nights may warrant a validated screen.' : ''}</li>
<li><b>Sleep duration:</b> median <b>${S.tibMed} h</b> in bed per night (the watch scores ~${S.tstMed} h of that as actual sleep); ${S.tibUnder7Pct}% of nights are under 7 hours in bed.</li>
<li><b>Sleep architecture</b> (device estimate): ~${S.deepMed}% deep, ~${S.remMed}% REM.</li>
<li><b>Heart rate:</b> resting ~${S.rhrMed} bpm, lowest-during-sleep ~${S.shrMinMed} bpm.</li>
<li><b>Mood &amp; anxiety</b> (self-logged): median mood ${moodMed}/5, median anxiety ${anxMed}/4 over the period &mdash; trends in Section&nbsp;5.</li>
<li><b>Recent labs</b> (${labDate ? dateFmt(labDate) : 'n/a'}): ${labs.length ? `${labs.filter((l) => l.flag).length} of ${labs.length} markers flagged by the lab` : 'none on file'} (Section&nbsp;7).</li>
</ul>
<p style="margin:10px 0 0;font-size:13px;color:var(--mut)">This is <b>consumer wrist-sensor data, not a diagnosis.</b> Wrist optical oximeters tend to <i>over-report</i> oxygen dips versus a fingertip device or a formal sleep study. The oxygen numbers below are best read as a <b>screen that raises a question</b>, not an answer.</p>
</div>

<h2>How this data was collected</h2>
<p><b>Sleep, blood-oxygen, and heart rate</b> are measured automatically by a wrist smartwatch${devParen} worn overnight. The patient does nothing but wear it &mdash; the watch samples continuously and estimates sleep stages from movement and pulse. These are objective device readings (consumer-grade, see limitations).</p>
<p><b>Mood, anxiety, and lifestyle</b> are <b>self-reported</b>: the patient logs once a day in two phone journaling apps. In one, they pick a mood face for the day (a 5-point scale) and tap activity tags (drinking, exercise, socializing, etc.). In the other, they rate anxiety and depression symptoms on a 0&ndash;4 scale. These are <b>the patient's own subjective daily ratings</b> &mdash; useful for tracking their own trends, not clinical instruments or diagnoses. Exact scales are defined in Sections&nbsp;5&ndash;6.</p>

<h3>Glossary of terms used below</h3>
<table>
<tr><th>Term</th><th>What it means</th></tr>
<tr><td><b>Blood-oxygen / SpO&#8322;</b></td><td>The percentage of the blood's hemoglobin that is carrying oxygen. Normal awake is roughly 95&ndash;100%. The watch estimates it optically at the wrist.</td></tr>
<tr><td><b>ODI</b> (oxygen-desaturation index)</td><td>The average number of times <b>per hour</b> that blood-oxygen dips by &ge;3% during sleep. A widely used wearable/home stand-in for sleep-apnea screening; higher = more frequent dips.</td></tr>
<tr><td><b>T90</b></td><td>The percentage of the night spent with blood-oxygen below 90% (a cumulative measure of low-oxygen time).</td></tr>
<tr><td><b>AHI</b> (apnea-hypopnea index)</td><td>The metric a formal sleep study produces: breathing pauses + shallow-breathing events per hour. ODI is the wearable proxy that tracks it. Clinically, AHI &ge;5 = mild, &ge;15 = moderate, &ge;30 = severe.</td></tr>
<tr><td><b>Sleep staging / hypnogram</b></td><td>The night broken into light, deep, and REM sleep. From the watch's own algorithm (approximate).</td></tr>
<tr><td><b>Optical / PPG sensor</b></td><td>The green-light sensor a smartwatch shines on the skin to read pulse and estimate oxygen. Accurate for trends; less accurate than a fingertip clip for absolute oxygen lows.</td></tr>
</table>

<h2>1 &nbsp;Overnight oxygen &mdash; the screening item</h2>
<p>Each night the watch samples blood-oxygen and heart rate continuously. Two standard sleep-apnea screening measures are computed over the sleep window: <b>ODI</b> (number of &ge;3% oxygen dips per hour) and <b>T90</b> (percent of the night spent below 90% oxygen).</p>

<div class="cards">
<div class="card ${S.odiGt5Pct >= 25 ? 'warn' : 'ok'}"><div class="big">${S.odiMed}</div><div class="lbl">Median ODI (events/hr)<br>screen cutoff &ge;5</div></div>
<div class="card ${S.odiGt5Pct >= 25 ? 'warn' : 'ok'}"><div class="big">${S.odiGt5Pct}%</div><div class="lbl">Nights ODI &gt;5/hr<br>(${S.odiGt5} of ${nSpo2})</div></div>
<div class="card"><div class="big">${S.odiGt15}</div><div class="lbl">Nights ODI &gt;15/hr<br>(moderate range)</div></div>
<div class="card"><div class="big">${S.t90Gt2Pct}%</div><div class="lbl">Nights T90 &gt;2%<br>(${S.t90Gt2} of ${nSpo2})</div></div>
<div class="card"><div class="big">${S.spo2minMed}%</div><div class="lbl">Median nightly<br>lowest oxygen</div></div>
</div>
<p class="meta">The "lowest oxygen" figure is the single lowest reading of each night, then taken as the median across nights &mdash; it is the <b>most artifact-prone</b> number here (one brief motion or a shifted watch can produce a false low), so weigh it less than the ODI/T90 rates. Average overnight oxygen (median ${S.spo2avgMed}%) ${S.spo2avgMed >= 95 ? 'sits in the healthy range (95% or above)' : 'is below 95%, the lower end of the usual healthy range'}.</p>

<div class="chartbox"><canvas id="odiHist"></canvas>
<div class="cap">Distribution of nightly ODI across ${nSpo2} nights. Reference bands: &lt;5 normal, 5&ndash;15 mild, &gt;15 moderate (these thresholds screen for apnea-hypopnea index &ge;5, &ge;15).</div></div>

<div class="chartbox"><canvas id="odiTrend"></canvas>
<div class="cap">Monthly median ODI over the recording period, with the 5/hr and 15/hr screening lines. Shows whether the pattern is stable or drifting.</div></div>

<div class="note">
<b>How to read this / limitations.</b> Values are from a <b>wrist optical sensor</b>, which over-reads oxygen desaturations compared with fingertip pulse-oximetry or in-lab polysomnography, so the ODI/T90 percentages above are <b>upper bounds</b>. Movement during sleep can also inject artifacts. <b>Reasonable next step if clinically warranted:</b> a single night with a validated fingertip overnight oximeter, or a formal home sleep-apnea test / referral &mdash; not a treatment decision based on this document.
</div>

<h2>2 &nbsp;Sleep duration</h2>
<p>Median <b>time in bed is ${S.tibMed} hours</b>/night (typical night ${S.tibP10}&ndash;${S.tibP90} h; recommended adult sleep 7&ndash;9 h). Nights under 7 h in bed: <b>${S.tibUnder7} (${S.tibUnder7Pct}%)</b>; under 6 h: <b>${S.tibUnder6}</b>. The watch's own staging scores roughly <b>${S.tstMed} h</b> of the in-bed window as actual sleep; the difference is awake-in-bed or lightly-fragmented time (both are consumer estimates).</p>
<p class="meta">Note: &ldquo;time in bed&rdquo; and &ldquo;time asleep&rdquo; come from two different device measures with different definitions, so they are shown side by side rather than divided into a single efficiency figure.</p>
<div class="chartbox"><canvas id="dur"></canvas>
<div class="cap">Monthly average time in bed (hours). Shaded reference = 7&ndash;9 h recommended sleep range.</div></div>

<h2>3 &nbsp;Sleep architecture (device estimate)</h2>
<p>"Architecture" means how the night divides into <b>light</b>, <b>deep</b>, and <b>REM</b> (dreaming) sleep &mdash; the sleep stages. The watch estimates a median of <b>~${S.deepMed}% deep</b> and <b>~${S.remMed}% REM</b>. For reference, typical adult sleep is roughly 13&ndash;23% deep and 20&ndash;25% REM. Consumer-wearable staging is approximate (inferred from movement and pulse, not brain-wave measurement), so read it as a trend, not a scored study.</p>
<div class="chartbox"><canvas id="stages"></canvas>
<div class="cap">Monthly average minutes of deep / REM / light sleep per night.</div></div>

<h2>4 &nbsp;Heart rate</h2>
<p>Resting heart rate median <b>${S.rhrMed} bpm</b>; lowest heart rate during sleep median <b>${S.shrMinMed} bpm</b>.</p>
<div class="chartbox"><canvas id="hr"></canvas>
<div class="cap">Monthly average resting heart rate and lowest-during-sleep heart rate (bpm).</div></div>

<h2>5 &nbsp;Mood &amp; anxiety (self-reported)</h2>
<p>How this is logged: once a day the patient records their overall mood in a journaling app by picking one of five faces, and separately rates anxiety and depression in a symptom-tracker app. There is no sensor here &mdash; it is a daily self-rating.</p>
<p><b>Mood scale (1&ndash;5):</b> 1 = awful, 2 = bad, 3 = meh/neutral, 4 = good, 5 = great (higher is better). <b>Anxiety &amp; depression scale (0&ndash;4):</b> 0 = none, 1 = mild, 2 = moderate, 3 = high, 4 = severe (higher is worse). Over this period the median day was mood <b>${moodMed}/5</b> and anxiety <b>${anxMed}/4</b>. These are subjective self-ratings for tracking the patient's own trends, not clinical diagnostic scores.</p>
<div class="chartbox"><canvas id="mood"></canvas>
<div class="cap">Monthly average self-rated mood (left axis, 1&ndash;5, higher better) with anxiety and depression (right axis, 0&ndash;4, higher worse).</div></div>

<h2>6 &nbsp;Lifestyle context</h2>
<p>How this is logged: in the same daily mood app, the patient taps activity tags for what they did that day (e.g. exercised, drank alcohol, saw friends). Each bar below counts the <b>days per month</b> that carried at least one tag in a category. Individual tags have been grouped into neutral categories for privacy and readability, so no specific personal entry is shown &mdash; only the category counts. A day can fall in more than one category.</p>
<p>Most relevant to the sleep data: <b>exercise</b> (generally supports sleep) and <b>alcohol&nbsp;/&nbsp;substances</b> &mdash; alcohol in particular fragments sleep and can worsen overnight oxygen dips, so its frequency is worth weighing against Section&nbsp;1.</p>
<div class="chartbox"><canvas id="life"></canvas>
<div class="cap">Monthly count of days tagged in each category (a day may appear in more than one). Category totals over the period: ${CAT_ORDER.map((c, i) => `${c} ${catTotals[i]}`).join(' &middot; ')}.</div></div>
<div class="chartbox"><canvas id="steps"></canvas>
<div class="cap">Monthly average daily step count (device), as an objective activity reference.</div></div>

<h2>7 &nbsp;Recent labs</h2>
<p>Most recent value for each marker relevant to sleep, mood, and general health${labDate ? ` (drawn ${dateFmt(labDate)})` : ''}. A fuller panel is available on request.</p>
<table>
<tr><th>Marker</th><th>Value</th><th>Reference</th><th>Relevance</th></tr>
${labs.map((l) => `<tr><td>${l.label}${l.flag ? ` <b style="color:var(--warn)">${l.flag}</b>` : ''}</td><td>${l.val}${l.unit ? ' ' + l.unit : ''}</td><td>${l.ref || '&mdash;'}</td><td style="color:var(--mut)">${l.why}</td></tr>`).join('\n')}
</table>

${REPORT_PATTERNS.length ? `<h2>8 &nbsp;Patterns in the data (self-tracked associations)</h2>
<p>These come from the patient's own longer-term analysis of the same tracking. They are <b>observational associations in one person's self-recorded data &mdash; not proven cause and effect</b>.</p>
<table>
<tr><th>Pattern</th><th>Plain reading &amp; caveat</th></tr>
${REPORT_PATTERNS.map((p) => `<tr><td><b>${escT(p.pattern)}</b></td><td>${escT(p.reading)}</td></tr>`).join('\n')}
</table>` : ''}

<h2>Methods &amp; data provenance</h2>
<table>
<tr><th>Item</th><th>Detail</th></tr>
<tr><td>Device</td><td>Wrist wearable${devParen}. Continuous optical (PPG &mdash; green-light) blood-oxygen + heart rate; the watch's own sleep staging.</td></tr>
<tr><td>Window</td><td>${dateFmt(dFrom)} &ndash; ${dateFmt(dTo)} (device start ${dateFmt(ERA)})</td></tr>
<tr><td>Oxygen metrics</td><td>ODI = number of &ge;3% oxygen dips per hour; T90 = % of sleep time below 90%; both computed over the actual sleep-session window from the per-second oxygen trace.</td></tr>
<tr><td>Two night-counts</td><td>Sleep-staging and oxygen are independent sensor outputs, so the "nights with sleep data" and "nights with oxygen data" counts differ (see &dagger; on page 1); neither is a subset of the other.</td></tr>
<tr><td>Sleep staging</td><td>Watch's own algorithm (optical pulse + motion); consumer-grade estimate, not brain-wave measured.</td></tr>
<tr><td>Mood / anxiety / lifestyle</td><td>Self-reported daily in phone apps: mood 1&ndash;5 (5 best), anxiety/depression 0&ndash;4 (4 worst), plus tapped activity tags. Subjective; not clinical instruments.</td></tr>
<tr><td>Lifestyle categories</td><td>Self-logged tags grouped into neutral categories (${CAT_ORDER.map((c) => c.toLowerCase().replace(/&/g, '&amp;')).join(', ')}) for privacy; individual entries not shown.</td></tr>
${REPORT_PATTERNS.length ? '<tr><td>Associations (Section 8)</td><td>From a longer-term analysis of the same tracking; observational, not causal.</td></tr>' : ''}
<tr><td>Labs</td><td>Most recent value per marker from prior bloodwork; not drawn for this report.</td></tr>
<tr><td>Not included</td><td>No formal sleep study, no fingertip oximetry, no blood pressure. Oxygen figures are screening upper bounds.</td></tr>
</table>

<p class="foot">Generated ${dTo} from a personal health-data archive. Consumer wearable data for discussion only &mdash; not a diagnostic report. Screening thresholds per published overnight-oximetry / apnea-screen literature (ODI &ge;5/15/25 &rarr; AHI &ge;5/15/30; T90 hypoxia bands &le;5% light / 5&ndash;10% mild / 10&ndash;25% moderate).</p>

</div>
<script>
const acc='#2b6cb0',warn='#b7791f',flag='#c0392b',ok='#2f855a',mut='#8a94a3',light='#cbd5e0';
Chart.defaults.font.family='-apple-system,Segoe UI,Roboto,sans-serif';
Chart.defaults.font.size=12;Chart.defaults.color='#5b6572';
const moLabels=${JSON.stringify(moLabels)};

new Chart(odiHist,{type:'bar',data:{labels:${JSON.stringify(binLabels)},datasets:[{data:${JSON.stringify(binCounts)},
  backgroundColor:${JSON.stringify(bins.map(([lo]) => lo < 5 ? '#2f855a' : lo < 15 ? '#b7791f' : '#c0392b'))},borderWidth:0}]},
  options:{plugins:{legend:{display:false},title:{display:true,text:'Nightly ODI distribution (events/hr)'}},
  scales:{y:{title:{display:true,text:'# nights'},beginAtZero:true},x:{title:{display:true,text:'ODI band (events/hr)'}}}}});

new Chart(odiTrend,{type:'line',data:{labels:moLabels,datasets:[
  {label:'Median ODI',data:${JSON.stringify(CHARTS.odiMonthly.map(r1))},borderColor:acc,backgroundColor:acc,tension:.3,spanGaps:true},
  {label:'screen cutoff 5',data:moLabels.map(()=>5),borderColor:warn,borderDash:[6,4],pointRadius:0,borderWidth:1.5},
  {label:'moderate 15',data:moLabels.map(()=>15),borderColor:flag,borderDash:[6,4],pointRadius:0,borderWidth:1.5}]},
  options:{plugins:{title:{display:true,text:'Monthly median ODI'}},scales:{y:{beginAtZero:true,title:{display:true,text:'events/hr'}}}}});

new Chart(dur,{type:'bar',data:{labels:moLabels,datasets:[
  {label:'Avg time in bed (h)',data:${JSON.stringify(CHARTS.tibMonthly.map(r1))},backgroundColor:acc,borderWidth:0}]},
  options:{plugins:{title:{display:true,text:'Monthly average time in bed'},
    annotation:{}},scales:{y:{beginAtZero:false,suggestedMin:5,suggestedMax:9,title:{display:true,text:'hours'},
    grid:{color:(c)=>(c.tick.value===7||c.tick.value===9)?'#2f855a55':light}}}}});

new Chart(stages,{type:'bar',data:{labels:moLabels,datasets:[
  {label:'Deep',data:${JSON.stringify(CHARTS.deepMonthly.map(r0))},backgroundColor:'#2c5282',stack:'s'},
  {label:'REM',data:${JSON.stringify(CHARTS.remMonthly.map(r0))},backgroundColor:'#4299e1',stack:'s'},
  {label:'Light',data:${JSON.stringify(CHARTS.lightMonthly.map(r0))},backgroundColor:'#bee3f8',stack:'s'}]},
  options:{plugins:{title:{display:true,text:'Monthly average sleep stages (min/night)'}},
  scales:{x:{stacked:true},y:{stacked:true,title:{display:true,text:'minutes'}}}}});

new Chart(hr,{type:'line',data:{labels:moLabels,datasets:[
  {label:'Resting HR',data:${JSON.stringify(CHARTS.rhrMonthly.map(r0))},borderColor:flag,backgroundColor:flag,tension:.3,spanGaps:true},
  {label:'Lowest sleep HR',data:${JSON.stringify(CHARTS.shrMinMonthly.map(r0))},borderColor:acc,backgroundColor:acc,tension:.3,spanGaps:true}]},
  options:{plugins:{title:{display:true,text:'Monthly average heart rate'}},scales:{y:{title:{display:true,text:'bpm'}}}}});

new Chart(mood,{type:'line',data:{labels:moLabels,datasets:[
  {label:'Mood (1-5)',data:${JSON.stringify(CHARTS.moodMonthly)},borderColor:ok,backgroundColor:ok,tension:.3,spanGaps:true,yAxisID:'y'},
  {label:'Anxiety (0-4)',data:${JSON.stringify(CHARTS.anxMonthly)},borderColor:warn,backgroundColor:warn,tension:.3,spanGaps:true,yAxisID:'y1'},
  {label:'Depression (0-4)',data:${JSON.stringify(CHARTS.depMonthly)},borderColor:mut,backgroundColor:mut,borderDash:[4,3],tension:.3,spanGaps:true,yAxisID:'y1'}]},
  options:{plugins:{title:{display:true,text:'Monthly average mood, anxiety, depression'}},
  scales:{y:{position:'left',min:1,max:5,title:{display:true,text:'mood (1-5)'}},
    y1:{position:'right',min:0,max:4,grid:{drawOnChartArea:false},title:{display:true,text:'anxiety / depression (0-4)'}}}}});

new Chart(life,{type:'bar',data:{labels:moLabels,datasets:[
  ${CAT_ORDER.map((c, i) => `{label:${JSON.stringify(c)},data:${JSON.stringify(CHARTS.catMonthly[i])},backgroundColor:[ok,flag,acc,warn,mut][${i % 5}]}`).join(', ')}]},
  options:{plugins:{title:{display:true,text:'Self-logged categories (days per month)'}},
  scales:{y:{beginAtZero:true,title:{display:true,text:'days'}}}}});

new Chart(steps,{type:'bar',data:{labels:moLabels,datasets:[
  {label:'Avg daily steps',data:${JSON.stringify(CHARTS.stepsMonthly)},backgroundColor:acc,borderWidth:0}]},
  options:{plugins:{legend:{display:false},title:{display:true,text:'Monthly average daily steps'}},
  scales:{y:{beginAtZero:true,title:{display:true,text:'steps'}}}}});
</script>
</body></html>`;

mkdirSync(join(root, 'exports'), { recursive: true });
const out = join(root, 'exports', 'health_report_for_doctor.html');
writeFileSync(out, html);
console.log('Wrote', out, '(' + Math.round(html.length / 1024) + ' KB)');
console.log('Nights:', nNights, '| SpO2 nights:', nSpo2, '| ODI med', S.odiMed, '| >5:', S.odiGt5Pct + '%', '| TST med', S.tstMed + 'h');
console.log('Mood med', moodMed, '| Anx med', anxMed, '| labs', labs.length, '| categories:', CAT_ORDER.map((c, i) => c + '=' + catTotals[i]).join(', '));

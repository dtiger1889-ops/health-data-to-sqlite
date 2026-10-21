// doctor_sleep.mjs -- printable sleep report for a clinician, covering only dates from ERA on
// (the first night of the current watch's sleep/oxygen data: WATCH_START in
// pipeline/config/settings.mjs, or found from the data when that is null).
// Single self-contained HTML. Leads with the overnight-oxygen screen (ODI / T90).
// The device name in the HTML text comes from DEVICE_NAME in the same settings file.
// Run: node doctor_sleep.mjs   -> exports/sleep_report_for_doctor.html
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WATCH_START, DEVICE_NAME } from './config/settings.mjs';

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
const devParen = DEVICE_NAME === 'the watch' ? '' : ` (${escT(DEVICE_NAME)})`; // name the device only when one is set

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

// ---------- HTML ----------
const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sleep Summary for Clinician Review</title>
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

<h1>Sleep Summary for Clinician Review</h1>
<p class="sub">Prepared from a wrist wearable${devParen} for discussion with a clinician.</p>
<p class="meta"><b>Window:</b> ${dateFmt(dFrom)} &ndash; ${dateFmt(dTo)} &nbsp;&middot;&nbsp; <b>Nights with sleep data:</b> ${nNights} &nbsp;&middot;&nbsp; <b>Nights with overnight oximetry:</b> ${nSpo2}</p>

<div class="lead">
<b>At a glance</b>
<ul>
<li><b>Overnight oxygen:</b> oxygen-desaturation index (ODI, the dip rate a sleep-apnea screen looks at) above 5/hr on <b>${S.odiGt5} of ${nSpo2} nights (${S.odiGt5Pct}%)</b>. Median ODI ${S.odiMed}/hr, average oxygen ${S.spo2avgMed}%.${S.odiGt5Pct >= 25 ? ' Recurring dips on this share of nights may warrant a validated screen.' : ''}</li>
<li><b>Sleep duration:</b> median <b>${S.tibMed} h</b> in bed per night (the watch scores ~${S.tstMed} h of that as actual sleep); ${S.tibUnder7Pct}% of nights are under 7 hours in bed.</li>
<li><b>Sleep architecture</b> (device estimate): ~${S.deepMed}% deep, ~${S.remMed}% REM.</li>
<li><b>Heart rate:</b> resting ~${S.rhrMed} bpm, lowest-during-sleep ~${S.shrMinMed} bpm.</li>
</ul>
<p style="margin:10px 0 0;font-size:13px;color:var(--mut)">This is <b>consumer wrist-sensor data, not a diagnosis.</b> Wrist optical oximeters tend to <i>over-report</i> oxygen dips versus a fingertip device or a formal sleep study. The oxygen numbers below are best read as a <b>screen that raises a question</b>, not an answer.</p>
</div>

<h2>1 &nbsp;Overnight oxygen &mdash; the screening item</h2>
<p>Each night the watch samples blood-oxygen and heart rate continuously. Two standard sleep-apnea screening measures are computed over the sleep window: <b>ODI</b> (number of &ge;3% oxygen dips per hour) and <b>T90</b> (percent of the night spent below 90% oxygen).</p>

<div class="cards">
<div class="card ${S.odiGt5Pct >= 25 ? 'warn' : 'ok'}"><div class="big">${S.odiMed}</div><div class="lbl">Median ODI (events/hr)<br>screen cutoff &ge;5</div></div>
<div class="card ${S.odiGt5Pct >= 25 ? 'warn' : 'ok'}"><div class="big">${S.odiGt5Pct}%</div><div class="lbl">Nights ODI &gt;5/hr<br>(${S.odiGt5} of ${nSpo2})</div></div>
<div class="card"><div class="big">${S.odiGt15}</div><div class="lbl">Nights ODI &gt;15/hr<br>(moderate range)</div></div>
<div class="card"><div class="big">${S.t90Gt2Pct}%</div><div class="lbl">Nights T90 &gt;2%<br>(${S.t90Gt2} of ${nSpo2})</div></div>
<div class="card"><div class="big">${S.spo2minMed}%</div><div class="lbl">Median nightly<br>lowest oxygen</div></div>
</div>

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
<p>The watch's own staging estimates a median of <b>~${S.deepMed}% deep</b> and <b>~${S.remMed}% REM</b> sleep. Stage estimates from any consumer wearable are approximate; they are shown for trend, not as a scored hypnogram.</p>
<div class="chartbox"><canvas id="stages"></canvas>
<div class="cap">Monthly average minutes of deep / REM / light sleep per night.</div></div>

<h2>4 &nbsp;Heart rate</h2>
<p>Resting heart rate median <b>${S.rhrMed} bpm</b>; lowest heart rate during sleep median <b>${S.shrMinMed} bpm</b>.</p>
<div class="chartbox"><canvas id="hr"></canvas>
<div class="cap">Monthly average resting heart rate and lowest-during-sleep heart rate (bpm).</div></div>

<h2>Methods &amp; data provenance</h2>
<table>
<tr><th>Item</th><th>Detail</th></tr>
<tr><td>Device</td><td>Wrist wearable${devParen}, continuous PPG oxygen + heart rate; native sleep staging</td></tr>
<tr><td>Window</td><td>${dateFmt(dFrom)} &ndash; ${dateFmt(dTo)} (device start ${dateFmt(ERA)})</td></tr>
<tr><td>Oxygen metrics</td><td>ODI = &ge;3% desaturation events/hr; T90 = % sleep time &lt;90%; computed over the sleep-session window from per-second samples</td></tr>
<tr><td>Sleep staging</td><td>Watch-native (PPG + accelerometer); consumer-grade estimate</td></tr>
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
</script>
</body></html>`;

mkdirSync(join(root, 'exports'), { recursive: true });
const out = join(root, 'exports', 'sleep_report_for_doctor.html');
writeFileSync(out, html);
console.log('Wrote', out, '(' + Math.round(html.length / 1024) + ' KB)');
console.log('Nights:', nNights, '| SpO2 nights:', nSpo2, '| ODI med', S.odiMed, '| >5:', S.odiGt5Pct + '%', '| TST med', S.tstMed + 'h');

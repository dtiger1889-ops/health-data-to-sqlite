// Aggregate the Health Connect export (health_connect_export.db, raw samples) to daily hc.*
// metrics -> raw/hc_daily.json, which build.mjs loads. Separate run because the source DB is
// large; refresh_selfreport.ps1 runs it when a newer export arrives. Run: node hc_ingest.mjs
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { HC_DB } from './paths.mjs';
const root = dirname(fileURLToPath(import.meta.url));
const HC = HC_DB;
if (!existsSync(HC)) { console.log('no health_connect_export.db'); process.exit(0); }
const db = new DatabaseSync(HC);
const isoFromDay = (n) => new Date(n * 86400000).toISOString().slice(0, 10); // local_date = epoch days
const out = [];
const push = (date, metric, v) => { if (v != null && Number.isFinite(v)) out.push({ date, metric, value_num: Math.round(v * 100) / 100 }); };

// helper: run a GROUP BY local_date query producing [{local_date, ...}]
const grp = (sql) => { try { return db.prepare(sql).all(); } catch (e) { console.log('  skip:', e.message); return []; } };

for (const r of grp('SELECT local_date d, SUM(count) v FROM steps_record_table GROUP BY local_date')) push(isoFromDay(r.d), 'hc.steps', r.v);
for (const r of grp('SELECT local_date d, SUM(energy)/4184.0 v FROM total_calories_burned_record_table GROUP BY local_date')) push(isoFromDay(r.d), 'hc.calories', r.v); // joules->kcal
for (const r of grp('SELECT local_date d, SUM(energy)/4184.0 v FROM active_calories_burned_record_table GROUP BY local_date')) push(isoFromDay(r.d), 'hc.active_calories', r.v);
for (const r of grp('SELECT local_date d, SUM(distance) v FROM distance_record_table GROUP BY local_date')) push(isoFromDay(r.d), 'hc.distance', r.v); // meters
for (const r of grp('SELECT local_date d, SUM(floors) v FROM floors_climbed_record_table GROUP BY local_date')) push(isoFromDay(r.d), 'hc.floors', r.v);
for (const r of grp('SELECT local_date d, AVG(percentage) a, MIN(percentage) mn FROM oxygen_saturation_record_table GROUP BY local_date')) { push(isoFromDay(r.d), 'hc.spo2_avg', r.a); push(isoFromDay(r.d), 'hc.spo2_min', r.mn); }
for (const r of grp('SELECT p.local_date d, AVG(s.beats_per_minute) a, MIN(s.beats_per_minute) mn, MAX(s.beats_per_minute) mx FROM heart_rate_record_series_table s JOIN heart_rate_record_table p ON s.parent_key=p.row_id GROUP BY p.local_date')) { push(isoFromDay(r.d), 'hc.hr_avg', r.a); push(isoFromDay(r.d), 'hc.hr_min', r.mn); push(isoFromDay(r.d), 'hc.hr_max', r.mx); }
// sleep: longest session per local_date, hours
for (const r of grp('SELECT local_date d, MAX((end_time-start_time)/3600000.0) v FROM sleep_session_record_table GROUP BY local_date')) push(isoFromDay(r.d), 'hc.sleep_hours', r.v);
for (const r of grp('SELECT local_date d, MAX(vo2_milliliters_per_minute_kilogram) v FROM vo2_max_record_table GROUP BY local_date')) push(isoFromDay(r.d), 'hc.vo2max', r.v);

// ===================================================================================
// SLEEP-QUALITY per-night aggregates.
// Uses only the sleep sessions written by the watch's own app (WATCH_APP = its app_info_id in
// the export; look up your watch app's id in the export's application-info table, which
// hc_schema.mjs lists, and change the id to match).
//   Sleep as Android also writes sessions to Health Connect, but that app is already loaded as
//   saa.* from its own export; leaving it out keeps the watch's sleep staging an independent
//   second measurement to compare against.
// Each night = the LONGEST watch session ending on a given WAKE date (local date of end_time).
// HC stage_type enum: 1=AWAKE, 4=LIGHT, 5=DEEP, 6=REM, 7=AWAKE_IN_BED (2=SLEEPING-generic, 3=OUT_OF_BED).
// SpO2/HR/ODI/T90 are restricted to the actual sleep WINDOW (UTC [start_time,end_time]),
//   not the calendar day, so daytime readings do not dilute them (unlike daily hc.spo2_min).
// All windowing is in UTC epoch ms; the wake-DATE stamp uses local_date_time_end_time (local wall clock).
// ===================================================================================
const WATCH_APP = 1;
const isoFromMsLocal = (ms) => new Date(ms).toISOString().slice(0, 10); // local_date_time_* are local wall-clock encoded as ms
// pull sensor series once, sorted by UTC time
const spo2All = grp('SELECT time t, percentage v FROM oxygen_saturation_record_table WHERE percentage IS NOT NULL ORDER BY time');
const hrAll = grp('SELECT epoch_millis t, beats_per_minute v FROM heart_rate_record_series_table WHERE beats_per_minute IS NOT NULL ORDER BY epoch_millis');
// binary search: first index with arr[i].t >= target
const lb = (arr, target) => { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m].t < target) lo = m + 1; else hi = m; } return lo; };
const sliceWin = (arr, a, b) => { const i = lb(arr, a), out = []; for (let k = i; k < arr.length && arr[k].t <= b; k++) out.push(arr[k]); return out; };
const meanOf = (a) => a.reduce((s, x) => s + x, 0) / a.length;
// ODI: count desaturations >=3% below a 120s trailing local-max baseline, one event per dip until recovery (>=base-1)
function computeODI(samples) {
  let events = 0, inDip = false; const WIN = 120000;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i].v, t = samples[i].t; let bmax = v;
    for (let j = i; j >= 0 && samples[j].t >= t - WIN; j--) if (samples[j].v > bmax) bmax = samples[j].v;
    if (!inDip && v <= bmax - 3) { events++; inDip = true; } else if (inDip && v >= bmax - 1) inDip = false;
  }
  return events;
}
// time-weighted T90 = % of sleep-window time with SpO2 < 90 (gaps capped at 300s so a sync hole can't dominate)
function computeT90(samples) {
  let t90 = 0, tot = 0; const CAP = 300000;
  for (let i = 1; i < samples.length; i++) { const gap = Math.min(samples[i].t - samples[i - 1].t, CAP); tot += gap; if (samples[i - 1].v < 90) t90 += gap; }
  return tot > 0 ? 100 * t90 / tot : null;
}
// pick longest watch session per wake-date
const sessions = grp(`SELECT row_id, start_time, end_time, local_date_time_end_time FROM sleep_session_record_table WHERE app_info_id=${WATCH_APP} AND (end_time-start_time) > 3*3600000`);
const bestByNight = new Map(); // wakeDate -> session row
for (const s of sessions) { const wd = isoFromMsLocal(s.local_date_time_end_time); const dur = s.end_time - s.start_time; const cur = bestByNight.get(wd); if (!cur || dur > (cur.end_time - cur.start_time)) bestByNight.set(wd, s); }
const stageStmt = db.prepare('SELECT stage_type ty, SUM(stage_end_time - stage_start_time) ms FROM sleep_stages_table WHERE parent_key=? GROUP BY stage_type');
let nNights = 0;
for (const [wd, s] of bestByNight) {
  nNights++;
  const sleepH = (s.end_time - s.start_time) / 3600000;
  // hypnogram
  const stg = {}; for (const r of stageStmt.all(s.row_id)) stg[r.ty] = (r.ms || 0) / 60000; // minutes
  const deep = stg[5] || 0, rem = stg[6] || 0, light = stg[4] || 0, awake = (stg[1] || 0) + (stg[7] || 0);
  const tst = deep + rem + light;
  if (tst > 0) {
    push(wd, 'hc.deep_min', deep); push(wd, 'hc.rem_min', rem); push(wd, 'hc.light_min', light);
    push(wd, 'hc.tst_min', tst);
    push(wd, 'hc.deep_frac_native', deep / tst); push(wd, 'hc.rem_frac_native', rem / tst);
    push(wd, 'hc.sleep_efficiency', tst / (tst + awake));
  }
  // SpO2 within sleep window
  const sp = sliceWin(spo2All, s.start_time, s.end_time);
  if (sp.length >= 30) {
    push(wd, 'hc.sleep_spo2_avg', meanOf(sp.map(x => x.v)));
    push(wd, 'hc.sleep_spo2_min', Math.min(...sp.map(x => x.v)));
    push(wd, 'hc.spo2_t90', computeT90(sp));
    push(wd, 'hc.spo2_odi', computeODI(sp) / sleepH); // events per hour of the sleep window
  }
  // HR within sleep window (sleeping HR; a second signal to cross-check SpO2 dips)
  const hr = sliceWin(hrAll, s.start_time, s.end_time);
  if (hr.length >= 30) { push(wd, 'hc.sleep_hr_min', Math.min(...hr.map(x => x.v))); push(wd, 'hc.sleep_hr_avg', meanOf(hr.map(x => x.v))); }
}
console.log(`  sleep-quality: ${nNights} watch-native nights aggregated (deep/rem/light + sleep-window SpO2 ODI/T90 + sleep HR)`);

writeFileSync(join(root, 'raw', 'hc_daily.json'), JSON.stringify(out, null, 0));
const metrics = [...new Set(out.map((r) => r.metric))];
const dates = out.map((r) => r.date).sort();
console.log(`hc_daily.json: ${out.length} facts, ${metrics.length} metrics, ${dates[0]} -> ${dates[dates.length - 1]}`);
for (const m of metrics) { const ds = out.filter((r) => r.metric === m).map((r) => r.date).sort(); console.log(`  ${m.padEnd(18)} ${String(ds.length).padStart(4)} days  ${ds[0]} -> ${ds[ds.length - 1]}`); }
db.close();

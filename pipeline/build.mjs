// Build health.db from pipeline/raw/*.json (written by extract.ps1, hc_ingest.mjs,
// weather_fetch.mjs, etc.) plus the Fitbit export folder, using Node's built-in SQLite.
// Rebuilds from scratch each run. Writes fact_daily / fact_event / dim_date / dim_metric,
// the canon.* coalesced series and activity_day.
// Run: node build.mjs   (Node >= 22.5; tested on v24)
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { buildActivityConstruct } from './activity.mjs';
import { EXPORTS_DIR } from './paths.mjs';
import { FITBIT_EXPORT_FOLDER } from './config/settings.mjs';
import { TRACKER, loadAdapter, ingestMood, MOOD_METRIC, ENTRY_COUNT_METRIC, NS as MOOD_NS } from './tracker.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const raw = join(root, 'raw');
const dbPath = join(root, 'health.db');
const load = (f) => JSON.parse(readFileSync(join(raw, f), 'utf8'));
const fitbitRoot = join(EXPORTS_DIR, FITBIT_EXPORT_FOLDER);  // folder name set in pipeline/config/settings.mjs

// mood tracker: which app + export file is set in config/mood_tracker.mjs; the adapter
// (adapters/<name>.mjs) turns that export into normalized entries.
const moodExport = (await loadAdapter()).normalize(load(TRACKER.rawFile));
const emoods = load('emoods.json');
const pooplog = load('pooplog.json');

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL;');

// ---------- helpers ----------
const sanitize = (s) => s.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'col';
const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : null;
};
const pad = (n) => String(n).padStart(2, '0');

// Parse Fitbit dates: "MM/DD/YY HH:MM:SS" or ISO "YYYY-MM-DDThh:mm:ss" -> "YYYY-MM-DD"
const fitbitDate = (s) => {
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2})/);
  if (m) return `20${m[3]}-${pad(+m[1])}-${pad(+m[2])}`;
  return null;
};
// Minimal CSV line tokenizer (handles double-quoted fields).
const splitCSV = (line) => {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
};
const round = (x, p = 2) => (x == null ? null : Math.round(x * 10 ** p) / 10 ** p);

// Dump an array of flat objects into a lossless raw table (all cols TEXT).
function dumpRaw(table, rows) {
  if (!rows || rows.length === 0) return;
  const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const cols = keys.map(sanitize);
  db.exec(`DROP TABLE IF EXISTS ${table};`);
  db.exec(`CREATE TABLE ${table} (${cols.map((c) => `"${c}" TEXT`).join(', ')});`);
  const stmt = db.prepare(
    `INSERT INTO ${table} (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
  );
  const tx = db.prepare('BEGIN'); tx.run();
  for (const r of rows) {
    stmt.run(...keys.map((k) => {
      const v = r[k];
      if (v === null || v === undefined) return null;
      return typeof v === 'object' ? JSON.stringify(v) : String(v);
    }));
  }
  db.prepare('COMMIT').run();
}

// ---------- curated schema ----------
db.exec(`
DROP TABLE IF EXISTS dim_date;
DROP TABLE IF EXISTS dim_metric;
DROP TABLE IF EXISTS fact_daily;
DROP TABLE IF EXISTS fact_event;
CREATE TABLE dim_date (date TEXT PRIMARY KEY, year INT, month INT, day INT, dow INT, iso_week TEXT);
CREATE TABLE dim_metric (metric TEXT PRIMARY KEY, source TEXT, kind TEXT, unit TEXT,
                         scale_min REAL, scale_max REAL, higher_is TEXT, note TEXT);
CREATE TABLE fact_daily (date TEXT, source TEXT, metric TEXT, value_num REAL, value_text TEXT,
                         PRIMARY KEY (date, metric));
CREATE TABLE fact_event (ts TEXT, date TEXT, source TEXT, metric TEXT, value_num REAL, value_text TEXT);
`);

const facts = []; // {date, source, metric, value_num, value_text}
const events = [];
const addFact = (date, source, metric, value_num, value_text = null) => {
  if (!date) return;
  facts.push({ date, source, metric, value_num, value_text });
};

// ---------- mood tracker (adapter output -> daylio_* tables + daily facts; see tracker.mjs) ----------
const moodIngest = ingestMood(moodExport, { dumpRaw, addFact });
console.log(`Mood tracker (${TRACKER.adapter}): ${moodIngest.entries} entries, ${moodIngest.moodDays} mood days, ${moodIngest.tags} activities`);

// ---------- eMoods ----------
dumpRaw('emoods_entry', emoods.entry);
dumpRaw('emoods_medication', emoods.medication);
dumpRaw('emoods_entry_medication', emoods.entry_medication);
dumpRaw('emoods_custom_symptom', emoods.custom_symptom);
dumpRaw('emoods_entry_custom_symptom', emoods.entry_custom_symptom);
const emCol = (r, k) => (k in r ? r[k] : undefined);
for (const r of emoods.entry) {
  const date = emCol(r, 'DATE (YYYY-MM-DD)');
  if (!date) continue;
  // emoods.psychotic and emoods.therapy are left out of fact_daily by default. The raw
  // columns stay in emoods_entry; re-add them here and in dim_metric below if you log them.
  const map = {
    'emoods.irritability': 'IRRITABILITY', 'emoods.anxiety': 'ANXIETY',
    'emoods.depressed': 'DEPRESSED', 'emoods.elevated': 'ELEVATED',
    'emoods.sleep_hours': 'SLEEP', 'emoods.menstrual': 'MENSTRUAL CYCLE', 'emoods.weight': 'WEIGHT',
  };
  for (const [metric, col] of Object.entries(map)) {
    const v = num(emCol(r, col));
    if (v !== null) addFact(date, 'emoods', metric, v);
  }
}

// ---------- Poop PLog ----------
dumpRaw('pooplog_event', pooplog);
const byDay = new Map();
for (const r of pooplog) {
  const ts = r.date; const date = (ts || '').slice(0, 10);
  if (!date) continue;
  const bristol = num((r.type || '').replace(/type/i, ''));
  events.push({ ts, date, metric: 'pooplog.bristol', value_num: bristol, value_text: r.type });
  if (!byDay.has(date)) byDay.set(date, []);
  byDay.get(date).push({ bristol, blood: /yes/i.test(r.blood), pain: /yes/i.test(r.pain), urgent: /^urgent/i.test(r.urgency) });
}
for (const [date, evs] of byDay) {
  addFact(date, 'pooplog', 'pooplog.count', evs.length);
  const b = evs.map((e) => e.bristol).filter((x) => x !== null);
  if (b.length) addFact(date, 'pooplog', 'pooplog.bristol_mean', Math.round((b.reduce((a, c) => a + c, 0) / b.length) * 100) / 100);
  addFact(date, 'pooplog', 'pooplog.blood_any', evs.some((e) => e.blood) ? 1 : 0);
  addFact(date, 'pooplog', 'pooplog.pain_any', evs.some((e) => e.pain) ? 1 : 0);
  addFact(date, 'pooplog', 'pooplog.urgent_any', evs.some((e) => e.urgent) ? 1 : 0);
}

// ---------- Fitbit ----------
function fitbitFiles(subdir, prefix) {
  const dir = join(fitbitRoot, subdir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.startsWith(prefix + '-') && f.endsWith('.json')).map((f) => join(dir, f));
}
function readFitbitStream(subdir, prefix) {
  const recs = [];
  for (const fp of fitbitFiles(subdir, prefix)) {
    try { const arr = JSON.parse(readFileSync(fp, 'utf8')); if (Array.isArray(arr)) recs.push(...arr); } catch {}
  }
  return recs;
}
// intraday accumulations -> dedupe by timestamp, sum per day
function fitbitSumByDay(prefix, metric, unit, kind) {
  const seen = new Map(); // dateTime -> value
  for (const r of readFitbitStream('Physical Activity', prefix)) {
    const v = num(r.value); if (v == null) continue;
    seen.set(r.dateTime, { date: fitbitDate(r.dateTime), v });
  }
  const day = new Map();
  for (const { date, v } of seen.values()) { if (!date) continue; day.set(date, (day.get(date) ?? 0) + v); }
  for (const [date, v] of day) addFact(date, 'fitbit', metric, round(v, 2));
  return { metric, unit, kind, days: day.size };
}
// intraday HR samples -> daily MEAN bpm (NOT sum). Bucket by actual sample dateTime
// (filename date is the rolling-window start, off by ~1 day), dedupe overlapping
// windows by timestamp, drop confidence==0 samples (Fitbit's "unreliable" flag; a watch that
// was just put on can report implausibly high readings at confidence 0).
function fitbitMeanHRByDay(metric, unit, kind) {
  const day = new Map(); // date -> Map(dateTime -> bpm)
  for (const fp of fitbitFiles('Physical Activity', 'heart_rate')) {
    let arr; try { arr = JSON.parse(readFileSync(fp, 'utf8')); } catch { continue; }
    if (!Array.isArray(arr)) continue;
    for (const r of arr) {
      const v = r.value; if (!v || typeof v !== 'object') continue;
      if (num(v.confidence) === 0) continue;
      const bpm = num(v.bpm); if (bpm == null) continue;
      const date = fitbitDate(r.dateTime); if (!date) continue;
      let m = day.get(date); if (!m) { m = new Map(); day.set(date, m); }
      m.set(r.dateTime, bpm); // last write wins across overlapping windows
    }
  }
  for (const [date, m] of day) {
    let s = 0; for (const b of m.values()) s += b;
    addFact(date, 'fitbit', metric, round(s / m.size, 1));
  }
  return { metric, unit, kind, days: day.size };
}
// daily point values -> dedupe by date
function fitbitDailyValue(prefix, metric, unit, kind, pick = (r) => num(r.value), dropZero = false) {
  const day = new Map();
  for (const r of readFitbitStream('Physical Activity', prefix)) {
    const date = fitbitDate(r.dateTime); if (!date) continue;
    const v = pick(r); if (v == null || (dropZero && v === 0)) continue;
    day.set(date, v); // last write wins (windows overlap with identical values)
  }
  for (const [date, v] of day) addFact(date, 'fitbit', metric, round(v, 2));
  return { metric, unit, kind, days: day.size };
}

const fitbitMeta = [];
if (existsSync(fitbitRoot)) {
  console.log('Fitbit...');
  fitbitMeta.push(fitbitSumByDay('steps', 'fitbit.steps', 'count', 'activity'));
  fitbitMeta.push(fitbitSumByDay('calories', 'fitbit.calories', 'kcal', 'activity'));
  fitbitMeta.push(fitbitSumByDay('distance', 'fitbit.distance', 'm', 'activity'));
  fitbitMeta.push(fitbitDailyValue('very_active_minutes', 'fitbit.very_active_min', 'min', 'activity'));
  fitbitMeta.push(fitbitDailyValue('moderately_active_minutes', 'fitbit.moderately_active_min', 'min', 'activity'));
  fitbitMeta.push(fitbitDailyValue('lightly_active_minutes', 'fitbit.lightly_active_min', 'min', 'activity'));
  fitbitMeta.push(fitbitDailyValue('sedentary_minutes', 'fitbit.sedentary_min', 'min', 'activity'));
  fitbitMeta.push(fitbitDailyValue('resting_heart_rate', 'fitbit.resting_hr', 'bpm', 'vital',
    (r) => num(r.value && typeof r.value === 'object' ? r.value.value : r.value), true));
  fitbitMeta.push(fitbitMeanHRByDay('fitbit.hr_daily_mean', 'bpm', 'vital'));

  // Sleep (per dateOfSleep, mainSleep preferred)
  const sleepLogs = new Map(); // logId -> rec
  for (const fp of fitbitFiles('Sleep', 'sleep')) {
    try { for (const s of JSON.parse(readFileSync(fp, 'utf8'))) sleepLogs.set(s.logId, s); } catch {}
  }
  const sleepRaw = []; const byDate = new Map();
  for (const s of sleepLogs.values()) {
    const date = s.dateOfSleep || (s.startTime || '').slice(0, 10); if (!date) continue;
    sleepRaw.push({ logId: s.logId, date, minutesAsleep: s.minutesAsleep, minutesAwake: s.minutesAwake,
      timeInBed: s.timeInBed, efficiency: s.efficiency, minutesToFallAsleep: s.minutesToFallAsleep, mainSleep: s.mainSleep ? 1 : 0 });
    const prev = byDate.get(date);
    if (!prev || (s.mainSleep && !prev.mainSleep) || (s.minutesAsleep ?? 0) > (prev.minutesAsleep ?? 0)) byDate.set(date, s);
  }
  dumpRaw('fitbit_sleep', sleepRaw);
  for (const [date, s] of byDate) {
    if (s.minutesAsleep != null) addFact(date, 'fitbit', 'fitbit.sleep_asleep_min', num(s.minutesAsleep));
    if (s.minutesAwake != null) addFact(date, 'fitbit', 'fitbit.sleep_awake_min', num(s.minutesAwake));
    if (s.timeInBed != null) addFact(date, 'fitbit', 'fitbit.sleep_in_bed_min', num(s.timeInBed));
    if (s.efficiency != null) addFact(date, 'fitbit', 'fitbit.sleep_efficiency', num(s.efficiency));
    if (s.minutesToFallAsleep != null) addFact(date, 'fitbit', 'fitbit.sleep_latency_min', num(s.minutesToFallAsleep));
  }
  fitbitMeta.push({ metric: 'fitbit.sleep_*', unit: 'min/%', kind: 'sleep', days: byDate.size });

  // Weight / BMI
  const wDay = new Map();
  for (const fp of fitbitFiles('Personal & Account', 'weight')) {
    try { for (const w of JSON.parse(readFileSync(fp, 'utf8'))) { const d = fitbitDate(w.date); if (d) wDay.set(d, w); } } catch {}
  }
  for (const [date, w] of wDay) {
    if (num(w.weight)) addFact(date, 'fitbit', 'fitbit.weight', num(w.weight));
    if (num(w.bmi)) addFact(date, 'fitbit', 'fitbit.bmi', num(w.bmi));
  }
  fitbitMeta.push({ metric: 'fitbit.weight/bmi', unit: 'lb/-', kind: 'vital', days: wDay.size });
  for (const m of fitbitMeta) console.log(`  ${m.metric.padEnd(28)} ${m.days} days`);
}

// ---------- Sleep as Android ----------
const saaPath = join(raw, 'sleep-export.csv');
if (existsSync(saaPath)) {
  console.log('Sleep as Android...');
  const lines = readFileSync(saaPath, 'utf8').split(/\r?\n/);
  // DD. MM. YYYY H:MM -> YYYY-MM-DD
  const saaDate = (s) => { const m = (s || '').match(/(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})/); return m ? `${m[3]}-${pad(+m[2])}-${pad(+m[1])}` : null; };
  const nights = []; const byDate = new Map();
  for (const line of lines) {
    if (!line || line.startsWith('Id,')) continue; // skip header rows
    const f = splitCSV(line);
    if (f.length < 15 || !/^\d+$/.test(f[0])) continue;
    const date = saaDate(f[2]); if (!date) continue;
    const rec = { id: f[0], date, from: f[2], hours: num(f[5]), rating: num(f[6]),
      cycles: num(f[11]), deep_frac: num(f[12]), snore: num(f[9]), noise: num(f[10]) };
    nights.push(rec);
    const prev = byDate.get(date);
    if (!prev || (rec.hours ?? 0) > (prev.hours ?? 0)) byDate.set(date, rec); // main sleep = longest
  }
  dumpRaw('sleepandroid_night', nights);
  for (const [date, r] of byDate) {
    if (r.hours != null) addFact(date, 'sleepandroid', 'saa.sleep_hours', round(r.hours, 3));
    if (r.rating != null && r.rating >= 0) addFact(date, 'sleepandroid', 'saa.rating', r.rating);
    if (r.cycles != null && r.cycles >= 0) addFact(date, 'sleepandroid', 'saa.cycles', r.cycles);
    if (r.deep_frac != null && r.deep_frac >= 0) addFact(date, 'sleepandroid', 'saa.deep_frac', round(r.deep_frac, 3));
    if (r.snore != null && r.snore >= 0) addFact(date, 'sleepandroid', 'saa.snore', r.snore);
    if (r.noise != null && r.noise >= 0) addFact(date, 'sleepandroid', 'saa.noise', round(r.noise, 2));
  }
  console.log(`  nights: ${nights.length} over ${byDate.size} dates`);
}

// ---------- Strong (strength-training log) ----------
const strongPath = join(raw, 'strong.json');
if (existsSync(strongPath)) {
  console.log('Strong...');
  const sets = JSON.parse(readFileSync(strongPath, 'utf8'));
  dumpRaw('strong_set', sets);
  const day = new Map();
  for (const s of sets) {
    const date = (s['Date'] || '').slice(0, 10); if (!date) continue;
    const w = num(s['Weight (kg)']), reps = num(s['Reps']);
    if (!day.has(date)) day.set(date, { vol: 0, sets: 0, workouts: new Map() });
    const d = day.get(date);
    d.sets++;
    if (w != null && reps != null) d.vol += w * reps;
    d.workouts.set(s['Workout #'], num(s['Duration (sec)']) || 0);
  }
  for (const [date, d] of day) {
    addFact(date, 'strong', 'strong.volume_kg', round(d.vol, 1));
    addFact(date, 'strong', 'strong.sets', d.sets);
    addFact(date, 'strong', 'strong.workouts', d.workouts.size);
    let dur = 0; for (const v of d.workouts.values()) dur += v;
    addFact(date, 'strong', 'strong.duration_min', round(dur / 60, 1));
  }
  console.log(`  strong: ${sets.length} sets over ${day.size} days`);
}

// ---------- Google Fit -- separate namespace; Google's daily aggregates as-is ----------
const gfPath = join(raw, 'googlefit_daily.json');
if (existsSync(gfPath)) {
  console.log('Google Fit...');
  const rows = JSON.parse(readFileSync(gfPath, 'utf8'));
  dumpRaw('googlefit_daily', rows);
  const gmap = {
    'Step count': ['googlefit.steps', 1], 'Calories (kcal)': ['googlefit.calories', 1], 'Distance (m)': ['googlefit.distance', 1],
    'Move Minutes count': ['googlefit.move_min', 1], 'Heart Points': ['googlefit.heart_points', 1], 'Heart Minutes': ['googlefit.heart_min', 1],
    'Average heart rate (bpm)': ['googlefit.hr_avg', 1], 'Max heart rate (bpm)': ['googlefit.hr_max', 1], 'Min heart rate (bpm)': ['googlefit.hr_min', 1],
    'Average weight (kg)': ['googlefit.weight', 1], 'Average oxygen saturation (%)': ['googlefit.spo2_avg', 1], 'Min oxygen saturation (%)': ['googlefit.spo2_min', 1],
    'Walking duration (ms)': ['googlefit.walking_min', 1 / 60000], 'Running duration (ms)': ['googlefit.running_min', 1 / 60000],
  };
  let gd = 0;
  for (const r of rows) {
    const date = (r['Date'] || '').slice(0, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    gd++;
    for (const [col, [metric, scale]] of Object.entries(gmap)) {
      const v = num(r[col]); if (v == null) continue; // empty cell -> skip, never fabricate
      addFact(date, 'googlefit', metric, round(v * scale, 2));
    }
  }
  for (const [, [metric]] of Object.entries(gmap)) {
    const unit = metric.includes('hr') ? 'bpm' : metric.includes('spo2') ? '%' : metric.includes('_min') ? 'min' : metric.includes('weight') ? 'kg' : metric.includes('distance') ? 'm' : metric.includes('calor') ? 'kcal' : 'count';
    db.prepare('INSERT OR REPLACE INTO dim_metric VALUES (?,?,?,?,?,?,?,?)').run(metric, 'googlefit', metric.includes('hr') || metric.includes('spo2') || metric.includes('weight') ? 'vital' : 'activity', unit, null, null, '', `Google Fit: ${metric}`);
  }
  console.log(`  google fit: ${gd} days`);
}

// ---------- Health Connect -- daily aggregates from hc_ingest.mjs (raw/hc_daily.json) ----------
const hcPath = join(raw, 'hc_daily.json');
if (existsSync(hcPath)) {
  console.log('Health Connect...');
  const hc = JSON.parse(readFileSync(hcPath, 'utf8'));
  const seen = new Set();
  for (const r of hc) {
    addFact(r.date, 'hc', r.metric, r.value_num);
    if (!seen.has(r.metric)) {
      seen.add(r.metric);
      const m = r.metric;
      // unit/kind are guessed from the metric name; the sleep-quality names are checked first
      const unit = m.includes('odi') ? '/hr' : m.includes('t90') ? '%' : m.includes('frac') || m.includes('efficiency') ? 'frac' :
        (m.includes('deep_min') || m.includes('rem_min') || m.includes('light_min') || m.includes('tst_min')) ? 'min' :
        m.includes('hr') ? 'bpm' : m.includes('spo2') ? '%' : m.includes('sleep_hours') ? 'hours' : m.includes('sleep') ? 'min' : m.includes('calor') ? 'kcal' : m.includes('distance') ? 'm' : m.includes('vo2') ? 'ml/kg/min' : 'count';
      const kind = m.includes('hr') || m.includes('spo2') || m.includes('odi') || m.includes('t90') || m.includes('vo2') ? 'vital' :
        (m.includes('sleep') || m.includes('deep') || m.includes('rem') || m.includes('light') || m.includes('tst') || m.includes('efficiency')) ? 'sleep' : 'activity';
      db.prepare('INSERT OR REPLACE INTO dim_metric VALUES (?,?,?,?,?,?,?,?)').run(m, 'hc', kind, unit, null, null, '', `Health Connect: ${m}`);
    }
  }
  console.log(`  health connect: ${hc.length} facts, ${seen.size} metrics`);
}

// ---------- Weather (Open-Meteo ERA5 at your coords; from weather_fetch.mjs -> raw/weather_local.json) ----------
const wxPath = join(raw, 'weather_local.json');
if (existsSync(wxPath)) {
  console.log('Weather...');
  const wx = JSON.parse(readFileSync(wxPath, 'utf8'));
  dumpRaw('weather_daily', wx);
  const wxMap = {
    daylight_hours: 'weather.daylight_hours', sunshine_hours: 'weather.sunshine_hours',
    shortwave_mj: 'weather.shortwave_mj', cloud_pct: 'weather.cloud_pct',
    temp_c: 'weather.temp_c', precip_mm: 'weather.precip_mm', sun_fraction: 'weather.sun_fraction',
  };
  let wd = 0;
  for (const r of wx) {
    if (!r.date) continue;
    let any = false;
    for (const [key, metric] of Object.entries(wxMap)) {
      const v = num(r[key]);
      if (v != null) { addFact(r.date, 'weather', metric, v); any = true; }
    }
    if (any) wd++;
  }
  console.log(`  weather: ${wd} days`);
}

// ---------- Clinical labs (from raw/labs*.json, copied by hand from lab reports) ----------
db.exec(`DROP TABLE IF EXISTS lab_result;
CREATE TABLE lab_result (date TEXT, panel TEXT, analyte TEXT, value_num REAL, value_text TEXT,
                         unit TEXT, ref_low REAL, ref_high REAL, ref_text TEXT, flag TEXT, source_file TEXT);`);
const labFiles = readdirSync(raw).filter((f) => /^labs.*\.json$/.test(f)).sort();
if (labFiles.length) {
  console.log('Clinical labs...');
  const labs = labFiles.flatMap((f) => JSON.parse(readFileSync(join(raw, f), 'utf8')));
  const lstmt = db.prepare(`INSERT INTO lab_result (date,panel,analyte,value_num,value_text,unit,ref_low,ref_high,ref_text,flag,source_file)
                            VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  const labAnalytes = new Set();
  db.prepare('BEGIN').run();
  for (const r of labs) {
    const vnum = num(r.value);
    lstmt.run(r.date, r.panel ?? null, r.analyte, vnum, (vnum == null ? String(r.value ?? '') : null),
      r.unit ?? null, r.ref_low ?? null, r.ref_high ?? null, r.ref_text ?? null, r.flag ?? null, r.source_file ?? null);
    if (vnum != null) { // numeric labs overlay into fact_daily for trending
      const metric = `lab.${sanitize(r.analyte).toLowerCase()}`;
      addFact(r.date, 'lab', metric, vnum, r.unit ?? null);
      if (!labAnalytes.has(metric)) {
        labAnalytes.add(metric);
        db.prepare('INSERT OR REPLACE INTO dim_metric VALUES (?,?,?,?,?,?,?,?)')
          .run(metric, 'lab', 'lab', r.unit ?? '', r.ref_low ?? null, r.ref_high ?? null, '', r.analyte);
      }
    }
  }
  db.prepare('COMMIT').run();
  console.log(`  lab rows: ${labs.length}, numeric analytes: ${labAnalytes.size}`);
}

// ---------- Clinical events (non-lab: pathology, diagnoses, imaging) ----------
db.exec(`DROP TABLE IF EXISTS clinical_event;
CREATE TABLE clinical_event (date TEXT, category TEXT, title TEXT, detail TEXT, site TEXT, icd10 TEXT, provider TEXT, source_file TEXT);`);
const cePath = join(raw, 'clinical_events.json');
if (existsSync(cePath)) {
  const evs = JSON.parse(readFileSync(cePath, 'utf8'));
  const cstmt = db.prepare('INSERT INTO clinical_event (date,category,title,detail,site,icd10,provider,source_file) VALUES (?,?,?,?,?,?,?,?)');
  db.prepare('BEGIN').run();
  for (const e of evs) cstmt.run(e.date, e.category ?? null, e.title, e.detail ?? null, e.site ?? null, e.icd10 ?? null, e.provider ?? null, e.source_file ?? null);
  db.prepare('COMMIT').run();
  console.log(`  clinical events: ${evs.length}`);
}

// ---------- Note-derived symptom flags (from notes_flags.mjs -> raw/notes_flags.json) ----------
db.exec(`DROP TABLE IF EXISTS note_flag; CREATE TABLE note_flag (date TEXT, category TEXT);`);
const nfPath = join(raw, 'notes_flags.json');
if (existsSync(nfPath)) {
  const flags = JSON.parse(readFileSync(nfPath, 'utf8'));
  const fstmt2 = db.prepare('INSERT INTO note_flag (date,category) VALUES (?,?)');
  db.prepare('BEGIN').run();
  for (const f of flags) { fstmt2.run(f.date, f.category); addFact(f.date, 'note', `note.${f.category}`, 1); }
  db.prepare('COMMIT').run();
  console.log(`  note flags: ${flags.length}`);
}

// ---------- write facts + events ----------
const fstmt = db.prepare('INSERT OR REPLACE INTO fact_daily (date,source,metric,value_num,value_text) VALUES (?,?,?,?,?)');
db.prepare('BEGIN').run();
for (const f of facts) fstmt.run(f.date, f.source, f.metric, f.value_num, f.value_text);
db.prepare('COMMIT').run();

const estmt = db.prepare('INSERT INTO fact_event (ts,date,source,metric,value_num,value_text) VALUES (?,?,?,?,?,?)');
db.prepare('BEGIN').run();
for (const e of events) estmt.run(e.ts, e.date, 'pooplog', e.metric, e.value_num, e.value_text);
db.prepare('COMMIT').run();

// ---------- dim_date spine ----------
const allDates = db.prepare('SELECT min(date) lo, max(date) hi FROM fact_daily').get();
const d0 = new Date(allDates.lo + 'T00:00:00Z'); const d1 = new Date(allDates.hi + 'T00:00:00Z');
const dstmt = db.prepare('INSERT OR IGNORE INTO dim_date (date,year,month,day,dow,iso_week) VALUES (?,?,?,?,?,?)');
db.prepare('BEGIN').run();
for (let t = d0; t <= d1; t.setUTCDate(t.getUTCDate() + 1)) {
  const iso = t.toISOString().slice(0, 10);
  dstmt.run(iso, t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate(), t.getUTCDay(), `${t.getUTCFullYear()}-W${pad(Math.ceil((((t - new Date(Date.UTC(t.getUTCFullYear(),0,1))) / 86400000) + 1) / 7))}`);
}
db.prepare('COMMIT').run();

// ---------- dim_metric catalog ----------
const metrics = [
  [MOOD_METRIC,MOOD_NS,'mood','1-5',1,5,'better','Daily mean mood (5=best..1=worst)'],
  [ENTRY_COUNT_METRIC,MOOD_NS,'meta','count',null,null,'',  'Mood-tracker entries that day'],
  ['emoods.irritability','emoods','mood','0-4',0,4,'worse','eMoods irritability'],
  ['emoods.anxiety','emoods','mood','0-4',0,4,'worse','eMoods anxiety'],
  ['emoods.depressed','emoods','mood','0-4',0,4,'worse','eMoods depressed'],
  ['emoods.elevated','emoods','mood','0-4',0,4,'worse','eMoods elevated/mania'],
  ['emoods.sleep_hours','emoods','sleep','hours',0,24,'',  'eMoods reported sleep hours'],
  ['emoods.menstrual','emoods','event','0/1',0,1,'',  'Menstrual cycle flag'],
  ['emoods.weight','emoods','vital','units',null,null,'',  'eMoods logged weight'],
  ['pooplog.count','pooplog','gi','count',null,null,'',  'Bowel movements that day'],
  ['pooplog.bristol_mean','pooplog','gi','1-7',1,7,'',  'Mean Bristol stool type'],
  ['pooplog.blood_any','pooplog','gi','0/1',0,1,'worse','Any blood that day'],
  ['pooplog.pain_any','pooplog','gi','0/1',0,1,'worse','Any pain that day'],
  ['pooplog.urgent_any','pooplog','gi','0/1',0,1,'worse','Any urgency that day'],
  ['fitbit.steps','fitbit','activity','count',null,null,'',  'Daily steps (intraday sum)'],
  ['fitbit.calories','fitbit','activity','kcal',null,null,'',  'Daily calories burned'],
  ['fitbit.distance','fitbit','activity','m',null,null,'',  'Daily distance'],
  ['fitbit.very_active_min','fitbit','activity','min',null,null,'',  'Very active minutes'],
  ['fitbit.moderately_active_min','fitbit','activity','min',null,null,'',  'Moderately active minutes'],
  ['fitbit.lightly_active_min','fitbit','activity','min',null,null,'',  'Lightly active minutes'],
  ['fitbit.sedentary_min','fitbit','activity','min',null,null,'worse','Sedentary minutes'],
  ['fitbit.resting_hr','fitbit','vital','bpm',null,null,'',  'Resting heart rate (0-sentinels dropped)'],
  ['fitbit.hr_daily_mean','fitbit','vital','bpm',null,null,'',  'Daily mean HR from intraday samples (conf>0, all wear-time -- not resting)'],
  ['fitbit.sleep_asleep_min','fitbit','sleep','min',null,null,'',  'Minutes asleep (main sleep)'],
  ['fitbit.sleep_awake_min','fitbit','sleep','min',null,null,'worse','Minutes awake during sleep'],
  ['fitbit.sleep_in_bed_min','fitbit','sleep','min',null,null,'',  'Time in bed'],
  ['fitbit.sleep_efficiency','fitbit','sleep','%',0,100,'better','Sleep efficiency'],
  ['fitbit.sleep_latency_min','fitbit','sleep','min',null,null,'worse','Minutes to fall asleep'],
  ['fitbit.weight','fitbit','vital','lb',null,null,'',  'Logged weight'],
  ['fitbit.bmi','fitbit','vital','-',null,null,'',  'Logged BMI'],
  ['saa.sleep_hours','sleepandroid','sleep','hours',0,24,'',  'Sleep as Android sleep duration'],
  ['saa.rating','sleepandroid','sleep','0-5',0,5,'better','Sleep quality rating'],
  ['saa.cycles','sleepandroid','sleep','count',null,null,'',  'Sleep cycles'],
  ['saa.deep_frac','sleepandroid','sleep','frac',0,1,'better','Deep sleep fraction'],
  ['saa.snore','sleepandroid','sleep','-',null,null,'',  'Snore metric (-1 dropped)'],
  ['saa.noise','sleepandroid','sleep','-',null,null,'',  'Noise metric (-1 dropped)'],
  ['strong.volume_kg','strong','training','kg',null,null,'',  'Daily lifting volume (sum weight*reps)'],
  ['strong.sets','strong','training','count',null,null,'',  'Daily working sets'],
  ['strong.workouts','strong','training','count',null,null,'',  'Distinct workouts that day'],
  ['strong.duration_min','strong','training','min',null,null,'',  'Total workout duration'],
  ['weather.daylight_hours','weather','environment','hours',0,24,'',    'Daylight duration (ERA5, local, astronomical)'],
  ['weather.sunshine_hours','weather','environment','hours',0,24,'',    'Actual sunshine hours (ERA5, local)'],
  ['weather.shortwave_mj',  'weather','environment','MJ/m2',0,null,'',  'Shortwave radiation sum (ERA5, local)'],
  ['weather.cloud_pct',     'weather','environment','%',0,100,'worse',  'Cloud cover mean % (ERA5, local)'],
  ['weather.temp_c',        'weather','environment','C',null,null,'',   'Mean air temperature C (ERA5, local)'],
  ['weather.precip_mm',     'weather','environment','mm',0,null,'worse','Precipitation sum mm (ERA5, local)'],
  ['weather.sun_fraction',  'weather','environment','frac',0,1,'better','Actual sun / available daylight (ERA5, local)'],
];
const mstmt = db.prepare('INSERT OR REPLACE INTO dim_metric VALUES (?,?,?,?,?,?,?,?)');
for (const m of metrics) mstmt.run(...m);

// ---------- Canonical coalesced series (precedence by recency; value_text = source that supplied each day) ----------
const canonDefs = [
  { name: 'canon.resting_hr', unit: 'bpm', kind: 'vital', sources: [['hc.hr_min', 1], ['googlefit.hr_min', 1], ['fitbit.resting_hr', 1]] },
  { name: 'canon.sleep_hours', unit: 'hours', kind: 'sleep', sources: [['hc.sleep_hours', 1], ['saa.sleep_hours', 1], ['fitbit.sleep_asleep_min', 1 / 60]] },
  { name: 'canon.steps', unit: 'count', kind: 'activity', sources: [['hc.steps', 1], ['googlefit.steps', 1], ['fitbit.steps', 1]] },
];
const cstmt = db.prepare('INSERT OR REPLACE INTO fact_daily (date,source,metric,value_num,value_text) VALUES (?,?,?,?,?)');
db.prepare('BEGIN').run();
for (const def of canonDefs) {
  const maps = def.sources.map(([m, scale]) => [m, scale, new Map(db.prepare('SELECT date,value_num FROM fact_daily WHERE metric=? AND value_num IS NOT NULL').all(m).map((r) => [r.date, r.value_num]))]);
  const dts = new Set(); for (const [, , mp] of maps) for (const d of mp.keys()) dts.add(d);
  let cnt = 0;
  for (const d of dts) for (const [m, scale, mp] of maps) if (mp.has(d)) { cstmt.run(d, 'canon', def.name, round(mp.get(d) * scale, 2), m); cnt++; break; }
  db.prepare('INSERT OR REPLACE INTO dim_metric VALUES (?,?,?,?,?,?,?,?)').run(def.name, 'canon', def.kind, def.unit, null, null, '', `coalesce: ${def.sources.map((s) => s[0]).join(' > ')}`);
  console.log(`  ${def.name}: ${cnt} days`);
}
db.prepare('COMMIT').run();

// ---------- Activity construct (typed + graded exercise per day; see activity.mjs) ----------
// Reads fact_daily (fitbit/strong/daylio/googlefit/hc) + emoods raw tables, so it runs AFTER
// facts + canon are written. Writes activity_day + adds activity.* rows to fact_daily/dim_metric.
// Uses the fixed per-source z reference in z_reference.json if present (written by harden_z.mjs).
// On the very first build it is absent: activity.mjs then standardizes against the data as it
// stands, and validate.mjs fails until you run harden_z.mjs and build again.
const zRefPath = join(root, 'z_reference.json');
const zref = existsSync(zRefPath) ? JSON.parse(readFileSync(zRefPath, 'utf8')) : null;
console.log('Activity construct...', zref ? `(stored z reference ${zref.definition_hash})` : '(point-in-time z -- run harden_z.mjs)');
const actRows = buildActivityConstruct(db, { round, zref });
console.log(`  activity_day: ${actRows} days`);

// ---------- report ----------
const q = (s) => db.prepare(s).get();
console.log('health.db built at', dbPath);
console.log('fact_daily rows :', q('SELECT count(*) c FROM fact_daily').c);
console.log('fact_event rows :', q('SELECT count(*) c FROM fact_event').c);
console.log('distinct metrics:', q('SELECT count(DISTINCT metric) c FROM fact_daily').c);
console.log('date span       :', allDates.lo, '->', allDates.hi);
console.log('dim_date days   :', q('SELECT count(*) c FROM dim_date').c);
for (const r of db.prepare('SELECT source, count(*) c, count(DISTINCT date) d FROM fact_daily GROUP BY source').all())
  console.log(`  ${r.source.padEnd(8)} ${r.c} facts over ${r.d} days`);
db.close();

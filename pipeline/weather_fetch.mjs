// Pull multi-year daily weather for YOUR coordinates (Open-Meteo ERA5 archive, free, no key) ->
// raw/weather_local.json (build.mjs loads it as weather.*). Why it matters for photoperiod.mjs:
// day length is the same every year on a given date, but actual sunshine, cloud and radiation
// vary from year to year, so weather is what lets an analysis tell "responds to real light"
// apart from "responds to the time of year".
// Coords come from env: LAT_DEG / LON_DEG (required; the script stops if they are missing).
// Date range: from WEATHER_START_DATE (env var, 'YYYY-MM-DD'), else WEATHER_START in
// pipeline/config/settings.mjs, else the first date in health.db's fact_daily; through today.
// The archive runs a few days behind, so the last few days may come back empty.
// Time zone for the daily boundaries: TIME_ZONE in settings.mjs; null = Open-Meteo's 'auto'
// (the zone at your coordinates).
// Usage: node weather_fetch.mjs
import { writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TIME_ZONE, WEATHER_START, requireSetting } from './config/settings.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const daily = ['daylight_duration', 'sunshine_duration', 'shortwave_radiation_sum', 'cloud_cover_mean', 'temperature_2m_mean', 'precipitation_sum'];
const LAT = process.env.LAT_DEG, LON = process.env.LON_DEG;
if (!LAT || !LON) { console.error('set LAT_DEG and LON_DEG env vars to your coordinates'); process.exit(1); }

function firstDataDate() {
  const dbPath = join(here, 'health.db');
  if (!existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return db.prepare('SELECT MIN(date) d FROM fact_daily').get()?.d ?? null; }
  catch { return null; }
  finally { db.close(); }
}
const START = requireSetting('WEATHER_START', process.env.WEATHER_START_DATE || WEATHER_START || firstDataDate());
const END = new Date().toISOString().slice(0, 10);
const TZ = encodeURIComponent(TIME_ZONE ?? 'auto');
const url = `https://archive-api.open-meteo.com/v1/archive?latitude=${LAT}&longitude=${LON}`
  + `&start_date=${START}&end_date=${END}&daily=${daily.join(',')}&timezone=${TZ}`;

const r = await fetch(url);
if (!r.ok) { console.error('HTTP', r.status, await r.text()); process.exit(1); }
const j = await r.json();
const t = j.daily.time;
const rows = t.map((date, i) => ({
  date,
  daylight_hours: j.daily.daylight_duration[i] / 3600,
  sunshine_hours: j.daily.sunshine_duration[i] / 3600,
  shortwave_mj: j.daily.shortwave_radiation_sum[i],
  cloud_pct: j.daily.cloud_cover_mean[i],
  temp_c: j.daily.temperature_2m_mean[i],
  precip_mm: j.daily.precipitation_sum[i],
  // sun_fraction = actual sun / available daylight; the cleanest "how bright was it really" proxy
  sun_fraction: j.daily.daylight_duration[i] > 0 ? j.daily.sunshine_duration[i] / j.daily.daylight_duration[i] : null,
}));
writeFileSync(join(here, 'raw', 'weather_local.json'), JSON.stringify(rows));
const miss = rows.filter((x) => x.temp_c == null || x.sunshine_hours == null).length;
console.log(`wrote ${rows.length} days ${rows[0].date}..${rows[rows.length - 1].date}  (rows missing core fields: ${miss})`);

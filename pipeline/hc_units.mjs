// Probe: prints raw value ranges (SpO2, energy, distance, HR) from the Health Connect export and a
// few recent days of daily totals (the last 3 days in the export), to check units.
// Run from pipeline/: node hc_units.mjs
import { DatabaseSync } from 'node:sqlite';
import { HC_DB } from './paths.mjs';
const db = new DatabaseSync(HC_DB);
const g = (q,...p) => { try { return db.prepare(q).all(...p); } catch(e){ return [{err:e.message}]; } };
console.log('hr parent cols:', db.prepare("PRAGMA table_info(heart_rate_record_table)").all().map(c=>c.name).join(','));
console.log('SpO2 % min/max:', JSON.stringify(g("SELECT min(percentage) lo, max(percentage) hi FROM oxygen_saturation_record_table")[0]));
console.log('energy 1 val:', JSON.stringify(g("SELECT energy FROM total_calories_burned_record_table LIMIT 1")[0]));
console.log('distance 1 val:', JSON.stringify(g("SELECT distance FROM distance_record_table LIMIT 1")[0]));
// the most recent days: the last 3 local dates that have step records (local_date may be text or a number)
const last = g('SELECT MAX(local_date) m FROM steps_record_table')[0]?.m;
const since = typeof last === 'number' ? last - 2
  : typeof last === 'string' ? new Date(Date.parse(last + 'T00:00:00Z') - 2 * 86400000).toISOString().slice(0, 10) : null;
if (since == null) { console.log('\nno step records found, so no recent daily sample.'); process.exit(0); }
console.log(`\nrecent daily sample (from ${since} on):`);
console.log(' steps:', JSON.stringify(g("SELECT local_date, SUM(count) c FROM steps_record_table WHERE local_date>=? GROUP BY local_date", since)));
console.log(' cals :', JSON.stringify(g("SELECT local_date, ROUND(SUM(energy)) e FROM total_calories_burned_record_table WHERE local_date>=? GROUP BY local_date", since)));
console.log(' dist :', JSON.stringify(g("SELECT local_date, ROUND(SUM(distance)) d FROM distance_record_table WHERE local_date>=? GROUP BY local_date", since)));
console.log(' spo2 :', JSON.stringify(g("SELECT local_date, ROUND(AVG(percentage),1) a, MIN(percentage) mn FROM oxygen_saturation_record_table WHERE local_date>=? GROUP BY local_date", since)));
console.log(' hr   :', JSON.stringify(g("SELECT p.local_date, ROUND(AVG(s.beats_per_minute)) a, MIN(s.beats_per_minute) mn, MAX(s.beats_per_minute) mx FROM heart_rate_record_series_table s JOIN heart_rate_record_table p ON s.parent_key=p.row_id WHERE p.local_date>=? GROUP BY p.local_date", since)));

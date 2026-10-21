// Probe: for the main Health Connect tables, prints columns, time range and one sample row.
// Run from pipeline/: node hc_inspect.mjs
import { DatabaseSync } from 'node:sqlite';
import { HC_DB } from './paths.mjs';
const db = new DatabaseSync(HC_DB);
const tabs = ['steps_record_table','heart_rate_record_series_table','oxygen_saturation_record_table','sleep_session_record_table','total_calories_burned_record_table','distance_record_table','exercise_session_record_table'];
const iso = (ms) => ms ? new Date(Number(ms)).toISOString().slice(0,10) : '?';
for (const t of tabs) {
  const cols = db.prepare(`PRAGMA table_info("${t}")`).all().map(c => c.name);
  console.log(`\n### ${t}\n  cols: ${cols.join(', ')}`);
  // find a time-ish column
  const tcol = cols.find(c => /start_time|^time$|epoch|start/i.test(c)) || cols[0];
  try {
    const r = db.prepare(`SELECT min("${tcol}") lo, max("${tcol}") hi FROM "${t}"`).get();
    console.log(`  ${tcol} range: ${iso(r.lo)} -> ${iso(r.hi)}`);
  } catch(e){ console.log('  range err', e.message); }
  const sample = db.prepare(`SELECT * FROM "${t}" LIMIT 1`).get();
  console.log('  sample:', JSON.stringify(sample).slice(0,300));
}

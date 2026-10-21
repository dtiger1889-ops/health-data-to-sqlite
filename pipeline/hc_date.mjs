// Probe: prints sample local_date values from the Health Connect steps table and the last 5 days
// of steps summed by start_time date, to check how dates are stored. Run from pipeline/: node hc_date.mjs
import { DatabaseSync } from 'node:sqlite';
import { HC_DB } from './paths.mjs';
const db = new DatabaseSync(HC_DB);
const r = db.prepare("SELECT local_date, typeof(local_date) t, start_time FROM steps_record_table ORDER BY start_time DESC LIMIT 3").all();
console.log('local_date samples:', JSON.stringify(r));
// derive date from start_time epoch ms
const iso = (ms)=>new Date(Number(ms)).toISOString().slice(0,10);
const recent = db.prepare("SELECT start_time, count FROM steps_record_table ORDER BY start_time DESC LIMIT 3").all();
console.log('recent steps rows (epoch->date):', recent.map(x=>`${iso(x.start_time)}:${x.count}`).join('  '));
// daily steps by epoch-derived date for last few days
const all = db.prepare("SELECT start_time, count FROM steps_record_table").all();
const day = new Map();
for(const x of all){ const d=iso(x.start_time); day.set(d,(day.get(d)||0)+x.count); }
const days=[...day.keys()].sort().slice(-5);
console.log('last 5 days steps (epoch-derived):', days.map(d=>`${d}:${day.get(d)}`).join('  '));

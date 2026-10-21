// Probe: prints the eMoods TOOK value counts, then each medication's taken-day count and date
// range (TOOK = 2 means taken). Run from pipeline/ after a build: node em_med2.mjs
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('health.db');
console.log('TOOK distinct:', JSON.stringify(db.prepare('SELECT TOOK, count(*) n FROM emoods_entry_medication GROUP BY TOOK').all()));
const ed = new Map(db.prepare('SELECT ID, DATE_YYYY_MM_DD d FROM emoods_entry').all().map(r=>[r.ID, r.d]));
const med = new Map(db.prepare('SELECT ID, NAME FROM emoods_medication').all().map(r=>[r.ID, r.NAME]));
// per med: taken (TOOK=2) day count + date range
const rows = db.prepare("SELECT MEDICATION m, ENTRY e, TOOK FROM emoods_entry_medication WHERE TOOK='2'").all();
const byMed = new Map();
for (const r of rows) { const d = ed.get(r.e); if(!d) continue; if(!byMed.has(r.m)) byMed.set(r.m, []); byMed.get(r.m).push(d); }
console.log('\nmed | taken-days | date range');
for (const [m, ds] of [...byMed].sort((a,b)=>b[1].length-a[1].length)) { ds.sort(); console.log(`  ${(med.get(m)||m).padEnd(20)} ${String(ds.length).padStart(4)}  ${ds[0]} -> ${ds[ds.length-1]}`); }

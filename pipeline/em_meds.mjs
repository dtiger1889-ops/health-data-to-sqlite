// Probe: prints the columns of the eMoods medication tables, the medication list and a few
// entry_medication rows. Run from pipeline/ after a build: node em_meds.mjs
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('health.db');
const cols = t => db.prepare(`PRAGMA table_info("${t}")`).all().map(c=>c.name).join(',');
for (const t of ['emoods_medication','emoods_entry_medication','emoods_entry'])
  console.log(t, '->', cols(t));
console.log('\n=== medication list ===');
for (const r of db.prepare('SELECT * FROM emoods_medication').all()) console.log(' ', JSON.stringify(r));
console.log('\n=== entry_medication sample ===');
for (const r of db.prepare('SELECT * FROM emoods_entry_medication LIMIT 5').all()) console.log(' ', JSON.stringify(r));

// Lab viewer. Usage:
//   node lab.mjs                -> list flagged (out-of-range) results
//   node lab.mjs <analyte>      -> trend of one analyte over time (substring match)
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const db = new DatabaseSync(join(dirname(fileURLToPath(import.meta.url)), 'health.db'));
const arg = process.argv.slice(2).join(' ').trim();

if (!arg) {
  console.log('Out-of-range lab results (flagged):');
  const rows = db.prepare("SELECT date,analyte,value_num,unit,ref_low,ref_high,flag FROM lab_result WHERE flag IS NOT NULL ORDER BY date,analyte").all();
  for (const r of rows) console.log(`  ${r.date}  ${r.analyte.padEnd(22)} ${String(r.value_num).padStart(7)} ${(r.unit||'').padEnd(10)} [${r.ref_low ?? ''}-${r.ref_high ?? ''}] ${r.flag}`);
  console.log(`\nAnalytes available (${db.prepare('SELECT count(DISTINCT analyte) c FROM lab_result').get().c}):`);
  console.log('  ' + db.prepare('SELECT DISTINCT analyte FROM lab_result ORDER BY analyte').all().map(r => r.analyte).join(', '));
} else {
  const rows = db.prepare("SELECT date,analyte,value_num,unit,ref_low,ref_high,flag FROM lab_result WHERE analyte LIKE ? ORDER BY analyte,date").all(`%${arg}%`);
  if (!rows.length) { console.log('no analyte matching', arg); }
  let cur = null;
  for (const r of rows) {
    if (r.analyte !== cur) { cur = r.analyte; console.log(`\n${r.analyte} (ref ${r.ref_low ?? ''}-${r.ref_high ?? ''} ${r.unit || ''}):`); }
    console.log(`  ${r.date}  ${String(r.value_num).padStart(8)} ${r.flag ? '  <' + r.flag + '>' : ''}`);
  }
}
db.close();

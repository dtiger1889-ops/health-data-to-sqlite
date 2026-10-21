// Probe: lists every non-empty table in the Health Connect export with its row count.
// Run from pipeline/: node hc_schema.mjs
import { DatabaseSync } from 'node:sqlite';
import { HC_DB } from './paths.mjs';
const db = new DatabaseSync(HC_DB);
const tabs = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
console.log('tables:', tabs.length);
for (const t of tabs) {
  let n = 0; try { n = db.prepare(`SELECT count(*) c FROM "${t.name}"`).get().c; } catch {}
  if (n > 0) console.log(`  ${t.name}  (${n})`);
}

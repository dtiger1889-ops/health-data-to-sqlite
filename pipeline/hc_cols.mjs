// Probe: prints the column names of the Health Connect vo2_max and floors_climbed tables.
// Run from pipeline/: node hc_cols.mjs
import { DatabaseSync } from 'node:sqlite';
import { HC_DB } from './paths.mjs';
const db = new DatabaseSync(HC_DB);
for (const t of ['vo2_max_record_table','floors_climbed_record_table'])
  console.log(t, '->', db.prepare(`PRAGMA table_info("${t}")`).all().map(c=>c.name).join(','));

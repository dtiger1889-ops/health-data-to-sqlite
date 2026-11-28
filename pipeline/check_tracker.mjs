// Check a mood-tracker adapter + config without building the whole database.
//
//   node check_tracker.mjs                         # runs the configured adapter on samples/daylio_sample.json
//   node check_tracker.mjs raw/daylio.json         # runs it on your real export
//   node check_tracker.mjs raw/x.json --db t.db    # also writes the mood tables to t.db for poking at
//
// Prints: the adapter's normalized output (counts, first entries), the daily facts it
// produces, and how each configured activity ROLE resolved against the tag names that
// actually occur in the file -- roles that match nothing are listed so typos surface.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import {
  TRACKER, ACTIVITIES, GROUPS, DOCTOR_CATEGORIES, DRIVER_ROLES, DASHBOARD_SOCIAL, loadAdapter, ingestMood, roleNames, nameMatcher, groupNames,
} from './tracker.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const dbFlag = args.indexOf('--db');
const dbPath = dbFlag >= 0 ? args[dbFlag + 1] : ':memory:';
const input = args.find((a, i) => !a.startsWith('--') && (dbFlag < 0 || i !== dbFlag + 1)) || join(here, 'samples', 'daylio_sample.json');

const adapter = await loadAdapter();
const raw = JSON.parse(readFileSync(resolve(input), 'utf8'));
const n = adapter.normalize(raw);

const db = new DatabaseSync(dbPath);
const dumpRaw = (table, rows) => {
  db.exec(`DROP TABLE IF EXISTS ${table};`);
  if (!rows.length) return;
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  db.exec(`CREATE TABLE ${table} (${cols.map((c) => `"${c}" TEXT`).join(', ')});`);
  const st = db.prepare(`INSERT INTO ${table} VALUES (${cols.map(() => '?').join(',')})`);
  for (const r of rows) st.run(...cols.map((c) => (r[c] == null ? null : String(r[c]))));
};
db.exec('DROP TABLE IF EXISTS fact_daily; CREATE TABLE fact_daily (date TEXT, source TEXT, metric TEXT, value_num REAL, value_text TEXT);');
const fst = db.prepare('INSERT INTO fact_daily VALUES (?,?,?,?,?)');
const addFact = (d, s, m, v, t = null) => fst.run(d, s, m, v, t);

const res = ingestMood(n, { dumpRaw, addFact });
console.log(`adapter '${TRACKER.adapter}' on ${input}`);
console.log(`  contract OK: ${res.entries} entries, ${res.tags} activities, ${res.links} entry-activity links, ${res.moodDays} mood days`);
console.log('  first entries:', JSON.stringify(n.entries.slice(0, 2)));
console.log('\ndaily facts (first 8):');
for (const r of db.prepare('SELECT date, metric, value_num FROM fact_daily ORDER BY date, metric LIMIT 8').all())
  console.log(`  ${r.date}  ${r.metric.padEnd(28)} ${r.value_num}`);

const present = n.tags.map((t) => t.name);
console.log('\nactivity roles (config/mood_tracker.mjs) -> names found in this file:');
const unmatched = [];
for (const role of Object.keys(ACTIVITIES)) {
  const names = roleNames(role);
  const hits = present.filter(nameMatcher(names));
  if (hits.length) console.log(`  ${role.padEnd(16)} ${hits.join(', ')}`);
  else unmatched.push(role);
}
console.log(`  (no match in this file: ${unmatched.join(', ') || 'none'})`);
const roleOfName = present.filter((p) => !Object.keys(ACTIVITIES).some((r) => nameMatcher(roleNames(r))(p)));
console.log(`  activities in the file not mapped to any role: ${roleOfName.join(', ') || 'none'}`);
for (const g of Object.keys(GROUPS)) groupNames(g); // throws on a typo'd role inside GROUPS
for (const roles of Object.values(DOCTOR_CATEGORIES)) for (const r of roles) roleNames(r); // each throws on an unknown role
for (const [r] of DRIVER_ROLES.daily) roleNames(r);
for (const r of [...DRIVER_ROLES.joint, ...DRIVER_ROLES.entry]) roleNames(r);
for (const t of DASHBOARD_SOCIAL) roleNames(t.role);
console.log('  GROUPS, DOCTOR_CATEGORIES, DRIVER_ROLES and DASHBOARD_SOCIAL reference only known roles.');
if (dbPath !== ':memory:') console.log(`\nwrote mood tables + fact_daily to ${dbPath}`);
db.close();

// Checks the activity_day table (see activity.mjs) and build_meta after a build.
// Run AFTER `node build.mjs`:  node validate.mjs   (exits non-zero if any hard check fails)
// The hard checks guard against: an exercise type inferred from device load alone, "no data"
// stored as 0, device sources summed instead of picked, and an unstable z baseline.
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(join(root, 'health.db'));
const g = (s, ...a) => db.prepare(s).get(...a);
const all = (s, ...a) => db.prepare(s).all(...a);

const hard = []; const soft = [];
const fail = (m) => hard.push(m);
const warn = (m) => soft.push(m);

// 0. table exists + non-empty
const tbl = g(`SELECT count(*) c FROM sqlite_master WHERE type='table' AND name='activity_day'`);
if (!tbl.c) { console.error('FAIL: activity_day table missing -- did build.mjs run?'); process.exit(1); }
const n = g('SELECT count(*) c FROM activity_day').c;
if (n === 0) fail('activity_day is empty');

// 1. one row per day (PK guarantees, but assert no date dupes defensively)
const dup = g('SELECT count(*) c FROM (SELECT date FROM activity_day GROUP BY date HAVING count(*)>1)').c;
if (dup) fail(`${dup} duplicate dates in activity_day (one-value-per-day violated)`);

// 2. missing vs zero: load_grade NULL iff no device that day; never 0 when device absent.
const loadNoDevice = g('SELECT count(*) c FROM activity_day WHERE n_load_sources=0 AND load_z IS NOT NULL').c;
if (loadNoDevice) fail(`${loadNoDevice} days have load_z but n_load_sources=0 (fabricated load)`);
const loadGhost = g('SELECT count(*) c FROM activity_day WHERE n_load_sources>0 AND load_z IS NULL').c;
if (loadGhost) fail(`${loadGhost} days have a device source but NULL load_z (lost load)`);
const grade0noDevice = g('SELECT count(*) c FROM activity_day WHERE load_grade=0 AND load_source IS NULL').c;
if (grade0noDevice) fail(`${grade0noDevice} days encode "no device" as grade 0 (missing data stored as zero)`);

// 3. load_raw comes from exactly one source (never summed across devices).
const loadNoSrc = g('SELECT count(*) c FROM activity_day WHERE load_raw IS NOT NULL AND load_source IS NULL').c;
if (loadNoSrc) fail(`${loadNoSrc} days have load_raw without a load_source (provenance lost)`);

// 4. type never inferred from load: intent_type strength/cardio/both only on intent days;
//    'none' only on covered days; day_type 'active_untyped' must NOT be a typed day.
const typeNoIntent = g(`SELECT count(*) c FROM activity_day
  WHERE intent_type IN ('strength','cardio','both') AND strength_intent=0 AND cardio_intent=0`).c;
if (typeNoIntent) fail(`${typeNoIntent} days typed strength/cardio/both with no intent flag`);
const noneUncovered = g(`SELECT count(*) c FROM activity_day WHERE intent_type='none' AND coverage NOT IN ('full','intent_only')`).c;
if (noneUncovered) fail(`${noneUncovered} days labeled intent 'none' on an uncovered day (should be 'unknown')`);
const fabType = g(`SELECT count(*) c FROM activity_day WHERE day_type='active_untyped' AND (strength_intent=1 OR cardio_intent=1)`).c;
if (fabType) fail(`${fabType} 'active_untyped' days actually have a self-report type`);

// 5. enum domains
const badIntent = g(`SELECT count(*) c FROM activity_day WHERE intent_type NOT IN ('strength','cardio','both','none','unknown')`).c;
if (badIntent) fail(`${badIntent} rows with out-of-domain intent_type`);
const badCov = g(`SELECT count(*) c FROM activity_day WHERE coverage NOT IN ('full','intent_only','device_only','none')`).c;
if (badCov) fail(`${badCov} rows with out-of-domain coverage`);
const badGrade = g(`SELECT count(*) c FROM activity_day WHERE load_grade IS NOT NULL AND load_grade NOT IN (0,1,2,3)`).c;
if (badGrade) fail(`${badGrade} rows with out-of-range load_grade`);

// 6. overlay reconciliation: fact_daily activity.* counts match activity_day
const fdTrained = g(`SELECT count(*) c FROM fact_daily WHERE metric='activity.trained'`).c;
const adCovered = g(`SELECT count(*) c FROM activity_day WHERE coverage IN ('full','intent_only')`).c;
if (fdTrained !== adCovered) fail(`overlay mismatch: activity.trained=${fdTrained} but covered days=${adCovered}`);
const fdLoad = g(`SELECT count(*) c FROM fact_daily WHERE metric='activity.load_z'`).c;
const adLoad = g(`SELECT count(*) c FROM activity_day WHERE load_z IS NOT NULL`).c;
if (fdLoad !== adLoad) fail(`overlay mismatch: activity.load_z=${fdLoad} but load days=${adLoad}`);

// 7. z baseline: build must have used z_reference.json (build_meta.z_frozen = 1). Otherwise every
//    z-based result shifts on each rebuild. Fix: build -> harden_z -> build -> validate.
const metaTbl = g(`SELECT count(*) c FROM sqlite_master WHERE type='table' AND name='build_meta'`).c;
if (!metaTbl) fail('build_meta table missing -- activity construct did not stamp provenance (old build.mjs?)');
const meta = metaTbl ? Object.fromEntries(all('SELECT key,value FROM build_meta').map((r) => [r.key, r.value])) : {};
if (metaTbl && meta.z_frozen !== '1')
  fail('z is NOT frozen (build_meta.z_frozen!=1) -- run harden_z.mjs then rebuild; analysis on a moving baseline is non-reproducible');

// --- soft: coverage cliffs / era seams worth eyeballing, not build-breaking ---
const eras = all(`SELECT load_era, count(*) d, min(date) lo, max(date) hi FROM activity_day WHERE load_era IS NOT NULL GROUP BY load_era ORDER BY lo`);
const intentless = g(`SELECT count(*) c FROM activity_day WHERE coverage='device_only'`).c;
if (intentless) warn(`${intentless} device_only days (no self-report instrument -> intent='unknown'; usually days before self-report tracking began)`);

// --- report ---
console.log('--- activity_day summary ---');
console.log(`rows: ${n}`);
console.log(`  z_frozen: ${meta.z_frozen ?? '(no build_meta)'}  ref_hash: ${meta.z_reference_hash || '-'}  ref_built: ${meta.z_reference_built_at || '-'}`);
console.log(`  activity_built_at: ${meta.activity_built_at || '-'}`);
for (const r of all(`SELECT day_type, count(*) c FROM activity_day GROUP BY day_type ORDER BY c DESC`))
  console.log(`  day_type ${String(r.day_type).padEnd(15)} ${r.c}`);
for (const r of all(`SELECT coverage, count(*) c FROM activity_day GROUP BY coverage ORDER BY c DESC`))
  console.log(`  coverage ${String(r.coverage).padEnd(15)} ${r.c}`);
console.log('  load eras (provenance seams):');
for (const r of eras) console.log(`    ${String(r.load_era).padEnd(13)} ${r.d}d  ${r.lo}..${r.hi}`);
for (const m of soft) console.log('  WARN: ' + m);

if (hard.length) {
  console.error('\nVALIDATION FAILED:');
  for (const m of hard) console.error('  FAIL: ' + m);
  db.close();
  process.exit(1);
}
console.log('\nvalidate.mjs: all hard invariants PASS');
db.close();

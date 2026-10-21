// Save the mean/sd of each activity source (fitbit MVPA / googlefit move_min / hc
// active_calories / strong volume_kg) to z_reference.json. build.mjs then standardizes every
// day against these stored values, so a day's load_z / strength_vol_z depends only on its own
// raw value and does not change when new data is added. Each device is standardized separately.
//
// This is a separate step on purpose: re-run it only when you want to reset the baseline
// (for example after adding years of new data). Routine rebuilds should not move it.
//
// FIRST RUN (or after Z_SOURCE_METRICS in activity.mjs changes):
//   node build.mjs        # builds db, standardizing against current data (build_meta.z_frozen=0)
//   node harden_z.mjs     # writes z_reference.json from that build
//   node build.mjs        # rebuilds using the stored reference (z_frozen=1)
//   node validate.mjs     # passes (it fails while z_frozen=0)
// After that, build -> validate is a single pass.
//
// Run: node harden_z.mjs            (reads health.db, writes z_reference.json)
//      node harden_z.mjs --print    (dry run: print the reference, do not write)
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync, existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { computeZReference, zDefinitionHash } from './activity.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const dbPath = join(root, 'health.db');
const outPath = join(root, 'z_reference.json');
const dryRun = process.argv.includes('--print');

if (!existsSync(dbPath)) { console.error('FAIL: health.db not found -- run build.mjs first'); process.exit(1); }
const db = new DatabaseSync(dbPath);

const ref = computeZReference(db);
ref.built_at = new Date().toISOString();
db.close();

// sanity: every source must have a usable scale (non-zero sd, non-empty)
const bad = Object.entries(ref.sources).filter(([, s]) => !s.n || !Number.isFinite(s.sd) || s.sd <= 0);
if (bad.length) { console.error('FAIL: degenerate z scale for ' + bad.map(([k]) => k).join(', ')); process.exit(1); }

console.log(`z_reference (definition_hash ${zDefinitionHash()}, formula ${ref.formula}):`);
for (const [k, s] of Object.entries(ref.sources))
  console.log(`  ${k.padEnd(22)} mean=${s.mean.toFixed(3)} sd=${s.sd.toFixed(3)} n=${s.n}  ${s.lo}..${s.hi}`);

if (dryRun) {
  if (existsSync(outPath)) {
    const cur = JSON.parse(readFileSync(outPath, 'utf8'));
    console.log(`\n(--print) existing z_reference.json hash ${cur.definition_hash}, built ${cur.built_at}`);
  }
  console.log('\n(--print) dry run -- z_reference.json NOT written');
} else {
  writeFileSync(outPath, JSON.stringify(ref, null, 2) + '\n');
  console.log(`\nwrote ${outPath}`);
  console.log('NEXT: re-run `node build.mjs` so the activity scores are recomputed against these fixed reference scales, then `node validate.mjs`.');
}

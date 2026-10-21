// messages_import.mjs -- build the durable messaging tables from a channel-agnostic
// normalized message log (see MESSAGING.md for the contract and per-app adapters:
// Google Voice, iMessage via imessage-exporter, Android SMS XML, WhatsApp, Telegram).
//
// Input:  messages.ndjson -- one JSON object per message:
//           {"ts": ISO8601, "direction": "in"|"out", "counterpart": string, "channel": string}
//         Counterpart ids are re-hashed here (sha256, first 12 hex) so raw identifiers
//         never reach the database even if the adapter passed them through.
//
// Output tables (durable -- build.mjs never drops these):
//   messages_daily       (date, volume, volume_clean)
//   messages_split_daily (date, vol_on, vol_off)     -- only when a target set is supplied
//   messages_split_meta  (built_at, definition_hash, predicate, n_dyads_on, n_dyads_off)
//
// Optional split: pass a second arg, a file with one HASHED counterpart id per line (the
// "on-target" set -- e.g. the people a social hypothesis is about). The predicate string
// stored in messages_split_meta is your own one-line description of how the set was chosen.
// Optional third arg: exclude-list file of hashed ids to drop from volume_clean (e.g.
// counterparts whose conversations moved partway through to a channel you did not export).
//
// Run: node messages_import.mjs path/to/messages.ndjson [on_target_ids.txt] [exclude_ids.txt]

import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const [, , ndjsonPath, onTargetPath, excludePath] = process.argv;
if (!ndjsonPath) {
  console.error('usage: node messages_import.mjs <messages.ndjson> [on_target_ids.txt] [exclude_ids.txt]');
  process.exit(1);
}

const hashId = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 12);
const readIdFile = (p) =>
  new Set(readFileSync(p, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')));

const onTarget = onTargetPath ? readIdFile(onTargetPath) : null;
const excluded = excludePath ? readIdFile(excludePath) : new Set();

// ---- parse the log ----------------------------------------------------------
const daily = new Map();      // date -> { volume, clean, on, off }
const dyads = new Set();
let parsed = 0, skipped = 0;
for (const line of readFileSync(ndjsonPath, 'utf8').split(/\r?\n/)) {
  if (!line.trim()) continue;
  let m;
  try { m = JSON.parse(line); } catch { skipped++; continue; }
  if (!m.ts || !m.direction) { skipped++; continue; }
  const date = String(m.ts).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { skipped++; continue; }
  const id = hashId(m.counterpart ?? 'unknown');
  dyads.add(id);
  const d = daily.get(date) ?? { volume: 0, clean: 0, on: 0, off: 0 };
  d.volume++;
  if (!excluded.has(id)) d.clean++;
  if (onTarget) { if (onTarget.has(id)) d.on++; else d.off++; }
  daily.set(date, d);
  parsed++;
}
if (!parsed) { console.error('no parseable messages found -- check the contract in MESSAGING.md'); process.exit(1); }

// ---- write durable tables ---------------------------------------------------
const db = new DatabaseSync(join(HERE, 'health.db'));
db.exec(`CREATE TABLE IF NOT EXISTS messages_daily (date TEXT PRIMARY KEY, volume INTEGER, volume_clean INTEGER);
DELETE FROM messages_daily;`);
const ins = db.prepare('INSERT INTO messages_daily(date, volume, volume_clean) VALUES (?,?,?)');
const dates = [...daily.keys()].sort();
// dense date range so a zero-message day is a real 0, not a missing row
for (let t = new Date(dates[0] + 'T00:00:00Z'); t <= new Date(dates[dates.length - 1] + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + 1)) {
  const date = t.toISOString().slice(0, 10);
  const d = daily.get(date) ?? { volume: 0, clean: 0, on: 0, off: 0 };
  ins.run(date, d.volume, d.clean);
}

if (onTarget) {
  const defHash = hashId([...onTarget].sort().join(',') + '|' + [...excluded].sort().join(','));
  db.exec(`CREATE TABLE IF NOT EXISTS messages_split_daily (date TEXT PRIMARY KEY, vol_on INTEGER, vol_off INTEGER);
DELETE FROM messages_split_daily;
CREATE TABLE IF NOT EXISTS messages_split_meta (built_at TEXT, definition_hash TEXT, predicate TEXT, n_dyads_on INTEGER, n_dyads_off INTEGER);
DELETE FROM messages_split_meta;`);
  const insS = db.prepare('INSERT INTO messages_split_daily(date, vol_on, vol_off) VALUES (?,?,?)');
  for (let t = new Date(dates[0] + 'T00:00:00Z'); t <= new Date(dates[dates.length - 1] + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + 1)) {
    const date = t.toISOString().slice(0, 10);
    const d = daily.get(date) ?? { on: 0, off: 0 };
    insS.run(date, d.on, d.off);
  }
  db.prepare('INSERT INTO messages_split_meta VALUES (?,?,?,?,?)').run(
    new Date().toISOString(), defHash,
    'user-supplied on-target id set (describe your selection rule here before analysis)',
    [...onTarget].length, dyads.size - [...onTarget].length,
  );
}

console.log(`messages_import: ${parsed} messages (${skipped} skipped) -> messages_daily ${dates[0]}..${dates[dates.length - 1]}, ${dyads.size} counterparts${onTarget ? ', split tables built' : ''}`);

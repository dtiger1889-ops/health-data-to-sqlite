// Dump all free-text notes (mood-tracker entry notes + eMoods NOTE column) to readable files.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const root = dirname(fileURLToPath(import.meta.url));
const out = join(root, 'exports');
const db = new DatabaseSync(join(root, 'health.db'));

// Mood tracker: date | score(5=best..1=worst) | note
const dly = db.prepare("SELECT date, score, note FROM daylio_entry WHERE note IS NOT NULL AND trim(note)!='' ORDER BY date").all();
writeFileSync(join(out, 'notes_daylio.txt'), dly.map((r) => `${r.date} [${r.score}] ${r.note.replace(/\s+/g, ' ').trim()}`).join('\n'));

// eMoods: from raw json, DATE + NOTE
const em = JSON.parse(readFileSync(join(root, 'raw', 'emoods.json'), 'utf8')).entry || [];
const emN = em.filter((r) => (r['NOTE'] || '').trim() !== '').map((r) => `${r['DATE (YYYY-MM-DD)']} ${r['NOTE'].replace(/\s+/g, ' ').trim()}`);
writeFileSync(join(out, 'notes_emoods.txt'), emN.join('\n'));

console.log(`Daylio notes: ${dly.length} -> exports/notes_daylio.txt`);
console.log(`eMoods notes: ${emN.length} -> exports/notes_emoods.txt`);
db.close();

// Shows what the daily mood average hides in the mood-tracker data: notes, days with
// several entries and big swings within a day, mood by hour, and the longest notes.
// Section 5 (Daylio custom numeric trackers) reads the raw Daylio export and only runs
// when the configured adapter is daylio.
// Reads daylio_entry from health.db; prints to stdout, including note text.
// Usage: node daylio_explore.mjs
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { TRACKER } from './tracker.mjs';
const root = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(join(root, 'health.db'));
const e = db.prepare('SELECT date, datetime, score, note FROM daylio_entry').all();

// 1. notes
const withNote = e.filter((r) => r.note && r.note.trim() !== '');
console.log(`Mood-tracker entries: ${e.length} | with non-empty note: ${withNote.length} (${(100 * withNote.length / e.length).toFixed(0)}%)`);

// 2. multi-entry days + intraday mood swing (score 5=best..1=worst)
const byDay = new Map();
for (const r of e) { const d = r.date; if (!byDay.has(d)) byDay.set(d, []); byDay.get(d).push(Number(r.score)); }
const days = [...byDay.values()];
const multi = days.filter((a) => a.length > 1);
const swing2 = multi.filter((a) => Math.max(...a) - Math.min(...a) >= 2);
console.log(`distinct days: ${days.length} | multi-entry days: ${multi.length} (${(100 * multi.length / days.length).toFixed(0)}%) | max entries/day: ${Math.max(...days.map((a) => a.length))}`);
console.log(`multi-entry days with intraday mood swing >=2 points (e.g. "good->awful"): ${swing2.length}`);

// 3. time-of-day mood. The hour is read as UTC from the epoch-ms datetime, so if your
//    export stores true UTC timestamps the hours are shifted from your local time.
const hrMood = Array.from({ length: 24 }, () => []);
for (const r of e) { const t = new Date(Number(r.datetime)); if (isNaN(t)) continue; hrMood[t.getUTCHours()].push(Number(r.score)); }
console.log('\nmean mood (5=best) by hour-of-day:');
console.log(hrMood.map((a, h) => a.length ? `${h}:${(a.reduce((x, y) => x + y, 0) / a.length).toFixed(2)}` : '').filter(Boolean).join('  '));

// 4. longest notes sample
console.log('\n--- 8 longest notes ---');
for (const r of [...withNote].sort((a, b) => b.note.length - a.note.length).slice(0, 8))
  console.log(`  ${r.date} [${r.score}] ${r.note.slice(0, 140).replace(/\s+/g, ' ')}`);

// 5. entries using Daylio custom numeric trackers (scaleValues) in the raw export
const raw = TRACKER.adapter === 'daylio' ? JSON.parse(readFileSync(join(root, 'raw', TRACKER.rawFile), 'utf8')) : { entries: [] };
const withScale = (raw.entries || []).filter((x) => Array.isArray(x.scaleValues) && x.scaleValues.length);
console.log(`\nDaylio entries with scaleValues (custom numeric trackers): ${withScale.length}`);
db.close();

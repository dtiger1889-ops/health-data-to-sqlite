// Event-level look at the Poop PLog bowel log (one row per event, not daily totals):
// notes, time of day, per-year counts, and unusual events.
// Reads pooplog_event from health.db and prints to stdout -- including the text of
// logged notes, so don't paste the output anywhere public.
// Usage: node gut_explore.mjs
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const db = new DatabaseSync(join(dirname(fileURLToPath(import.meta.url)), 'health.db'));
const ev = db.prepare('SELECT * FROM pooplog_event ORDER BY date').all();
const bristol = (t) => Number(String(t).replace(/\D/g, '')) || null;
const qmap = { 'Small': 1, 'Small-Medium': 2, 'Medium': 3, 'Medium-Large': 4, 'Large': 5, 'Very Large': 6 };
const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;

console.log(`events: ${ev.length} | range ${ev[0].date} -> ${ev[ev.length - 1].date}`);
const notes = ev.filter((r) => r.notes && r.notes.trim() !== '');
console.log(`NOTES non-empty: ${notes.length}`);
for (const r of notes.slice(0, 40)) console.log(`  ${r.date} | ${r.type} | ${r.quantity} | "${r.notes}"`);

// ---- time of day ----
console.log('\n=== time-of-day (hour) histogram ===');
const hr = Array(24).fill(0);
for (const r of ev) { const m = (r.date || '').match(/ (\d{2}):/); if (m) hr[+m[1]]++; }
console.log(hr.map((c, h) => `${h}:${c}`).join('  '));

// ---- by year ----
console.log('\n=== by year: events, active days, evt/day, Bristol mean, %loose(>=6), %firm(<=2), urgent%, qty mean ===');
const yr = new Map();
for (const r of ev) { const y = r.date.slice(0, 4), day = r.date.slice(0, 10); if (!yr.has(y)) yr.set(y, { n: 0, days: new Set(), b: [], loose: 0, firm: 0, urg: 0, q: [] }); const o = yr.get(y); o.n++; o.days.add(day); const b = bristol(r.type); if (b) { o.b.push(b); if (b >= 6) o.loose++; if (b <= 2) o.firm++; } if (/urgent/i.test(r.urgency) && !/not/i.test(r.urgency)) o.urg++; if (qmap[r.quantity]) o.q.push(qmap[r.quantity]); }
for (const [y, o] of [...yr].sort()) console.log(`  ${y}  n=${String(o.n).padStart(4)}  days=${String(o.days.size).padStart(3)}  ${(o.n / o.days.size).toFixed(2)}/d  B=${mean(o.b).toFixed(2)}  loose=${(100 * o.loose / o.n).toFixed(1)}%  firm=${(100 * o.firm / o.n).toFixed(1)}%  urg=${(100 * o.urg / o.n).toFixed(1)}%  q=${mean(o.q).toFixed(2)}`);

// ---- anomalous events ----
console.log('\n=== anomalous events (color not plain brown, OR blood/pain Yes, OR Bristol 1/7) ===');
const brownish = new Set(['Brown', 'Medium Brown', 'Dark Brown', 'Light Brown', 'Very Light Brown', '']);
const anom = ev.filter((r) => !brownish.has(r.color) || /yes/i.test(r.blood) || /yes/i.test(r.pain) || bristol(r.type) === 1 || bristol(r.type) === 7);
console.log(`count: ${anom.length}`);
for (const r of anom) console.log(`  ${r.date} | ${r.type} | qty ${r.quantity} | color ${r.color} | blood ${r.blood} | pain ${r.pain} | urg ${r.urgency}${r.notes && r.notes.trim() ? ' | "' + r.notes + '"' : ''}`);
db.close();

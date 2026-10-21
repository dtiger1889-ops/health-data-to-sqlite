// Probe: for each canon.* series, prints day count, date range and which source supplied how
// many days, then the last 5 values. Run from pipeline/ after a build: node canon_check.mjs
import { DatabaseSync } from 'node:sqlite';
const d = new DatabaseSync('health.db');
for (const m of ['canon.resting_hr','canon.sleep_hours','canon.steps']) {
  const r = d.prepare("SELECT count(*) n, min(date) lo, max(date) hi FROM fact_daily WHERE metric=?").get(m);
  console.log(`\n${m}: ${r.n} days  ${r.lo} -> ${r.hi}`);
  for (const p of d.prepare("SELECT value_text src, count(*) n, min(date) lo, max(date) hi FROM fact_daily WHERE metric=? GROUP BY value_text ORDER BY n DESC").all(m))
    console.log(`   from ${p.src.padEnd(22)} ${String(p.n).padStart(4)} days  ${p.lo} -> ${p.hi}`);
}
// sanity: recent resting HR + sleep
console.log('\nrecent canon (last 5 days each):');
for (const m of ['canon.resting_hr','canon.sleep_hours','canon.steps'])
  console.log('  '+m+': '+d.prepare("SELECT date,value_num,value_text FROM fact_daily WHERE metric=? ORDER BY date DESC LIMIT 5").all(m).map(r=>`${r.date.slice(5)}=${r.value_num}(${r.value_text.replace(/\..*/,'')})`).join(' '));

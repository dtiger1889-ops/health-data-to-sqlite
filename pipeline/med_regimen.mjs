// Dosing pattern for ONE medication from the eMoods tables: number of dose days,
// first/last date, a histogram of gaps between dose days, and dose days per year.
// A dose day is an entry where the medication is marked as taken (TOOK = '2').
// Reads health.db (run from the pipeline folder); prints to stdout.
// Usage: node med_regimen.mjs <medId>   (the ID from your emoods_medication table)
import { DatabaseSync } from 'node:sqlite';
const MED = process.argv[2];
if (!MED) { console.error('usage: node med_regimen.mjs <medId>'); process.exit(1); }
const db = new DatabaseSync('health.db');
const ed = new Map(db.prepare('SELECT ID,DATE_YYYY_MM_DD d FROM emoods_entry').all().map(r=>[r.ID,r.d]));
const dates = [...new Set(db.prepare("SELECT ENTRY e FROM emoods_entry_medication WHERE MEDICATION=? AND TOOK='2'").all(MED).map(r=>ed.get(r.e)).filter(Boolean))].sort();
const di = d => Math.round(new Date(d+'T00:00:00Z').getTime()/86400000);
console.log(`dose days: ${dates.length}, ${dates[0]} -> ${dates[dates.length-1]}`);
// gaps between consecutive dosing days
const gaps = [];
for (let i=1;i<dates.length;i++) gaps.push(di(dates[i])-di(dates[i-1]));
const hist = {};
for (const g of gaps) { const k = g>=8?'8+':String(g); hist[k]=(hist[k]||0)+1; }
console.log('gap (days) between consecutive doses -> count:');
console.log('  '+Object.entries(hist).sort((a,b)=>(a[0]==='8+'?99:+a[0])-(b[0]==='8+'?99:+b[0])).map(([k,v])=>`${k}d:${v}`).join('  '));
// per-year dosing days + typical gap
const yr = {};
for (const d of dates){ const y=d.slice(0,4); yr[y]=(yr[y]||0)+1; }
console.log('doses/year:', Object.entries(yr).map(([y,n])=>`${y}:${n}`).join('  '));

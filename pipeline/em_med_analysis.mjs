// Compares taken vs not-taken days for each given eMoods medication id, within the span the
// medication was logged: eMoods symptom averages plus same-day and next-day mood. Descriptive only.
// Run from pipeline/: node em_med_analysis.mjs <medId,medId,...>  (ids from em_meds.mjs)
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('health.db');
const di = d => Math.round(new Date(d+'T00:00:00Z').getTime()/86400000);
const mean = a => a.length ? a.reduce((x,y)=>x+y,0)/a.length : null;
const num = v => { const n=Number(v); return Number.isFinite(n)?n:null; };
// eMoods entry axes
const E = new Map();
for (const r of db.prepare('SELECT ID,DATE_YYYY_MM_DD d,IRRITABILITY i,ANXIETY a,DEPRESSED dep,ELEVATED e,SLEEP s FROM emoods_entry').all())
  E.set(r.ID, {date:r.d, irr:num(r.i), anx:num(r.a), dep:num(r.dep), elev:num(r.e), sleep:num(r.s)});
const mood = new Map(db.prepare("SELECT date,value_num FROM fact_daily WHERE metric='daylio.mood_score' AND value_num IS NOT NULL").all().map(r=>[di(r.date),r.value_num]));
const medName = new Map(db.prepare('SELECT ID,NAME FROM emoods_medication').all().map(r=>[r.ID,r.NAME]));

function analyze(medId) {
  const taken = new Set();
  for (const r of db.prepare("SELECT ENTRY e FROM emoods_entry_medication WHERE MEDICATION=? AND TOOK='2'").all(medId)) taken.add(r.e);
  const takenDates = [...taken].map(e=>E.get(e)?.date).filter(Boolean).sort();
  if (!takenDates.length) return;
  const lo=takenDates[0], hi=takenDates[takenDates.length-1];
  // within-window entries
  const tk=[], nt=[];
  for (const [id,o] of E) { if(o.date<lo||o.date>hi) continue; (taken.has(id)?tk:nt).push(o); }
  const ax = k => `${(mean(tk.map(o=>o[k]).filter(v=>v!=null))??0).toFixed(2)} vs ${(mean(nt.map(o=>o[k]).filter(v=>v!=null))??0).toFixed(2)}`;
  const moodOn = arr => { const v=arr.map(o=>mood.get(di(o.date))).filter(x=>x!=null); return {m:mean(v),n:v.length}; };
  const moodNext = arr => { const v=arr.map(o=>mood.get(di(o.date)+1)).filter(x=>x!=null); return {m:mean(v),n:v.length}; };
  const tkM=moodOn(tk), ntM=moodOn(nt), tkN=moodNext(tk), ntN=moodNext(nt);
  console.log(`\n### ${medName.get(medId)} -- ${tk.length} taken vs ${nt.length} not-taken days, window ${lo}..${hi}`);
  console.log(`  eMoods (taken vs not, 0-4 scale, higher=more):`);
  console.log(`    anxiety   ${ax('anx')}   depressed ${ax('dep')}   elevated ${ax('elev')}   irritability ${ax('irr')}   sleep(hrs) ${ax('sleep')}`);
  console.log(`  Daylio mood (5=best): same-day ${tkM.m?.toFixed(3)} (n=${tkM.n}) vs ${ntM.m?.toFixed(3)} (n=${ntM.n}) | next-day ${tkN.m?.toFixed(3)} vs ${ntN.m?.toFixed(3)}`);
}
// Pass your own medication ids from emoods_medication (comma-separated): node em_med_analysis.mjs <id>,<id>
const ids = (process.argv[2] ?? '').split(',').filter(Boolean);
if (!ids.length) { console.error('usage: node em_med_analysis.mjs <medId,medId,...>'); process.exit(1); }
for (const id of ids) analyze(id);

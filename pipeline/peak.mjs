// Prints the peak of the 90-day rolling mean mood, the latest value and the drop since the peak,
// then quarterly mean mood with a text bar chart. Run from pipeline/ after a build: node peak.mjs
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('health.db');
const rows = db.prepare("SELECT date, value_num v FROM fact_daily WHERE metric='daylio.mood_score' AND value_num IS NOT NULL ORDER BY date").all();
const di = d => Math.round(new Date(d+'T00:00:00Z').getTime()/86400000);
const map = new Map(rows.map(r=>[di(r.date), r.v]));
const idx = rows.map(r=>di(r.date));
const lo=idx[0], hi=idx[idx.length-1];
// 90-day centered rolling mean
const roll=[];
for(let t=lo;t<=hi;t+=7){ // weekly samples
  const w=[]; for(let k=-45;k<=45;k++){ const v=map.get(t+k); if(v!=null)w.push(v); }
  if(w.length>=20) roll.push({date:new Date(t*864e5).toISOString().slice(0,10), v:w.reduce((a,b)=>a+b,0)/w.length, n:w.length});
}
const peak = roll.reduce((m,r)=>r.v>m.v?r:m, roll[0]);
const cur = roll[roll.length-1];
console.log('90-day rolling mood peak:', peak.date, '=', peak.v.toFixed(3));
console.log('current (latest window):', cur.date, '=', cur.v.toFixed(3), '  drop since peak:', (cur.v-peak.v).toFixed(3));
console.log('\nquarterly mean mood:');
const q=new Map();
for(const r of rows){ const Q=r.date.slice(0,4)+' Q'+(Math.floor((+r.date.slice(5,7)-1)/3)+1); if(!q.has(Q))q.set(Q,[]); q.get(Q).push(r.v); }
for(const [k,a] of q){ const m=a.reduce((x,y)=>x+y,0)/a.length; const bar='#'.repeat(Math.max(0, Math.round((m-3.0)*40))); console.log('  '+k+'  '+m.toFixed(2)+'  '+bar); }

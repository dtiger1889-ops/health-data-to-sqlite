// Winter-pattern check: does the winter low in mood look like the published symptom
// pattern of seasonal affective disorder (NIMH winter-pattern list: oversleeping, low
// energy / slowing down, social withdrawal)? Each marker is a monthly anomaly against its
// own year's average; the Dec/Jan/Feb anomalies are scored against the direction that
// pattern predicts. This does not test whether light causes mood changes -- with data from
// one latitude, light and calendar can't be separated.
// Only data from START onward is used: MOOD_START in pipeline/config/settings.mjs (null = all data).
// Activity names for the tag markers come from pipeline/config/mood_tracker.mjs (roles
// overslept, stayed_up_late; group social).
// Reads health.db (run from the pipeline folder); prints to stdout.
// Usage: node season_sad_signature.mjs
import { DatabaseSync } from 'node:sqlite';
import { roleNames, groupNames, nameMatcher, MOOD_METRIC } from './tracker.mjs';
import { MOOD_START } from './config/settings.mjs';
const db=new DatabaseSync('health.db');
const START=MOOD_START ?? '0000-01-01';
const MN=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const mean=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:null;
function metricMap(m){const x=new Map();for(const r of db.prepare("SELECT date,value_num FROM fact_daily WHERE metric=? AND value_num IS NOT NULL AND date>=?").all(m,START))x.set(r.date,r.value_num);return x;}
function tagMap(names){const isIn=nameMatcher(names);const x=new Map();for(const r of db.prepare("SELECT DISTINCT date FROM daylio_entry WHERE date>=?").all(START))x.set(r.date,0);
  for(const r of db.prepare(`SELECT e.date d,t.name n FROM daylio_entry_tag e JOIN daylio_tag t ON t.id=e.tag_id WHERE e.date>=?`).all(START))if(isIn(r.n))x.set(r.d,(x.get(r.d)||0)+1);return x;}
function monthly(map){const byY=new Map();for(const [d,v] of map){const y=+d.slice(0,4),mo=+d.slice(5,7);if(!byY.has(y))byY.set(y,[]);byY.get(y).push({mo,v});}
  const pm=Array.from({length:12},()=>[]);
  for(const [y,arr] of byY){if(arr.length<200)continue;const ym=mean(arr.map(a=>a.v));const mm=Array.from({length:12},()=>[]);for(const a of arr)mm[a.mo-1].push(a.v);for(let i=0;i<12;i++)if(mm[i].length>=10)pm[i].push(mean(mm[i])-ym);}
  return pm.map(a=>({m:a.length?mean(a):null,pos:a.filter(x=>x>0).length,neg:a.filter(x=>x<0).length,n:a.length}));}

// marker: [label, monthly profile, predicted winter direction (+1 = winter HIGH, -1 = winter LOW)]
const M=[
  ['Sleep duration (hypersomnia)', monthly(metricMap('canon.sleep_hours')), +1],
  ['Oversleep tags (overslept/slept-in)', monthly(tagMap(roleNames('overslept'))), +1],
  ['Late-night tag (circadian delay)', monthly(tagMap(roleNames('stayed_up_late'))), +1],
  ['Steps / activity (slowed down)', monthly(metricMap('canon.steps')), -1],
  ['Energy/elevated mood', monthly(metricMap('emoods.elevated')), -1],
  ['Social activity (withdrawal)', monthly(tagMap(groupNames('social'))), -1],
  ['Depression (anchor)', monthly(metricMap('emoods.depressed')), +1],
  ['Mood 1-5 (anchor)', monthly(metricMap(MOOD_METRIC)), -1],
];
console.log('Monthly within-year anomaly (each row = deviation from own yearly avg, data from '+(MOOD_START ?? 'the first day in the database')+' on):\n');
console.log('Marker'.padEnd(36)+MN.map(m=>m.padStart(6)).join(''));
for(const [lbl,p] of M) console.log(lbl.padEnd(36)+p.map(c=>c.m==null?'    . ':((c.m>=0?'+':'')+c.m.toFixed(2)).padStart(6)).join(''));

console.log('\n=== WINTER SIGNATURE SCORECARD (Dec/Jan/Feb vs SAD-predicted direction) ===');
console.log('SAD predicts: oversleep/sleep UP, late-night UP, activity DOWN, energy DOWN, social DOWN, depression UP, mood DOWN\n');
const idx={Dec:11,Jan:0,Feb:1};
for(const [lbl,p,dir] of M){
  const cells=Object.entries(idx).map(([nm,i])=>{const c=p[i];if(c.m==null)return `${nm}:.`;const hit=Math.sign(c.m)===dir;return `${nm}:${(c.m>=0?'+':'')+c.m.toFixed(2)}${hit?'OK':'x '}(${c.pos}/${c.neg})`;});
  // February verdict (winter-pattern depression is often reported to bottom out in late winter)
  const f=p[1];const febHit=f.m!=null&&Math.sign(f.m)===dir;
  console.log(`  ${lbl.padEnd(36)} ${cells.join('  ')}   Feb=${f.m==null?'n/a':febHit?'MATCHES SAD':'against'}`);
}
console.log('\n(OK = month moves in the SAD-predicted direction; x = against. (pos/neg)=# years that month above/below own-year mean.)');
db.close();

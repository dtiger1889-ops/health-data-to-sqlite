// Message volume vs mood: same-day correlation, a lead/lag profile, and a next-day model.
// Run messages_lead.mjs first; it checks whether message bursts come before social days
// at all, without using mood.
// Reads messages_daily (written by messages_import.mjs; not fact_daily, which build.mjs
// rebuilds without the message rows) and mood/eMoods metrics from fact_daily in health.db.
// Writes messages_mood_results.json next to this script.
// Usage: node messages_mood.mjs
//
// What the lead/lag profile can show: if messaging is mostly planning for in-person time,
// the same-day correlation will be weak or even negative (on the day you're out with
// people you text them less) and the association should peak when volume LEADS mood by a
// day or more. So corr(volume[t-k], mood[t]) is estimated across k.
//
// Limits you can't design around: the direction is not identified (a good mood can cause
// more texting just as well); volume is summed over everyone, not per person; it covers
// only the imported channel; tags and mood are self-reported. The next-day model is
// reported as a range between two versions -- one that controls for today's mood (which
// may remove part of the real effect) and one that doesn't (which ignores that mood
// carries over day to day) -- never as a causal estimate.

import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { MOOD_START, MESSAGING_SWITCH_DATE, requireSetting } from './config/settings.mjs';
import fs from 'node:fs';

const HERE = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(join(HERE, 'health.db'));
const q = (s, ...p) => db.prepare(s).all(...p);

const OVERLAP_START = MOOD_START ?? '0000-01-01';  // start of the mood-tracker data to use (null setting = all)
const SWITCH_DATE   = requireSetting('MESSAGING_SWITCH_DATE', MESSAGING_SWITCH_DATE); // messaging export stopped being near-complete (see MESSAGING.md)
const SEED = 20260603, PERM = 5000, BLOCK = 7;
const KMIN = -2, KMAX = 7;            // k>0 = volume LEADS mood; k<0 = volume trails mood

function rng(seed){return function(){seed|=0;seed=(seed+0x6D2B79F5)|0;let t=Math.imul(seed^seed>>>15,1|seed);t=(t+Math.imul(t^t>>>7,61|t))^t;return((t^t>>>14)>>>0)/4294967296;};}

// subtract each year's mean from a Map(date->v)
function deYear(mp){
  const byY={}; for(const [d,v] of mp){ (byY[d.slice(0,4)]??=[]).push(v); }
  const mean={}; for(const y in byY) mean[y]=byY[y].reduce((a,b)=>a+b,0)/byY[y].length;
  const out=new Map(); for(const [d,v] of mp) out.set(d, v-mean[d.slice(0,4)]); return out;
}
function pearson(xs,ys){
  const n=xs.length; if(n<3) return null;
  const mx=xs.reduce((a,b)=>a+b,0)/n, my=ys.reduce((a,b)=>a+b,0)/n;
  let sxy=0,sxx=0,syy=0; for(let i=0;i<n;i++){const a=xs[i]-mx,b=ys[i]-my;sxy+=a*b;sxx+=a*a;syy+=b*b;}
  const d=Math.sqrt(sxx*syy); return d>0 ? sxy/d : null;
}
// block-permutation p for a correlation: shuffle whole-week blocks of x against fixed y
function blockPermP(xs, ys, obs){
  const n=xs.length, blocks=[]; for(let i=0;i<n;i+=BLOCK) blocks.push([i,Math.min(i+BLOCK,n)]);
  const r=rng(SEED); let ge=0;
  for(let p=0;p<PERM;p++){
    const order=blocks.map((_,i)=>i);
    for(let i=order.length-1;i>0;i--){const j=Math.floor(r()*(i+1));[order[i],order[j]]=[order[j],order[i]];}
    const xp=[]; for(const bi of order) for(let k=blocks[bi][0];k<blocks[bi][1];k++) xp.push(xs[k]);
    const c=pearson(xp,ys); if(c!=null && Math.abs(c)>=Math.abs(obs)) ge++;
  }
  return (ge+1)/(PERM+1);
}

// ---- load series ----
function loadMsgs(col, since){ const m=new Map(); for(const r of q(`SELECT date,${col} v FROM messages_daily WHERE date>=? AND ${col} IS NOT NULL`, since)) m.set(r.date,r.v); return m; }
function loadMood(metric, since){ const m=new Map(); for(const r of q(`SELECT date,value_num v FROM fact_daily WHERE metric=? AND date>=? AND value_num IS NOT NULL`, metric, since)) m.set(r.date,r.v); return m; }
const addDays=(d,n)=>{const t=new Date(d+'T00:00:00Z');t.setUTCDate(t.getUTCDate()+n);return t.toISOString().slice(0,10);};

// ---- same-day corr + lead/lag profile: corr(vol[t-k], mood[t]) ----
function leadlag(msgCol, moodMetric, dateFilter, since, label){
  const vol=deYear(new Map([...loadMsgs(msgCol,since)].filter(([d])=>dateFilter(d))));
  const mood=deYear(new Map([...loadMood(moodMetric,since)].filter(([d])=>dateFilter(d))));
  const out={label, msgCol, moodMetric, byK:[]};
  for(let k=KMIN;k<=KMAX;k++){
    const xs=[],ys=[];
    for(const [d,mv] of mood){ const vd=addDays(d,-k); if(vol.has(vd)){ xs.push(vol.get(vd)); ys.push(mv); } }
    const c=pearson(xs,ys);
    out.byK.push({k, n:xs.length, r: c==null?null:+c.toFixed(3), p: (c==null||xs.length<30)?null:+blockPermP(xs,ys,c).toFixed(4)});
  }
  return out;
}

// ---- next-day range: mood[t+1] ~ mood[t] + vol[t] (controlled) and mood[t+1] ~ vol[t] (uncontrolled) ----
function lastCoefOLS(y, cols){ // returns coeff on LAST column via normal equations
  const n=y.length, k=cols.length, X=[]; for(let i=0;i<n;i++){ const row=[1]; for(const c of cols) row.push(c[i]); X.push(row); }
  const p=k+1, XtX=Array.from({length:p},()=>new Array(p).fill(0)), Xty=new Array(p).fill(0);
  for(let i=0;i<n;i++){ for(let a=0;a<p;a++){ Xty[a]+=X[i][a]*y[i]; for(let b=0;b<p;b++) XtX[a][b]+=X[i][a]*X[i][b]; } }
  // gaussian elimination
  for(let c=0;c<p;c++){ let piv=c; for(let r=c+1;r<p;r++) if(Math.abs(XtX[r][c])>Math.abs(XtX[piv][c])) piv=r;
    [XtX[c],XtX[piv]]=[XtX[piv],XtX[c]]; [Xty[c],Xty[piv]]=[Xty[piv],Xty[c]];
    const d=XtX[c][c]||1e-12; for(let r=0;r<p;r++){ if(r===c) continue; const f=XtX[r][c]/d; for(let cc=0;cc<p;cc++) XtX[r][cc]-=f*XtX[c][cc]; Xty[r]-=f*Xty[c]; } }
  return Xty[p-1]/(XtX[p-1][p-1]||1e-12);
}
function arBracket(msgCol, moodMetric, dateFilter, since, label){
  const vol=deYear(new Map([...loadMsgs(msgCol,since)].filter(([d])=>dateFilter(d))));
  const mood=deYear(new Map([...loadMood(moodMetric,since)].filter(([d])=>dateFilter(d))));
  const am=[],pm=[],x=[];
  for(const [d,m0] of mood){ const d1=addDays(d,1); if(mood.has(d1) && vol.has(d)){ am.push(m0); pm.push(mood.get(d1)); x.push(vol.get(d)); } }
  if(am.length<30) return {label, n:am.length, rho:null, ctrl:null, unctrl:null, p:null};
  const rho=lastCoefOLS(pm,[am]);
  const ctrl=lastCoefOLS(pm,[am,x]);          // mood[t+1] ~ mood[t] + vol[t]
  const unctrl=lastCoefOLS(pm,[x]);            // mood[t+1] ~ vol[t]
  // block-perm p on controlled coeff: shuffle x in week-blocks
  const n=am.length, blocks=[]; for(let i=0;i<n;i+=BLOCK) blocks.push([i,Math.min(i+BLOCK,n)]);
  const r=rng(SEED); let ge=0;
  for(let p2=0;p2<PERM;p2++){ const order=blocks.map((_,i)=>i);
    for(let i=order.length-1;i>0;i--){const j=Math.floor(r()*(i+1));[order[i],order[j]]=[order[j],order[i]];}
    const xp=[]; for(const bi of order) for(let k=blocks[bi][0];k<blocks[bi][1];k++) xp.push(x[k]);
    if(Math.abs(lastCoefOLS(pm,[am,xp]))>=Math.abs(ctrl)) ge++; }
  // SD of vol for per-SD interpretation
  const mv=x.reduce((a,b)=>a+b,0)/n, sd=Math.sqrt(x.reduce((a,b)=>a+(b-mv)*(b-mv),0)/n);
  return {label, n, rho:+rho.toFixed(3), ctrl_perSD:+(ctrl*sd).toFixed(3), unctrl_perSD:+(unctrl*sd).toFixed(3), p:+((ge+1)/(PERM+1)).toFixed(4)};
}

const all=()=>true, beforeSwitch=d=>d<SWITCH_DATE;

console.log('=== Message volume <-> mood ===');
console.log(`overlap ${MOOD_START ?? "all mood data"} | within-year demean | block-perm ${PERM} (block ${BLOCK}d, seed ${SEED})`);
console.log('CAVEAT: direction unidentified (good-mood->more-texting equals texting->mood); aggregate single-channel traffic; self-report.\n');

console.log('--- LEAD/LAG profile: corr(volume_clean[t-k], daylio.mood_score[t]).  k>0 = volume LEADS mood (planning) ---');
const ll = leadlag('volume_clean','daylio.mood_score',all,OVERLAP_START,'clean/all');
console.table(ll.byK);
const same = ll.byK.find(r=>r.k===0);
console.log(`SAME-DAY (k=0): r=${same.r} p=${same.p}  <- if messaging is mostly planning for in-person time, expect this to be weak or near zero`);
const peak = ll.byK.filter(r=>r.r!=null).reduce((a,b)=>Math.abs(b.r)>Math.abs(a.r)?b:a);
console.log(`PEAK |r|: k=${peak.k} r=${peak.r} p=${peak.p}  <- if k>0, the association lives in the LEAD (planning), not same-day`);

console.log('\n--- LEAD/LAG profile: pre-switch FULL (near-complete channel) ---');
console.table(leadlag('volume','daylio.mood_score',beforeSwitch,OVERLAP_START,'full/preswitch').byK);

console.log('\n--- AR-bracket next-day: does volume[t] move mood[t+1] beyond persistence? (per-SD of volume) ---');
console.log(JSON.stringify(arBracket('volume_clean','daylio.mood_score',all,OVERLAP_START,'clean/all')));
console.log('  ctrl over-controls if volume routes thru today\'s mood; unctrl ignores persistence. Bracket, not point estimate.');

console.log('\n--- secondary DV: emoods.anxiety (lead/lag, clean) ---');
console.table(leadlag('volume_clean','emoods.anxiety',all,OVERLAP_START,'anx clean/all').byK);

fs.writeFileSync(join(HERE,'messages_mood_results.json'), JSON.stringify({
  config:{OVERLAP_START,SWITCH_DATE,SEED,PERM,BLOCK,KMIN,KMAX},
  leadlag_mood_clean: ll,
  leadlag_mood_preswitch_full: leadlag('volume','daylio.mood_score',beforeSwitch,OVERLAP_START,'full/preswitch'),
  ar_bracket_mood_clean: arBracket('volume_clean','daylio.mood_score',all,OVERLAP_START,'clean/all'),
  leadlag_anxiety_clean: leadlag('volume_clean','emoods.anxiety',all,OVERLAP_START,'anx clean/all')
}, null, 2));
console.log('\nwrote messages_mood_results.json');

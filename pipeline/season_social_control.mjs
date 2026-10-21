// If season_paired.mjs shows anxiety running higher in autumn, does that hold up once social
// activity is accounted for? If autumn is also the busiest social season, the anxiety bump
// could come from social load rather than the season itself. Three checks:
//   (A) is social activity itself higher in autumn?
//   (B) is autumn anxiety still higher on days with no social activity?
//   (C) day-level regression: anxiety ~ autumn, with and without social volume as a control.
// (A) and (B) use years as the statistical unit (within-year comparisons, as in
// season_paired.mjs). (C) treats every day as independent, which they are not, so its
// coefficients are indicative only -- don't read significance into them.
// Reads health.db (run from the pipeline folder); prints to stdout.
// Usage: node season_social_control.mjs
import { DatabaseSync } from 'node:sqlite';
import { groupNames, nameMatcher } from './tracker.mjs';
import { MOOD_START } from './config/settings.mjs';
const db = new DatabaseSync('health.db');
const START = MOOD_START ?? '0000-01-01';  // MOOD_START in pipeline/config/settings.mjs (null = all data)
// activity names come from the GROUPS in pipeline/config/mood_tracker.mjs
const SOCIAL = nameMatcher(groupNames('social'));
const NEWPPL = nameMatcher(groupNames('new_people'));   // stand-in for unfamiliar social settings (should exclude known friends)
const mean = a => a.length ? a.reduce((x,y)=>x+y,0)/a.length : null;
function seasonOf(m){ if(m===12)return['winter',1]; if(m<=2)return['winter',0]; if(m<=5)return['spring',0]; if(m<=8)return['summer',0]; return['autumn',0]; }
function signTestP(k,m){ if(!m)return null; const C=(n,r)=>{let v=1;for(let i=0;i<r;i++)v=v*(n-i)/(i+1);return v;}; let tail=0;const kk=Math.min(k,m-k);for(let i=0;i<=kk;i++)tail+=C(m,i);return Math.min(1,2*tail/2**m);}

// daily anxiety
const anx = new Map();
for (const r of db.prepare("SELECT date,value_num FROM fact_daily WHERE metric='emoods.anxiety' AND value_num IS NOT NULL AND date>=?").all(START))
  anx.set(r.date, r.value_num);
// daily social-tag counts
const socCnt = new Map(), newCnt = new Map();
const tagRows = db.prepare(`SELECT e.date d, t.name n FROM daylio_entry_tag e JOIN daylio_tag t ON t.id=e.tag_id WHERE e.date>=?`).all(START);
for (const r of tagRows){
  if (SOCIAL(r.n)) socCnt.set(r.d,(socCnt.get(r.d)||0)+1);
  if (NEWPPL(r.n)) newCnt.set(r.d,(newCnt.get(r.d)||0)+1);
}
// build day records on the anxiety spine
const days = [];
for (const [date,a] of anx){
  const y0=+date.slice(0,4), mo=+date.slice(5,7);
  const [s,sh]=seasonOf(mo);
  days.push({date, y:y0+sh, season:s, anx:a, soc:socCnt.get(date)||0, np:newCnt.get(date)||0, hasSoc:(socCnt.get(date)||0)>0});
}

// ---- generic within-year season profile for a value accessor ----
function seasonProfile(valOf, label){
  const SEAS=['winter','spring','summer','autumn'];
  const byYS=new Map();
  for (const d of days){ const v=valOf(d); if(v==null)continue; const k=d.y; if(!byYS.has(k))byYS.set(k,{}); (byYS.get(k)[d.season]||=[]).push(v); }
  const years=[...byYS.keys()].sort();
  const cell=new Map();
  for(const y of years){ cell.set(y,{}); for(const s of SEAS){ const arr=byYS.get(y)[s]||[]; cell.get(y)[s]={m:arr.length?mean(arr):null,n:arr.length}; } }
  const anom=new Map();
  for(const y of years){ const g=SEAS.filter(s=>cell.get(y)[s].n>=45); if(g.length<2)continue; const base=mean(g.map(s=>cell.get(y)[s].m)); anom.set(y,{}); for(const s of g)anom.get(y)[s]=cell.get(y)[s].m-base; }
  const prof={}; for(const s of SEAS){ const vs=years.map(y=>anom.get(y)?.[s]).filter(v=>v!==undefined); prof[s]=vs.length?mean(vs):null; }
  const contrast=(sa,sb)=>{ const ds=years.map(y=>{const a=anom.get(y);return(a&&a[sa]!==undefined&&a[sb]!==undefined)?a[sa]-a[sb]:null;}).filter(v=>v!==null); const pos=ds.filter(d=>d>0).length,neg=ds.filter(d=>d<0).length; return{m:mean(ds),pos,neg,p:signTestP(pos,pos+neg),n:ds.length}; };
  const aw=contrast('autumn','winter'), as=contrast('autumn','summer');
  console.log(`\n[${label}] within-year season anomaly (year-level):`);
  console.log(`   AVG  win ${(prof.winter??0).toFixed(2)}  spr ${(prof.spring??0).toFixed(2)}  sum ${(prof.summer??0).toFixed(2)}  aut ${(prof.autumn??0).toFixed(2)}`);
  console.log(`   autumn-summer ${(as.m>=0?'+':'')+as.m.toFixed(3)}  ${as.pos}+/${as.neg}-  p=${as.p?.toFixed(3)}  (n=${as.n} yrs)`);
  console.log(`   autumn-winter ${(aw.m>=0?'+':'')+aw.m.toFixed(3)}  ${aw.pos}+/${aw.neg}-  p=${aw.p?.toFixed(3)}`);
  return {anom, years};
}

console.log('=== (A) Is social activity itself autumn-high? (precondition for the confounder) ===');
seasonProfile(d=>d.anx, 'anxiety');
seasonProfile(d=>d.soc, `social-volume (${groupNames('social').join('/')})`);
seasonProfile(d=>d.np, `new-people proxy (${groupNames('new_people').join('/')})`);

console.log('\n=== (B) Is the autumn anxiety lift present on SOLO (non-social) days? ===');
// per year, autumn-summer anxiety contrast computed separately on social vs solo days
const SEAS=['winter','spring','summer','autumn'];
function contrastSubset(filter,lbl){
  const byYS=new Map();
  for(const d of days){ if(!filter(d))continue; const k=d.y; if(!byYS.has(k))byYS.set(k,{}); (byYS.get(k)[d.season]||=[]).push(d.anx); }
  const years=[...byYS.keys()].sort();
  const diffs=[];
  for(const y of years){ const a=byYS.get(y).autumn||[], s=byYS.get(y).summer||[]; if(a.length>=15&&s.length>=15) diffs.push({y,d:mean(a)-mean(s),na:a.length,ns:s.length}); }
  const pos=diffs.filter(x=>x.d>0).length,neg=diffs.filter(x=>x.d<0).length;
  console.log(`  ${lbl}: autumn-summer anxiety ${(mean(diffs.map(x=>x.d))>=0?'+':'')+mean(diffs.map(x=>x.d)).toFixed(3)}  ${pos}+/${neg}-  p=${signTestP(pos,pos+neg)?.toFixed(3)}  (n=${diffs.length} yrs, gate>=15d/season)`);
  console.log(`     per-year: ${diffs.map(x=>`${x.y}:${(x.d>=0?'+':'')+x.d.toFixed(2)}(${x.na}/${x.ns})`).join('  ')}`);
}
contrastSubset(d=>!d.hasSoc, 'SOLO days  (no social tag)');
contrastSubset(d=>d.hasSoc,  'SOCIAL days(>=1 social tag)');

console.log('\n=== (C) Day-level partial-out: demeaned anxiety ~ autumn + social_volume ===');
// subtract each year's mean from anxiety and social volume, then pooled OLS (days are not independent)
const ym=new Map(); for(const d of days){ (ym.get(d.y)||ym.set(d.y,{a:[],s:[]}).get(d.y)).a.push(d.anx); ym.get(d.y).s.push(d.soc); }
const yMean={}; for(const [y,o] of ym) yMean[y]={a:mean(o.a),s:mean(o.s)};
const X=days.map(d=>({aut:d.season==='autumn'?1:0, soc:d.soc-yMean[d.y].s, y:d.anx-yMean[d.y].a}));
function ols(rows,preds){ // least squares via normal equations, intercept + preds
  const k=preds.length+1, XT=Array.from({length:k},()=>Array(k).fill(0)), XTy=Array(k).fill(0);
  for(const r of rows){ const xs=[1,...preds.map(p=>r[p])]; for(let i=0;i<k;i++){ XTy[i]+=xs[i]*r.y; for(let j=0;j<k;j++)XT[i][j]+=xs[i]*xs[j]; } }
  // gaussian elimination
  const A=XT.map((row,i)=>[...row,XTy[i]]);
  for(let c=0;c<k;c++){ let p=c; for(let r=c+1;r<k;r++)if(Math.abs(A[r][c])>Math.abs(A[p][c]))p=r; [A[c],A[p]]=[A[p],A[c]]; for(let r=0;r<k;r++){ if(r===c)continue; const f=A[r][c]/A[c][c]; for(let cc=c;cc<=k;cc++)A[r][cc]-=f*A[c][cc]; } }
  return A.map((row,i)=>row[k]/row[i][i]?row[k]/row[i][i]:0).map((_,i)=>A[i][k]/A[i][i]);
}
const b1=ols(X,['aut']);          // anx ~ autumn
const b2=ols(X,['aut','soc']);    // anx ~ autumn + social
console.log(`  autumn coef WITHOUT social control: ${(b1[1]>=0?'+':'')+b1[1].toFixed(4)}`);
console.log(`  autumn coef WITH    social control: ${(b2[1]>=0?'+':'')+b2[1].toFixed(4)}   (social coef ${(b2[2]>=0?'+':'')+b2[2].toFixed(4)})`);
console.log(`  -> autumn lift ${Math.abs(b2[1])>=Math.abs(b1[1])*0.8?'SURVIVES':'ATTENUATES'} the social-volume control`);
db.close();

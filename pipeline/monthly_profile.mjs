// Month-by-month profile of every signal (mood, eMoods symptoms, sleep, social tags):
// each value is the month's mean minus that year's own mean, averaged across years. The
// up/down counts say how many years that month sat above/below its year's mean, which is
// the thing to check before trusting any single month.
// Only data from START onward is used (MOOD_START in pipeline/config/settings.mjs; null = all).
// Reads health.db (run from the pipeline folder).
// Usage: node monthly_profile.mjs           prints the table
//        node monthly_profile.mjs --html    also writes exports/monthly_cycle.html
// The HTML captions describe the chart; the year range is computed from the data. Shaded month
// bands come from MONTHLY_PROFILE_BANDS in the settings file (empty = none). The months in the
// sign-consistency list below are starting points; pick the ones your own profile highlights.
import { DatabaseSync } from 'node:sqlite';
import { groupNames, nameMatcher, MOOD_METRIC } from './tracker.mjs';
import { MOOD_START, MONTHLY_PROFILE_BANDS } from './config/settings.mjs';
const db = new DatabaseSync('health.db');
const START=MOOD_START ?? '0000-01-01';
const MN=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
// activity names come from the GROUPS social / new_people in pipeline/config/mood_tracker.mjs
const SOCIAL=nameMatcher(groupNames('social'));
const NEWPPL=nameMatcher(groupNames('new_people'));
const mean=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:null;

function dailyMetric(metric){ const m=new Map(); for(const r of db.prepare("SELECT date,value_num FROM fact_daily WHERE metric=? AND value_num IS NOT NULL AND date>=?").all(metric,START)) m.set(r.date,r.value_num); return m; }
function dailyTagCount(isIn){
  const m=new Map();
  for(const r of db.prepare("SELECT DISTINCT date FROM daylio_entry WHERE date>=?").all(START)) m.set(r.date,0);
  for(const r of db.prepare(`SELECT e.date d,t.name n FROM daylio_entry_tag e JOIN daylio_tag t ON t.id=e.tag_id WHERE e.date>=?`).all(START)) if(isIn(r.n)) m.set(r.d,(m.get(r.d)||0)+1);
  return m;
}
function monthly(map){
  const byYear=new Map();
  for(const [date,v] of map){ const y=+date.slice(0,4),mo=+date.slice(5,7); if(!byYear.has(y))byYear.set(y,[]); byYear.get(y).push({mo,v}); }
  const perMonth=Array.from({length:12},()=>[]);
  for(const [y,arr] of byYear){ if(arr.length<200)continue; const ym=mean(arr.map(a=>a.v)); const mm=Array.from({length:12},()=>[]); for(const a of arr)mm[a.mo-1].push(a.v); for(let i=0;i<12;i++) if(mm[i].length>=10) perMonth[i].push(mean(mm[i])-ym); }
  const out=perMonth.map(a=>({m:a.length?mean(a):null,pos:a.filter(x=>x>0).length,neg:a.filter(x=>x<0).length,n:a.length}));
  out.years=[...byYear].filter(([,arr])=>arr.length>=200).map(([y])=>y); // years that entered the average
  return out;
}
function daylightHours(){
  const lat=Number(process.env.LAT_DEG ?? 40)*Math.PI/180;  // set the LAT_DEG env var to your home latitude (default 40)
  const mids=[15,46,74,105,135,166,196,227,258,288,319,349];
  return mids.map(N=>{ const dec=23.44*Math.PI/180*Math.sin(2*Math.PI/365*(N-81)); const x=-Math.tan(lat)*Math.tan(dec); return (24/Math.PI)*Math.acos(Math.max(-1,Math.min(1,x))); });
}

const sigs=[
  ['Mood(1-5)',monthly(dailyMetric(MOOD_METRIC))],
  ['Anxiety',  monthly(dailyMetric('emoods.anxiety'))],
  ['Depressed',monthly(dailyMetric('emoods.depressed'))],
  ['Elevated', monthly(dailyMetric('emoods.elevated'))],
  ['Social',   monthly(dailyTagCount(SOCIAL))],
  ['NewPeople',monthly(dailyTagCount(NEWPPL))],
];
const dl=daylightHours();
console.log('Within-year-demeaned monthly anomaly (avg across years). Sign = months above(+)/below(-) the year mean.\n');
console.log('Signal     '+MN.map(m=>m.padStart(7)).join(''));
for(const [name,prof] of sigs) console.log(name.padEnd(10)+' '+prof.map(p=>p.m==null?'    .  ':((p.m>=0?'+':'')+p.m.toFixed(2)).padStart(7)).join(''));
console.log('Daylight-h '+dl.map(h=>h.toFixed(1).padStart(7)).join(''));

console.log('\nSign consistency (yrs above/below year-mean):');
const get=n=>sigs.find(s=>s[0].startsWith(n))[1];
const spot=(nm,idx)=>{ const p=get(nm)[idx]; if(p.m==null){console.log(`  ${nm} ${MN[idx]}: no data`);return;} console.log(`  ${nm.padEnd(10)} ${MN[idx]}: ${(p.m>=0?'+':'')+p.m.toFixed(2)}  (${p.pos} up / ${p.neg} down, n=${p.n})`); };
// every month of every signal
for (const [name] of sigs) for (let i = 0; i < 12; i++) spot(name, i);
db.close();

// ---- HTML chart export (run with --html) ----
if (process.argv.includes('--html')) {
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const yrs = [...new Set(sigs.flatMap(([, prof]) => prof.years))].sort();
  const yrText = yrs.length ? `${yrs.length} year${yrs.length === 1 ? '' : 's'}, ${yrs[0]}${yrs.length > 1 ? '-' + yrs[yrs.length - 1] : ''}, pooled` : 'no full years yet';
  const escT = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const dataOut = { months: MN, daylight: dl, bands: MONTHLY_PROFILE_BANDS.map((b) => [b.from, b.to, b.color]),
    series: sigs.map(([name, prof]) => ({ name, vals: prof.map(p => p.m), pos: prof.map(p => p.pos), neg: prof.map(p => p.neg), n: prof.map(p => p.n) })) };
  const COLORS = { 'Mood(1-5)': '#2e86de', 'Anxiety': '#e74c3c', 'Depressed': '#8e44ad', 'Elevated': '#27ae60', 'Social': '#e67e22', 'NewPeople': '#16a085' };
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Your year, month by month</title><style>
:root{--ink:#1d2733;--mut:#6b7785;--line:#dfe5ec;--bg:#f6f8fa;--card:#fff}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 -apple-system,Segoe UI,Roboto,Arial,sans-serif}
.wrap{max-width:1000px;margin:0 auto;padding:26px 20px 80px}h1{font-size:25px;margin:0 0 4px}
.sub{color:var(--mut);margin:0 0 14px;max-width:760px}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px 20px;margin:14px 0;box-shadow:0 1px 2px rgba(0,0,0,.03)}
.cap{color:var(--mut);font-size:13px;margin:10px 2px 0}.cap b{color:var(--ink)}
.toggles{display:flex;gap:8px;flex-wrap:wrap;margin:6px 0 4px}.tg{border:1px solid var(--line);background:#fff;border-radius:20px;padding:6px 13px;cursor:pointer;font-size:14px;display:flex;align-items:center;gap:7px;user-select:none}
.tg .sw{width:11px;height:11px;border-radius:50%}.tg.off{opacity:.38}svg{display:block;width:100%;height:auto;overflow:visible}
.phase{font-size:13px}.phase span{display:inline-block;padding:2px 8px;border-radius:5px;margin:2px 3px}
</style></head><body><div class="wrap">
<h1>Your year, month by month</h1>
<p class="sub">Every line is a signal shown as <b>deviation from your own yearly average</b> (${yrText}). Above the centre line = that month runs higher than your typical year; below = lower. This is the shape of your annual cycle with life events and year-to-year drift cancelled out. Daylight (grey) is the seasonal reference.</p>
<div class="toggles" id="tg"></div>
${MONTHLY_PROFILE_BANDS.length ? `<div class="phase" style="margin:8px 2px 0">
${MONTHLY_PROFILE_BANDS.map((b) => `<span style="background:${escT(b.color)}">${escT(b.label)}</span>`).join('')}</div>` : ''}
<div class="card"><div id="chart"></div>
<p class="cap"><b>How to read:</b> each colored line is one signal: <b>blue</b> mood, <b>red</b> anxiety, <b>purple</b> depression, <b>orange</b> social activity (toggle the rest above). A point above the centre line means that month usually runs higher than its year's average, below means lower. The grey dashed line is daylight hours; compare where each signal's low sits against the darkest months. Check the up/down year counts from the console output before trusting any single month.</p></div>
<p class="cap" style="margin-top:22px">Generated by <code>pipeline/monthly_profile.mjs --html</code> from <code>health.db</code>. Within-year demeaned; self-reported scales (Daylio mood 1-5, eMoods symptoms 0-4, tag counts). Descriptive only.</p>
</div><script>
const D=${JSON.stringify(dataOut)};const COL=${JSON.stringify(COLORS)};
const NS='http://www.w3.org/2000/svg';const vis={};D.series.forEach(s=>vis[s.name]=['Mood(1-5)','Anxiety','Depressed','Social'].includes(s.name));
function el(t,a){const e=document.createElementNS(NS,t);for(const k in a)e.setAttribute(k,a[k]);return e;}
function draw(){const host=document.getElementById('chart');host.innerHTML='';
 const W=960,H=440,L=46,R=54,T=20,B=34;const act=D.series.filter(s=>vis[s.name]);
 let mx=0.12;for(const s of act)for(const v of s.vals)if(v!=null)mx=Math.max(mx,Math.abs(v));mx=Math.ceil(mx*20)/20;
 const X=i=>L+i/11*(W-L-R);const Y=v=>T+(mx-v)/(2*mx)*(H-T-B);
 const svg=el('svg',{viewBox:'0 0 '+W+' '+H});
 // season shading bands by month index
 const bands=D.bands; // from MONTHLY_PROFILE_BANDS in pipeline/config/settings.mjs
 for(const [a,b,c] of bands){const x0=X(a)-(a>0?(X(1)-X(0))/2:0);const x1=X(b)+(X(1)-X(0))/2;svg.appendChild(el('rect',{x:x0,y:T,width:x1-x0,height:H-T-B,fill:c}));}
 // daylight reference (own scale, right axis)
 const dmin=Math.min(...D.daylight),dmax=Math.max(...D.daylight);const Yd=h=>T+(dmax-h)/(dmax-dmin)*(H-T-B);
 let dp='';D.daylight.forEach((h,i)=>dp+=(i?'L':'M')+X(i).toFixed(1)+' '+Yd(h).toFixed(1)+' ');
 svg.appendChild(el('path',{d:dp,fill:'none',stroke:'#b8c0cc','stroke-width':1.6,'stroke-dasharray':'4 4'}));
 {const dlbl=el('text',{x:W-R+6,y:Yd(dmax)+4,fill:'#9aa4b0','font-size':11});dlbl.textContent='daylight '+dmax.toFixed(0)+'h';svg.appendChild(dlbl);
  const dlo=el('text',{x:W-R+6,y:Yd(dmin)+4,fill:'#9aa4b0','font-size':11});dlo.textContent=dmin.toFixed(0)+'h';svg.appendChild(dlo);}
 // axes
 [-mx,-mx/2,0,mx/2,mx].forEach(v=>{const y=Y(v);svg.appendChild(el('line',{x1:L,y1:y,x2:W-R,y2:y,stroke:v===0?'#c2cad4':'#eef1f4','stroke-width':v===0?1.3:1}));
   const t=el('text',{x:6,y:y+4,fill:'#9aa4b0','font-size':11});t.textContent=(v>0?'+':'')+v.toFixed(2);svg.appendChild(t);});
 D.months.forEach((m,i)=>{const t=el('text',{x:X(i),y:H-B+18,fill:'#6b7785','font-size':12,'text-anchor':'middle'});t.textContent=m;svg.appendChild(t);});
 for(const s of act){const c=COL[s.name]||'#888';let d='';let pen=false;
   s.vals.forEach((v,i)=>{if(v==null){pen=false;return;}d+=(pen?'L':'M')+X(i).toFixed(1)+' '+Y(v).toFixed(1)+' ';pen=true;});
   svg.appendChild(el('path',{d,fill:'none',stroke:c,'stroke-width':2.6}));
   s.vals.forEach((v,i)=>{if(v==null)return;svg.appendChild(el('circle',{cx:X(i),cy:Y(v),r:3,fill:c}));});}
 host.appendChild(svg);}
function tg(){const h=document.getElementById('tg');D.series.forEach(s=>{const b=document.createElement('div');b.className='tg'+(vis[s.name]?'':' off');
  b.innerHTML='<span class="sw" style="background:'+(COL[s.name]||'#888')+'"></span>'+s.name;b.onclick=()=>{vis[s.name]=!vis[s.name];b.classList.toggle('off');draw();};h.appendChild(b);});}
tg();draw();
</script></body></html>`;
  mkdirSync('exports', { recursive: true });
  writeFileSync('exports/monthly_cycle.html', html);
  console.log('\nwrote exports/monthly_cycle.html (' + (html.length / 1024).toFixed(0) + ' KB)');
}

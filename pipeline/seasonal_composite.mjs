// Renders a "composite year" page: all your full years laid over one 365-day calendar to
// show the average shape of the year for mood, the eMoods symptom scores, and sleep.
//
// Every value is a within-year anomaly: the daily value minus that year's own mean (the
// same approach as season_paired.mjs). Anything that drifts slower than a year cancels,
// leaving only position-in-year. The axis unit is "points above/below your yearly
// average", so mood (1-5) and the symptom scales (0-4) can share one axis.
//
// The average-year, per-year and dial charts use full years only (>= FULL_MIN logged
// days); a partial year's mean comes from only some seasons and would skew its anomalies.
// The month x year heatmap shows every year; missing months are left blank.
//
// The captions describe what each chart shows; the year range is computed from the data.
// The first date used is MOOD_START in pipeline/config/settings.mjs (null = all data).
//
// Reads health.db. Output: pipeline/exports/seasonal_composite.html (self-contained).
// Usage: node seasonal_composite.mjs
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { writeFileSync, mkdirSync } from 'node:fs';
import { MOOD_START } from './config/settings.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(join(HERE, 'health.db'));

const START = MOOD_START ?? '0000-01-01';  // first date of mood-tracker data to use (null setting = all)
const SMOOTH_W = 10;               // +/- days -> 21-day circular smoothing window
const FULL_MIN = 300;              // a "full" year needs >= this many logged days
const MONTH_CUM = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334]; // non-leap
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

const SERIES = [
  { metric: 'daylio.mood_score', label: 'Mood',          color: '#2e86de', smin: 1, smax: 5, on: true  },
  { metric: 'emoods.anxiety',    label: 'Anxiety',       color: '#e74c3c', smin: 0, smax: 4, on: true  },
  { metric: 'emoods.depressed',  label: 'Depression',    color: '#8e44ad', smin: 0, smax: 4, on: false },
  { metric: 'emoods.elevated',   label: 'Elevated/energy', color: '#27ae60', smin: 0, smax: 4, on: false },
];

const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const sd = (a) => { if (a.length < 2) return null; const m = mean(a); return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1)); };
// canonical day-of-year on a fixed 365 calendar (Feb 29 folded into Feb 28)
function canonDoy(mo, day) { if (mo === 2 && day === 29) return 59; return MONTH_CUM[mo - 1] + day; }

function buildSeries(s) {
  const rows = db.prepare(
    'SELECT date, value_num FROM fact_daily WHERE metric=? AND value_num IS NOT NULL AND date>=? ORDER BY date'
  ).all(s.metric, START);

  // group by year -> [{doy, mo, val}]
  const byYear = new Map();
  for (const r of rows) {
    const y = Number(r.date.slice(0, 4)), mo = Number(r.date.slice(5, 7)), day = Number(r.date.slice(8, 10));
    if (!byYear.has(y)) byYear.set(y, []);
    byYear.get(y).push({ doy: canonDoy(mo, day), mo, val: r.value_num });
  }

  const allYears = [...byYear.keys()].sort();
  const yearMean = {}, yearN = {};
  for (const y of allYears) { yearMean[y] = mean(byYear.get(y).map((d) => d.val)); yearN[y] = byYear.get(y).length; }
  const fullYears = allYears.filter((y) => yearN[y] >= FULL_MIN);

  // ---- per-(year,doy) anomaly points, full years only ----
  // pooled[doy] = [{year, anom}]
  const pooled = Array.from({ length: 366 }, () => []);
  const perYearRaw = {}; // year -> Map(doy -> [anom])
  for (const y of fullYears) {
    perYearRaw[y] = new Map();
    for (const d of byYear.get(y)) {
      const anom = d.val - yearMean[y];
      pooled[d.doy].push({ year: y, anom });
      if (!perYearRaw[y].has(d.doy)) perYearRaw[y].set(d.doy, []);
      perYearRaw[y].get(d.doy).push(anom);
    }
  }

  // circular smoothing helper over a doy->values accessor
  function smoothAt(doy, collect) {
    const acc = [];
    for (let k = -SMOOTH_W; k <= SMOOTH_W; k++) {
      let j = ((doy - 1 + k) % 365 + 365) % 365 + 1; // 1..365
      collect(j, acc);
    }
    return acc;
  }

  // composite: smoothed grand mean + 95% CI band across pooled year-day points
  const composite = [];
  for (let doy = 1; doy <= 365; doy++) {
    const acc = smoothAt(doy, (j, a) => { for (const p of pooled[j]) a.push(p.anom); });
    const m = mean(acc), s = sd(acc), n = acc.length;
    const se = (s != null && n > 0) ? s / Math.sqrt(n) : null;
    composite.push({ doy, mean: m, lo: (m != null && se != null) ? m - 1.96 * se : m, hi: (m != null && se != null) ? m + 1.96 * se : m, n });
  }

  // per-year spaghetti: each year's own circular-smoothed anomaly
  const years = {};
  for (const y of fullYears) {
    const line = [];
    for (let doy = 1; doy <= 365; doy++) {
      const acc = smoothAt(doy, (j, a) => { const v = perYearRaw[y].get(j); if (v) for (const x of v) a.push(x); });
      line.push({ doy, val: acc.length ? mean(acc) : null });
    }
    years[y] = line;
  }

  // monthly anomaly matrix, ALL years (per-year demean over available months)
  const monthly = {};
  for (const y of allYears) {
    const mm = Array.from({ length: 12 }, () => []);
    for (const d of byYear.get(y)) mm[d.mo - 1].push(d.val);
    monthly[y] = mm.map((v) => v.length ? +(mean(v) - yearMean[y]).toFixed(3) : null);
  }

  return {
    metric: s.metric, label: s.label, color: s.color, smin: s.smin, smax: s.smax, on: s.on,
    composite, years, monthly, fullYears, allYears,
    yearMean: Object.fromEntries(allYears.map((y) => [y, +yearMean[y].toFixed(3)])),
    yearN,
  };
}

const data = { smoothW: SMOOTH_W, series: SERIES.map(buildSeries) };
// Sleep duration gets its own panel (hours are not on the 0-4 / 1-5 symptom scale), drawn
// in minutes of within-year deviation. Different sleep trackers report different typical
// totals; working within each year keeps a device switch from showing up as a trend.
data.sleep = buildSeries({ metric: 'canon.sleep_hours', label: 'Sleep duration', color: '#0a8f5b', smin: 5, smax: 9, on: true });
db.close();
// full years actually used, for the page subtitle
const fullYrs = [...new Set(data.series.flatMap((s) => s.fullYears))].sort();
const yrRange = fullYrs.length ? `${fullYrs.length} full year${fullYrs.length === 1 ? '' : 's'} (${fullYrs[0]}${fullYrs.length > 1 ? '-' + fullYrs[fullYrs.length - 1] : ''})` : 'No full years yet';

const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Seasonal composite year -- mood & symptoms</title>
<style>
  :root{--ink:#1d2733;--mut:#6b7785;--line:#dfe5ec;--bg:#f6f8fa;--card:#fff;}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif}
  .wrap{max-width:1080px;margin:0 auto;padding:26px 20px 80px}
  h1{font-size:25px;margin:0 0 4px}
  h2{font-size:19px;margin:34px 0 6px}
  .sub{color:var(--mut);margin:0 0 14px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px 20px;margin:14px 0;box-shadow:0 1px 2px rgba(0,0,0,.03)}
  .cap{color:var(--mut);font-size:13px;margin:8px 2px 0}
  .cap b{color:var(--ink)}
  .toggles{display:flex;gap:8px;flex-wrap:wrap;margin:6px 0 18px}
  .tg{border:1px solid var(--line);background:#fff;border-radius:20px;padding:6px 14px;cursor:pointer;font-size:14px;display:flex;align-items:center;gap:7px;user-select:none}
  .tg .sw{width:11px;height:11px;border-radius:50%}
  .tg.off{opacity:.4}
  svg{display:block;width:100%;height:auto;overflow:visible}
  .hm{display:flex;gap:26px;flex-wrap:wrap}
  .hmcol h3{font-size:14px;margin:0 0 8px;font-weight:600}
  table.heat{border-collapse:collapse;font-size:11px}
  table.heat th{color:var(--mut);font-weight:600;padding:2px 4px}
  table.heat td{width:30px;height:22px;text-align:center;border:1px solid #fff;color:#222;font-variant-numeric:tabular-nums}
  table.heat td.na{background:#eef1f4;color:#c2c8d0}
  .legend{display:flex;align-items:center;gap:6px;color:var(--mut);font-size:12px;margin-top:8px}
  .legend .bar{height:11px;width:120px;border-radius:3px;background:linear-gradient(90deg,#2c6fbb,#e8edf2,#cf3b3b)}
  .foot{color:var(--mut);font-size:12px;margin-top:30px;border-top:1px solid var(--line);padding-top:12px}
</style></head><body><div class="wrap">
<h1>Your composite year</h1>
<p class="sub">${yrRange} collapsed onto one 365-day calendar. Every value is shown as <b>deviation from that year's own average</b>, so life events and year-to-year drift cancel out and only the shape of the year remains. Smoothing window: &plusmn;${SMOOTH_W} days.</p>
<div class="toggles" id="toggles"></div>

<div class="card">
  <h2>1. Average year + confidence band</h2>
  <div id="c-line"></div>
  <p class="cap"><b>How to read:</b> the bold line is the typical year for each signal; the shaded band is the 95% confidence range of that average. Where the band clears the zero line, the seasonal wiggle is reliable, not noise; where it straddles zero, that signal has no reliable season, which is a finding too.</p>
</div>

<div class="card">
  <h2>2. Average year with each individual year behind it</h2>
  <div id="c-spag"></div>
  <p class="cap"><b>How to read:</b> faint thin strands are each single year; the bold line is the average. If a hump shows up in the bold line <i>and</i> most strands lean the same way under it, the pattern repeats every year rather than being carried by one odd year.</p>
</div>

<div class="card">
  <h2>3. The year as a dial</h2>
  <div id="c-radial"></div>
  <p class="cap"><b>How to read:</b> months run clockwise from Jan at the top. The grey ring is your yearly average; the colored loop bows <b>outward</b> where a signal runs high and <b>inward</b> where it runs low. A year is a loop, so this version has no fake seam at New Year. Eye-catching, but read exact values off chart 1.</p>
</div>

<div class="card" style="border-color:#0a8f5b">
  <h2>4. Sleep duration across the year <span style="color:#0a8f5b">&#9632;</span></h2>
  <div id="c-sleep"></div>
  <p class="cap"><b>How to read:</b> each night shown as <b>minutes above/below your own yearly average</b> (so a difference between sleep-tracking devices cancels out). The bold line is the typical year, the shaded band its 95% confidence range, and the faint strands are each individual year. Where the bold line sits above zero, nights in that part of the year run longer than your yearly average; if most strands lean the same way, the pattern repeats every year rather than being carried by one. Measured sleep, not self-report.</p>
</div>

<div class="card">
  <h2>5. Month &times; year heatmap</h2>
  <div class="hm" id="c-heat"></div>
  <div class="legend"><span>below your year's avg</span><span class="bar"></span><span>above</span></div>
  <p class="cap"><b>How to read:</b> one row per year, one column per month, colored by how far that month sat above (red) or below (blue) that year's average. This is the only view that keeps the years separate -- look for a vertical band of the same color repeating down the same month columns. Partial years show blanks for their missing months.</p>
</div>

<p class="foot">Generated by <code>pipeline/seasonal_composite.mjs</code> from <code>health.db</code>. Within-year demeaned; composite/spaghetti/dial use full years only (&ge;${FULL_MIN} logged days). Self-reported scales: Mood 1-5 (Daylio), symptoms 0-4 (eMoods). Descriptive only -- the usual logging-selection caveat on self-tracked mood applies.</p>
</div>
<script>
const DATA = ${JSON.stringify(data)};
const MONTHS = ${JSON.stringify(MONTHS)};
const MCUM = ${JSON.stringify(MONTH_CUM)};
const NS='http://www.w3.org/2000/svg';
const vis = {}; DATA.series.forEach(s=>vis[s.metric]=s.on);
function el(t,a){const e=document.createElementNS(NS,t);for(const k in a)e.setAttribute(k,a[k]);return e;}
function active(){return DATA.series.filter(s=>vis[s.metric]);}

// y-domains (symmetric around 0). Composite/dial use the tight band-based scale so the
// seasonal swing is visible; the spaghetti chart needs the wider per-year scale.
function yDomComposite(){
  let mx=0.15;
  for(const s of active()) for(const p of s.composite){ if(p.hi!=null) mx=Math.max(mx,Math.abs(p.hi),Math.abs(p.lo)); }
  return Math.ceil(mx*20)/20;
}
function yDomSpag(){
  let mx=yDomComposite();
  for(const s of active()) for(const y in s.years) for(const p of s.years[y]) if(p.val!=null) mx=Math.max(mx,Math.abs(p.val));
  return Math.ceil(mx*10)/10;
}
function monthTicks(W,L,R){ // x positions for month starts on a doy axis
  const ticks=[]; for(let m=0;m<12;m++){ const doy=MCUM[m]+1; ticks.push({x:L+(doy-1)/365*(W-L-R*0+0), lbl:MONTHS[m], doy}); } return ticks;
}

function drawLine(spaghetti){
  const host=document.getElementById(spaghetti?'c-spag':'c-line'); host.innerHTML='';
  const W=1000,H=360,L=46,R=14,T=14,B=26;
  const yd=spaghetti?yDomSpag():yDomComposite();
  const X=doy=>L+(doy-1)/364*(W-L-R);
  const Y=v=>T+(yd-v)/(2*yd)*(H-T-B);
  const svg=el('svg',{viewBox:'0 0 '+W+' '+H});
  // grid: month verticals + month labels
  for(let m=0;m<12;m++){const doy=MCUM[m]+1;const x=X(doy);
    svg.appendChild(el('line',{x1:x,y1:T,x2:x,y2:H-B,stroke:'#eef1f4'}));
    const tx=el('text',{x:x+2,y:H-B+16,fill:'#9aa4b0','font-size':11});tx.textContent=MONTHS[m];svg.appendChild(tx);}
  // y gridlines
  [-yd,-yd/2,0,yd/2,yd].forEach(v=>{const y=Y(v);
    svg.appendChild(el('line',{x1:L,y1:y,x2:W-R,y2:y,stroke:v===0?'#c2cad4':'#f0f3f6','stroke-width':v===0?1.2:1}));
    const tx=el('text',{x:4,y:y+4,fill:'#9aa4b0','font-size':11});tx.textContent=(v>0?'+':'')+v.toFixed(1);svg.appendChild(tx);});
  for(const s of active()){
    if(spaghetti){
      for(const yr in s.years){
        let d='';let pen=false;
        for(const p of s.years[yr]){ if(p.val==null){pen=false;continue;} d+=(pen?'L':'M')+X(p.doy).toFixed(1)+' '+Y(p.val).toFixed(1)+' ';pen=true; }
        svg.appendChild(el('path',{d,fill:'none',stroke:s.color,'stroke-width':0.8,opacity:0.22}));
      }
    } else {
      // CI band
      let up='',dn='';
      const pts=s.composite.filter(p=>p.mean!=null);
      pts.forEach(p=>up+=X(p.doy).toFixed(1)+' '+Y(p.hi).toFixed(1)+' L');
      for(let i=pts.length-1;i>=0;i--){const p=pts[i];dn+=X(p.doy).toFixed(1)+' '+Y(p.lo).toFixed(1)+' L';}
      svg.appendChild(el('path',{d:'M'+up+dn.replace(/L$/,'')+'Z',fill:s.color,opacity:0.13,stroke:'none'}));
    }
    // bold mean
    let d='';let pen=false;
    for(const p of s.composite){ if(p.mean==null){pen=false;continue;} d+=(pen?'L':'M')+X(p.doy).toFixed(1)+' '+Y(p.mean).toFixed(1)+' ';pen=true; }
    svg.appendChild(el('path',{d,fill:'none',stroke:s.color,'stroke-width':2.4}));
  }
  host.appendChild(svg);
}

function drawRadial(){
  const host=document.getElementById('c-radial'); host.innerHTML='';
  const S=460,cx=S/2,cy=S/2, r0=70, rMax=S/2-40;
  const yd=yDomComposite();
  const ang=doy=>(-90+(doy-1)/365*360)*Math.PI/180; // Jan top, clockwise
  const rad=v=>r0+(v+yd)/(2*yd)*(rMax-r0);           // zero -> mid ring
  const svg=el('svg',{viewBox:'0 0 '+S+' '+S});
  // rings: zero + +/- yd
  [{v:-yd,c:'#eef1f4'},{v:0,c:'#c2cad4'},{v:yd,c:'#eef1f4'}].forEach(g=>{
    svg.appendChild(el('circle',{cx,cy,r:rad(g.v),fill:'none',stroke:g.c,'stroke-width':g.v===0?1.4:1}));});
  const zt=el('text',{x:cx+3,y:cy-rad(0)+2,fill:'#9aa4b0','font-size':10});zt.textContent='your avg';svg.appendChild(zt);
  // month spokes + labels
  for(let m=0;m<12;m++){const doy=MCUM[m]+1;const a=ang(doy);
    svg.appendChild(el('line',{x1:cx+r0*Math.cos(a),y1:cy+r0*Math.sin(a),x2:cx+rMax*Math.cos(a),y2:cy+rMax*Math.sin(a),stroke:'#f0f3f6'}));
    const la=ang(doy+15);const lr=rMax+16;
    const tx=el('text',{x:cx+lr*Math.cos(la),y:cy+lr*Math.sin(la)+4,fill:'#9aa4b0','font-size':11,'text-anchor':'middle'});tx.textContent=MONTHS[m];svg.appendChild(tx);}
  for(const s of active()){
    let d='';let first=true;
    for(const p of s.composite){ if(p.mean==null)continue; const a=ang(p.doy),rr=rad(p.mean);
      d+=(first?'M':'L')+(cx+rr*Math.cos(a)).toFixed(1)+' '+(cy+rr*Math.sin(a)).toFixed(1)+' ';first=false;}
    d+='Z';
    svg.appendChild(el('path',{d,fill:s.color,'fill-opacity':0.07,stroke:s.color,'stroke-width':2.2}));
  }
  host.appendChild(svg);
}

function heatColor(v,mx){ // diverging blue-white-red
  if(v==null) return null;
  const t=Math.max(-1,Math.min(1,v/mx));
  const lo=[44,111,187],mid=[238,241,244],hi=[207,59,59];
  const a=t<0?mid:mid,b=t<0?lo:hi,f=Math.abs(t);
  const c=a.map((x,i)=>Math.round(x+(b[i]-x)*f));
  return 'rgb('+c[0]+','+c[1]+','+c[2]+')';
}
function drawHeat(){
  const host=document.getElementById('c-heat'); host.innerHTML='';
  for(const s of active()){
    // color scale = max abs monthly anomaly across this series
    let mx=0.1; for(const y in s.monthly) for(const v of s.monthly[y]) if(v!=null) mx=Math.max(mx,Math.abs(v));
    const col=document.createElement('div');col.className='hmcol';
    const h3=document.createElement('h3');h3.innerHTML='<span style="color:'+s.color+'">&#9632;</span> '+s.label;col.appendChild(h3);
    const tbl=document.createElement('table');tbl.className='heat';
    let head='<tr><th></th>'+MONTHS.map(m=>'<th>'+m[0]+'</th>').join('')+'</tr>';
    let body='';
    for(const y of s.allYears){
      body+='<tr><th>'+y+'</th>';
      for(let m=0;m<12;m++){const v=s.monthly[y][m];
        if(v==null){body+='<td class="na"></td>';}
        else{const bg=heatColor(v,mx);const txt=(Math.abs(v)>=0.05)?(v>0?'+':'')+v.toFixed(1):'';
          const tip=y+' '+MONTHS[m]+': '+((v>0?'+':'')+v.toFixed(2))+' vs year avg';
          body+='<td style="background:'+bg+'" title="'+tip+'">'+txt+'</td>';}
      }
      body+='</tr>';
    }
    tbl.innerHTML=head+body;col.appendChild(tbl);host.appendChild(col);
  }
}

function drawSleep(){
  const host=document.getElementById('c-sleep'); if(!host) return; host.innerHTML='';
  const s=DATA.sleep, C=s.color;
  const W=1000,H=320,L=54,R=16,T=16,B=26;
  const pts=s.composite.filter(p=>p.mean!=null);
  let mx=8; // minutes
  for(const p of pts){ mx=Math.max(mx,Math.abs(p.hi*60),Math.abs(p.lo*60)); }
  for(const yr in s.years) for(const p of s.years[yr]) if(p.val!=null) mx=Math.max(mx,Math.abs(p.val*60));
  mx=Math.ceil(mx/5)*5;
  const X=doy=>L+(doy-1)/364*(W-L-R);
  const Y=m=>T+(mx-m)/(2*mx)*(H-T-B); // m in minutes
  const svg=el('svg',{viewBox:'0 0 '+W+' '+H});
  for(let mo=0;mo<12;mo++){const doy=MCUM[mo]+1;const x=X(doy);
    svg.appendChild(el('line',{x1:x,y1:T,x2:x,y2:H-B,stroke:'#eef1f4'}));
    const tx=el('text',{x:x+2,y:H-B+16,fill:'#9aa4b0','font-size':11});tx.textContent=MONTHS[mo];svg.appendChild(tx);}
  [-mx,-mx/2,0,mx/2,mx].forEach(v=>{const y=Y(v);
    svg.appendChild(el('line',{x1:L,y1:y,x2:W-R,y2:y,stroke:v===0?'#c2cad4':'#f0f3f6','stroke-width':v===0?1.2:1}));
    const tx=el('text',{x:4,y:y+4,fill:'#9aa4b0','font-size':11});tx.textContent=(v>0?'+':'')+Math.round(v)+'m';svg.appendChild(tx);});
  // per-year spaghetti
  for(const yr in s.years){ let d='',pen=false;
    for(const p of s.years[yr]){ if(p.val==null){pen=false;continue;} d+=(pen?'L':'M')+X(p.doy).toFixed(1)+' '+Y(p.val*60).toFixed(1)+' ';pen=true; }
    svg.appendChild(el('path',{d,fill:'none',stroke:C,'stroke-width':0.8,opacity:0.20})); }
  // CI band
  let up='',dn='';
  pts.forEach(p=>up+=X(p.doy).toFixed(1)+' '+Y(p.hi*60).toFixed(1)+' L');
  for(let i=pts.length-1;i>=0;i--){const p=pts[i];dn+=X(p.doy).toFixed(1)+' '+Y(p.lo*60).toFixed(1)+' L';}
  svg.appendChild(el('path',{d:'M'+up+dn.replace(/L$/,'')+'Z',fill:C,opacity:0.13,stroke:'none'}));
  // bold mean
  let d='',pen=false;
  for(const p of s.composite){ if(p.mean==null){pen=false;continue;} d+=(pen?'L':'M')+X(p.doy).toFixed(1)+' '+Y(p.mean*60).toFixed(1)+' ';pen=true; }
  svg.appendChild(el('path',{d,fill:'none',stroke:C,'stroke-width':2.6}));
  // annotate the peak (max composite month)
  let pk=pts[0]; for(const p of pts) if(p.mean>pk.mean) pk=p;
  const px=X(pk.doy),py=Y(pk.mean*60);
  svg.appendChild(el('circle',{cx:px,cy:py,r:3.5,fill:C}));
  const lab=el('text',{x:px-6,y:py-8,fill:C,'font-size':12,'font-weight':600,'text-anchor':'end'});
  lab.textContent='+'+Math.round(pk.mean*60)+' min';svg.appendChild(lab);
  host.appendChild(svg);
}
function renderAll(){drawLine(false);drawLine(true);drawRadial();drawHeat();drawSleep();}
function buildToggles(){
  const host=document.getElementById('toggles');
  DATA.series.forEach(s=>{
    const b=document.createElement('div');b.className='tg'+(vis[s.metric]?'':' off');
    b.innerHTML='<span class="sw" style="background:'+s.color+'"></span>'+s.label;
    b.onclick=()=>{vis[s.metric]=!vis[s.metric];b.classList.toggle('off');renderAll();};
    host.appendChild(b);
  });
}
buildToggles();renderAll();
</script></body></html>`;

mkdirSync(join(HERE, 'exports'), { recursive: true });
const out = join(HERE, 'exports', 'seasonal_composite.html');
writeFileSync(out, html);
console.log('wrote', out, '(' + (html.length / 1024).toFixed(0) + ' KB)');
for (const s of data.series) {
  const aut = s.composite.filter((p) => p.doy >= 244 && p.doy <= 334).map((p) => p.mean); // Sep-Nov
  console.log(`  ${s.label}: full years ${s.fullYears.join(',')} | autumn composite mean ${mean(aut).toFixed(3)}`);
}
{ // sleep panel check: peak vs trough in minutes of within-year deviation
  const c = data.sleep.composite.filter((p) => p.mean != null);
  let pk = c[0], lo = c[0];
  for (const p of c) { if (p.mean > pk.mean) pk = p; if (p.mean < lo.mean) lo = p; }
  console.log(`  Sleep duration: full years ${data.sleep.fullYears.join(',')} | peak +${(pk.mean * 60).toFixed(0)}min (doy ${pk.doy}) / trough ${(lo.mean * 60).toFixed(0)}min (doy ${lo.doy})`);
}

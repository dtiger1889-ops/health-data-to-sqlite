// Does a burst of messaging come BEFORE a day tagged with a social activity in the mood
// tracker? This is the check to run before any messaging-vs-mood analysis: if bursts don't
// lead social days, the idea that texting is planning for in-person time has nothing to
// stand on, and messages_mood.mjs can't rescue it. Mood is not used here at all.
// Reads messages_daily (written by messages_import.mjs) and the social tags from
// fact_daily in health.db. Writes messages_lead_results.json next to this script.
// Usage: node messages_lead.mjs
//
// Choices that keep the result from fooling you:
//  - a burst is measured against a trailing baseline (z-score vs the previous ROLL days),
//    not an absolute count, so years with more or less messaging overall don't read as bursts
//  - the whole lead profile k = 1..7 days is reported, not just the best-looking k
//  - the same test runs separately on odd and even years; a real lead should show in both
//  - the count of usable days is printed before any rate
//  - the day-by-day profile gets a permutation band from a fixed random seed (reproducible)
//  - limits: this compares ANY burst with ANY social tag (no per-person data), covers only
//    the one messaging channel you imported, and the tags are self-reported

import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { MOOD_START, MESSAGING_SWITCH_DATE, requireSetting } from './config/settings.mjs';
import { groupMetrics, sqlIn } from './tracker.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(join(HERE, 'health.db'));
const q = (s, ...p) => db.prepare(s).all(...p);

// ---- config ----
const OVERLAP_START = MOOD_START ?? '0000-01-01';  // start of the mood-tracker data to use (null setting = all)
const SWITCH_DATE   = requireSetting('MESSAGING_SWITCH_DATE', MESSAGING_SWITCH_DATE); // messaging export stopped being near-complete (see MESSAGING.md)
const ROLL = 60;                        // trailing-baseline window (days) for burst z-score
const Z_BURST = 1.0;                    // burst = volume z >= this vs trailing ROLL days
const KMAX = 7;                         // longest lead tested, in days
const SEED = 20260603;                  // fixed seed so permutation results are reproducible

// ---- deterministic RNG (mulberry32) ----
function rng(seed){let a=seed>>>0;return()=>{a|=0;a=a+0x6D2B79F5|0;let t=Math.imul(a^a>>>15,1|a);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296;};}

// ---- load the daily message series ----
// Two variants: volume_clean drops the conversations on the exclude list in
// messages_import.mjs (ones whose coverage is unreliable) and is used for the main window;
// volume keeps everything and is used for the window before SWITCH_DATE, when the export
// was near-complete and nothing needs dropping.
// Read messages_daily, not fact_daily: build.mjs rebuilds fact_daily without the message
// rows, so reading them from there silently gives empty values.
const rows = q(`SELECT date, volume, volume_clean FROM messages_daily WHERE date >= ? ORDER BY date`, OVERLAP_START);
const dateIdx = new Map(rows.map((r,i)=>[r.date,i]));

// social days: any activity in the social_core group (pipeline/config/mood_tracker.mjs) logged that day
const SOCIAL_CORE = groupMetrics('social_core');
const tagRows = q(
  `SELECT DISTINCT date FROM fact_daily
   WHERE metric IN (${sqlIn(SOCIAL_CORE)}) AND value_num >= 1 AND date >= ?
   ORDER BY date`, ...SOCIAL_CORE, OVERLAP_START);
const tagSet = new Set(tagRows.map(r=>r.date));

// ---- burst detector: z-score of volume against the trailing ROLL days ----
// z[i] = (v[i] - mean(prev ROLL)) / sd(prev ROLL). Burst if z >= Z_BURST and v>0.
// Uses ONLY days before i (no look-ahead). A day needs >= ROLL/2 observed prior days ("warm").
function burstFlags(series){
  const n = series.length, burst = new Array(n).fill(null), warm = new Array(n).fill(false);
  for (let i=0;i<n;i++){
    const lo = Math.max(0, i-ROLL);
    const window = series.slice(lo, i).filter(v=>v!=null);
    if (window.length < ROLL/2){ continue; } // not warm -> excluded from analysis
    warm[i]=true;
    const m = window.reduce((a,b)=>a+b,0)/window.length;
    const sd = Math.sqrt(window.reduce((a,b)=>a+(b-m)*(b-m),0)/window.length) || 1e-9;
    const v = series[i];
    burst[i] = (v!=null && v>0 && (v-m)/sd >= Z_BURST) ? 1 : 0;
  }
  return {burst, warm};
}

function arr(col){ return rows.map(r=>r[col]); }

// ---- main test: among tagged days with a usable lookback, fraction with a burst in [t-k, t-1] ----
// base rate = same computation over ALL warm days (matched k-window) -> lift = P(burst|tag)/baseRate.
function gate(series, label, dateFilter){
  const {burst, warm} = burstFlags(series);
  const n = series.length;
  // eligibility: day i is analyzable at horizon k if days i-1..i-k are all warm (contiguous lookback)
  const lookbackOK = (i,k)=>{ if(i-k<0) return false; for(let j=1;j<=k;j++){ if(!warm[i-j]) return false; } return true; };
  const hasBurst = (i,k)=>{ for(let j=1;j<=k;j++){ if(burst[i-j]===1) return true; } return false; };

  // funnel (at k=KMAX, the strictest lookback)
  const inWin = i => dateFilter(rows[i].date);
  const tagDays = [...Array(n).keys()].filter(i=>tagSet.has(rows[i].date) && inWin(i));
  const tagWithLookback = tagDays.filter(i=>lookbackOK(i,KMAX));

  const out = { label, funnel:{ tagged_days_in_window: tagDays.length, with_contiguous_K_lookback: tagWithLookback.length, K: KMAX }, byK: [] };
  for (let k=1;k<=KMAX;k++){
    const tagEl = tagDays.filter(i=>lookbackOK(i,k));
    const allEl = [...Array(n).keys()].filter(i=>inWin(i) && lookbackOK(i,k));
    if (tagEl.length===0 || allEl.length===0){ out.byK.push({k, n_tag:tagEl.length, p_tag:null, base:null, lift:null}); continue; }
    const pTag = tagEl.filter(i=>hasBurst(i,k)).length / tagEl.length;
    const base = allEl.filter(i=>hasBurst(i,k)).length / allEl.length;
    out.byK.push({ k, n_tag: tagEl.length, p_tag:+pTag.toFixed(3), base:+base.toFixed(3), lift: base>0 ? +(pTag/base).toFixed(2) : null });
  }
  return out;
}

// ---- day-relative volume profile around tagged days, with permutation band ----
function profile(series, label, dateFilter){
  const {warm} = burstFlags(series);
  const n = series.length;
  const offs = [-4,-3,-2,-1,0,1,2];
  const tagDays = [...Array(n).keys()].filter(i=>tagSet.has(rows[i].date) && dateFilter(rows[i].date));
  const usable = tagDays.filter(i=> offs.every(o=> i+o>=0 && i+o<n && series[i+o]!=null && warm[i] ));
  const mean = idxs => offs.map(o=> idxs.reduce((a,i)=>a+series[i+o],0)/idxs.length );
  const obs = mean(usable);
  // permutation null: anchor on random non-tag warm days with full offset coverage, fixed seed
  const r = rng(SEED);
  const pool = [...Array(n).keys()].filter(i=> !tagSet.has(rows[i].date) && warm[i] && offs.every(o=> i+o>=0 && i+o<n && series[i+o]!=null));
  const B=2000, sims=[];
  for (let b=0;b<B;b++){
    const pick=[]; for(let s=0;s<usable.length;s++) pick.push(pool[Math.floor(r()*pool.length)]);
    sims.push(mean(pick));
  }
  const band = offs.map((_,j)=>{ const col=sims.map(s=>s[j]).sort((a,b)=>a-b); return [col[Math.floor(0.025*B)], col[Math.floor(0.5*B)], col[Math.floor(0.975*B)]]; });
  return { label, n: usable.length, offsets: offs, observed: obs.map(v=>+v.toFixed(1)), null_p2_5: band.map(b=>+b[0].toFixed(1)), null_med: band.map(b=>+b[1].toFixed(1)), null_p97_5: band.map(b=>+b[2].toFixed(1)) };
}

// ---- per-year burst rate check (should not drop sharply at SWITCH_DATE) ----
function eraBurstRates(series){
  const {burst, warm} = burstFlags(series);
  const eras = {};
  rows.forEach((r,i)=>{ if(!warm[i]||burst[i]==null) return; const y=r.date.slice(0,4); (eras[y]??=[0,0]); eras[y][0]+=burst[i]; eras[y][1]++; });
  return Object.fromEntries(Object.entries(eras).map(([y,[b,n]])=>[y, n?+(b/n).toFixed(3):null]));
}

// ============ RUN ============
const isOdd  = d => (+d.slice(0,4))%2===1;
const isEven = d => (+d.slice(0,4))%2===0;
const all    = () => true;
const beforeSwitch  = d => d < SWITCH_DATE;

console.log('=== Prerequisite check: does a message burst LEAD a Daylio social tag? (mood not used) ===');
console.log(`overlap from ${MOOD_START ?? "the first mood entry"} | burst = volume z>=${Z_BURST} vs trailing ${ROLL}d | seed ${SEED}`);
console.log('ESTIMAND CAVEAT: aggregate "ANY burst vs ANY social_core tag" (this table has no per-contact data);');
console.log('  measures the captured channel traffic, NOT "communication" (single-channel). Tags are self-reported (good-mood biased).');

console.log('\n--- detector sanity: per-year burst rate on volume_clean (should NOT cliff at SWITCH_DATE) ---');
console.log(JSON.stringify(eraBurstRates(arr('volume_clean'))));

console.log('\n--- Lead check: headline result, volume_clean, full overlap ---');
const gAll = gate(arr('volume_clean'), 'clean/all', all);
console.log('funnel:', JSON.stringify(gAll.funnel));
console.table(gAll.byK);

console.log('\n--- Lead check, split-year repeat: odd years (settings chosen here) vs even years (independent confirmation), volume_clean ---');
console.table(gate(arr('volume_clean'),'clean/odd', isOdd).byK);
console.table(gate(arr('volume_clean'),'clean/even', isEven).byK);

console.log('\n--- Lead check, confirmation: before SWITCH_DATE, full volume (so the volume_clean filter cannot bias it) ---');
const gPre = gate(arr('volume'), 'full/preswitch', beforeSwitch);
console.log('funnel:', JSON.stringify(gPre.funnel));
console.table(gPre.byK);

console.log('\n--- PROFILE: day-relative volume around tagged days (D-4..D+2), _clean, full overlap ---');
const prof = profile(arr('volume_clean'), 'clean/all', all);
console.log(`n tagged anchors with full window: ${prof.n}`);
console.table(prof.offsets.map((o,j)=>({offset:o, observed:prof.observed[j], null_med:prof.null_med[j], null_lo:prof.null_p2_5[j], null_hi:prof.null_p97_5[j]})));
console.log('\nRead: pre-day HUMP above null + D0 below surrounding = planning signature. D0 dip alone is partly a measurement identity');
console.log('(can\'t text who you\'re with); separating texts to the people you met from texts to everyone else needs per-contact data (build the split tables via messages_import.mjs).');

// results as JSON
const fs = await import('node:fs');
fs.writeFileSync(join(HERE,'messages_lead_results.json'), JSON.stringify({
  config:{OVERLAP_START,SWITCH_DATE,ROLL,Z_BURST,KMAX,SEED},
  era_burst_rate_clean: eraBurstRates(arr('volume_clean')),
  gate_clean_all: gAll, gate_clean_odd: gate(arr('volume_clean'),'clean/odd',isOdd),
  gate_clean_even: gate(arr('volume_clean'),'clean/even',isEven), gate_full_preswitch: gPre,
  profile_clean_all: prof
}, null, 2));
console.log('\nwrote messages_lead_results.json');

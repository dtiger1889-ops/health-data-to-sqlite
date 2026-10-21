// On-target vs off-target messaging before social days. Messages are split into two groups
// ("on-target": the conversations you listed in the id file given to messages_import.mjs,
// e.g. the people you tend to meet up with; "off-target": everyone else). If bursts before
// a social day are planning, they should come more from the on-target group than from the
// off-target group. The script measures that difference (on minus off) as a
// difference-in-differences, with a permutation test.
// Requires messages_import.mjs to have been run WITH an on-target id file (it writes
// messages_split_daily and messages_split_meta). Writes messages_split_results.json.
// Usage: node messages_split.mjs
//
// What this can and can't tell you: the mood tracker's social tag doesn't record WHO you
// were with, so both groups share whatever else drives both texting and going out (a good
// mood, say). The result is a sensitivity check that holds only under two assumptions --
// the people you text before a social day are the people you meet, and good mood raises
// texting to both groups equally. Under those, the on-minus-off gap is the number printed.
// It is not an effect size, and it says nothing about any one person.
//
// STEP 0  Day-of-week check. A burst->tag lead could just be the weekly rhythm (text on
//         Thursday/Friday, see people at the weekend). The lead is recomputed within each
//         day of the week; if it doesn't survive, the script stops, because the on/off
//         comparison would only be measuring the calendar.
// GUARD   Before anything runs, the script checks that the split tables exist and aren't
//         empty or zero-filled, and exits with an error if they are. A skipped import
//         otherwise looks the same as "no messages".
// STEP 1  The on-minus-off comparison. The main window is before SWITCH_DATE, when the
//         export was near-complete; the later window is a check: a real effect in one
//         channel should shrink once that channel only captures part of your messaging,
//         and a gap that doesn't shrink points to an artifact. If people simply text more
//         when they feel social, expect a gap near 0; if texting is targeted planning,
//         expect a gap above 0.
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { MOOD_START, MESSAGING_SWITCH_DATE, requireSetting } from './config/settings.mjs';
import { groupMetrics, sqlIn } from './tracker.mjs';
import { writeFileSync } from 'node:fs';

const HERE = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(join(HERE, 'health.db'));
const q = (s, ...p) => db.prepare(s).all(...p);
const one = (s, ...p) => db.prepare(s).get(...p);

// ---- config (keep in step with messages_lead.mjs) ----
const OVERLAP_START = MOOD_START ?? '0000-01-01';  // start of the mood-tracker data to use (null setting = all)
const SWITCH_DATE   = requireSetting('MESSAGING_SWITCH_DATE', MESSAGING_SWITCH_DATE); // messaging export stopped being near-complete (see MESSAGING.md)
const ROLL = 60;
const Z_BURST = 1.0;
const LEAD_K = 2;          // pre-day window [t-LEAD_K, t-1]; set it to where messages_lead.mjs's profile peaks
const B = 2000;            // permutations
const SEED = 20260603;
function rng(seed){let a=seed>>>0;return()=>{a|=0;a=a+0x6D2B79F5|0;let t=Math.imul(a^a>>>15,1|a);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296;};}

// ====================== GUARD: exit with an error on a missing or stale import ======================
const meta = one('SELECT * FROM messages_split_meta');
if (!meta) { console.error('!! messages_split_meta missing -- run `node messages_import.mjs (with an on-target id file)` (build.mjs drops the overlay; the durable tables may also be absent).'); process.exit(1); }
const sd = one('SELECT COUNT(*) c, MIN(date) mn, MAX(date) mx FROM messages_split_daily');
if (!sd.c) { console.error('!! messages_split_daily empty -- re-run messages_import.mjs (with an on-target id file).'); process.exit(1); }
const nz = one('SELECT COUNT(*) c FROM messages_split_daily WHERE vol_on>0 OR vol_off>0');
if (nz.c < 100) { console.error(`!! messages_split_daily has only ${nz.c} non-zero days -- looks null-filled. Re-run messages_import.mjs (with an on-target id file).`); process.exit(1); }
const SOCIAL_CORE = groupMetrics('social_core'); // GROUPS.social_core in pipeline/config/mood_tracker.mjs
const tagCheck = one(`SELECT COUNT(*) c FROM fact_daily WHERE metric IN (${sqlIn(SOCIAL_CORE)}) AND value_num>=1`, ...SOCIAL_CORE);
if (!tagCheck.c) { console.error('!! no social_core activity tags in fact_daily -- check config/mood_tracker.mjs, then run build.mjs.'); process.exit(1); }
console.log(`GUARD ok: messages_split_daily ${sd.c} days (${sd.mn}..${sd.mx}), ${nz.c} non-zero | import built_at ${meta.built_at} | hash ${meta.definition_hash}`);
console.log(`predicate: ${meta.predicate}`);
console.log(`ON=${meta.n_dyads_on} dyads  OFF=${meta.n_dyads_off} dyads  | social tag-days available: ${tagCheck.c}`);

// ====================== load series + tags ======================
const rows = q('SELECT date, vol_on, vol_off FROM messages_split_daily WHERE date >= ? ORDER BY date', OVERLAP_START);
const total = rows.map(r => (r.vol_on || 0) + (r.vol_off || 0));
const tagSet = new Set(q(`SELECT DISTINCT date FROM fact_daily
  WHERE metric IN (${sqlIn(SOCIAL_CORE)}) AND value_num>=1 AND date >= ?`, ...SOCIAL_CORE, OVERLAP_START).map(r => r.date));
const n = rows.length;
const overlapFrom = rows.length ? rows[0].date : OVERLAP_START;   // first day with messaging data in range (printed below)
const dow = rows.map(r => new Date(r.date + 'T00:00:00Z').getUTCDay()); // 0=Sun..6=Sat

// ---- trailing-z burst detector (no look-ahead), returns burst[] (0/1/null) + warm[] ----
function burstFlags(series){
  const burst = new Array(n).fill(null), warm = new Array(n).fill(false);
  for (let i=0;i<n;i++){
    const w = series.slice(Math.max(0,i-ROLL), i).filter(v=>v!=null);
    if (w.length < ROLL/2) continue;
    warm[i]=true;
    const m = w.reduce((a,b)=>a+b,0)/w.length;
    const sd2 = Math.sqrt(w.reduce((a,b)=>a+(b-m)*(b-m),0)/w.length) || 1e-9;
    const v = series[i];
    burst[i] = (v!=null && v>0 && (v-m)/sd2 >= Z_BURST) ? 1 : 0;
  }
  return { burst, warm };
}
// burst anywhere in [i-LEAD_K, i-1], requires contiguous warm lookback
function burstBefore(burst, warm, i, k){
  if (i-k < 0) return null;
  for (let j=1;j<=k;j++){ if(!warm[i-j]) return null; }
  for (let j=1;j<=k;j++){ if(burst[i-j]===1) return true; }
  return false;
}

// eligible-day index sets within a date filter
function eligible(burst, warm, k, filt){
  const tag=[], non=[];
  for (let i=0;i<n;i++){
    if (!filt(rows[i].date)) continue;
    const bb = burstBefore(burst, warm, i, k);
    if (bb===null || !warm[i]) continue;
    (tagSet.has(rows[i].date) ? tag : non).push(bb ? 1 : 0);
  }
  return { tag, non };
}
const mean = a => a.length ? a.reduce((x,y)=>x+y,0)/a.length : null;

// ============================================================================================
// STEP 0 -- DAY-OF-WEEK CHECK
// ============================================================================================
// L_raw = P(burst before | tag) - P(burst before | non-tag warm), pooled.
// L_dow = the same contrast computed WITHIN each day-of-week then tag-count-weighted (removes the
//         weekly rhythm). If L_raw shows a lead but L_dow collapses into the permutation null,
//         the lead is a day-of-week artifact and the script stops.
function leadRaw(burst, warm, k, filt){
  const { tag, non } = eligible(burst, warm, k, filt);
  if (!tag.length || !non.length) return { L:null, nTag:tag.length };
  return { L: mean(tag) - mean(non), nTag: tag.length, pTag: mean(tag), pNon: mean(non) };
}
function leadWithinDOW(burst, warm, k, filt){
  // bucket eligible days by DOW, contrast within bucket, weight by tag count
  const buckets = Array.from({length:7}, ()=>({tag:[], non:[]}));
  for (let i=0;i<n;i++){
    if (!filt(rows[i].date)) continue;
    const bb = burstBefore(burst, warm, i, k);
    if (bb===null || !warm[i]) continue;
    (tagSet.has(rows[i].date) ? buckets[dow[i]].tag : buckets[dow[i]].non).push(bb?1:0);
  }
  let num=0, wsum=0;
  for (const b of buckets){ if (b.tag.length && b.non.length){ const w=b.tag.length; num += w*(mean(b.tag)-mean(b.non)); wsum += w; } }
  return wsum ? num/wsum : null;
}
// permutation null for L_dow: shuffle the tag/non labels among eligible warm days (preserve tag count + DOW composition of the pool), recompute L_dow
function leadWithinDOW_null(burst, warm, k, filt, seed){
  const r = rng(seed);
  const elig=[]; for (let i=0;i<n;i++){ if(!filt(rows[i].date)) continue; const bb=burstBefore(burst,warm,i,k); if(bb===null||!warm[i]) continue; elig.push({i, bb:bb?1:0, dw:dow[i]}); }
  const nTag = elig.filter(e=>tagSet.has(rows[e.i].date)).length;
  const sims=[];
  for (let b=0;b<B;b++){
    // random subset of size nTag = "tag", rest = "non"; recompute within-DOW
    const idx=[...elig.keys()]; for(let s=idx.length-1;s>0;s--){const j=Math.floor(r()*(s+1));[idx[s],idx[j]]=[idx[j],idx[s]];}
    const tagPick=new Set(idx.slice(0,nTag));
    const buckets=Array.from({length:7},()=>({tag:[],non:[]}));
    elig.forEach((e,ix)=>{ (tagPick.has(ix)?buckets[e.dw].tag:buckets[e.dw].non).push(e.bb); });
    let num=0,wsum=0; for(const bk of buckets){ if(bk.tag.length&&bk.non.length){const w=bk.tag.length; num+=w*(mean(bk.tag)-mean(bk.non)); wsum+=w;} }
    sims.push(wsum?num/wsum:0);
  }
  sims.sort((a,b)=>a-b);
  return sims;
}
const pctl=(arr,p)=>arr[Math.min(arr.length-1,Math.max(0,Math.floor(p*arr.length)))];
const oneSidedP=(sims,obs)=>sims.filter(s=>s>=obs).length/sims.length;

const aggB = burstFlags(total);
const all = () => true;
const beforeSwitch = d => d < SWITCH_DATE;
const afterSwitch = d => d >= SWITCH_DATE;

console.log('\n============================================================');
console.log('STEP 0 -- DAY-OF-WEEK CHECK (does the burst->tag lead survive within day-of-week?)');
console.log(`burst = volume z>=${Z_BURST} vs trailing ${ROLL}d | lead window [t-${LEAD_K}, t-1] | seed ${SEED}`);
const lr = leadRaw(aggB.burst, aggB.warm, LEAD_K, all);
const ld = leadWithinDOW(aggB.burst, aggB.warm, LEAD_K, all);
const ldNull = leadWithinDOW_null(aggB.burst, aggB.warm, LEAD_K, all, SEED);
const ldP = oneSidedP(ldNull, ld);
console.log(`  pooled  L_raw = ${lr.L?.toFixed(4)}  (P(burst-before|tag)=${lr.pTag?.toFixed(3)} vs |non=${lr.pNon?.toFixed(3)}, nTag=${lr.nTag})`);
console.log(`  within-DOW L_dow = ${ld?.toFixed(4)}  | null med ${pctl(ldNull,0.5).toFixed(4)}  95% [${pctl(ldNull,0.025).toFixed(4)}, ${pctl(ldNull,0.975).toFixed(4)}]  one-sided p=${ldP.toFixed(3)}`);

const DOW_CHECK_PASS = ld != null && lr.L != null && ld > 0 && ldP < 0.05;
if (!DOW_CHECK_PASS){
  console.log('\n  >>> CHECK FAILED: the burst->tag lead does NOT survive within-day-of-week contrast.');
  console.log('      The aggregate lead is consistent with a weekly-rhythm calendar alias (text Thu/Fri,');
  console.log('      see people on the weekend). STEP 1 is SKIPPED -- the on/off-target DiD would');
  console.log('      just re-derive the calendar. (That is why this cheap check runs first.)');
  writeFileSync(join(HERE,'messages_split_results.json'), JSON.stringify({
    config:{OVERLAP_START,SWITCH_DATE,ROLL,Z_BURST,LEAD_K,B,SEED}, meta,
    step0:{L_raw:lr.L, L_dow:ld, L_dow_p:ldP, dow_check_pass:false}, aborted:true
  },null,2));
  console.log('\nwrote messages_split_results.json (aborted=true)');
  process.exit(0);
}
console.log('\n  >>> CHECK PASSED: lead survives the within-DOW contrast. Proceeding to the DiD.');

// ============================================================================================
// STEP 1 -- DiD-of-leads: excess(burst-before-tag) ON minus OFF
// ============================================================================================
// excess_arm = P(arm-burst before | tag) - P(arm-burst before | non-tag warm).  DiD = on - off.
function excess(burst, warm, k, filt){
  const { tag, non } = eligible(burst, warm, k, filt);
  if (!tag.length || !non.length) return { e:null, nTag:tag.length, nNon:non.length, pTag:mean(tag), pNon:mean(non) };
  return { e: mean(tag) - mean(non), nTag:tag.length, nNon:non.length, pTag:mean(tag), pNon:mean(non) };
}
const onB = burstFlags(rows.map(r=>r.vol_on));
const offB = burstFlags(rows.map(r=>r.vol_off));

// permutation null on the DiD: shuffle tag labels among the days eligible in BOTH arms
function didNull(k, filt, seed){
  const r = rng(seed);
  // shared eligible set: a day is usable if both arms have a defined burstBefore and the day is warm in both
  const elig=[];
  for (let i=0;i<n;i++){
    if(!filt(rows[i].date)) continue;
    const bo=burstBefore(onB.burst,onB.warm,i,k), bf=burstBefore(offB.burst,offB.warm,i,k);
    if(bo===null||bf===null||!onB.warm[i]||!offB.warm[i]) continue;
    elig.push({i, on:bo?1:0, off:bf?1:0});
  }
  const nTag = elig.filter(e=>tagSet.has(rows[e.i].date)).length;
  const obsDiD = (()=>{ const t=elig.filter(e=>tagSet.has(rows[e.i].date)), nn=elig.filter(e=>!tagSet.has(rows[e.i].date));
    if(!t.length||!nn.length) return null;
    return (mean(t.map(e=>e.on))-mean(nn.map(e=>e.on))) - (mean(t.map(e=>e.off))-mean(nn.map(e=>e.off))); })();
  const sims=[];
  for(let b=0;b<B;b++){
    const idx=[...elig.keys()]; for(let s=idx.length-1;s>0;s--){const j=Math.floor(r()*(s+1));[idx[s],idx[j]]=[idx[j],idx[s]];}
    const tagPick=new Set(idx.slice(0,nTag));
    const t=[],nn=[]; elig.forEach((e,ix)=>(tagPick.has(ix)?t:nn).push(e));
    const did=(mean(t.map(e=>e.on))-mean(nn.map(e=>e.on))) - (mean(t.map(e=>e.off))-mean(nn.map(e=>e.off)));
    sims.push(did);
  }
  sims.sort((a,b)=>a-b);
  return { obsDiD, sims, nElig:elig.length, nTag };
}

function reportDiD(label, filt, seed){
  const eo = excess(onB.burst, onB.warm, LEAD_K, filt);
  const ef = excess(offB.burst, offB.warm, LEAD_K, filt);
  const dn = didNull(LEAD_K, filt, seed);
  console.log(`\n-- ${label} --`);
  console.log(`  ON  excess = ${eo.e?.toFixed(4)}  (P|tag ${eo.pTag?.toFixed(3)} vs |non ${eo.pNon?.toFixed(3)}; nTag=${eo.nTag}, nNon=${eo.nNon})`);
  console.log(`  OFF excess = ${ef.e?.toFixed(4)}  (P|tag ${ef.pTag?.toFixed(3)} vs |non ${ef.pNon?.toFixed(3)}; nTag=${ef.nTag}, nNon=${ef.nNon})`);
  if (dn.obsDiD==null){ console.log('  DiD: insufficient overlap (n too thin in this window)'); return {label, did:null}; }
  const p = oneSidedP(dn.sims, dn.obsDiD);
  console.log(`  DiD (on-off) = ${dn.obsDiD.toFixed(4)}  | null med ${pctl(dn.sims,0.5).toFixed(4)} 95% [${pctl(dn.sims,0.025).toFixed(4)}, ${pctl(dn.sims,0.975).toFixed(4)}]  one-sided p=${p.toFixed(3)}  (shared-eligible n=${dn.nElig}, nTag=${dn.nTag})`);
  return { label, on_excess:eo.e, off_excess:ef.e, did:dn.obsDiD, did_p:p, n_elig:dn.nElig, n_tag:dn.nTag };
}

console.log('\n============================================================');
console.log('STEP 1 -- DiD-of-leads (ON minus OFF). chattiness predicts ~0; targeted planning predicts >0.');
const primary = reportDiD('PRIMARY: pre-switch (near-complete channel), FULL', beforeSwitch, SEED);
const falsif  = reportDiD('FALSIFICATION: after the switch date (export only partly complete) -- a real effect should get WEAKER here', afterSwitch, SEED+1);
const overall = reportDiD(`CONTEXT: all overlapping days from ${overlapFrom} (export completeness drops at the switch date)`, all, SEED+2);

console.log('\n============================================================');
console.log('HOW TO READ THIS (a sensitivity check that rests on assumptions -- it does NOT rule out the shared cause):');
console.log('  * Mood can drive texting to everyone, not just to the people you then meet (the social tag does');
console.log('    not say who you saw), so the OFF group does not fully cancel mood out. The result only holds');
console.log('    IF the people you text before a burst are the people you meet, AND good mood raises texting');
console.log('    to the OFF group as much as to the ON group. Under those assumptions, the ON-minus-OFF gap is');
console.log('    the difference-in-differences (DiD) above.');
console.log('  * The primary test uses days before the switch date. After it, the export captures only part of');
console.log('    your messages; if the DiD does NOT get weaker there, suspect an artifact rather than a real effect.');
console.log('  * The most this can show is whether a before-the-switch ON/OFF difference exists and which way it');
console.log('    points. Never an effect size, never a named person. It sees one messaging app only (other');
console.log('    channels are invisible, especially after the switch date).');

writeFileSync(join(HERE,'messages_split_results.json'), JSON.stringify({
  config:{OVERLAP_START,SWITCH_DATE,ROLL,Z_BURST,LEAD_K,B,SEED}, meta,
  step0:{L_raw:lr.L, L_dow:ld, L_dow_p:ldP, dow_check_pass:true},
  step1:{primary, falsification:falsif, overall}, aborted:false
},null,2));
console.log('\nwrote messages_split_results.json');

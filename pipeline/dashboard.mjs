// Generate a self-contained HTML dashboard from health.db. Open exports/dashboard.html in a browser.
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { computeMoodDrivers } from './mood_drivers.mjs';
import { DASHBOARD_SOCIAL, roleNames, sqlIn } from './tracker.mjs';
import { DEVICE_CHANGES, DEVICE_NAME, DASHBOARD_LABS } from './config/settings.mjs';
const root = dirname(fileURLToPath(import.meta.url));
const out = join(root, 'exports'); mkdirSync(out, { recursive: true });
const db = new DatabaseSync(join(root, 'health.db'));
// Vendored Chart.js (offline -- inlined so the HTML works with no network fetch). Refresh: pipeline/vendor/README.md
const chartJs = readFileSync(join(root, 'vendor', 'chart.umd.min.js'), 'utf8');

const monthly = (metric) => db.prepare("SELECT substr(date,1,7) m, ROUND(AVG(value_num),3) v FROM fact_daily WHERE metric=? AND value_num IS NOT NULL GROUP BY m ORDER BY m").all(metric);
const mergeMonthly = (metrics) => { // {labels, series:{name:[...]}}
  const idx = new Map(); const series = {};
  for (const [name, metric] of Object.entries(metrics)) { series[name] = {}; for (const r of monthly(metric)) { series[name][r.m] = r.v; idx.set(r.m, 1); } }
  const labels = [...idx.keys()].sort();
  const o = { labels, series: {} };
  for (const name of Object.keys(metrics)) o.series[name] = labels.map((m) => series[name][m] ?? null);
  return o;
};

// daily mood for heatmap
const heatmap = db.prepare("SELECT date, value_num v FROM fact_daily WHERE metric='daylio.mood_score' AND value_num IS NOT NULL ORDER BY date").all().map((r) => ({ d: r.date, v: r.v }));
// per-year summary stats to fill the band beside each heatmap strip
const yrAgg = {};
for (const r of heatmap) { const y = r.d.slice(0, 4); (yrAgg[y] = yrAgg[y] || { n: 0, sum: 0, dist: [0, 0, 0, 0, 0] }); yrAgg[y].n++; yrAgg[y].sum += r.v; yrAgg[y].dist[Math.max(0, Math.min(4, Math.round(r.v) - 1))]++; }
// standout days: best-mood entries that carry a note (the note = why the day mattered), per year
const escH = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const noteByYear = {};
for (const r of db.prepare("SELECT date, CAST(score AS REAL) score, note FROM daylio_entry WHERE note IS NOT NULL AND trim(note) != '' AND score IS NOT NULL").all()) { (noteByYear[r.date.slice(0, 4)] = noteByYear[r.date.slice(0, 4)] || []).push(r); }
const yearStats = {}; const ys = Object.keys(yrAgg).sort();
ys.forEach((y, i) => {
  const avg = yrAgg[y].sum / yrAgg[y].n;
  const prev = i > 0 ? yrAgg[ys[i - 1]].sum / yrAgg[ys[i - 1]].n : null;
  const standout = (noteByYear[y] || []).slice()
    .sort((a, b) => b.score - a.score || b.note.length - a.note.length)
    .slice(0, 3)
    .map((r) => ({ date: r.date, score: r.score, note: escH(r.note.replace(/\s+/g, ' ').trim().slice(0, 100)) }));
  yearStats[y] = { avg: +avg.toFixed(2), n: yrAgg[y].n, dist: yrAgg[y].dist, delta: prev == null ? null : +(avg - prev).toFixed(2), standout };
});

// mood/emoods monthly + canonical monthly
const mh = mergeMonthly({ mood: 'daylio.mood_score', anxiety: 'emoods.anxiety', depressed: 'emoods.depressed', elevated: 'emoods.elevated' });
// clip time-series to the first mood-tracker month so all charts share a left edge
const startM = mh.labels[0];
const clip = (o) => { const i = o.labels.findIndex((l) => l >= startM); if (i <= 0) return o; return { labels: o.labels.slice(i), series: Object.fromEntries(Object.keys(o.series).map((k) => [k, o.series[k].slice(i)])) }; };
const canon = clip(mergeMonthly({ resting_hr: 'canon.resting_hr', sleep_hours: 'canon.sleep_hours', steps: 'canon.steps' }));

// entry-level tag -> mood delta
const ent = db.prepare('SELECT id, score FROM daylio_entry WHERE score IS NOT NULL').all();
const moodOf = new Map(ent.map((r) => [r.id, Number(r.score)]));
const base = [...moodOf.values()].reduce((a, b) => a + b, 0) / moodOf.size;
const tagSet = new Map();
for (const l of db.prepare('SELECT entry_id, tag FROM daylio_entry_tag').all()) { if (!moodOf.has(l.entry_id)) continue; if (!tagSet.has(l.tag)) tagSet.set(l.tag, new Set()); tagSet.get(l.tag).add(l.entry_id); }
const tagRes = [];
for (const [tag, ids] of tagSet) { if (ids.size < 30) continue; const w = [...ids].map((i) => moodOf.get(i)); const wo = ent.filter((r) => !ids.has(r.id)).map((r) => Number(r.score)); tagRes.push({ tag, d: w.reduce((a, b) => a + b, 0) / w.length - wo.reduce((a, b) => a + b, 0) / wo.length }); }
tagRes.sort((a, b) => b.d - a.d);
const tags = [...tagRes.slice(0, 10), ...tagRes.slice(-10)];

// labs: key analytes with ref band (DASHBOARD_LABS in config/settings.mjs)
const labAnalytes = DASHBOARD_LABS;
const labs = {};
for (const a of labAnalytes) {
  const rows = db.prepare('SELECT date, value_num v, ref_low lo, ref_high hi FROM lab_result WHERE analyte=? AND value_num IS NOT NULL ORDER BY date').all(a);
  if (rows.length) labs[a] = { pts: rows.map((r) => ({ x: r.date, y: r.v })), lo: rows[rows.length - 1].lo, hi: rows[rows.length - 1].hi };
}
// social-activity roles by month (config/mood_tracker.mjs DASHBOARD_SOCIAL; counted from entry-tag links,
// matched case-insensitively on the activity NAME so no tracker-specific ids are needed)
const socialTags = DASHBOARD_SOCIAL.map((t) => ({ name: t.role.replace(/_/g, ' '), names: roleNames(t.role).map((n) => n.toLowerCase()), c: t.color }));
const socMonthly = (names) => { const o = {}; for (const r of db.prepare(`SELECT substr(date,1,7) m, count(*) n FROM daylio_entry_tag WHERE lower(tag) IN (${sqlIn(names)}) GROUP BY m`).all(...names)) o[r.m] = r.n; return o; };
const firstMonth = (names) => { const r = db.prepare(`SELECT substr(min(date),1,7) m FROM daylio_entry_tag WHERE lower(tag) IN (${sqlIn(names)})`).get(...names); return r && r.m; };
const relData = {
  labels: mh.labels,
  series: Object.fromEntries(socialTags.map((t) => { const m = socMonthly(t.names); return [t.name, mh.labels.map((l) => m[l] ?? 0)]; })),
  colors: Object.fromEntries(socialTags.map((t) => [t.name, t.c])),
  firsts: socialTags.map((t) => ({ name: t.name, month: firstMonth(t.names), c: t.c })),
};

// milestones: vertical marks on the mood charts. Ships EMPTY: entries are your own life
// events and are personal by construction. Fill in as {date:'YYYY-MM', label:'...', c:'#hex'}.
const milestones = [
];
// ===== Sleep-quality charts (watch data only; descriptive, kept separate from the effect-estimate cards) =====
// (1) sleep architecture monthly: watch-native deep/REM fraction (-> %) + efficiency (-> %). Own x-axis (starts when the watch data starts).
const archM = mergeMonthly({ deep: 'hc.deep_frac_native', rem: 'hc.rem_frac_native', eff: 'hc.sleep_efficiency' });
const toPct = (arr) => arr.map((v) => (v == null ? null : +(v * 100).toFixed(1)));
const sleepArch = { labels: archM.labels, deep: toPct(archM.series.deep), rem: toPct(archM.series.rem), eff: toPct(archM.series.eff) };
// (2) overnight oxygen monthly: ODI (dips/hr) + T90 (% of night <90%). Clinical screen line at ODI=5.
const oxM = mergeMonthly({ odi: 'hc.spo2_odi', t90: 'hc.spo2_t90' });
const oxNights = db.prepare("SELECT date, value_num v FROM fact_daily WHERE metric='hc.spo2_odi' AND value_num IS NOT NULL").all();
const oxygen = { labels: oxM.labels, odi: oxM.series.odi, t90: oxM.series.t90, threshold: 5,
  nights: oxNights.length, over5: oxNights.filter((r) => r.v > 5).length };
// (3) hours slept (canon.sleep_hours) + mood overlay + one average line per device segment.
//     The devices differ in accuracy, so a different average per segment may be a measurement
//     artifact, not a real change in sleep. The segment boundaries are the device switch-overs in
//     DEVICE_CHANGES (pipeline/config/settings.mjs); with none set, one average covers the whole history.
// Starts at the first mood-tracker month (startM), like every other chart.
const DAYLIO_D = startM + '-01';
const hrsM = monthly('canon.sleep_hours').filter((r) => r.m >= startM);
const hrsLabels = hrsM.map((r) => r.m);
const moodByMonth = Object.fromEntries(monthly('daylio.mood_score').map((r) => [r.m, r.v]));
const changes = [...DEVICE_CHANGES].sort((a, b) => (a.date < b.date ? -1 : 1));
const segOf = (d) => changes.filter((c) => d >= c.date).length;
const segAgg = Array.from({ length: changes.length + 1 }, () => [0, 0]);
for (const r of db.prepare("SELECT date, value_num v FROM fact_daily WHERE metric='canon.sleep_hours' AND value_num IS NOT NULL AND date >= ?").all(DAYLIO_D)) { const s = segOf(r.date); segAgg[s][0] += r.v; segAgg[s][1]++; }
const segMean = segAgg.map(([s, n]) => (n ? +(s / n).toFixed(2) : null));
const segLine = (lo, hi, val) => hrsLabels.map((m) => ((m >= lo && (hi == null || m < hi)) ? val : null));
const hoursLoose = {
  labels: hrsLabels,
  hours: hrsM.map((r) => r.v),
  mood: hrsLabels.map((m) => moodByMonth[m] ?? null),
  // one flat average line per device period, from the first month to the next switch-over month
  segLines: segMean.map((v, i) => segLine(i === 0 ? '0000-00' : changes[i - 1].date.slice(0, 7), i < changes.length ? changes[i].date.slice(0, 7) : null, v)),
  segNames: segMean.map((_, i) => (i === 0 ? (changes.length ? 'avg before first change' : 'avg (whole history)') : `avg from ${changes[i - 1].label}`)),
  segMean, segN: segAgg.map((s) => s[1]),
  bounds: changes.map((c, i) => ({ date: c.date.slice(0, 7), label: c.label, c: ['#ffb000', '#4ea1ff', '#c792ea', '#7fd6b0'][i % 4] })),
};

const meta = db.prepare("SELECT count(*) f, count(DISTINCT metric) m, min(date) lo, max(date) hi FROM fact_daily").get();
const DATA = { heatmap, yearStats, mh, canon, tags, labs, rel: relData, milestones, base: Math.round(base * 100) / 100, meta, sleepArch, oxygen, hoursLoose };

// ============================================================================================
// EFFECT-ESTIMATE ANALYSES (mood drivers, evening-vs-morning mood change, lagged next-day).
// Three separate card designs, because each result carries a different kind of uncertainty
// (R^2 / per-era CI / controlled-vs-uncontrolled range); one shared chart style would imply
// intervals that do not exist. Rendered as static CSS "forest" rows (no client-side state).
//  - each estimate is drawn as its interval; no filled bar from zero.
//  - badges name the test passed ("survived N-tag correction", N = tags screened), not "act on this".
//  - the caveat sits in the same card as the number, not in a tooltip.
//  - rows are not sorted by effect size (that overstates the top rows); null rows stay, dimmed.
//  - mood drivers are recomputed here (fast, no randomness); the crash and lag cards READ
//    crash_revalidation_results.json / lag_drivers_results.json, because recomputing them
//    would redraw the permutation seed and change the numbers.
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const sgn = (v, d = 3) => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(d); // U+2212 minus, never an em-dash
const readJson = (f) => { try { return JSON.parse(readFileSync(join(root, f), 'utf8')); } catch (e) { return { __error: e.message }; } };

// --- a forest TRACK: maps a value domain to % and draws a zero line. glyphs are absolute-positioned. ---
function trackDomain(vals) { // pad ~8%, always include 0
  let lo = Math.min(0, ...vals), hi = Math.max(0, ...vals); const pad = (hi - lo || 1) * 0.08;
  return { lo: lo - pad, hi: hi + pad };
}
const pct = (v, dom) => Math.max(0, Math.min(100, (v - dom.lo) / (dom.hi - dom.lo) * 100));

// crash_revalidation_results.json -> a card of evening-vs-morning mood-change claims. CI lives on the era HALVES, not c_fullspan,
// so we plot the two era dots WITH their real CIs and mark c_fullspan as a reference tick only.
function crashCard(j) {
  if (!j || j.__error || !Array.isArray(j.claims)) return placeholderCard('Evening vs morning mood change', j && j.__error);
  const claims = j.claims.slice().sort((a, b) => tierRank(a.primary_verdict) - tierRank(b.primary_verdict) || Math.abs(b.c_fullspan) - Math.abs(a.c_fullspan));
  const dom = trackDomain(claims.flatMap((c) => [c.ci_odd[0], c.ci_odd[1], c.ci_even[0], c.ci_even[1], c.c_fullspan]));
  const survived = claims.filter((c) => c.primary_verdict === 'CONFIRMED').length;
  const nScreen = j.screen_family_size ?? '?';
  const rows = claims.map((c) => {
    const dim = c.primary_verdict !== 'CONFIRMED';
    const eraLane = (ci, point, cls) => `<span class="whisk ${cls}" style="left:${pct(ci[0], dom)}%;width:${pct(ci[1], dom) - pct(ci[0], dom)}%"></span><span class="dot ${cls}" style="left:${pct(point, dom)}%" title="${sgn(point)}"></span>`;
    const reversal = c.stability_flag === 'ERA-REVERSAL' ? `<span class="chip loud" title="effect flips sign between odd/even year blocks">ERA-REVERSAL</span>` : '';
    const badge = c.primary_verdict === 'CONFIRMED'
      ? `<span class="badge surv">survived ${nScreen}-tag correction</span>`
      : `<span class="badge weak">did not survive ${nScreen}-tag</span>`;
    return `<div class="frow${dim ? ' dim' : ''}">
      <div class="flbl" title="${esc(c.role)}">${esc(c.tag)}</div>
      <div class="ftrack" title="odd-years (top) / even-years (bottom) estimate +/- CI; tick = full-span">
        <span class="zero" style="left:${pct(0, dom)}%"></span>
        ${eraLane(c.ci_odd, c.c_odd, 'odd')}
        ${eraLane(c.ci_even, c.c_even, 'even')}
        <span class="ftick" style="left:${pct(c.c_fullspan, dom)}%" title="full-span ${sgn(c.c_fullspan)}"></span>
      </div>
      <div class="fnum">${sgn(c.c_fullspan, 2)}</div>
      <div class="fbadge">${badge} ${reversal}</div>
    </div>`;
  }).join('');
  return `<div class="card full analysis">
    <h2>Evening vs morning mood change &mdash; does the tag lift or sink the EVENING vs that morning? <span class="tier">confirmatory, saved result</span></h2>
    <div class="asub"><b>How to read this:</b> each row is one activity tag. On days you logged it, was your <b>evening</b> mood higher or lower than that <b>same morning</b>? (A within-day change, so it cancels out slow seasonal drift.) <b>Right of the zero line = lifts the evening; left = sinks it.</b><br>
    To check an effect isn't a fluke, the years are split into two blocks &mdash; <span class="dot odd"></span> odd years (top dot) and <span class="dot even"></span> even years (bottom dot) &mdash; and estimated separately; the two should roughly <b>agree</b> if the effect is stable. Each <b>dot</b> is that block's estimate, the <b>bar</b> its 95% confidence interval, and the small vertical <span class="tickkey"></span> <b>tick</b> is the all-years estimate. <span class="zerokey"></span> marks zero (no effect).<br>
    A green <b>"survived ${nScreen}-tag correction"</b> badge means the effect clears a strict bar that accounts for testing ${nScreen} tags at once &mdash; only those are trustworthy. Dimmed rows did not survive. An <span class="chip loud">ERA-REVERSAL</span> chip flags a tag whose effect <b>flips sign</b> between the two blocks (unstable, ignore). <b>${survived} of ${claims.length} survived.</b> Sorted by verdict, then size.</div>
    <div class="forest">${rows}</div>
    <div class="caveat">Estimand is logging-selection / evening-exposure / AM-collider confounded. Stable &ne; causal: this certifies a tag effect is stable and not an artifact of screening many tags, NOT that the tag <em>causes</em> the better evening.</div>
    <div class="prov">saved snapshot &middot; read from crash_revalidation_results.json (not recomputed) &middot; seed ${j.seed} &middot; n=${j.n_days} days &middot; ${j.perms} perms &middot; ${j.screen_family_size}-tag family</div>
  </div>`;
}

// lag_drivers_results.json -> next-day card. The "interval" is a controlled<->uncontrolled SPEC BRACKET
// (epistemic, NOT a sampling CI): a dumbbell whose CONNECTOR weight encodes the gap = how much
// of the raw effect the controls explain away. Wide gap = confounded.
function lagCard(j) {
  if (!j || j.__error || !Array.isArray(j.tag_family)) return placeholderCard('Lagged next-day mood', j && j.__error);
  // Labels listed in DISSOLVED are never drawn, even if the results file contains them. med_gap is
  // hidden by default (see lessons/what-didnt-work.md for why); remove it from this set to show it.
  const DISSOLVED = new Set(['med_gap']);
  const fam = j.tag_family.slice().sort((a, b) => tierRank(a.verdict) - tierRank(b.verdict) || Math.abs(b.c_controlled) - Math.abs(a.c_controlled));
  const secondary = (j.secondary || []).filter((s) => !DISSOLVED.has(s.label));
  const dom = trackDomain([...fam, ...secondary].flatMap((t) => [t.c_controlled, t.c_uncontrolled]).filter((v) => v != null));
  const survived = fam.filter((t) => t.verdict === 'CONFIRMED').length;
  const dumbbell = (t) => {
    const a = pct(t.c_controlled, dom), b = pct(t.c_uncontrolled, dom);
    const gap = Math.abs(t.c_controlled - t.c_uncontrolled);
    const w = Math.max(2, Math.min(7, 2 + gap * 18)); // connector thickness by gap size
    return `<span class="zero" style="left:${pct(0, dom)}%"></span>
      <span class="conn" style="left:${Math.min(a, b)}%;width:${Math.abs(b - a)}%;height:${w}px" title="spec gap ${gap.toFixed(3)}"></span>
      <span class="dot unc" style="left:${b}%" title="uncontrolled ${sgn(t.c_uncontrolled)}"></span>
      <span class="dot ctl" style="left:${a}%" title="controlled ${sgn(t.c_controlled)}"></span>`;
  };
  const badgeFor = (v) => v === 'CONFIRMED' ? `<span class="badge surv">survived ${j.tag_family_size ?? fam.length}-tag correction</span>`
    : v === 'SUGGESTIVE' ? `<span class="badge sugg">suggestive (raw p&lt;.05, not corrected)</span>`
    : `<span class="badge null">null</span>`;
  const row = (t) => {
    const dim = t.verdict === 'NULL';
    // reverse-causality flag only qualifies a row with a real-looking forward effect; on NULLs it's noise.
    const rev = !dim && t.rev_flag && t.rev_flag !== 'ok' ? `<span class="chip loud" title="reverse-direction effect >= forward; causal read suspect">reverse?</span>` : '';
    return `<div class="frow${dim ? ' dim' : ''}">
      <div class="flbl" title="n=${t.n}">${esc(t.tag)}</div>
      <div class="ftrack">${dumbbell(t)}</div>
      <div class="fnum">${sgn(t.c_controlled, 2)}</div>
      <div class="fbadge">${badgeFor(t.verdict)} ${rev}</div>
    </div>`;
  };
  const secRows = secondary.map((s) => `<div class="frow dim">
      <div class="flbl" title="${esc(s.note || '')}">${esc(s.label)}</div>
      <div class="ftrack">${dumbbell(s)}</div>
      <div class="fnum">${sgn(s.c_controlled, 2)}</div>
      <div class="fbadge"><span class="badge null">raw p ${s.p_raw != null ? s.p_raw.toFixed(3) : 'n/a'}</span></div>
    </div>`).join('');
  return `<div class="card full analysis">
    <h2>Lagged next-day mood &mdash; does doing X TODAY move mood TOMORROW? <span class="tier">EXPLORATORY bracket</span></h2>
    <div class="asub"><b>How to read this:</b> each row is one activity tag. On days you logged it, was your mood <b>the next day</b> higher or lower than usual? <b>Right of the zero line = lifts tomorrow's mood; left = lowers it.</b><br>
    The catch: today's activity and today's mood are tangled (mood is both a cause and a result of what you do), so a single clean number isn't possible. Instead each row is a <b>dumbbell</b> showing two bookend estimates &mdash; <span class="dot unc"></span> <b>uncontrolled</b> (ignores today's mood; tends to <b>over</b>state) and <span class="dot ctl"></span> <b>controlled</b> (adjusts for today's mood + the next day's tag; tends to <b>under</b>state). The true effect sits somewhere between them. The connecting <span class="connkey"></span> bar is that gap: <b>thicker = the two disagree more = more of the apparent effect is just confounding.</b> A short bar (dots close to each other) is a more robust result. <span class="zerokey"></span> marks zero.<br>
    Badges: green <b>"survived ${j.tag_family_size ?? fam.length}-tag correction"</b> clears the strict bar for testing ${j.tag_family_size ?? fam.length} tags at once (trustworthy); <b>"suggestive"</b> = raw p&lt;.05 but not correction-proof; <b>"null"</b> = no real effect (dimmed). A <span class="chip loud">reverse?</span> chip means tomorrow-&rarr;today is as strong as today-&rarr;tomorrow, so the direction is suspect. <b>${survived} of ${fam.length} survived.</b> This is a spec range, not a sampling CI.</div>
    <div class="forest">${fam.map(row).join('')}</div>
    ${secRows ? `<div class="asub2">Secondary variables, chosen before the test was run (own raw p, outside the tag family &mdash; not max-stat corrected):</div><div class="forest">${secRows}</div>` : ''}
    <div class="caveat">AR-bracket: can't test a lag without conditioning on today's mood, but mood[t] is confounder AND mediator &mdash; so the truth is bracketed by [controlled, uncontrolled], not removed. Also autocorrelation-laundering, MNAR logging-selection, reverse causality. Not causal.</div>
    <div class="prov">saved snapshot &middot; read from lag_drivers_results.json (not recomputed) &middot; seed ${j.seed} &middot; n=${j.n_mood_days} mood-days &middot; ${j.perms} perms &middot; ${j.block_days}-day blocks &middot; ${j.tag_family_size}-tag family</div>
  </div>`;
}

// mood drivers: re-derived inline (try/catch -> if it throws, degrade THIS card, not the page).
// Three sub-views because it's a part-to-whole object, not a row-of-effects: variance split,
// univariate ranking (with R^2 shown so +0.40 is never read alone), joint models.
function moodCard() {
  let R; try { R = computeMoodDrivers(db, root); } catch (e) { return placeholderCard('Mood drivers (recomputed inline)', 'recompute failed: ' + e.message); }
  const dom = trackDomain(R.univariate.map((u) => u.delta));
  const grpColor = { social: '#1a9850', behavior: '#9d7bff', symptom: '#ff5d5d', sleep: '#4ea1ff', activity: '#91cf60', physiology: '#ffb000', calendar: '#8b93a3', work: '#5a6172', meds: '#ff8fb0', gut: '#c08457', weather: '#6fb3d6', light: '#d6c46f', instrument: '#888', strength: '#d67fae' };
  const bar = (u) => { // descriptive Delta: a centered bar from zero is fine HERE (these are point estimates w/ no CI), but labelled descriptive + paired w/ joint R^2 below
    const z = pct(0, dom), p = pct(u.delta, dom); const left = Math.min(z, p), w = Math.abs(p - z);
    const col = grpColor[u.group] || '#4ea1ff';
    return `<div class="frow">
      <div class="flbl" title="${esc(u.group)} &middot; n=${u.n} &middot; r=${sgn(u.r)}">${esc(u.name)}</div>
      <div class="ftrack"><span class="zero" style="left:${z}%"></span><span class="ubar" style="left:${left}%;width:${w}%;background:${col}"></span></div>
      <div class="fnum">${sgn(u.delta, 3)}</div>
    </div>`;
  };
  const joints = R.joints.map((J) => J.sparse ? `<li>${esc(J.label)}: too sparse (n=${J.n})</li>`
    : `<li><b>${esc(J.label)}</b>: joint R&sup2; = <b>${J.r2.toFixed(3)}</b> <span class="muted">(n=${J.n}; top betas: ${J.betas.slice(0, 3).map((b) => esc(b.name.replace('tag:', '')) + ' ' + sgn(b.b, 2)).join(', ')})</span></li>`).join('');
  const arc = R.variance.pctArc, within = R.variance.pctWithin;
  return `<div class="card full analysis">
    <h2>Mood drivers &mdash; what moves daily mood (within-year, life-arc removed) <span class="tier">DESCRIPTIVE univariate</span></h2>
    <div class="vbar" title="of total day-level mood variance"><span class="varc" style="width:${arc}%">${arc.toFixed(0)}% slow yearly arc</span><span class="vwin" style="width:${within}%">${within.toFixed(0)}% within-year (the movable part)</span></div>
    <div class="asub">Only ${arc.toFixed(0)}% of mood variance is the slow life-arc; ${within.toFixed(0)}% is day-to-day &mdash; that's the only part any daily factor can move. Bars below = &Delta;mood-points per +1 SD of each factor (present-vs-absent for binary tags), within-year demeaned, ranked by |effect|.</div>
    <div class="forest">${R.univariate.map(bar).join('')}</div>
    <div class="caveat">Descriptive within-year associations &mdash; NO multiple-comparison correction, NOT causal. The univariate bars look large, but jointly they explain little of even the within-year part:
      <ul class="joints">${joints}</ul>
      So a long single bar is only the gross association; the joint R&sup2; values above show how much each whole family of factors explains jointly. Expect most daily mood to stay unexplained.</div>
    <div class="prov">recomputed live this render (seedless, never stale) &middot; DV ${esc(R.dv)} &middot; n=${R.nDays} days &middot; ${R.spanLo}..${R.spanHi}</div>
  </div>`;
}

function placeholderCard(title, err) {
  return `<div class="card full analysis"><h2>${esc(title)}</h2><div class="asub nodata">No data &mdash; ${err ? esc(err) : 'its results file is missing; re-run its script'}.</div></div>`;
}
function tierRank(v) { return v === 'CONFIRMED' ? 0 : (v === 'SUGGESTIVE' || v === 'WEAKENED') ? 1 : 2; }

const analysisCards = moodCard() + crashCard(readJson('crash_revalidation_results.json')) + lagCard(readJson('lag_drivers_results.json'));

const html = `<!doctype html><html><head><meta charset=utf-8><title>Health Dashboard</title>
<script>${chartJs}</script>
<style>
 body{font:13px/1.45 -apple-system,Segoe UI,Arial,sans-serif;margin:0;background:#0f1115;color:#e6e6e6}
 header{padding:16px 24px;background:#161a22;border-bottom:1px solid #2a2f3a}
 h1{margin:0;font-size:18px} .sub{color:#8b93a3;font-size:12px;margin-top:3px}
 .grid{display:grid;grid-template-columns:1fr 1fr;gap:18px;padding:20px 24px}
 .card{background:#161a22;border:1px solid #2a2f3a;border-radius:8px;padding:14px}
 .card.full{grid-column:1/3} h2{font-size:13px;margin:0 0 10px;color:#cfd6e4;font-weight:600}
 canvas{max-height:300px}
 .hm{display:flex;flex-direction:column;gap:10px} .hmYear{display:flex;align-items:center;gap:8px}
 .hmYlbl{width:34px;color:#8b93a3;font-size:11px} .hmGrid{display:grid;grid-template-rows:repeat(7,11px);grid-auto-flow:column;grid-auto-columns:11px;gap:2px}
 .cell{width:11px;height:11px;border-radius:2px;background:#21262d} .legend{color:#8b93a3;font-size:11px;margin-top:6px}
 .hmStats{display:flex;align-items:center;gap:22px;margin-left:18px;flex:1;min-width:0}
 .hmstat{display:flex;flex-direction:column;gap:2px} .hmbig{font-size:22px;font-weight:700;line-height:1} .hmbig2{font-size:22px;font-weight:700;line-height:1;color:#cfd6e4}
 .hmsub{font-size:9px;color:#8b93a3;text-transform:uppercase;letter-spacing:.5px} .hmd{font-size:10px;font-weight:600}
 .hmdist{display:flex;width:130px;height:7px;border-radius:2px;overflow:hidden;margin-top:3px;background:#21262d} .hmdist span{display:block}
 .hmdays{display:flex;flex-direction:column;gap:2px;margin-top:3px;min-width:0} .hmday{display:flex;align-items:center;gap:6px;font-size:11px;min-width:0}
 .hmddot{width:8px;height:8px;border-radius:50%;flex:none} .hmdate{color:#8b93a3;width:42px;flex:none} .hmnote{color:#cfd6e4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
 .sw{display:inline-block;width:11px;height:11px;border-radius:2px;vertical-align:middle;margin:0 2px}
 /* effect-estimate analysis cards (forest rows) */
 .analysis h2{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
 .tier{font-size:9px;font-weight:600;letter-spacing:.4px;text-transform:uppercase;padding:2px 6px;border-radius:3px;border:1px solid #2a2f3a;color:#8b93a3;background:#10131a}
 .asub{color:#8b93a3;font-size:11px;margin:0 0 10px;line-height:1.4} .asub b{color:#cfd6e4} .asub.nodata{color:#ff9b9b}
 .asub2{color:#8b93a3;font-size:11px;margin:12px 0 6px;font-weight:600}
 .flegend{color:#8b93a3;font-size:10px;margin:0 0 8px;display:flex;align-items:center;gap:4px;flex-wrap:wrap}
 .forest{display:flex;flex-direction:column;gap:3px}
 .frow{display:grid;grid-template-columns:140px 1fr 52px auto;align-items:center;gap:10px;font-size:11px}
 .frow.dim{opacity:.42} .frow.dim:hover{opacity:1}
 .flbl{color:#cfd6e4;text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
 .ftrack{position:relative;height:22px;background:#10131a;border-radius:3px;border:1px solid #20242e}
 .zero{position:absolute;top:0;bottom:0;width:1px;background:#5a6172;opacity:.7}
 .whisk{position:absolute;height:2px;border-radius:1px;transform:translateY(-50%)}
 .whisk.odd{top:33%;background:#6f8fd6} .whisk.even{top:67%;background:#b07fd6}
 .dot{position:absolute;width:8px;height:8px;border-radius:50%;transform:translate(-50%,-50%)}
 .dot.odd{top:33%;background:#6f8fd6} .dot.even{top:67%;background:#b07fd6}
 .dot.ctl{top:50%;background:#4ea1ff} .dot.unc{top:50%;background:#10131a;border:1.5px solid #ffb000}
 .ftick{position:absolute;top:2px;bottom:2px;width:0;border-left:1px dashed #cfd6e4;transform:translateX(-50%)}
 .conn{position:absolute;top:50%;background:#ffb000;opacity:.55;border-radius:2px;transform:translateY(-50%)}
 .ubar{position:absolute;top:50%;height:11px;border-radius:2px;transform:translateY(-50%);opacity:.85}
 .fnum{font-variant-numeric:tabular-nums;color:#cfd6e4;text-align:right} .fbadge{display:flex;gap:4px;align-items:center}
 .badge{font-size:9px;font-weight:600;padding:2px 6px;border-radius:3px;white-space:nowrap;border:1px solid}
 .badge.surv{color:#9fd6ff;border-color:#2f6da3;background:#0e2030}
 .badge.sugg{color:#ffd27a;border-color:#7a5a1a;background:#241c0c}
 .badge.weak,.badge.null{color:#8b93a3;border-color:#2a2f3a;background:#10131a}
 .chip{font-size:9px;font-weight:600;padding:2px 5px;border-radius:3px;white-space:nowrap}
 .chip.loud{color:#ffb0b0;background:#2a1414;border:1px solid #6d2a2a}
 .caveat{margin-top:12px;padding:9px 11px;border-left:3px solid #7a5a1a;background:#1a1710;color:#cdbd95;font-size:10.5px;line-height:1.5;border-radius:0 4px 4px 0}
 .caveat em{color:#ffd27a;font-style:normal} .caveat .joints{margin:6px 0 0;padding-left:18px} .caveat .muted{color:#9a8c6a}
 .prov{margin-top:8px;color:#5e6675;font-size:9.5px;font-variant-numeric:tabular-nums}
 .vbar{display:flex;height:22px;border-radius:4px;overflow:hidden;margin-bottom:8px;font-size:10px;font-weight:600}
 .varc{background:#3a3320;color:#d6c46f;display:flex;align-items:center;justify-content:center;min-width:fit-content;padding:0 6px}
 .vwin{background:#16302a;color:#7fd6b0;display:flex;align-items:center;justify-content:center;padding:0 6px;flex:1}
 .flegend .dot,.asub .dot{position:static;transform:none;display:inline-block;margin:0 1px;vertical-align:middle} .flegend .dot.unc,.asub .dot.unc{background:#10131a}
 .tickkey{display:inline-block;width:0;height:11px;border-left:1px dashed #cfd6e4;vertical-align:middle}
 .zerokey{display:inline-block;width:1px;height:11px;background:#5a6172;vertical-align:middle}
 .connkey{display:inline-block;width:14px;height:4px;background:#ffb000;opacity:.55;border-radius:2px;vertical-align:middle}
 .cutsec{grid-column:1/-1;margin:6px 0 -4px;padding:12px 14px;border:1.5px dashed #3a4a5a;border-radius:8px;background:#0c1218}
 .cutsec h2{margin:0 0 4px;color:#9fd6ff} .cutsec .lead{color:#8b93a3;font-size:11px;line-height:1.5}
</style></head><body>
<header><h1>Health Dashboard</h1><div class=sub>${DATA.meta.f.toLocaleString()} daily facts · ${DATA.meta.m} metrics · ${DATA.meta.lo} → ${DATA.meta.hi} · generated ${new Date().toISOString().slice(0, 10)}</div></header>
<div class=grid>
 <div class="card full"><h2>Daily mood calendar (1 red → 5 green; gray = no entry)</h2><div id=hm class=hm></div>
   <div class=legend>worse <span class=sw style="background:#d73027"></span><span class=sw style="background:#fc8d59"></span><span class=sw style="background:#fee08b"></span><span class=sw style="background:#91cf60"></span><span class=sw style="background:#1a9850"></span> better</div></div>
 <div class="card full"><h2>Monthly mood / anxiety / depressed / elevated</h2><canvas id=cMood></canvas></div>
 <div class="card full"><h2>Social activity vs mood — monthly tag counts (stacked bars) over mood (line), with milestones</h2><canvas id=cRel></canvas>
   <div class=legend style="margin-top:6px">▲ tick on x-axis = month each tag was first logged (color-matched): ${DATA.rel.firsts.map((f) => `<span style="color:${f.c}">▲ ${f.name} ${f.month}</span>`).join(' &nbsp; ')}</div></div>
 ${analysisCards}
 <div class=card><h2>Canonical resting HR (bpm)</h2><canvas id=cHR></canvas></div>
 <div class=card><h2>Canonical sleep (hours)</h2><canvas id=cSleep></canvas></div>
 <div class=card><h2>Canonical steps</h2><canvas id=cSteps></canvas></div>
 <div class=card><h2>Activity tags → mood (Δ vs days without)</h2><canvas id=cTags></canvas></div>

 <div class=cutsec>
   <h2>🛌 Sleep quality (watch data, ${DATA.sleepArch.labels[0] ?? '—'} →) — separate section</h2>
   <div class=lead>Fenced off on purpose. The oxygen and architecture charts below use the watch's per-night sensor data and are <em style="color:#9fd6ff;font-style:normal">descriptive</em> — wrist-optical oxygen over-reads, so read it as a screen, not a diagnosis. These are <em style="color:#9fd6ff;font-style:normal">not</em> presented as mood drivers alongside the cards above; <code>analysis_sleep_quality.mjs</code> is where sleep is tested against next-day mood.</div>
 </div>
 <div class=card><h2>Overnight blood-oxygen — dips/hr (screen) + % of night low</h2><canvas id=cOdi></canvas>
   <div class=caveat>Wrist pulse-oximetry <em>over-reads</em> oxygen dips (a little wrist or body movement looks like a drop). The dashed line is the screening threshold (5 dips/hr). Across ${DATA.oxygen.nights} nights, ${DATA.oxygen.over5} crossed it. Read this as "a pattern worth checking with a real finger-clip oximeter / a doctor," never as an apnea diagnosis.</div></div>
 <div class=card><h2>Sleep architecture — deep / REM / efficiency (watch-native %)</h2><canvas id=cArch></canvas>
   <div class=caveat>From ${esc(DEVICE_NAME)}'s own sleep staging (a phone app's sonar-based deep-sleep guess is not shown). Descriptive trend only; no claimed effect on mood.</div></div>
 <div class="card full"><h2>Hours slept over the whole device history (loose / general) + mood</h2><canvas id=cHrs></canvas>
   <div class=caveat><em>Deliberately loose, not an analysis.</em> Blue = monthly average hours slept; white = mood (right axis, from ${DATA.hoursLoose.labels[0] ?? '—'}). Each dashed flat line is the <em>average hours</em> for one device period (${DATA.hoursLoose.segNames.map((n, i) => `${esc(n)}: ${DATA.hoursLoose.segMean[i] ?? '—'}h`).join(', ')}); device switch-overs are set in <code>DEVICE_CHANGES</code> in <code>pipeline/config/settings.mjs</code>. <em>Big caveat:</em> different devices measure "sleep" with very different accuracy, so a jump in the average at a device change is probably a <em>measurement</em> difference, not your sleep actually changing. The vertical marks are the device switch-overs (approx month).</div></div>
 ${Object.keys(DATA.labs).map((a, i) => `<div class=card><h2>Lab: ${a}</h2><canvas id=lab${i}></canvas></div>`).join('')}
</div>
<script>
const D=${JSON.stringify(DATA)};
Chart.defaults.color='#8b93a3'; Chart.defaults.borderColor='#2a2f3a';
Chart.register({id:'ms',afterDraw(chart){const ms=chart.config.options.plugins.ms;if(!ms)return;const{ctx,chartArea:{top,bottom},scales:{x}}=chart;ms.forEach(m=>{const idx=chart.data.labels.indexOf(m.date);if(idx<0)return;const px=x.getPixelForValue(idx);ctx.save();ctx.strokeStyle=m.c;ctx.globalAlpha=.7;ctx.setLineDash([3,3]);ctx.lineWidth=1;ctx.beginPath();ctx.moveTo(px,top);ctx.lineTo(px,bottom);ctx.stroke();ctx.setLineDash([]);ctx.globalAlpha=1;ctx.fillStyle=m.c;ctx.font='9px sans-serif';ctx.translate(px+3,top+3);ctx.rotate(Math.PI/2);ctx.textAlign='left';ctx.fillText(m.label,0,0);ctx.restore();});}});
// firstmark: small color-matched triangle on the x-axis at each tag's first-logged month (▲ = tag first appears)
Chart.register({id:'firstmark',afterDraw(chart){const fm=chart.config.options.plugins.firstmark;if(!fm)return;const{ctx,chartArea:{bottom},scales:{x}}=chart;fm.forEach(f=>{const idx=chart.data.labels.indexOf(f.month);if(idx<0)return;const px=x.getPixelForValue(idx);const y=bottom+2;ctx.save();ctx.fillStyle=f.c;ctx.beginPath();ctx.moveTo(px,y);ctx.lineTo(px-4,y+7);ctx.lineTo(px+4,y+7);ctx.closePath();ctx.fill();ctx.restore();});}});
const moodColor=v=>v==null?'#21262d':['#d73027','#d73027','#fc8d59','#fee08b','#91cf60','#1a9850'][Math.round(v)]||'#21262d';
// heatmap
const byYear={}; D.heatmap.forEach(o=>{const y=o.d.slice(0,4);(byYear[y]=byYear[y]||[]).push(o);});
const hm=document.getElementById('hm');
for(const y of Object.keys(byYear).sort()){
  const row=document.createElement('div');row.className='hmYear';
  row.innerHTML='<div class=hmlbl style="width:34px;color:#8b93a3;font-size:11px">'+y+'</div>';
  const g=document.createElement('div');g.className='hmGrid';
  const jan1=new Date(Date.UTC(+y,0,1));const startSun=new Date(jan1);startSun.setUTCDate(jan1.getUTCDate()-jan1.getUTCDay());
  for(const o of byYear[y]){const dt=new Date(o.d+'T00:00:00Z');const wk=Math.floor((dt-startSun)/6048e5);const c=document.createElement('div');c.className='cell';c.style.gridColumn=(wk+1);c.style.gridRow=(dt.getUTCDay()+1);c.style.background=moodColor(o.v);c.title=o.d+': '+o.v;g.appendChild(c);}
  row.appendChild(g);
  const st=D.yearStats[y];
  if(st){
    const sb=document.createElement('div');sb.className='hmStats';
    const dl=['#d73027','#fc8d59','#fee08b','#91cf60','#1a9850'];
    const distBar=st.dist.map((c,i)=>c?'<span style="flex:'+c+';background:'+dl[i]+'" title="mood '+(i+1)+': '+c+'d"></span>':'').join('');
    const dArrow=st.delta==null?'<span class=hmd style="color:#5a6172">first yr</span>':'<span class=hmd style="color:'+(st.delta>=0?'#1a9850':'#d73027')+'">'+(st.delta>=0?'▲':'▼')+Math.abs(st.delta).toFixed(2)+' vs prior</span>';
    const mn=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    const sdRows=st.standout.length?st.standout.map(d=>{const p=d.date.split('-');return '<div class=hmday><span class=hmddot style="background:'+moodColor(d.score)+'"></span><span class=hmdate>'+mn[+p[1]-1]+' '+(+p[2])+'</span><span class=hmnote title="'+d.note+'">'+d.note+'</span></div>';}).join(''):'<span class=hmsub style="color:#5a6172">no noted days</span>';
    const good=st.dist[3]+st.dist[4],rough=st.dist[0]+st.dist[1],gpct=Math.round(good/st.n*100);
    sb.innerHTML='<div class=hmstat><span class=hmbig style="color:'+moodColor(st.avg)+'">'+st.avg.toFixed(2)+'</span><span class=hmsub>avg mood</span>'+dArrow+'</div>'
      +'<div class=hmstat><span class=hmbig2 style="color:#91cf60">'+gpct+'%</span><span class=hmsub>good days (4-5)</span><div class=hmdist title="daily mood distribution ('+st.n+' days logged)">'+distBar+'</div><span class=hmd style="color:#d98a6f;margin-top:2px">'+rough+' rough days (1-2)</span></div>'
      +'<div class=hmstat style="flex:1;min-width:0"><span class=hmsub>standout days (best mood + a note)</span><div class=hmdays>'+sdRows+'</div></div>';
    row.appendChild(sb);
  }
  hm.appendChild(row);
}
function line(id,labels,sets,ms,span){const sg=span===undefined?true:span;new Chart(document.getElementById(id),{type:'line',data:{labels,datasets:sets.map(s=>({label:s.l,data:s.d,borderColor:s.c,backgroundColor:s.c,borderWidth:1.6,pointRadius:sg?0:1.5,tension:.25,spanGaps:sg,yAxisID:s.y||'y'}))},options:{responsive:true,interaction:{mode:'index',intersect:false},plugins:{legend:{display:sets.length>1},ms:ms||null},scales:{x:{ticks:{maxTicksLimit:12}},y:{position:'left'}}}});}
line('cMood',D.mh.labels,[{l:'mood (5=best)',d:D.mh.series.mood,c:'#4ea1ff'},{l:'anxiety',d:D.mh.series.anxiety,c:'#ffb000'},{l:'depressed',d:D.mh.series.depressed,c:'#ff5d5d'},{l:'elevated',d:D.mh.series.elevated,c:'#9d7bff'}],D.milestones);
line('cHR',D.canon.labels,[{l:'resting HR',d:D.canon.series.resting_hr,c:'#ff5d5d'}],null,false);
line('cSleep',D.canon.labels,[{l:'sleep',d:D.canon.series.sleep_hours,c:'#4ea1ff'}],null,false);
line('cSteps',D.canon.labels,[{l:'steps',d:D.canon.series.steps,c:'#91cf60'}],null,false);
(function(){const ds=Object.keys(D.rel.series).map(p=>({type:'bar',label:p,data:D.rel.series[p],backgroundColor:D.rel.colors[p],stack:'soc',yAxisID:'y1',order:2}));
ds.push({type:'line',label:'mood',data:D.mh.series.mood,borderColor:'#ffffff',backgroundColor:'#ffffff',borderWidth:2.5,pointRadius:0,tension:.25,spanGaps:true,yAxisID:'y',order:0});
new Chart(document.getElementById('cRel'),{data:{labels:D.rel.labels,datasets:ds},options:{layout:{padding:{bottom:10}},interaction:{mode:'index',intersect:false},plugins:{legend:{display:true},ms:D.milestones,firstmark:D.rel.firsts},scales:{x:{stacked:true,ticks:{maxTicksLimit:14}},y:{position:'left',title:{display:true,text:'mood'}},y1:{position:'right',stacked:true,title:{display:true,text:'social tags/mo'},grid:{drawOnChartArea:false}}}}});})();
new Chart(document.getElementById('cTags'),{type:'bar',data:{labels:D.tags.map(t=>t.tag),datasets:[{data:D.tags.map(t=>+t.d.toFixed(2)),backgroundColor:D.tags.map(t=>t.d>=0?'#1a9850':'#d73027')}]},options:{indexAxis:'y',plugins:{legend:{display:false}},scales:{y:{ticks:{font:{size:10}}}}}});
// --- sleep-quality cut-out charts ---
(function(){const O=D.oxygen;new Chart(document.getElementById('cOdi'),{type:'line',data:{labels:O.labels,datasets:[{label:'oxygen dips/hr (ODI)',data:O.odi,borderColor:'#ff5d5d',backgroundColor:'#ff5d5d',borderWidth:1.8,pointRadius:0,tension:.25,spanGaps:true,yAxisID:'y'},{label:'screen threshold (5/hr)',data:O.labels.map(()=>O.threshold),borderColor:'#8b93a3',borderDash:[5,4],borderWidth:1,pointRadius:0,yAxisID:'y'},{label:'% night <90% (T90)',data:O.t90,borderColor:'#ffb000',backgroundColor:'#ffb000',borderWidth:1.4,pointRadius:0,tension:.25,spanGaps:true,yAxisID:'y1'}]},options:{interaction:{mode:'index',intersect:false},plugins:{legend:{display:true}},scales:{x:{ticks:{maxTicksLimit:12}},y:{position:'left',title:{display:true,text:'dips/hr'}},y1:{position:'right',title:{display:true,text:'% night <90%'},grid:{drawOnChartArea:false}}}}});})();
(function(){const A=D.sleepArch;new Chart(document.getElementById('cArch'),{type:'line',data:{labels:A.labels,datasets:[{label:'deep %',data:A.deep,borderColor:'#4ea1ff',backgroundColor:'#4ea1ff',borderWidth:1.8,pointRadius:0,tension:.25,spanGaps:true,yAxisID:'y'},{label:'REM %',data:A.rem,borderColor:'#9d7bff',backgroundColor:'#9d7bff',borderWidth:1.8,pointRadius:0,tension:.25,spanGaps:true,yAxisID:'y'},{label:'efficiency %',data:A.eff,borderColor:'#1a9850',backgroundColor:'#1a9850',borderWidth:1.4,pointRadius:0,tension:.25,spanGaps:true,yAxisID:'y1'}]},options:{interaction:{mode:'index',intersect:false},plugins:{legend:{display:true}},scales:{x:{ticks:{maxTicksLimit:12}},y:{position:'left',title:{display:true,text:'deep / REM %'}},y1:{position:'right',title:{display:true,text:'efficiency %'},grid:{drawOnChartArea:false}}}}});})();
(function(){const H=D.hoursLoose;new Chart(document.getElementById('cHrs'),{type:'line',data:{labels:H.labels,datasets:[{label:'hours slept (monthly avg)',data:H.hours,borderColor:'#4ea1ff',backgroundColor:'#4ea1ff',borderWidth:1.5,pointRadius:0,tension:.25,spanGaps:false,yAxisID:'y'},...H.segLines.map((d,i)=>({label:H.segNames[i],data:d,borderColor:['#7fd6b0','#ffd27a','#ff9d9d','#c792ea'][i%4],borderDash:[6,3],borderWidth:1.6,pointRadius:0,spanGaps:true,yAxisID:'y'})),{label:'mood',data:H.mood,borderColor:'#ffffff',backgroundColor:'#ffffff',borderWidth:1.2,pointRadius:0,tension:.25,spanGaps:true,yAxisID:'y1'}]},options:{interaction:{mode:'index',intersect:false},plugins:{legend:{display:true},ms:H.bounds},scales:{x:{ticks:{maxTicksLimit:14}},y:{position:'left',title:{display:true,text:'hours slept'}},y1:{position:'right',title:{display:true,text:'mood'},grid:{drawOnChartArea:false}}}}});})();
Object.keys(D.labs).forEach((a,i)=>{const L=D.labs[a];const ds=[{label:a,data:L.pts,borderColor:'#4ea1ff',backgroundColor:'#4ea1ff',borderWidth:1.6,pointRadius:3,tension:.2}];if(L.lo!=null)ds.push({label:'ref low',data:L.pts.map(p=>({x:p.x,y:L.lo})),borderColor:'#5a6172',borderDash:[4,4],borderWidth:1,pointRadius:0});if(L.hi!=null)ds.push({label:'ref high',data:L.pts.map(p=>({x:p.x,y:L.hi})),borderColor:'#5a6172',borderDash:[4,4],borderWidth:1,pointRadius:0});new Chart(document.getElementById('lab'+i),{type:'line',data:{datasets:ds},options:{plugins:{legend:{display:false}},scales:{x:{type:'category'},y:{beginAtZero:false}}}});});
</script></body></html>`;
writeFileSync(join(out, 'dashboard.html'), html);
console.log(`dashboard.html written (${(html.length / 1024).toFixed(0)} KB) -> exports/dashboard.html`);
console.log(`heatmap days ${heatmap.length}, mood months ${mh.labels.length}, tags ${tags.length}, labs ${Object.keys(labs).length}`);
db.close();

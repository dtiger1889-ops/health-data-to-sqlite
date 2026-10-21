// Per-day activity construct: what kind of exercise was done (TYPE) and how much (GRADE).
// Called by build.mjs (buildActivityConstruct); harden_z.mjs uses collectLoadSources /
// computeZReference. Writes the activity_day table and activity.* rows in fact_daily.
//
// Two separate axes, never merged into one number:
//   - intent (self-report: Strong / mood-tracker tags / eMoods symptoms) says WHAT was done;
//   - load (devices: fitbit / googlefit / hc) says HOW MUCH movement, but not what kind.
// Each axis is coalesced by recency only within itself. `activity_day.day_type` is a merged
// view for quick queries; models that try to explain mood should use the separate columns
// (strength_intent / cardio_intent / load_z), not the merge. A type is never inferred from
// load alone (a high-movement day with no self-report is 'active_untyped', not cardio).
//
// Missing is not zero: a device reading of 0 (worn, sedentary) is different from no device
// (load_z NULL). Intent 'none' is only written on days that have a self-report entry;
// otherwise intent_type = 'unknown'.
//
// Grades are z-scores within each source. Each source's mean/sd come from z_reference.json
// (written by harden_z.mjs), so a day's z depends only on its own raw value and does not shift
// when new data is added. Sources are standardized separately, so different devices are never
// pooled. Without z_reference.json the build standardizes against the current data and sets
// build_meta.z_frozen = 0, which makes validate.mjs fail. load_source / load_era record which
// device supplied each day.
import { createHash } from 'node:crypto';
import { roleMetrics } from './tracker.mjs';
import { EMOODS_STRENGTH_SYMPTOM, EMOODS_STRENGTH_YES, EMOODS_CARDIO_SYMPTOM, EMOODS_CARDIO_EXERCISE_MIN } from './config/settings.mjs';

// The four per-source scales used for grades. harden_z.mjs and buildActivityConstruct both call
// this, so the stored reference is computed over exactly the values the build standardizes.
export function collectLoadSources(db) {
  const sel = (metric) =>
    new Map(db.prepare('SELECT date,value_num FROM fact_daily WHERE metric=? AND value_num IS NOT NULL').all(metric).map((r) => [r.date, r.value_num]));
  const fitVery = sel('fitbit.very_active_min');
  const fitMod = sel('fitbit.moderately_active_min');
  const fitMVPA = new Map(); // fitbit MVPA = very + moderately active minutes
  for (const d of new Set([...fitVery.keys(), ...fitMod.keys()])) fitMVPA.set(d, (fitVery.get(d) || 0) + (fitMod.get(d) || 0));
  return { fitMVPA, gfMove: sel('googlefit.move_min'), hcCal: sel('hc.active_calories'), strongVol: sel('strong.volume_kg') };
}

// Which raw metrics each scale is built from. Feeds definition_hash, so changing this list
// invalidates an existing z_reference.json (the build throws until harden_z.mjs is re-run).
export const Z_FORMULA_VERSION = 'pop-z-v1'; // population z, zeros included, per-source
export const Z_SOURCE_METRICS = {
  'fitbit.MVPA': ['fitbit.very_active_min', 'fitbit.moderately_active_min'],
  'googlefit.move_min': ['googlefit.move_min'],
  'hc.active_calories': ['hc.active_calories'],
  'strong.volume_kg': ['strong.volume_kg'],
};
export function zDefinitionHash() {
  return createHash('sha1').update(JSON.stringify({ v: Z_FORMULA_VERSION, s: Z_SOURCE_METRICS })).digest('hex').slice(0, 12);
}

// Compute the z reference from a built db (used by harden_z.mjs). One {mean,sd,n,lo,hi} per source.
export function computeZReference(db) {
  const m = collectLoadSources(db);
  const mk = (map) => { const s = zStats([...map.values()]); const ds = [...map.keys()].sort(); return { mean: s.mean, sd: s.sd, n: ds.length, lo: ds[0] ?? null, hi: ds[ds.length - 1] ?? null }; };
  return {
    definition_hash: zDefinitionHash(),
    formula: Z_FORMULA_VERSION,
    sources: { 'fitbit.MVPA': mk(m.fitMVPA), 'googlefit.move_min': mk(m.gfMove), 'hc.active_calories': mk(m.hcCal), 'strong.volume_kg': mk(m.strongVol) },
  };
}

export function buildActivityConstruct(db, { round, zref = null }) {
  const sel = (metric) =>
    new Map(db.prepare('SELECT date,value_num FROM fact_daily WHERE metric=? AND value_num IS NOT NULL').all(metric).map((r) => [r.date, r.value_num]));

  // ---- self-report intent sources ----
  // device-load + strength-volume maps come from collectLoadSources
  const { fitMVPA, gfMove, hcCal, strongVol } = collectLoadSources(db);
  // mood-tracker exercise activities (roles strength / cardio in config/mood_tracker.mjs); union of each role's names
  const selRole = (role) => { const out = new Map(); for (const m of roleMetrics(role)) for (const [d, v] of sel(m)) out.set(d, (out.get(d) ?? 0) + v); return out; };
  const dlStrength = selRole('strength');   // binary-ish (count)
  const dlCardio = selRole('cardio');
  // eMoods custom symptoms used as exercise buttons. Their names and value meanings are set in
  // pipeline/config/settings.mjs (EMOODS_STRENGTH_* / EMOODS_CARDIO_*); a name left null means
  // that button is not used. Value 1 is always the "no" answer, so never read value > 0 as
  // "did it": every logged day has value >= 1. cardio_grade keeps the full value range.
  const CARDIO_EXERCISE_MIN = EMOODS_CARDIO_EXERCISE_MIN;
  const emByName = (name, minVal) => {
    if (name == null) return new Map();
    const m = new Map();
    for (const r of db.prepare(`
      SELECT substr(e.DATE_YYYY_MM_DD,1,10) d, MAX(CAST(ecs.VALUE AS REAL)) v
      FROM emoods_entry_custom_symptom ecs
      JOIN emoods_entry e ON e.ID = ecs.ENTRY
      JOIN emoods_custom_symptom cs ON cs.ID = ecs.SYMPTOM
      WHERE cs.NAME = ? AND CAST(ecs.VALUE AS REAL) >= ?
      GROUP BY d`).all(name, minVal)) m.set(r.d, r.v);
    return m;
  };
  const emStrengthYes = emByName(EMOODS_STRENGTH_SYMPTOM, EMOODS_STRENGTH_YES); // yes days (strength intent)
  const emCardioEx = emByName(EMOODS_CARDIO_SYMPTOM, CARDIO_EXERCISE_MIN); // exercise-level days (cardio intent)
  const emCardioGrade = emByName(EMOODS_CARDIO_SYMPTOM, 1);  // every logged value (behavioral grade)

  // ---- intent-coverage instrument: a self-report entry existed that day ----
  const covered = new Set();
  for (const m of ['daylio.mood_score', 'daylio.entry_count'])
    for (const d of sel(m).keys()) covered.add(d);
  for (const r of db.prepare('SELECT DISTINCT substr(DATE_YYYY_MM_DD,1,10) d FROM emoods_entry WHERE DATE_YYYY_MM_DD IS NOT NULL').all()) covered.add(r.d);
  for (const d of strongVol.keys()) covered.add(d);

  // ---- device load sources (TYPELESS objective load), coalesced by recency hc>googlefit>fitbit ----
  // within-source z scales: taken from z_reference.json when present (stable across rebuilds),
  // else computed from the current data. Each device is standardized on its own.
  // Zeros are real sedentary days and stay in the distribution.
  const liveStats = {
    'fitbit.MVPA': zStats([...fitMVPA.values()]),
    'googlefit.move_min': zStats([...gfMove.values()]),
    'hc.active_calories': zStats([...hcCal.values()]),
    'strong.volume_kg': zStats([...strongVol.values()]),
  };
  let zFrozen = false, zRefHash = '', zRefBuiltAt = '';
  if (zref) {
    if (zref.definition_hash !== zDefinitionHash())
      throw new Error(`z_reference.json definition_hash mismatch (have ${zref.definition_hash}, expected ${zDefinitionHash()}) -- the z-source definition changed; re-run harden_z.mjs`);
    for (const k of Object.keys(liveStats))
      if (!zref.sources?.[k]) throw new Error(`z_reference.json missing frozen stats for ${k} -- re-run harden_z.mjs`);
    zFrozen = true; zRefHash = zref.definition_hash; zRefBuiltAt = zref.built_at || '';
  }
  const statFor = (k) => (zFrozen ? { mean: zref.sources[k].mean, sd: zref.sources[k].sd } : liveStats[k]);
  const zfit = statFor('fitbit.MVPA'), zgf = statFor('googlefit.move_min'), zhc = statFor('hc.active_calories'), zvol = statFor('strong.volume_kg');
  const loadSources = [
    { name: 'hc', era: 'healthconnect', unit: 'kcal', map: hcCal, z: zhc },
    { name: 'googlefit', era: 'googlefit', unit: 'min', map: gfMove, z: zgf },
    { name: 'fitbit', era: 'fitbit', unit: 'min', map: fitMVPA, z: zfit },
  ];

  // ---- assemble per-day rows over the union of every contributing date ----
  const dates = new Set([
    ...covered, ...fitMVPA.keys(), ...gfMove.keys(), ...hcCal.keys(),
    ...dlStrength.keys(), ...dlCardio.keys(), ...emStrengthYes.keys(), ...emCardioGrade.keys(),
  ]);

  const gradeFromZ = (z) => (z == null ? null : z >= 1.5 ? 3 : z >= 0.5 ? 2 : z >= -0.5 ? 1 : 0);

  const rows = [];
  for (const date of dates) {
    // intent axis
    const strengthSrc = [];
    if (strongVol.has(date)) strengthSrc.push('strong');
    if (dlStrength.has(date)) strengthSrc.push('daylio');
    if (emStrengthYes.has(date)) strengthSrc.push('emoods');
    const cardioSrc = [];
    if (dlCardio.has(date)) cardioSrc.push('daylio');
    if (emCardioEx.has(date)) cardioSrc.push('emoods');
    const strength_intent = strengthSrc.length ? 1 : 0;
    const cardio_intent = cardioSrc.length ? 1 : 0;
    const isCovered = covered.has(date) ? 1 : 0;

    let intent_type;
    if (strength_intent && cardio_intent) intent_type = 'both';
    else if (strength_intent) intent_type = 'strength';
    else if (cardio_intent) intent_type = 'cardio';
    else intent_type = isCovered ? 'none' : 'unknown';

    // graded intent (self-report). strength is yes/no in eMoods, so its only intensity grade is
    // Strong volume z (only on days with a Strong log). cardio_grade keeps the button's
    // full value range, including values below EMOODS_CARDIO_EXERCISE_MIN, independent of cardio_intent.
    const strength_vol_z = strongVol.has(date) ? round(zScore(strongVol.get(date), zvol), 3) : null;
    const cardio_grade = emCardioGrade.has(date) ? emCardioGrade.get(date) : null;
    const intent_source = [...new Set([...strengthSrc, ...cardioSrc])].join(',') || null;

    // load axis (typeless), coalesce-by-recency
    let load_z = null, load_raw = null, load_unit = null, load_source = null, load_era = null, n_load = 0;
    for (const s of loadSources) if (s.map.has(date)) n_load++;
    for (const s of loadSources) {
      if (s.map.has(date)) { // first present = freshest by precedence order
        load_raw = round(s.map.get(date), 2);
        load_z = round(zScore(load_raw, s.z), 3);
        load_unit = s.unit; load_source = s.name; load_era = s.era;
        break;
      }
    }
    const load_grade = gradeFromZ(load_z); // NULL when no device that day (distinct from 0)

    // coverage flag: which axes were observed this day ("not observed" is different from "no")
    const coverage = isCovered && n_load ? 'full' : isCovered ? 'intent_only' : n_load ? 'device_only' : 'none';

    // merged day_type for convenience -- type only ever comes from intent, never from load
    let day_type;
    if (intent_type === 'both' || intent_type === 'strength' || intent_type === 'cardio') day_type = intent_type;
    else if (intent_type === 'none') day_type = (load_grade != null && load_grade >= 2) ? 'active_untyped' : 'rest';
    else day_type = (load_grade != null && load_grade >= 2) ? 'active_untyped' : 'unknown';

    rows.push({ date, intent_type, strength_intent, cardio_intent, intent_source,
      strength_vol_z, cardio_grade,
      load_z, load_grade, load_raw, load_unit, load_source, load_era, n_load_sources: n_load,
      coverage, day_type });
  }
  rows.sort((a, b) => (a.date < b.date ? -1 : 1));

  // ---- activity_day table (dropped and rebuilt on every build) ----
  db.exec(`DROP TABLE IF EXISTS activity_day;
    CREATE TABLE activity_day (
      date TEXT PRIMARY KEY,
      intent_type TEXT, strength_intent INT, cardio_intent INT, intent_source TEXT,
      strength_vol_z REAL, cardio_grade INT, load_z REAL, load_grade INT, load_raw REAL,
      load_unit TEXT, load_source TEXT, load_era TEXT, n_load_sources INT,
      coverage TEXT, day_type TEXT);`);
  const ins = db.prepare(`INSERT INTO activity_day
    (date,intent_type,strength_intent,cardio_intent,intent_source,strength_vol_z,cardio_grade,
     load_z,load_grade,load_raw,load_unit,load_source,load_era,n_load_sources,coverage,day_type)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  db.prepare('BEGIN').run();
  for (const r of rows) ins.run(r.date, r.intent_type, r.strength_intent, r.cardio_intent, r.intent_source,
    r.strength_vol_z, r.cardio_grade,
    r.load_z, r.load_grade, r.load_raw, r.load_unit, r.load_source, r.load_era, r.n_load_sources, r.coverage, r.day_type);
  db.prepare('COMMIT').run();

  // ---- overlay numeric axes into fact_daily so generic readers (corr.mjs/lag.mjs) pick them up ----
  const fd = db.prepare('INSERT OR REPLACE INTO fact_daily (date,source,metric,value_num,value_text) VALUES (?,?,?,?,?)');
  db.prepare('BEGIN').run();
  for (const r of rows) {
    // intent (only on covered days -- keeps 'no instrument' out of fact_daily as absence, not 0)
    if (r.coverage === 'full' || r.coverage === 'intent_only') {
      fd.run(r.date, 'activity', 'activity.strength_intent', r.strength_intent, r.intent_source);
      fd.run(r.date, 'activity', 'activity.cardio_intent', r.cardio_intent, r.intent_source);
      fd.run(r.date, 'activity', 'activity.trained', (r.strength_intent || r.cardio_intent) ? 1 : 0, r.intent_type);
    }
    if (r.strength_vol_z != null) fd.run(r.date, 'activity', 'activity.strength_vol_z', r.strength_vol_z, 'strong');
    // cardio_grade = the raw eMoods button value (1 = the "no" answer, higher = more); values >=
    // EMOODS_CARDIO_EXERCISE_MIN count as exercise. Kept on all logged days.
    if (r.cardio_grade != null) fd.run(r.date, 'activity', 'activity.cardio_grade', r.cardio_grade, 'emoods');
    // load (only where a device observed -- NULL stays absent, never 0)
    if (r.load_z != null) {
      fd.run(r.date, 'activity', 'activity.load_z', r.load_z, r.load_source);
      fd.run(r.date, 'activity', 'activity.load_grade', r.load_grade, r.load_source);
    }
  }
  db.prepare('COMMIT').run();

  const dm = db.prepare('INSERT OR REPLACE INTO dim_metric VALUES (?,?,?,?,?,?,?,?)');
  const defs = [
    ['activity.strength_intent', 'activity', 'activity', '0/1', 0, 1, '', 'Strength workout intent (strong|daylio|emoods); covered days only'],
    ['activity.cardio_intent', 'activity', 'activity', '0/1', 0, 1, '', 'Cardio workout intent (daylio|emoods); covered days only'],
    ['activity.trained', 'activity', 'activity', '0/1', 0, 1, '', 'Any self-report workout intent; covered days only'],
    ['activity.strength_vol_z', 'activity', 'activity', 'z', null, null, '', 'Strong lifting volume, within-source z (days with a Strong workout log)'],
    ['activity.cardio_grade', 'activity', 'activity', '1-4', 1, 4, 'better', 'eMoods cardio button value, 1 = none up to 4 = most; at or above EMOODS_CARDIO_EXERCISE_MIN counts as exercise'],
    ['activity.load_z', 'activity', 'activity', 'z', null, null, '', 'Objective device load (MVPA>move_min>active_cal), within-source z, coalesce-by-recency hc>gf>fitbit; TYPELESS'],
    ['activity.load_grade', 'activity', 'activity', '0-3', 0, 3, 'better', 'Device load ordinal from load_z (NULL=no device, distinct from 0)'],
  ];
  for (const d of defs) dm.run(...d);

  // ---- build_meta stamp (validate.mjs reads this; reports can cite which z reference was used) ----
  db.exec('CREATE TABLE IF NOT EXISTS build_meta (key TEXT PRIMARY KEY, value TEXT)');
  const meta = db.prepare('INSERT OR REPLACE INTO build_meta (key,value) VALUES (?,?)');
  meta.run('z_frozen', zFrozen ? '1' : '0');
  meta.run('z_reference_hash', zRefHash);
  meta.run('z_reference_built_at', zRefBuiltAt);
  meta.run('z_definition_hash', zDefinitionHash());
  meta.run('activity_built_at', new Date().toISOString());

  return rows.length;
}

// population z stats over a numeric array (zeros are real data, kept)
function zStats(vals) {
  const xs = vals.filter((v) => v != null && Number.isFinite(v));
  const n = xs.length || 1;
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  const variance = xs.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
  return { mean, sd: Math.sqrt(variance) || 1 };
}
function zScore(x, { mean, sd }) { return (x - mean) / sd; }

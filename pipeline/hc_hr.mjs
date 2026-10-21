// Probe: prints day counts and date ranges per source for resting HR and sleep hours in health.db.
// Run from pipeline/ after a build: node hc_hr.mjs
import { DatabaseSync } from 'node:sqlite';
const d = new DatabaseSync('health.db');
for (const m of ['fitbit.resting_hr','googlefit.hr_min','hc.hr_min'])
  { const r=d.prepare("SELECT count(*) n,min(date) lo,max(date) hi FROM fact_daily WHERE metric=?").get(m); console.log('  '+m.padEnd(20)+' '+String(r.n).padStart(4)+' days  '+r.lo+' -> '+r.hi); }
const sl=d.prepare("SELECT 'saa' s,count(*) n,min(date) lo,max(date) hi FROM fact_daily WHERE metric='saa.sleep_hours' UNION ALL SELECT 'fitbit',count(*),min(date),max(date) FROM fact_daily WHERE metric='fitbit.sleep_asleep_min' UNION ALL SELECT 'hc',count(*),min(date),max(date) FROM fact_daily WHERE metric='hc.sleep_hours'").all();
console.log('--- sleep coverage ---'); for(const r of sl) console.log('  '+r.s.padEnd(8)+String(r.n).padStart(5)+' days  '+r.lo+' -> '+r.hi);

// Doctor-handoff export: FHIR R4 bundle + printable HTML summary of lab_result and
// clinical_event, written to pipeline/exports/. Fill in PATIENT first. Lab panels and event
// categories you don't want in the export go in EXPORT_EXCLUDE_PANELS and
// EXPORT_EXCLUDE_EVENT_CATEGORIES in pipeline/config/settings.mjs (both ship empty).
// Run: node export.mjs
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { EXPORT_EXCLUDE_PANELS, EXPORT_EXCLUDE_EVENT_CATEGORIES } from './config/settings.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const out = join(root, 'exports');
mkdirSync(out, { recursive: true });
const db = new DatabaseSync(join(root, 'health.db'));

const PATIENT = { id: 'patient-anon', family: '<FAMILY_NAME>', given: ['<GIVEN_NAME>'], gender: '<GENDER>', birthDate: '<YYYY-MM-DD>' };  // fill in before export
// lab panels / event categories you don't want in the export (set in pipeline/config/settings.mjs)
const EXCLUDE_PANELS = new Set(EXPORT_EXCLUDE_PANELS);
const EXCLUDE_EVENT_CATS = new Set(EXPORT_EXCLUDE_EVENT_CATEGORIES);
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const labs = db.prepare(`SELECT date,panel,analyte,value_num,value_text,unit,ref_low,ref_high,ref_text,flag,source_file
                         FROM lab_result ORDER BY date,panel,analyte`).all()
  .filter((r) => !EXCLUDE_PANELS.has(r.panel));
const events = db.prepare(`SELECT date,category,title,detail,provider,source_file FROM clinical_event ORDER BY date`).all()
  .filter((e) => !EXCLUDE_EVENT_CATS.has(e.category));

// ---------- FHIR R4 collection bundle ----------
const entries = [{ resource: { resourceType: 'Patient', id: PATIENT.id, name: [{ family: PATIENT.family, given: PATIENT.given }], gender: PATIENT.gender, birthDate: PATIENT.birthDate } }];
let n = 0;
for (const r of labs) {
  const obs = {
    resourceType: 'Observation', id: `lab-${++n}`, status: 'final',
    category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] }],
    code: { text: r.analyte }, subject: { reference: `Patient/${PATIENT.id}` }, effectiveDateTime: r.date,
  };
  if (r.value_num !== null) obs.valueQuantity = { value: r.value_num, unit: r.unit || undefined };
  else obs.valueString = r.value_text;
  if (r.ref_low !== null || r.ref_high !== null) {
    obs.referenceRange = [{}];
    if (r.ref_low !== null) obs.referenceRange[0].low = { value: r.ref_low, unit: r.unit || undefined };
    if (r.ref_high !== null) obs.referenceRange[0].high = { value: r.ref_high, unit: r.unit || undefined };
  } else if (r.ref_text) obs.referenceRange = [{ text: r.ref_text }];
  if (r.flag) obs.interpretation = [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation', code: r.flag }] }];
  entries.push({ resource: obs });
}
for (const e of events) {
  entries.push({ resource: {
    resourceType: 'Observation', id: `event-${++n}`, status: 'final',
    category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'exam' }] }],
    code: { text: e.title }, subject: { reference: `Patient/${PATIENT.id}` }, effectiveDateTime: e.date,
    valueString: e.detail, note: e.provider ? [{ text: `Provider: ${e.provider}` }] : undefined,
  } });
}
const bundle = { resourceType: 'Bundle', type: 'collection', timestamp: new Date().toISOString(), entry: entries };
writeFileSync(join(out, 'fhir_bundle.json'), JSON.stringify(bundle, null, 2));

// ---------- HTML summary (pivot per panel) ----------
const dates = [...new Set(labs.map((r) => r.date))].sort();
const panels = [...new Set(labs.map((r) => r.panel))];
const cell = (r) => r ? esc(r.value_num !== null ? r.value_num : r.value_text) + (r.flag ? ` <b class=f>${r.flag}</b>` : '') : '';
let tables = '';
for (const panel of panels) {
  const rowsP = labs.filter((r) => r.panel === panel);
  const analytes = [...new Set(rowsP.map((r) => r.analyte))];
  const usedDates = dates.filter((d) => rowsP.some((r) => r.date === d));
  let body = '';
  for (const a of analytes) {
    const meta = rowsP.find((r) => r.analyte === a);
    const ref = meta.ref_low !== null || meta.ref_high !== null ? `${meta.ref_low ?? ''}-${meta.ref_high ?? ''}` : (meta.ref_text || '');
    body += `<tr><td class=a>${esc(a)}</td><td class=u>${esc(meta.unit || '')}</td><td class=r>${esc(ref)}</td>`;
    for (const d of usedDates) body += `<td>${cell(rowsP.find((r) => r.date === d && r.analyte === a))}</td>`;
    body += '</tr>';
  }
  tables += `<h3>${esc(panel)}</h3><table><thead><tr><th>Analyte</th><th>Unit</th><th>Ref</th>${usedDates.map((d) => `<th>${d}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table>`;
}
const flagged = labs.filter((r) => r.flag);
const flaggedRows = flagged.map((r) => `<tr><td>${r.date}</td><td class=a>${esc(r.analyte)}</td><td>${esc(r.value_num ?? r.value_text)} ${esc(r.unit || '')}</td><td>${r.ref_low ?? ''}-${r.ref_high ?? ''}</td><td class=f>${r.flag}</td></tr>`).join('');
const eventRows = events.map((e) => `<tr><td>${e.date}</td><td class=a>${esc(e.title)}</td><td>${esc(e.detail)}</td><td>${esc(e.provider || '')}</td></tr>`).join('');

const html = `<!doctype html><html><head><meta charset=utf-8><title>Health Summary - ${PATIENT.given.join(' ')} ${PATIENT.family}</title>
<style>
@page{margin:14mm} body{font:11px/1.4 -apple-system,Segoe UI,Arial,sans-serif;color:#111}
h1{font-size:18px;margin:0 0 2px} h2{font-size:13px;border-bottom:2px solid #333;margin:18px 0 6px;padding-bottom:2px} h3{font-size:11px;margin:10px 0 3px;color:#333}
table{border-collapse:collapse;width:100%;margin-bottom:6px} th,td{border:1px solid #ccc;padding:2px 5px;text-align:right;font-size:10px}
th{background:#f0f0f0} td.a{text-align:left;font-weight:600} td.u,td.r{text-align:left;color:#666} b.f{color:#c00}
.meta{color:#555;font-size:10px;margin-bottom:4px} .disc{color:#777;font-size:9px;margin-top:18px;border-top:1px solid #ccc;padding-top:6px}
</style></head><body>
<h1>Health Summary — ${PATIENT.given.join(' ')} ${PATIENT.family}</h1>
<div class=meta>DOB ${PATIENT.birthDate} · ${PATIENT.gender} · generated ${new Date().toISOString().slice(0, 10)} · ${labs.length} lab results across ${dates.length} dates (${dates[0]}–${dates[dates.length - 1]})</div>
<h2>Out-of-range results</h2><table><thead><tr><th>Date</th><th>Analyte</th><th>Value</th><th>Ref</th><th>Flag</th></tr></thead><tbody>${flaggedRows || '<tr><td colspan=5>None</td></tr>'}</tbody></table>
<h2>Biomarker trends</h2>${tables}
<h2>Clinical notes / other results</h2><table><thead><tr><th>Date</th><th>Item</th><th>Detail</th><th>Provider</th></tr></thead><tbody>${eventRows || '<tr><td colspan=4>None</td></tr>'}</tbody></table>
<div class=disc>Patient-compiled from personal lab records. Reference ranges as printed on source reports and may vary by lab/method. Not a substitute for the original signed reports.${EXCLUDE_PANELS.size || EXCLUDE_EVENT_CATS.size ? ' Some result categories excluded at patient request.' : ''}</div>
</body></html>`;
writeFileSync(join(out, 'health_summary.html'), html);

console.log(`FHIR bundle: ${entries.length - 1} observations + 1 patient -> exports/fhir_bundle.json`);
console.log(`HTML summary: ${labs.length} labs, ${panels.length} panels, ${events.length} events -> exports/health_summary.html`);
db.close();

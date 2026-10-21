// ============================================================================
// SETTINGS -- dates, devices and lists that depend on YOUR data and history.
//
// Every value ships as a neutral default: null means "work it out from the
// data" where a script can, and "not set" where it cannot (that script then
// stops with a message naming the setting to fill in). Lists ship empty.
// Dates are 'YYYY-MM-DD' strings.
// ============================================================================

// ---- Date range ----
// First date of mood-tracker data to use. null = from the first day in the database.
export const MOOD_START = null;

// ---- Devices ----
// How the reports name your sleep/oxygen wearable in their text.
export const DEVICE_NAME = 'the watch';
// First night of your current watch's sleep/oxygen data (the doctor reports and the
// sleep-quality analysis start here). null = the first night with watch sleep data in the database.
export const WATCH_START = null;
// Device switch-overs, drawn as marks on the dashboard's hours-slept chart and used to split
// its per-device averages. Each entry: { date: 'YYYY-MM-DD', label: 'short text for the mark' }.
// Fill this in with your own switch-overs; empty = one average line for the whole history.
export const DEVICE_CHANGES = [];
// Name of the Fitbit export folder inside your exports folder (see pipeline/paths.mjs).
export const FITBIT_EXPORT_FOLDER = 'Fitbit Data';

// ---- Messaging (see pipeline/MESSAGING.md) ----
// Date your messaging export stopped being near-complete. Cannot be worked out from the data,
// so the messages_* scripts stop until it is set. If your export is complete for the whole
// period, set it to the day after your last message.
export const MESSAGING_SWITCH_DATE = null;

// ---- Time zone ----
// IANA time-zone name used to turn entry timestamps into a local hour of day.
// null = this computer's own time zone.
export const TIME_ZONE = null;

// ---- Weather ----
// First date weather_fetch.mjs downloads ('YYYY-MM-DD'). The WEATHER_START_DATE env var wins
// over this. null = the first date in health.db (so run build.mjs once first, or set this).
export const WEATHER_START = null;

// ---- Year ranges ----
// Winters (named by the year their February falls in) for cumulative_light_winter.mjs.
// null = every year that has mood data and weather data back to the previous October.
export const WINTER_YEARS = null;
// [firstYear, lastYear] for the year-over-year trend check in revalidate.mjs.
// null = every year in the mood data.
export const TREND_YEARS = null;

// ---- Chart annotations ----
// Shaded month bands on the monthly_profile.mjs chart, with a label row above it.
// Each entry: { from: 0-11, to: 0-11, label: 'text', color: '#rrggbb' } (0 = January).
// Fill this in from your own results if you want them marked; empty = no bands.
export const MONTHLY_PROFILE_BANDS = [];

// ---- Doctor report ----
// Findings you want listed in the "Patterns in the data" section of doctor_report.mjs.
// Each entry: { pattern: 'short name', reading: 'plain reading and its caveat' }.
// Fill this in from your own analyses; empty = the section is left out.
export const REPORT_PATTERNS = [];

// ---- eMoods exercise buttons (activity.mjs) ----
// eMoods lets you add custom "symptoms"; activity.mjs can read two of them as exercise
// self-reports. Set each name to the custom symptom's NAME exactly as it appears in your eMoods
// export; null = that button is not used. Value 1 is always the "no"/"none" answer.
// Strength: a yes/no button. Days at or above EMOODS_STRENGTH_YES count as a strength workout.
export const EMOODS_STRENGTH_SYMPTOM = null;
export const EMOODS_STRENGTH_YES = 2;
// Cardio: a graded button (1 = none, higher = more). Days at or above EMOODS_CARDIO_EXERCISE_MIN
// count as a cardio workout; lower non-1 values (for example light walking) are kept in
// activity.cardio_grade but are not counted as exercise.
export const EMOODS_CARDIO_SYMPTOM = null;
export const EMOODS_CARDIO_EXERCISE_MIN = 3;

// ---- Labs ----
// Lab analytes shown by doctor_report.mjs (most recent value of each) and dashboard.mjs (trend
// charts). Each name must match the "analyte" field exactly as you wrote it in raw/labs*.json;
// a name with no rows is skipped. Both lists ship empty: fill in the tests you want shown.
// REPORT_LABS entry: { analyte: 'name in labs.json', label: 'name shown in the report', why: 'why it is listed' }.
// DASHBOARD_LABS entry: the analyte name as a string.
export const REPORT_LABS = [];
export const DASHBOARD_LABS = [];

// ---- Export ----
// Lab panels (lab_result.panel) and event categories (clinical_event.category) you do not
// want in the export.mjs clinician export. Fill in the ones you want left out.
export const EXPORT_EXCLUDE_PANELS = [];
export const EXPORT_EXCLUDE_EVENT_CATEGORIES = [];

// ---- Helper (no need to edit) ----
// Stops a script with a clear message when a setting it cannot work out is missing.
export function requireSetting(name, value) {
  if (value == null) {
    console.log(`${name} is not set. Set ${name} in pipeline/config/settings.mjs, then run this again.`);
    process.exit(1);
  }
  return value;
}

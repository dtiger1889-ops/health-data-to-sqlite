# health-data-to-sqlite

![The HTML dashboard built by dashboard.mjs: a daily mood calendar per year and monthly mood, anxiety, depressed and elevated lines. All data in this picture is invented.](assets/dashboard.png)

Scripts that pull your health data out of the apps you already use and load it into one database you can query and chart: Daylio (mood), eMoods, Fitbit / Google Takeout, Sleep as Android, Health Connect, symptom trackers, and lab results you transcribe by hand from your lab reports (see "Labs and clinical events") — all loaded into one SQLite database (`health.db`) and analyzed with a set of Node (`.mjs`) scripts.

**This repo ships code only.** No database, no exports, no analysis results — those stay wherever you keep your health data. Placeholders like `<YOUR_DRIVE_ACCOUNT>` and the `PATIENT` block in `export.mjs` mark where your values go.

## How it works

The pipeline runs in four stages. Every stage reads the output of the one before it, so you can stop after any stage and inspect what it made.

| Stage | What goes in | What it does | What comes out |
|---|---|---|---|
| **1. Collect** | App exports you save to one folder (mood tracker backup, wearable exports, symptom-tracker backups) | `extract.ps1` (or `refresh_selfreport.ps1`, which also refreshes Health Connect first) finds the newest export of each app, unzips it, and converts it to plain JSON | One JSON file per source in `pipeline/raw/` |
| **2. Build** | `pipeline/raw/*.json` | `node build.mjs` loads every source into one SQLite file. The mood tracker goes through its **adapter** (see below); each day becomes one row per metric in `fact_daily` | `pipeline/health.db` |
| **3. Check** | `health.db` | `node validate.mjs` asserts the invariants the analyses rely on and exits non-zero if any break. On the very first build, run `node harden_z.mjs` once, then build again | A pass/fail report |
| **4. Analyse and report** | `health.db` | Each analysis script answers one question and prints its result (some also save a `*_results.json` beside it). `dashboard.mjs` and `doctor_report.mjs` render HTML; `export.mjs` writes a FHIR bundle | Terminal output, `pipeline/exports/*.html`, results JSON |

### What you need

- Node.js 22.13 or newer. No packages to install. Node uses its built-in SQLite driver and prints an "ExperimentalWarning: SQLite is an experimental feature" line. This is expected.
- Your own app exports (mood tracker, wearable, symptom tracker). Raw data folders are git-ignored.
- No accounts, no API keys, no cloud service. Everything runs on your own computer and your health data never leaves it. The one exception is the optional weather step below, which sends your latitude, longitude, date range and time zone to Open-Meteo.

Optional:

- PowerShell for the collect step (`extract.ps1`, `refresh_selfreport.ps1`), which is written for Windows. On other systems, place the JSON files in `pipeline/raw/` yourself.
- `adb` only for `refresh_selfreport.ps1 -Pull`, which pulls exports off an Android phone.
- Internet access only for `weather_fetch.mjs`, which calls the free Open-Meteo archive. No key needed.

Tested on Windows 11 with Node 24. Other platforms are untested for the collect step.

### How you know it worked

Run `node pipeline/check_tracker.mjs` with no argument. It uses an invented sample shipped in `pipeline/samples/`. Working output names the adapter and file it read, then a `contract OK:` line with entry and activity counts, then a list of daily facts, then a table of activity roles and the names it matched. An error naming the adapter or a missing file means the config or path is wrong.

After a build, run from `pipeline/`:

- `node validate.mjs` exits with code 0 when every check passes. It exits non-zero, naming the failed check, when one breaks.
- `node dashboard.mjs` writes `pipeline/exports/dashboard.html`, which you open in a browser.

### Using it with an AI agent

No agent is needed. This is plain scripts with no plugin, skill, or agent instructions.

Where an agent can help: writing a new adapter for your mood tracker, or reading a script's header comment and explaining a result.

Example request for writing an adapter:

> Read `pipeline/adapters/_template.mjs` and `pipeline/config/mood_tracker.mjs`. Write an adapter for my `<your mood app>` export. Test it with `node pipeline/check_tracker.mjs <my export file>`. Do not upload the export anywhere or commit it.

An agent that reads your export sees your health data. Use one you trust with it.

**Where to start:**

1. Read this section, then `pipeline/config/mood_tracker.mjs`: it says which mood app is plugged in and what your activities are called.
2. Run `node pipeline/check_tracker.mjs`. With no argument it runs the mood adapter on the invented sample in `pipeline/samples/` and shows exactly what the pipeline will see. Point it at your own export (`node pipeline/check_tracker.mjs pipeline/raw/<your file>`) to see which of your activities matched a role and which did not.
3. Run stages 2 and 3 (`node build.mjs`, then `node validate.mjs`, from `pipeline/`). Needs Node 22.13 or newer for the built-in SQLite; there are no npm dependencies.
4. Pick an analysis from the list below. Each script's header comment states its question, its method, and its known limits.

Other inputs (coordinates, medication ids, export folders) are environment variables, listed under "Environment variables" below.

**Where the raw device exports go:** the Health Connect database (`health_connect_export.db`) and the Fitbit export folder are read from the folder named by the `HEALTH_EXPORTS_DIR` environment variable, or from a `Smartdevice Exports/` folder at the top of this repo if it is not set. Git ignores that folder, so your raw data is never committed. The path logic lives in `pipeline/paths.mjs`.

### Settings

Dates, device names and lists that depend on your own history live in one file, `pipeline/config/settings.mjs`. Everything ships neutral: `null` means "work it out from the data" where a script can, lists ship empty. A script that needs a value it cannot work out stops and names the setting to fill in.

- **Date range:** `MOOD_START`, the first mood-tracker date to use (default: all data).
- **Devices:** `DEVICE_NAME` for report text, `WATCH_START` for the first night of watch sleep data (default: found from the data), `DEVICE_CHANGES` for the device switch-overs marked on the dashboard, `FITBIT_EXPORT_FOLDER` for the Fitbit export folder name.
- **Messaging:** `MESSAGING_SWITCH_DATE`, the date your message export stopped being near-complete (required by the `messages_*` scripts; see `pipeline/MESSAGING.md`).
- **Time zone:** `TIME_ZONE` for turning entry timestamps into local hours (default: this computer's zone); `weather_fetch.mjs` also uses it for day boundaries (default there: the zone at your coordinates).
- **Weather:** `WEATHER_START`, the first date `weather_fetch.mjs` downloads (default: the first date in `health.db`).
- **eMoods exercise buttons:** `EMOODS_STRENGTH_SYMPTOM` / `EMOODS_CARDIO_SYMPTOM`, the names of eMoods custom symptoms you use to log workouts, and the values that count as a workout (default: not used).
- **Labs:** `REPORT_LABS` and `DASHBOARD_LABS`, which lab tests the doctor report and dashboard show (empty by default; names must match your `labs*.json`).
- **Year ranges:** `WINTER_YEARS` and `TREND_YEARS` (default: every year in the data).
- **Chart and report annotations:** `MONTHLY_PROFILE_BANDS` (shaded months on the monthly profile) and `REPORT_PATTERNS` (findings listed in the doctor report); both empty by default, so nothing is shown.
- **Export exclusions:** `EXPORT_EXCLUDE_PANELS` and `EXPORT_EXCLUDE_EVENT_CATEGORIES`, the lab panels and event categories you want left out of the clinician export.

Missing sources are not guessed at: a script that needs one stops with a "no such table" or "file not found" error. `build.mjs` currently expects the mood-tracker, eMoods and bowel-log JSON files to exist in `pipeline/raw/`; the other sources are optional.

## Using a different mood tracker

The mood tracker is the one source built to be swapped. Three parts, each in its own file:

- **`pipeline/config/mood_tracker.mjs`** — the only file you edit for day-to-day changes. It names the adapter and export file, and maps **roles** (friends, exercise, sick, bad sleep, and so on) to the activity names *your* app uses. Every analysis asks for a role, never for a raw activity name. The defaults are generic names; replace them with yours. An empty list switches that activity off everywhere.
- **`pipeline/adapters/<app>.mjs`** — turns one app's export into a normalized list of entries: date, time, mood score on a 1-to-5 scale (5 = best), note, and activity ids. `daylio.mjs` ships; `_template.mjs` documents the contract for writing another. Apps with a different scale use `rescale()` from `tracker.mjs`.
- **`pipeline/tracker.mjs`** — the glue. It loads the adapter, checks its output against the contract, and writes it into the database. Analyses import their role lookups from here.

To switch apps: copy `adapters/_template.mjs` to `adapters/<yourapp>.mjs` and fill in `normalize()`, set `TRACKER.adapter` and `TRACKER.rawFile` in the config, rename the activities in `ACTIVITIES` to match your app, then run `check_tracker.mjs` on your export until every activity you care about shows a role.

What still assumes Daylio: the internal table and metric names keep the historical `daylio` prefix (`daylio_entry`, `daylio.mood_score`); any adapter writes to those names, so treat the prefix as a label, not a requirement. The collect step (`extract.ps1`, `refresh_selfreport.ps1`, `REFRESH.md`) and `daylio_explore.mjs` section 5 are Daylio-specific. The other sources (eMoods, bowel log, Fitbit, Sleep as Android, Health Connect) are not yet behind adapters.

## What's here (pipeline/)

Each script's header comment gives its question, method and limits in full; the one-liners below are taken from those headers. Run scripts from `pipeline/`.

**Collect and build**
- `extract.ps1` — finds the newest export of each self-report app and writes one JSON file per source to `raw/`.
- `refresh_selfreport.ps1` — one-command refresh: re-aggregates Health Connect, runs `extract.ps1`, then `build.mjs`; `-Pull` also pulls exports off the phone over ADB.
- `hc_ingest.mjs` — aggregates the Health Connect export database into daily `hc.*` metrics (`raw/hc_daily.json`).
- `weather_fetch.mjs` — downloads daily weather for your coordinates from the free Open-Meteo archive into `raw/weather_local.json`.
- `build.mjs` — builds `health.db` from `raw/*.json` plus the Fitbit export folder.
- `activity.mjs` — per-day exercise type and amount (the `activity_day` table); called by `build.mjs`.
- `harden_z.mjs` — saves each activity source's mean and spread to `z_reference.json`, so activity scores stay fixed as data is added.
- `validate.mjs` — checks the build and exits non-zero if an invariant the analyses rely on is broken.
- `tracker.mjs`, `config/mood_tracker.mjs`, `adapters/` — the swappable mood-tracker layer (see above); `check_tracker.mjs` tests an adapter and config without a full build.
- `config/settings.mjs` — dates, devices and lists that depend on your own data (see Settings).
- `paths.mjs` — where the raw device exports are read from.
- `notes_flags.mjs` — tags free-text mood notes with symptom categories (`raw/notes_flags.json`) and compares flagged days with mood.
- `notes_dump.mjs` — writes all free-text notes to readable files.

**Probes (quick looks at the data after a build)**
- `canon_check.mjs` — day counts, date ranges and sources for each merged `canon.*` series.
- `hc_cols.mjs`, `hc_date.mjs`, `hc_inspect.mjs`, `hc_schema.mjs`, `hc_units.mjs` — inspect the Health Connect export: columns, dates, tables, units.
- `hc_hr.mjs` — day counts and ranges per source for resting heart rate and sleep hours.
- `em_meds.mjs`, `em_med2.mjs` — the eMoods medication tables and each medication's taken-day counts.
- `peak.mjs` — peak of the 90-day rolling mood average, the drop since, and quarterly means.
- `lab.mjs` — lab viewer: flagged results, or one analyte's history.

**Analysis**
- `analyze.mjs` — exploratory cross-source summary: tags, sleep, day of week, year over year, GI days vs mood.
- `corr.mjs` — pairwise correlations over `fact_daily`.
- `lag.mjs` — for each metric pair, the day-shift with the strongest correlation.
- `canon_analysis.mjs` — same-day and best-lag correlations of resting heart rate, sleep and steps with mood.
- `mood_drivers.mjs` — what moves daily mood: a regression over variables from every domain.
- `entry_drivers.mjs` — the same, per mood entry instead of per day.
- `daylio_tags_entry.mjs` — each activity tag vs the mood of the entry it was logged on.
- `daylio_explore.mjs` — what the daily average hides: notes, multi-entry days, swings within a day, mood by hour.
- `lag_drivers.mjs` — does something on day t move mood on day t+1?
- `lag_stress.mjs` — follow-up for a next-day effect: real overnight carry-over, or the tag lasting several days?
- `lability_diag.mjs` — checks that within-day mood swings are usable as an outcome before the crash scripts rely on them.
- `crash_drivers.mjs` — what comes before an evening drop vs an evening recovery in mood.
- `crash_revalidate.mjs` — corrected re-test of the effects `crash_drivers.mjs` finds.
- `revalidate.mjs` — re-tests listed claims separately on odd and even years. It needs a `revalidation_manifest.json` you write yourself (git ignores it); run the script without one and it prints the expected shape.
- `analysis_sleep_quality.mjs` — perceived vs measured sleep and next-day mood, an overnight-oxygen screen, and activity vs deep sleep.
- `analysis_sleep_load.mjs` — two-way sleep and activity: which predicts the other?
- `phase2_powergate.mjs` — power check for the training-lapse model: are there enough lapse events? Run it first.
- `analysis_lapse_hazard.mjs` — which conditions turn a break from training into a long lapse.
- `em_med_analysis.mjs` — taken vs not-taken days for given eMoods medications: symptom averages and mood.
- `med_regimen.mjs` — dosing pattern for one medication: dose days, gaps between doses, doses per year.
- `gut_episodes.mjs` — mood, sleep and anxiety around the start of each GI flare in the bowel log.
- `gut_explore.mjs` — event-level look at the bowel log.
- `gut_lag.mjs` — lagged correlations between bowel-log metrics and mood, sleep and activity.
- `season_paired.mjs` — seasonal profile of mood and eMoods scores, each year as its own control.
- `season_sad_signature.mjs` — does the winter low look like the published winter-pattern depression symptoms?
- `season_social_control.mjs` — does a seasonal anxiety difference hold once social activity is accounted for?
- `monthly_profile.mjs` — month-by-month profile of every signal, each year as its own baseline.
- `photoperiod.mjs` — does a seasonal mood shape follow the amount of daylight or the direction it is changing?
- `weather_anxiety.mjs` — does actual weather (sun, cloud, radiation) move anxiety, separately from the calendar?
- `cumulative_light_winter.mjs` — do darker winters come before worse Februaries?
- **Messaging** (channel-agnostic): `messages_import.mjs` loads a normalized message log (Google Voice Takeout, iMessage via [imessage-exporter](https://github.com/ReagentX/imessage-exporter), Android SMS XML, WhatsApp, Telegram) into daily volume tables; `messages_lead.mjs` checks whether message bursts come before social days; `messages_mood.mjs` relates volume to mood; `messages_split.mjs` compares the people you meet with everyone else. Contract and per-app adapters: [pipeline/MESSAGING.md](pipeline/MESSAGING.md).

**Outputs**
- `dashboard.mjs` — self-contained HTML dashboard (`exports/dashboard.html`).
- `doctor_report.mjs` — printable health report for a clinician.
- `doctor_sleep.mjs` — printable sleep report for a clinician.
- `seasonal_composite.mjs` — "composite year" page: every full year laid over one calendar.
- `export.mjs` — FHIR bundle + printable summary of labs and clinical events (fill in the PATIENT block first).

**Docs**: `REFRESH.md` (the refresh procedure and each app's export path), `MESSAGING.md` (the messaging contract).

## Labs and clinical events

Labs are **transcribed by hand** from your lab reports into JSON; nothing parses PDFs. `build.mjs` loads:

- **`pipeline/raw/labs*.json`** (any number of files whose names start with `labs`): an array with one object per result. Fields: `date` ('YYYY-MM-DD', required), `analyte` (the test name, required; it must match the names in `REPORT_LABS` / `DASHBOARD_LABS` to appear in the reports), `value` (a number, or text for a non-numeric result), and optionally `panel`, `unit`, `ref_low`, `ref_high`, `ref_text`, `flag` (for example H or L), `source_file` (where you copied it from). Numeric results are also added to `fact_daily` as `lab.<analyte>`.
- **`pipeline/raw/clinical_events.json`** (optional): an array of non-lab events (diagnoses, pathology, imaging). Fields: `date` and `title` (required), and optionally `category`, `detail`, `site`, `icd10`, `provider`, `source_file`.

## Environment variables

| Variable | What it does | Used by |
|---|---|---|
| `HEALTH_EXPORTS_DIR` | Folder holding the Health Connect database and the Fitbit export. Default: `Smartdevice Exports/` at the repo's top level. | `paths.mjs` (so `build.mjs` and `hc_*.mjs`), `extract.ps1`, `refresh_selfreport.ps1` |
| `HEALTH_SELFREPORT_DIR` | Self-report drop folder. Expected contents: the Daylio `.daylio` backup, the `eMoods export*` file, an optional `strong*.csv`, and a `Poop PLog/` subfolder holding a Pooplog `.csv` export. Default: `Self Reported Exports/` at the repo's top level (git ignores it). | `extract.ps1`, `refresh_selfreport.ps1` |
| `LAT_DEG` | Your latitude in degrees, for daylight hours. Required by `weather_fetch.mjs`; the others default to 40. | `weather_fetch.mjs`, `photoperiod.mjs`, `monthly_profile.mjs`, `mood_drivers.mjs` |
| `LON_DEG` | Your longitude in degrees. Required. | `weather_fetch.mjs` |
| `WEATHER_START_DATE` | First date to download weather for ('YYYY-MM-DD'); overrides `WEATHER_START` in settings. | `weather_fetch.mjs` |
| `MED_A_ID`, `MED_B_ID` | The `ID` of a medication in your eMoods export's medication table (`emoods_medication`), used as a "took it that day" flag. Unset = left out. | `MED_A_ID`: `mood_drivers.mjs`, `lag_drivers.mjs`, `revalidate.mjs`; `MED_B_ID`: `mood_drivers.mjs` |
| `MED_A_NAME`, `MED_B_NAME` | The `NAME` of a medication in `emoods_medication`; days it was marked taken become a control. Unset = left out. | `analysis_sleep_quality.mjs` |
| `MED_SKIP_NAME` | The `NAME` of a daily medication whose explicit "not taken" answer marks a skipped day. Unset = left out. | `analysis_sleep_quality.mjs` |
| `EXCLUDE` | Date ranges to leave out, written `YYYY-MM-DD..YYYY-MM-DD` and separated by commas (for example a stretch you know is unrepresentative). | `season_paired.mjs` |

Set them in the shell before running a script: `LAT_DEG=<your latitude> node photoperiod.mjs` in bash, or `$env:LAT_DEG = '<your latitude>'` in PowerShell.

Dead ends, results that did not hold up, and the reasons behind the main design choices are written up in [lessons/what-didnt-work.md](lessons/what-didnt-work.md) and [design/why-this-way.md](design/why-this-way.md), so the code comments can stick to what each script does.

## Data quirks the scripts handle

- Fitbit Takeout timestamps drift across DST; date handling is normalized at ingest
- Device-transition boundaries (one wearable stops, another starts) create artificial trend breaks — the switch-over dates are set once in `pipeline/config/settings.mjs` instead of pretending the series is continuous
- Self-report scales change meaning over time; activity-level semantics are documented at the ingest layer, not assumed

## License

MIT. See [LICENSE](LICENSE).

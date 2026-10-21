# What didn't work

Each entry is something that was tried, how it broke, and what the code does instead. None of
these failures announced themselves: every one produced plausible numbers. That is the point of
keeping them. If you adapt these scripts to your own data, these are the traps already stepped in.

---

## Building the database

### Standardizing against whatever data was loaded
Activity grades were first z-scored against the data in the database at build time. Every refresh
added days, shifted every mean and standard deviation, and quietly changed every saved result.
**Now:** `harden_z.mjs` writes each source's mean and SD once to `z_reference.json`; builds reuse
it, and `validate.mjs` fails a build that ran without it. Each device is standardized on its own,
so different sensors are never pooled.

### Counting any logged value as exercise
eMoods' custom "Cardio" symptom has four buttons, and the lowest one means "none" but is stored
as 1. A `value > 0` test therefore counted every logged day as a cardio day. Cross-checking
against the mood tracker's separate cardio tag showed a clear step between "low" and "medium".
**Now:** medium and up count as deliberate cardio; the full 1-4 value is still kept in
`cardio_grade`.

### Whole-day minimum oxygen for a sleep question
The daily minimum SpO2 (`hc.spo2_min`) mixes in waking readings, which made it too noisy for
sleep work. **Now:** `hc_ingest.mjs` computes oxygen-dip measures (ODI, T90) only between the
watch's sleep session start and end.

### Storing analysis inputs where a rebuild wipes them
Message volume was once written into `fact_daily`. `build.mjs` rebuilds that table from scratch,
so after any rebuild the messaging analyses silently read empty values. **Now:** they read the
dedicated `messages_daily` table written by `messages_import.mjs`, and `messages_split.mjs` exits
with an error if that table is empty or stale, because an empty table looks exactly like "no
messages".

### Automating a backup that can't be read
The mood tracker's own "Backup to Google Drive" writes to Drive's hidden app-data area, which
never syncs to a computer. No tool can read it. **Now:** the refresh needs one manual export
into your drop folder (`pipeline/REFRESH.md`).

---

## Measuring sleep

### A phone-sonar deep-sleep estimate
The first sleep-quality plan used Sleep as Android's sonar deep-sleep fraction. It failed an
independent check: it had essentially no relationship with overnight minimum heart rate, and
its typical value was implausibly high. **Now:** the watch's own sleep staging
(`hc.deep_frac_native`) is the measured signal; the sonar value is kept only as a labelled
comparison.

### Mixing two sleep sources that are the same source
Health Connect also receives Sleep as Android's sessions, which are already loaded from their
own export. Using both would compare the phone app with itself. **Now:** only the watch's
sessions feed the Health Connect sleep metrics.

---

## Finding what moves mood

### Ignoring slow drift
Most of the variance in daily mood turned out to be a multi-year drift, not day-to-day movement.
Anything else that drifted over those years (a new device, a changed habit) then "correlated"
with mood for no causal reason. **Now:** every driver analysis removes each year's mean from
both mood and the predictor first.

### Pooling heart rate across devices
Resting heart rate came from several wearables in sequence, each with its own typical level.
Pooled, each device switch looked like a real trend and produced a spurious link with mood.
**Now:** it is z-scored within each device's era.

### A plain "does today predict tomorrow" regression
Regressing tomorrow's mood on today's variable mostly picked up today's mood carrying over,
because mood is autocorrelated and most variables move with same-day mood. Controlling for
today's mood fixes that but can hide a real effect that works through today's mood.
**Now:** `lag_drivers.mjs` reports both coefficients and treats the truth as lying between them.

### A next-day effect that was just persistence
A next-day effect showed up for travel and event days. Both tend to run several days in a row,
so the "next-day" effect could simply be the same-day effect repeating. **Now:**
`lag_stress.mjs` controls for tomorrow's tag and re-tests on transition days only (tagged today,
not tomorrow).

### Copying daily values onto every log entry
Re-running the daily analysis on individual log entries looked like a way to get sharper
estimates. But sleep, steps and weather are constant within a day, so copying them onto each
entry multiplied one observation and overstated precision. **Now:** `entry_drivers.mjs` tests
only variables that actually vary within a day (tags, time of day), against each entry's
deviation from its own day's mean.

### Time-of-day bins with nothing in them
Separate morning and night bins were near-empty because logging happened almost entirely in the
afternoon and evening. **Now:** one evening-versus-daytime indicator.

### Reading scheduled check-ins as mood swings
Within-day mood change was first treated as a volatility measure. The logging turned out to
follow a fixed two-prompt schedule (one daytime, one evening), so the change is a signed
evening-minus-daytime difference, not volatility. `lability_diag.mjs` confirms the schedule
before `crash_drivers.mjs` relies on it.

### The raw evening-minus-morning gap
The first "evening crash" measure was the raw PM-minus-AM gap per tag. A tag that lowers the
morning score leaves more room to rise, which inflates the gap mechanically (regression to the
mean). **Now:** the effect is the tag coefficient in `PM ~ AM + tag`, with the raw gap printed
beside it for comparison.

### Re-testing on odd versus even years as the main check
The first confirmation plan split the data into odd and even years. That halved the rarer tags
into noise, and it tests generalization to other periods, which isn't the question for one
person's diary. The real risk was that the named tags were the best few of about 29 screened.
**Now:** `crash_revalidate.mjs` uses a whole-week block permutation with a correction across
every screened tag; the odd/even split stays only as a secondary stability check.

### Calling a split-half check "held out"
All the original claims were found on the full date range, so nothing was genuinely held out.
**Now:** `revalidate.mjs` is described as what it is, a consistency check across interleaved
odd/even-year halves, not out-of-sample confirmation.

### A variable that was a consequence, not a cause
A "medication gap" (days with no medication logged) was tested as a next-day mood predictor. It
behaved as a collider with distress written in the notes, so its association with mood could not
be read as an effect. **Now:** the dashboard never draws it.

---

## Habits and lapses

### Consecutive-day streaks as the unit
The planned outcome was a streak break: a training day followed by a rest day. Most streaks were
a single day long, so the break rate was just the ordinary rest-day rate. **Now:** a lapse is a
gap of G or more days without training; `phase2_powergate.mjs` checks which G values have enough
events before any model is fitted.

### A power check that skipped a filter the model applies
The model only uses dates after every predictor tag first appears (earlier days would be false
zeros). The power check hadn't applied that filter, so the model had fewer events per predictor
than projected, and the longer gap length fell below the usual floor of 10. **Now:** conclusions
rest on the gap length that clears the floor; the other is corroboration only. Apply the same
filters in the power check as in the model.

---

## Seasons and light

### Treating every logged day as independent
Pooling all days and comparing seasons treats thousands of days as independent and lets slow
changes pass for a seasonal effect. **Now:** `season_paired.mjs` compares each season with the
same year's baseline and uses the year as the unit. The small n is the price of not being fooled
by drift.

### Partial years in the composite
A year's mean computed from only some months skews every anomaly in it. **Now:**
`seasonal_composite.mjs` builds the composite from full years only; partial years still appear
in the heatmap.

### Daylight as the test of light
Day length is identical every year on a given date, so a seasonal pattern can't tell "responds
to light" from "responds to the time of year". **Now:** `weather_fetch.mjs` pulls actual
sunshine and cloud, which vary between years on the same date, and `weather_anxiety.mjs` tests
light with month and year both removed.

---

## Messaging

### A texting lead that was just the week
Message bursts appeared to come two days before social days. That could simply be the weekly
rhythm (texting late in the week, seeing people at the weekend). **Now:** `messages_split.mjs`
re-tests the lead within each day of the week and stops if it does not survive.

# Why it's built this way

The choices a reader is most likely to question, and the reason for each. For the approaches
that were tried and dropped, see [`lessons/what-didnt-work.md`](../lessons/what-didnt-work.md).

## One SQLite file, one daily fact table
Every source ends up as rows in `fact_daily` (date, metric, value), with raw per-event tables
beside it. Any two metrics can be joined on date without knowing which app produced them, and a
new source only has to write rows. SQLite is built into Node 22.5+, so there are no dependencies
and the whole database is one file you can open with any SQLite tool.

## Missing is not zero
"No device that day" and "device worn, no movement" mean different things. Activity load is NULL
when no device reported, and exercise intent is `unknown` (not `none`) on days with no
self-report. Storing both as 0 would make untracked years look sedentary. `validate.mjs` checks
this on every build.

## Exercise type and exercise amount are separate measurements
Self-reports say what kind of exercise happened; wearables say how much movement happened. A
single merged score would have to guess the type from movement and would hide which instrument
each number came from. `activity.mjs` keeps an intent axis and a load axis, never infers type
from load, and offers a merged `day_type` only as a convenience column.

## A stored standardization reference
Grades are z-scores against a mean and SD saved once in `z_reference.json` (`harden_z.mjs`), per
device, so refreshing the data never changes old results. Run `harden_z.mjs` once after the first
build.

## The mood tracker is behind an adapter
Only `pipeline/adapters/<app>.mjs` knows an app's export format; analyses learn activity names and
roles from `pipeline/config/mood_tracker.mjs` through `tracker.mjs`. Swapping apps means writing
one adapter and editing one config file. The internal metric prefix `daylio.` is historical; any
adapter writes to it.

## Two eMoods columns are not daily metrics
The "psychotic" and "therapy" columns were zero on almost every day in a multi-year export, so
they only added noise to correlation scans. They stay in the raw `emoods_entry` table; re-add
them in `build.mjs` if your export uses them.

## Effects are measured within each year
Slow multi-year drift in mood would otherwise correlate with anything else that drifted. Driver,
seasonal and daylight analyses remove each year's mean first, and seasonal comparisons use the
year, not the day, as the unit.

## Sleep is dated by the night it started
The store dates each night by the wake-up date. Sleep analyses shift it back to the fall-asleep
date so "last night's sleep -> today's mood" is a plain join.

## Next-day effects are reported as a bracket
Mood carries over from day to day, so no single model of "today's X -> tomorrow's mood" is right.
`lag_drivers.mjs` reports the effect with and without controlling for today's mood; read the
truth as lying between them. Weather is left out of the next-day family because it showed no
same-day effect, and testing it would only add to the multiple-comparison burden.

## Entry-level analysis tests only what varies within a day
`entry_drivers.mjs` has two panels. Variables that are constant within a day (sleep, steps,
weather) stay in the daily analysis, because copying them onto every entry would overstate
precision. The entry panel tests tags and time of day against each entry's deviation from its
own day's mean.

## Model settings are fixed before the model is run
`analysis_lapse_hazard.mjs` and `analysis_sleep_load.mjs` fix their outcome, predictors and gap
length in the script before looking at the result. The same person collected the data and
analyses it, so choosing settings after seeing results would make the p-values meaningless.
Change the settings only before a run, never in response to one.

## Screening many tags means correcting for the screen
When the top few of many tags are reported, the winners are partly luck. `crash_revalidate.mjs`
corrects with a maximum-statistic permutation across every screened tag, permuting whole weeks
so that day-to-day dependence is kept.

## Sleep quality uses the watch's staging, over the sleep window
Only the watch app's sleep sessions feed the Health Connect sleep metrics (Sleep as Android is
loaded from its own export), and oxygen-dip measures are computed only between sleep start and
end.

## Actual weather, not the calendar, tests light
Astronomical daylight repeats every year on the same date; actual sunshine and cloud do not.
That year-to-year variation is what lets `weather_anxiety.mjs` separate light from season.

## The dashboard draws uncertainty honestly
Each analysis card uses a layout matched to its kind of uncertainty; rows show intervals rather
than bars from zero, are not sorted by effect size (sorting overstates the top rows), keep null
results visible but dimmed, and put the caveat in the card rather than a tooltip. Cards that
depend on permutation tests read saved results files, because recomputing redraws the random
seed. The long sleep chart draws one average per device segment, since different devices measure
sleep differently.

## The messaging comparison is a sensitivity check, not an effect size
The mood tracker's social tag doesn't record who you were with, so the "off-target" group shares
common causes (like a good mood) with the "on-target" one. `messages_split.mjs` reports a
comparison under stated assumptions, never an effect on any one relationship. It first checks
that the texting lead survives within each day of the week, and that the import actually ran.

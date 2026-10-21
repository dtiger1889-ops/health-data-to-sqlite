// TEMPLATE for a new mood-tracker adapter. Copy to adapters/<yourapp>.mjs, fill in
// normalize(), then set TRACKER.adapter = '<yourapp>' and TRACKER.rawFile in
// config/mood_tracker.mjs. Check it with:  node check_tracker.mjs raw/<yourfile>
//
// normalize(raw) receives the parsed JSON of pipeline/raw/<TRACKER.rawFile>.
// (If your app exports CSV, convert it to JSON first, or read the CSV text here.)
// It must return:
//   {
//     tags:    [ { id, name } ],            // every activity your app can log
//     entries: [ {
//       id,                                 // unique per entry
//       datetime,                           // epoch ms of the entry, or null
//       date,                               // 'YYYY-MM-DD' (local calendar day)
//       score,                              // mood on the 1..5 scale, 5 = best, or null
//       rawMood,                            // your app's own mood value (kept for audit)
//       note,                               // free-text note or null
//       tagIds: [ id, ... ],                // ids from tags[] logged with this entry
//     } ],
//   }
// Scales other than 1..5: use rescale(value, appMin, appMax) from ../tracker.mjs.
// Apps with one row per day: emit one entry per day (id = the date is fine).
// Activity NAMES do not need to match anything here; map them to roles in
// config/mood_tracker.mjs ACTIVITIES instead.
import { rescale } from '../tracker.mjs';

export function normalize(raw) {
  const tags = [];      // fill from your export
  const entries = [];   // fill from your export
  void raw; void rescale;
  return { tags, entries };
}

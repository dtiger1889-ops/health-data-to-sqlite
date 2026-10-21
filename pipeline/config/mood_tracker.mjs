// ============================================================================
// MOOD-TRACKER CONFIG -- the ONE file to edit when you use a different mood
// tracker, or when your tracker's activity names differ from the defaults.
//
// The roles and names below are a starting set, not anyone's real tags.
// Replace each list with the names YOUR tracker uses (matching is
// case-insensitive; spaces, "&" and other punctuation are ignored).
// An empty list simply switches that activity off everywhere it is used.
// ============================================================================

// 1. WHICH TRACKER
//    adapter : a file in pipeline/adapters/<adapter>.mjs that turns your
//              tracker's export into the pipeline's normalized entry list.
//              Ships with 'daylio'. To add another app, copy
//              adapters/_template.mjs and follow its comments.
//    rawFile : the export file the adapter reads, inside pipeline/raw/.
export const TRACKER = {
  adapter: 'daylio',
  rawFile: 'daylio.json',
};

// 2. MOOD SCALE (the pipeline's canonical scale -- adapters convert TO it)
//    Every analysis assumes a 1..5 daily mood where 5 = best. An adapter whose
//    app uses another scale (1-10, 0-100, emoji ranks) rescales onto this one;
//    use rescale() in pipeline/tracker.mjs. Change the labels, not the range.
export const MOOD_SCALE = {
  min: 1,
  max: 5,
  labels: { 5: 'great', 4: 'good', 3: 'okay', 2: 'bad', 1: 'awful' },
};

// 3. ACTIVITIES -- role -> the activity/tag names your tracker uses for it.
//    Analyses refer to ROLES, never to raw tag names, so renaming happens here.
export const ACTIVITIES = {
  // social
  friends:          ['friends'],
  family:           ['family'],
  partner:          ['partner'],          // time with a partner / significant other
  date:             ['date'],
  party:            ['party'],
  event:            ['event'],
  social_club:      ['social club'],      // a recurring group activity (club, team, meetup)
  // behaviour / leisure
  drinking:         ['drinking'],
  hungover:         ['hungover'],
  substance:        [],                   // any other substance you track (off by default)
  good_meal:        ['good meal'],
  tv:               ['movies & tv'],
  gaming:           ['gaming'],
  relax:            ['relax'],
  // work / school
  work:             ['work'],
  in_office:        ['in office'],
  school:           ['school'],
  // exercise (also read by activity.mjs for the self-report exercise intent)
  strength:         ['weight lifting'],
  cardio:           ['cardio'],
  outdoors:         ['outdoors'],
  // stress
  conflict:         ['conflict'],
  anxiety_episode:  ['anxiety episode'],
  agitated:         ['agitated'],
  fomo:             ['fomo'],
  // health / disruption
  sick:             ['sick'],
  injury_pain:      ['injury pain'],
  travel:           ['travel'],
  // sleep self-report
  bad_sleep:        ['bad sleep'],
  overslept:        ['overslept'],
  stayed_up_late:   ['stayed up late'],
};

// 4. GROUPS -- sets of roles that some analyses count as one signal.
export const GROUPS = {
  social:      ['friends', 'family', 'partner', 'date', 'party', 'event', 'social_club'],
  new_people:  ['party', 'event', 'social_club', 'date'],   // novel-setting proxy (excludes known friends)
  social_core: ['friends', 'partner'],                      // "saw someone close today" (messaging analyses)
  disruption:  ['travel', 'sick'],                          // days that break routine (sleep-load analysis)
};

// 5. DOCTOR-REPORT CATEGORIES -- the clinician sees ONLY these category names,
//    never a raw activity name. Values are ROLES from section 3.
export const DOCTOR_CATEGORIES = {
  'Exercise':             ['strength', 'cardio', 'outdoors'],
  'Alcohol & substances': ['drinking', 'hungover', 'substance'],
  'Social':               ['friends', 'family', 'partner', 'date', 'party', 'event', 'social_club'],
  'Stress & agitation':   ['agitated', 'anxiety_episode', 'conflict', 'fomo'],
  'Illness & pain':       ['sick', 'injury_pain'],
};

// 6. DRIVER ROLES -- the activity flags the mood-driver models test.
export const DRIVER_ROLES = {
  // mood_drivers.mjs univariate panel: [role, family]
  daily: [
    ['friends', 'social'], ['partner', 'social'], ['drinking', 'behavior'],
    ['in_office', 'work'], ['work', 'work'], ['school', 'work'],
    ['injury_pain', 'symptom'], ['bad_sleep', 'sleep'], ['good_meal', 'behavior'],
    ['gaming', 'behavior'], ['tv', 'behavior'],
  ],
  // mood_drivers.mjs joint "lifestyle & social" model
  joint: ['partner', 'friends', 'drinking', 'good_meal', 'injury_pain', 'tv', 'gaming', 'bad_sleep', 'work'],
  // entry_drivers.mjs per-entry panel
  entry: ['partner', 'friends', 'drinking', 'good_meal', 'injury_pain', 'tv', 'gaming', 'bad_sleep', 'work',
    'cardio', 'strength', 'party', 'conflict', 'anxiety_episode', 'hungover', 'relax', 'agitated', 'sick', 'school'],
};

// 7. DASHBOARD -- roles charted month-by-month in the social panel, with colours.
export const DASHBOARD_SOCIAL = [
  { role: 'friends', color: '#4ea1ff' },
  { role: 'partner', color: '#1a9850' },
  { role: 'party',   color: '#ffb000' },
  { role: 'event',   color: '#9d7bff' },
  { role: 'social_club', color: '#ff5d5d' },
];

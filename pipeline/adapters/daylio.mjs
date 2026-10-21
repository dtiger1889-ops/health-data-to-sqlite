// Daylio adapter: Daylio backup JSON (the decoded `backup.daylio` archive; see
// extract.ps1 and REFRESH.md) -> the pipeline's normalized entry list.
// Contract: adapters/_template.mjs.
//
// Daylio specifics handled here and nowhere else:
//   - month is 0-based in the backup
//   - each entry's `mood` points at a customMoods row whose mood_group_id runs
//     1 = best .. 5 = worst, so score = 6 - group lands on the 1..5 (5 = best) scale
//   - activities are called "tags" in the backup and referenced by numeric id
const pad = (n) => String(n).padStart(2, '0');

export function normalize(raw) {
  const moodGroup = new Map((raw.customMoods || []).map((m) => [m.id, m.mood_group_id]));
  return {
    tags: (raw.tags || []).map((t) => ({ id: t.id, name: t.name })),
    entries: (raw.entries || []).map((e) => {
      const grp = moodGroup.get(e.mood);
      return {
        id: e.id,
        datetime: e.datetime ?? null,                 // epoch ms
        date: `${e.year}-${pad(e.month + 1)}-${pad(e.day)}`,
        score: grp != null ? 6 - grp : null,          // 5 = best .. 1 = worst
        rawMood: e.mood ?? null,
        note: e.note ?? null,
        tagIds: e.tags || [],
      };
    }),
  };
}

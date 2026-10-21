# Refreshing the health data

The collect step reads app exports from **one drop folder you choose**, ideally a cloud-synced folder (for example
Google Drive) so exports saved on the phone reach the PC on their own. A routine refresh then needs **no phone and
no ADB**: drop fresh exports in that folder and run one command.

## The drop folder
The scripts look in `%USERPROFILE%\My Drive (<YOUR_DRIVE_ACCOUNT>)\Exports\`. Replace `<YOUR_DRIVE_ACCOUNT>` in
`extract.ps1` and `refresh_selfreport.ps1`, or change that path to whatever folder you use.

Each time the pipeline runs it picks the newest export of each source in that folder.

A second, local folder is also searched: the folder named by the `HEALTH_SELFREPORT_DIR` environment variable, or
`Self Reported Exports\` at the repo's top level if it is not set (git ignores it). It can hold the same Daylio and
eMoods exports, an optional `strong*.csv`, and the `Poop PLog\` subfolder with a Pooplog `.csv` export (the bowel
log). `-Pull` saves phone exports here when the drop folder does not exist.

## Step 1 - get a fresh export of each source into the drop folder

| Source | How | Lands as | Effort |
|---|---|---|---|
| **Sleep as Android** | (nothing) its auto-backup folder is read directly | `Sleep as Android Data` | **automatic** |
| **Daylio** | More → Backup & Restore → **Advanced Options → Export** → save to the drop folder | `backup_YYYY_MM_DD.daylio` | manual |
| **eMoods** | Settings → Export → save to the drop folder | `eMoods export` | manual |
| **Pooplog** (bowel log) | export to CSV → save into the `Poop PLog\` subfolder of the local folder above | `*.csv` | manual |
| **Health Connect** | export → save to the drop folder | `Health Connect.zip` | manual |
| **Strength training** (optional) | a Strong CSV export; see Notes | `strong*.csv` | manual |

## Step 2 - one command
```
cd <HEALTH_PROJECT>/pipeline ; .\refresh_selfreport.ps1
```
It unzips the newest Health Connect export (only if newer), re-aggregates it, then runs `extract.ps1` + `build.mjs`
to rebuild `health.db`. The analysis, dashboard and doctor-report scripts then read the rebuilt database as usual.

`-Pull` also pulls app exports off the phone's `/sdcard/Download` first (wireless ADB), for exports saved to
Downloads instead of the drop folder. `-PullOnly` pulls and stops. `-Serial <ip:port>` overrides the device address if the wireless port moved.

## Why Daylio isn't automatic
Daylio's "Backup to Google Drive" writes to Google Drive's **hidden App Data folder** (`appDataFolder`), a walled-off
area meant only for the app itself. It does **not** appear in the normal Drive view, does **not** sync down to the
`My Drive` folder on the PC, and no outside tool can read it (that compartment is how Daylio's own Restore works).
So the automatic backup exists but only Daylio can reach it, which is why Daylio needs one manual **Export** to a
visible folder. The same applies to any app that backs up to `appDataFolder`.

## Notes
- **Bowel log** is read from a Pooplog CSV export. Another bowel-log app works if its CSV uses the same columns.
- **eMoods** is read from its manual export. A different mood-and-medication app needs its own parser in
  `extract.ps1` / `build.mjs`.
- **Strength training** is read from a Strong CSV export (semicolon-delimited) if one is present; it is optional.
  [IronLog](https://github.com/dtiger1889-ops/ironlog) is an open-source lifting log that can import Strong data and
  exports JSON and CSV; it is not wired into this pipeline yet, so using it means adding a parser or mapping its
  export to the existing `strong.json` shape.
- Nothing is ever deleted; old exports are kept and the newest is auto-selected.

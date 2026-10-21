# Finds the newest export of each self-report app, unpacks it, and writes one JSON file
# per source to pipeline/raw/ (daylio.json, emoods.json, pooplog.json, strong.json,
# sleep-export.csv, googlefit_daily.json). Run: .\extract.ps1 (build.mjs reads the output).
# Pure PowerShell (handles ZIP, base64, CSV quoting). No external deps.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

$root = Split-Path -Parent $PSCommandPath
# Self-report drop folder: HEALTH_SELFREPORT_DIR if set, else 'Self Reported Exports' at the repo's
# top level (git ignores it). Expected contents: the Daylio .daylio backup, the 'eMoods export*' file,
# an optional strong*.csv, and an optional 'Poop PLog' subfolder holding a Pooplog .csv export.
# See README "Environment variables".
$src  = if ($env:HEALTH_SELFREPORT_DIR) { $env:HEALTH_SELFREPORT_DIR } else { Join-Path (Split-Path -Parent $root) 'Self Reported Exports' }
$raw  = Join-Path $root 'raw'
New-Item -ItemType Directory -Force -Path $raw | Out-Null

function Read-ZipEntryText($zipPath, $entryPattern) {
    $z = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
    try {
        $e = $z.Entries | Where-Object { $_.FullName -match $entryPattern } | Select-Object -First 1
        if (-not $e) { throw "entry $entryPattern not found in $zipPath" }
        $r = New-Object System.IO.StreamReader($e.Open())
        $t = $r.ReadToEnd(); $r.Close(); return $t
    } finally { $z.Dispose() }
}

# Pick the NEWEST file matching a wildcard across one OR MORE dirs (by last-write time).
# Returns $null if none. A new export dropped into a watched folder is picked up
# without editing this script.
function Newest-File([string[]]$dirs, $filter) {
    $dirs | Where-Object { Test-Path $_ } | ForEach-Object {
        Get-ChildItem -Path $_ -Filter $filter -File -ErrorAction SilentlyContinue
    } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
}

# The drop folder for app exports (Daylio / eMoods / Health Connect) and Sleep as
# Android's auto-backup folder. Point these paths at the folders you use.
$driveRoot = Join-Path $env:USERPROFILE 'My Drive (<YOUR_DRIVE_ACCOUNT>)'
$driveExports = Join-Path $driveRoot 'Exports'

# ---- Daylio: inner backup.daylio is base64-encoded JSON ----
Write-Host 'Daylio...'
$daylioFile = Newest-File @($src, $driveExports) '*.daylio'
if (-not $daylioFile) { throw "no *.daylio file in $src or Drive Exports" }
Write-Host "  using: $($daylioFile.Name)  ($($daylioFile.LastWriteTime.ToString('yyyy-MM-dd')))"
$daylioZip = $daylioFile.FullName
$z = [System.IO.Compression.ZipFile]::OpenRead($daylioZip)
try {
    $e = $z.Entries | Where-Object { $_.FullName -eq 'backup.daylio' }
    $sr = New-Object System.IO.StreamReader($e.Open())
    $b64 = $sr.ReadToEnd(); $sr.Close()
} finally { $z.Dispose() }
$daylioJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b64))
$d = $daylioJson | ConvertFrom-Json
$daylio = [ordered]@{
    customMoods = $d.customMoods
    tags        = $d.tags
    tag_groups  = $d.tag_groups
    entries     = $d.dayEntries | ForEach-Object {
        [ordered]@{ id=$_.id; year=$_.year; month=$_.month; day=$_.day; hour=$_.hour; minute=$_.minute;
                    datetime=$_.datetime; mood=$_.mood; note=$_.note; tags=$_.tags }
    }
}
($daylio | ConvertTo-Json -Depth 8 -Compress) | Set-Content -Path (Join-Path $raw 'daylio.json') -Encoding UTF8
Write-Host "  entries: $($daylio.entries.Count)"

# ---- eMoods: newest 'eMoods export*' ZIP (no file extension on these) ----
Write-Host 'eMoods...'
$emoodsFile = Newest-File @($src, $driveExports) 'eMoods export*'
if (-not $emoodsFile) { throw "no 'eMoods export*' file in $src or Drive Exports" }
Write-Host "  using: $($emoodsFile.Name)  ($($emoodsFile.LastWriteTime.ToString('yyyy-MM-dd')))"
$emoodsZip = $emoodsFile.FullName
$emoods = [ordered]@{}
foreach ($name in @('entry','medication','entry_medication','custom_symptom','entry_custom_symptom')) {
    $txt = Read-ZipEntryText $emoodsZip ([regex]::Escape("$name.csv") + '$')
    $emoods[$name] = @($txt | ConvertFrom-Csv)
    Write-Host "  $name : $($emoods[$name].Count)"
}
($emoods | ConvertTo-Json -Depth 6 -Compress) | Set-Content -Path (Join-Path $raw 'emoods.json') -Encoding UTF8

# ---- Bowel log: the newest Pooplog .csv export in the 'Poop PLog' subfolder ----
Write-Host 'Bowel log (Pooplog)...'
$plogCsv = Newest-File (Join-Path $src 'Poop PLog') '*.csv'
if ($plogCsv) {
    Write-Host "  using: $($plogCsv.Name)"
    $plog = @(Import-Csv -Path $plogCsv.FullName)
} else { throw "no Pooplog csv in $(Join-Path $src 'Poop PLog')" }
($plog | ConvertTo-Json -Depth 4 -Compress) | Set-Content -Path (Join-Path $raw 'pooplog.json') -Encoding UTF8
Write-Host "  events: $($plog.Count)"

# ---- Strong (strength-training log, SEMICOLON-delimited) ----
$strongFile = Get-ChildItem $src -Filter 'strong*.csv' -ErrorAction SilentlyContinue | Select-Object -First 1
if ($strongFile) {
    Write-Host 'Strong...'
    $strong = @(Import-Csv -Path $strongFile.FullName -Delimiter ';')
    ($strong | ConvertTo-Json -Depth 4 -Compress) | Set-Content -Path (Join-Path $raw 'strong.json') -Encoding UTF8
    Write-Host "  strong sets: $($strong.Count)"
}

# ---- Sleep as Android: extract inner CSV (parsed in Node; duplicate headers) ----
Write-Host 'Sleep as Android...'
$sd = if ($env:HEALTH_EXPORTS_DIR) { $env:HEALTH_EXPORTS_DIR } else { Join-Path (Split-Path -Parent $root) 'Smartdevice Exports' }
# Use whichever is newer: the local copy or the Drive auto-backup.
$saaFile = Newest-File @($sd, (Join-Path $driveRoot 'Sleep as Android')) 'Sleep as Android*'
if (-not $saaFile) { throw "no 'Sleep as Android*' file in $sd or Drive" }
Write-Host "  using: $($saaFile.Name)  ($($saaFile.LastWriteTime.ToString('yyyy-MM-dd')), from $(Split-Path $saaFile.DirectoryName -Leaf))"
$saaZip = $saaFile.FullName
$z = [System.IO.Compression.ZipFile]::OpenRead($saaZip)
try {
    $e = $z.Entries | Where-Object { $_.FullName -match 'sleep-export\.csv$' } | Select-Object -First 1
    [System.IO.Compression.ZipFileExtensions]::ExtractToFile($e, (Join-Path $raw 'sleep-export.csv'), $true)
} finally { $z.Dispose() }
Write-Host "  extracted sleep-export.csv"

# ---- Google Fit (Takeout) -- use Google's combined daily-aggregate CSV ----
$fitDir = Get-ChildItem -Path $sd -Directory -Filter 'fit-takeout_*' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
$gfit = if ($fitDir) { Join-Path $fitDir.FullName 'Fit\Daily activity metrics\Daily activity metrics.csv' } else { $null }
if ($gfit -and (Test-Path $gfit)) {
    Write-Host "  using: $($fitDir.Name)"
    Write-Host 'Google Fit...'
    $g = @(Import-Csv -Path $gfit)
    ($g | ConvertTo-Json -Depth 4 -Compress) | Set-Content -Path (Join-Path $raw 'googlefit_daily.json') -Encoding UTF8
    Write-Host "  google fit days: $($g.Count)"
}

Write-Host 'Extract complete ->' $raw
# NOTE: Fitbit JSON files are read directly from disk by build.mjs (no extraction needed).

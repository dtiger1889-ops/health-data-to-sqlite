# refresh_selfreport.ps1 -- one-command refresh of the self-logging app data.
#
# DEFAULT (no phone): reads every source from a drop folder you choose (set by
# $driveExports below; a cloud-synced folder works well), then rebuilds health.db.
#   Sources:  the drop folder (Daylio .daylio, eMoods export, Health Connect.zip)
#             + Sleep as Android's auto-backup folder.
#   Steps:    Health Connect unzip+re-aggregate -> extract.ps1 -> build.mjs.
#
# BEFORE RUNNING: save a fresh export of each app into the drop folder (or to the phone's
# Downloads, then run with -Pull). Sleep as Android backs itself up. See REFRESH.md for
# the per-app export steps; a strength-training export is optional.
#
# USAGE:  cd pipeline ; .\refresh_selfreport.ps1
#   -Pull            ALSO pull app exports off the phone's /sdcard/Download first (ADB),
#                    for exports saved to Downloads instead of the drop folder.
#   -Serial <s>      override the ADB device serial / ip:port (only with -Pull)
#   -PullOnly        pull from phone + place files, then stop (no rebuild)
#
param(
  [string]$Serial = '<YOUR_ADB_SERIAL>',
  [switch]$Pull,
  [switch]$PullOnly
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSCommandPath
# Self-report drop folder: HEALTH_SELFREPORT_DIR if set, else 'Self Reported Exports' at the repo's
# top level (same rule as extract.ps1; see README "Environment variables").
$exports = if ($env:HEALTH_SELFREPORT_DIR) { $env:HEALTH_SELFREPORT_DIR } else { Join-Path (Split-Path -Parent $root) 'Self Reported Exports' }
$plogDir = Join-Path $exports 'Poop PLog'
$stamp = Get-Date -Format 'yyyy_MM_dd'

$driveExports = Join-Path $env:USERPROFILE 'My Drive (<YOUR_DRIVE_ACCOUNT>)\Exports'

function Invoke-Adb { & $adb @args }

if ($Pull -or $PullOnly) {
  # OPTIONAL phone pull: for exports saved to the phone's Downloads instead of the drop folder.
  # Files land in the drop folder (or the local exports folder if it is missing) where extract.ps1 finds them.
  $adb = (Get-Command adb -ErrorAction SilentlyContinue).Source
  if (-not $adb) { $adb = "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\Google.PlatformTools_Microsoft.Winget.Source_8wekyb3d8bbwe\platform-tools\adb.exe" }
  if (-not (Test-Path $adb)) { throw "adb not found. Install platform-tools or pass its path." }
  $dst = if (Test-Path $driveExports) { $driveExports } else { $exports }
  # newest /sdcard/Download file matching each regex (PC-side filter dodges the space in 'eMoods export').
  $SOURCES = @(
    @{ name='Daylio';  rx='\.daylio$';                dest=$dst; rename=$null },
    @{ name='eMoods';  rx='(?i)^emoods export';       dest=$dst; rename=$null },
    @{ name='Strong';  rx='(?i)^strong.*\.csv$';      dest=$dst; rename=$null }
  )
  Write-Host "== Connecting to phone ==" -ForegroundColor Cyan
  Invoke-Adb connect $Serial | Out-Null
  $state = (Invoke-Adb -s $Serial get-state) 2>$null
  if ($state -ne 'device') {
    Write-Warning "Phone not reachable (state='$state'). Make sure Wireless debugging is ON and phone is on the network."
    Write-Warning "If the connect port changed, read the new ip:port off the phone's Wireless debugging screen and pass -Serial <ip:port>."
    throw "no device"
  }
  Write-Host "  connected: $Serial" -ForegroundColor Green

  New-Item -ItemType Directory -Force -Path $dst | Out-Null
  # one listing of Download, newest first; filter per source PC-side.
  $listing = Invoke-Adb -s $Serial shell "ls -1t /sdcard/Download/ 2>/dev/null"
  $names = @($listing | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  foreach ($s in $SOURCES) {
    Write-Host "== $($s.name) ==" -ForegroundColor Cyan
    $base = $names | Where-Object { $_ -match $s.rx } | Select-Object -First 1   # newest match
    if (-not $base) { Write-Host "  (nothing matching in /sdcard/Download -- export it on the phone first, or skip)" -ForegroundColor DarkYellow; continue }
    $target = if ($s.rename) { Join-Path $s.dest $s.rename } else { Join-Path $s.dest $base }
    Write-Host "  pulling $base"
    Invoke-Adb -s $Serial pull "/sdcard/Download/$base" "$target" | Out-Null
    if (Test-Path $target) { Write-Host "  -> $target" -ForegroundColor Green } else { Write-Warning "  pull failed for $base" }
  }
}

if ($PullOnly) { Write-Host "`nPull complete (skipped extract/build)." -ForegroundColor Cyan; return }

# --- Smart-device sources ---
# Sleep as Android's auto-backup is read directly by extract.ps1 (no copy needed).
# Health Connect is a manual export dropped into the drop folder as a zip; unzip if newer.
Write-Host "`n== Health Connect (from Drive) ==" -ForegroundColor Cyan
$driveRoot = Join-Path $env:USERPROFILE 'My Drive (<YOUR_DRIVE_ACCOUNT>)'
$exportsDir = if ($env:HEALTH_EXPORTS_DIR) { $env:HEALTH_EXPORTS_DIR } else { Join-Path (Split-Path -Parent $root) 'Smartdevice Exports' }
$hcDb = Join-Path $exportsDir 'health_connect_export.db'
$hcZip = Get-ChildItem -Path (Join-Path $driveRoot 'Exports') -Filter 'Health Connect*.zip' -File -ErrorAction SilentlyContinue |
         Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($hcZip -and (-not (Test-Path $hcDb) -or $hcZip.LastWriteTime -gt (Get-Item $hcDb).LastWriteTime)) {
  Write-Host "  newer export found ($($hcZip.LastWriteTime.ToString('yyyy-MM-dd'))); unzipping db..."
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $z = [IO.Compression.ZipFile]::OpenRead($hcZip.FullName)
  try {
    $e = $z.Entries | Where-Object { $_.FullName -match 'health_connect_export\.db$' } | Select-Object -First 1
    if ($e) {
      [IO.Compression.ZipFileExtensions]::ExtractToFile($e, $hcDb, $true)
      (Get-Item $hcDb).LastWriteTime = $hcZip.LastWriteTime   # stamp to zip time so re-runs skip
      Write-Host "  -> $hcDb" -ForegroundColor Green
    }
    else { Write-Warning "  no health_connect_export.db inside the zip" }
  } finally { $z.Dispose() }
  Write-Host "  re-aggregating (hc_ingest.mjs)..."
  Push-Location $root; try { & node hc_ingest.mjs } finally { Pop-Location }
} else {
  Write-Host "  Drive export not newer than current db -- skipping." -ForegroundColor DarkYellow
}

Write-Host "`n== Normalizing (extract.ps1) ==" -ForegroundColor Cyan
& (Join-Path $root 'extract.ps1')

Write-Host "`n== Rebuilding health.db (build.mjs) ==" -ForegroundColor Cyan
Push-Location $root
try { & node build.mjs } finally { Pop-Location }

Write-Host "`nDone. health.db refreshed from the latest exports." -ForegroundColor Green

# vendor/

Third-party files inlined into the generated HTML reports so they open with no network access.

- `chart.umd.min.js` -- Chart.js v4.4.9 UMD bundle (MIT license, https://www.chartjs.org; the license header is kept in the file). Read by `dashboard.mjs`, `doctor_report.mjs` and `doctor_sleep.mjs` and inlined into a `<script>` tag.

To update to a newer Chart.js 4.x, download `https://cdn.jsdelivr.net/npm/chart.js@<version>/dist/chart.umd.min.js` over this file and re-run the generators.

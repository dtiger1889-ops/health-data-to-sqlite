// Where the raw device exports live: the Health Connect database and the Fitbit export folder
// (the Fitbit folder's name is FITBIT_EXPORT_FOLDER in config/settings.mjs).
// Set HEALTH_EXPORTS_DIR to point anywhere; otherwise a folder named `Smartdevice Exports` at the
// repo's top level is used (git ignores it, so raw data is never committed).
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const EXPORTS_DIR = process.env.HEALTH_EXPORTS_DIR || join(repoRoot, 'Smartdevice Exports');
export const HC_DB = join(EXPORTS_DIR, 'health_connect_export.db');

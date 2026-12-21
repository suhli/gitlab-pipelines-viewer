import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const DIST_PLUGIN_DIR = path.join(ROOT, 'dist', 'orca');
const manifestPath = path.join(DIST_PLUGIN_DIR, 'orca-plugin.json');

if (!fs.existsSync(manifestPath)) {
  console.error('dist/orca/orca-plugin.json not found. Run `pnpm build` first.');
  process.exit(1);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const requiredFiles = [
  'orca-plugin.json',
  manifest.main,
  manifest.icon,
  ...(manifest.contributes?.panels ?? []).map((p) => p.entry),
  'panels/panel.js',
  'panels/panel.css',
  'LICENSE',
  'README.md'
].filter(Boolean);

for (const rel of requiredFiles) {
  const full = path.join(DIST_PLUGIN_DIR, ...rel.split('/'));
  if (!fs.existsSync(full)) {
    console.error(`Missing required artifact file: dist/orca/${rel}`);
    process.exit(1);
  }
}

const workerCode = fs.readFileSync(path.join(DIST_PLUGIN_DIR, manifest.main), 'utf8');
if (/\brequire\(['"]vscode['"]\)|from\s+['"]vscode['"]/.test(workerCode)) {
  console.error('Forbidden vscode dependency found in built worker bundle.');
  process.exit(1);
}

const orcaBin = process.platform === 'win32' ? 'orca.exe' : 'orca';
const check = spawnSync(orcaBin, ['plugin', 'validate', DIST_PLUGIN_DIR], {
  stdio: 'inherit'
});

if (check.error) {
  if (check.error.code === 'ENOENT') {
    console.log(
      'Local `orca` CLI not found; structural validation passed. Run official `orca plugin validate dist/orca` or `pnpm validate:plugin` in Orca checkout.'
    );
    process.exit(0);
  }
  console.error(check.error);
  process.exit(1);
}

process.exit(check.status ?? 1);

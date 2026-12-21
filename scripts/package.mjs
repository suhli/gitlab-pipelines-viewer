import fs from 'node:fs';
import path from 'node:path';
import { zipSync } from 'fflate';

const ROOT = process.cwd();
const DIST_PLUGIN_DIR = path.join(ROOT, 'dist', 'orca');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const manifestPath = path.join(DIST_PLUGIN_DIR, 'orca-plugin.json');

if (!fs.existsSync(manifestPath)) {
  console.error('Missing dist/orca/orca-plugin.json. Run `pnpm build` first.');
  process.exit(1);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const version = manifest.version || pkg.version;
const zipFileName = `gitlab-pipelines-viewer-orca-${version}.zip`;
const zipOutPath = path.join(ROOT, 'dist', zipFileName);

const FORBIDDEN_PATTERNS = [
  /(^|\/)node_modules(\/|$)/,
  /(^|\/)\.git(\/|$)/,
  /(^|\/)\.orca(\/|$)/,
  /\.map$/,
  /\.vsix$/
];

function collectFiles(dir, prefix = '') {
  const entries = {};
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${item.name}` : item.name;
    if (FORBIDDEN_PATTERNS.some((re) => re.test(rel))) {
      continue;
    }
    const full = path.join(dir, item.name);
    if (item.isDirectory()) {
      Object.assign(entries, collectFiles(full, rel));
    } else if (item.isFile()) {
      entries[rel] = new Uint8Array(fs.readFileSync(full));
    }
  }
  return entries;
}

const files = collectFiles(DIST_PLUGIN_DIR);
const fileList = Object.keys(files).sort();

if (!files['orca-plugin.json'] || !files['main.mjs'] || !files['panels/index.html']) {
  console.error('Incomplete build output in dist/orca. Missing required plugin entries.');
  process.exit(1);
}

const zipped = zipSync(files, { level: 9 });
fs.writeFileSync(zipOutPath, zipped);

console.log(`Packaged ${zipFileName} (${zipped.byteLength} bytes, ${fileList.length} files):`);
for (const name of fileList) {
  console.log(`  - ${name}`);
}

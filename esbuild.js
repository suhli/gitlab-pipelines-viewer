import fs from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, 'dist', 'orca');
const PANELS_OUT_DIR = path.join(OUT_DIR, 'panels');
const ASSETS_OUT_DIR = path.join(OUT_DIR, 'assets');

function copyStaticAssets() {
  fs.mkdirSync(PANELS_OUT_DIR, { recursive: true });
  fs.mkdirSync(ASSETS_OUT_DIR, { recursive: true });

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const manifest = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'src', 'orca', 'orca-plugin.json'), 'utf8')
  );
  manifest.version = pkg.version;

  fs.writeFileSync(
    path.join(OUT_DIR, 'orca-plugin.json'),
    JSON.stringify(manifest, null, 2) + '\n',
    'utf8'
  );

  fs.copyFileSync(
    path.join(ROOT, 'src', 'orca', 'panels', 'index.html'),
    path.join(PANELS_OUT_DIR, 'index.html')
  );
  fs.copyFileSync(
    path.join(ROOT, 'src', 'orca', 'panels', 'panel.css'),
    path.join(PANELS_OUT_DIR, 'panel.css')
  );
  fs.copyFileSync(
    path.join(ROOT, 'assets', 'icon.png'),
    path.join(ASSETS_OUT_DIR, 'icon.png')
  );

  for (const docFile of ['LICENSE', 'README.md']) {
    const srcPath = path.join(ROOT, docFile);
    if (fs.existsSync(srcPath)) {
      fs.copyFileSync(srcPath, path.join(OUT_DIR, docFile));
    }
  }
}

const staticCopyPlugin = {
  name: 'copy-orca-plugin-assets',
  setup(build) {
    build.onEnd((result) => {
      if (result.errors.length === 0) {
        copyStaticAssets();
      }
    });
  }
};

async function main() {
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const workerOptions = {
    entryPoints: [path.join(ROOT, 'src', 'orca', 'worker', 'main.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    minify: production,
    sourcemap: !production,
    sourcesContent: false,
    outfile: path.join(OUT_DIR, 'main.mjs'),
    plugins: [staticCopyPlugin]
  };

  const panelOptions = {
    entryPoints: [path.join(ROOT, 'src', 'orca', 'panels', 'panel.ts')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: production,
    sourcemap: !production,
    sourcesContent: false,
    outfile: path.join(PANELS_OUT_DIR, 'panel.js')
  };

  if (watch) {
    const [workerCtx, panelCtx] = await Promise.all([
      esbuild.context(workerOptions),
      esbuild.context(panelOptions)
    ]);
    await Promise.all([workerCtx.watch(), panelCtx.watch()]);
    console.log('[watch] building Orca plugin -> dist/orca');
  } else {
    await Promise.all([esbuild.build(workerOptions), esbuild.build(panelOptions)]);
    copyStaticAssets();
    console.log('Built Orca plugin -> dist/orca');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

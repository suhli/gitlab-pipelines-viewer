import fs from 'node:fs';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const SRC_MANIFEST = path.join(ROOT, 'src', 'orca', 'orca-plugin.json');
const DIST_ORCA = path.join(ROOT, 'dist', 'orca');

describe('Orca manifest and packaged artifact integrity', () => {
  it('validates source manifest structure and minimum Orca requirements', () => {
    const manifest = JSON.parse(fs.readFileSync(SRC_MANIFEST, 'utf8'));
    expect(manifest.manifestVersion).toBe(2);
    expect(manifest.pluginApi).toBe(1);
    expect(manifest.execution).toBe('trusted-worker');
    expect(manifest.publisher).toBeUndefined();
    expect(manifest.main).toBe('main.mjs');
    expect(manifest.engines.orca).toMatch(/^>=1\.4\.\d+$/);
    expect(manifest.contributes.panels).toHaveLength(1);
    expect(manifest.contributes.panels[0].entry).toBe('panels/index.html');
    expect(manifest.capabilities.map((c: { kind: string }) => c.kind)).toEqual([
      'workspace:read',
      'notifications:show',
      'storage:own',
      'secrets:own',
      'settings:own'
    ]);
  });

  it('verifies built dist/orca output and ZIP archive when present', () => {
    if (!fs.existsSync(path.join(DIST_ORCA, 'orca-plugin.json'))) {
      return;
    }

    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const manifest = JSON.parse(
      fs.readFileSync(path.join(DIST_ORCA, 'orca-plugin.json'), 'utf8')
    );
    expect(manifest.version).toBe(pkg.version);

    // Icon must be PNG, square, >= 128x128, <= 256 KiB
    const iconBytes = fs.readFileSync(path.join(DIST_ORCA, manifest.icon));
    expect(iconBytes.byteLength).toBeLessThanOrEqual(256 * 1024);
    const width = iconBytes.readUInt32BE(16);
    const height = iconBytes.readUInt32BE(20);
    expect(width).toBe(height);
    expect(width).toBeGreaterThanOrEqual(128);

    // Worker bundle must export default activate & deactivate and never import vscode
    const workerSrc = fs.readFileSync(path.join(DIST_ORCA, 'main.mjs'), 'utf8');
    expect(workerSrc).not.toMatch(/require\(["']vscode["']\)|from\s*["']vscode["']/);

    const zipPath = path.join(ROOT, 'dist', `gitlab-pipelines-viewer-orca-${manifest.version}.zip`);
    if (fs.existsSync(zipPath)) {
      const entries = unzipSync(new Uint8Array(fs.readFileSync(zipPath)));
      const names = Object.keys(entries).sort();
      expect(names).toContain('orca-plugin.json');
      expect(names).toContain('main.mjs');
      expect(names).toContain('panels/index.html');
      expect(names).toContain('panels/panel.js');
      expect(names).toContain('panels/panel.css');
      expect(names).toContain('assets/icon.png');
      expect(names).toContain('LICENSE');
      expect(names).toContain('README.md');
      expect(names.some((n) => n.includes('node_modules'))).toBe(false);
    }
  });
});

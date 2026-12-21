import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptRunner } from '../src/core/script-runner';
import type { ScriptContext } from '../src/core/types';

const tempDirs: string[] = [];

function createTempScriptsRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glpv-scripts-'));
  tempDirs.push(dir);
  return dir;
}

function makeContext(scriptPath: string, scope: 'global' | 'project'): ScriptContext {
  return {
    host: 'orca',
    workspaceRoot: '/tmp/ws',
    workspaceName: 'demo-ws',
    workspaceBranch: 'main',
    workspaceHostId: 'local',
    scriptPath,
    scope,
    notify: {
      info: vi.fn(async () => undefined),
      warn: vi.fn(async () => undefined),
      error: vi.fn(async () => undefined)
    },
    log: vi.fn(),
    storage: {
      get: vi.fn(async () => null),
      set: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined)
    },
    gitlab: {
      instanceBaseUrl: 'https://gitlab.com',
      projectId: 123
    }
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('ScriptRunner', () => {
  it('creates, lists, inspects prompts, and executes global & project scripts with confirm and multi/password inputs', async () => {
    const root = createTempScriptsRoot();
    const runner = new ScriptRunner({ scriptsRoot: root });

    const globalPath = runner.createScript('global', 'deploy');
    const projectPath = runner.createScript('project', 'lint', 'demo-ws');

    const listed = runner.listScripts('demo-ws');
    expect(listed.map((s) => `${s.scope}:${s.name}`)).toEqual(['global:deploy', 'project:lint']);

    runner.saveScriptContent(
      globalPath,
      `module.exports = {
        confirmPrompt: 'Proceed with deploy?',
        inputPrompt: [
          { prompt: 'Environment', default: 'staging' },
          { prompt: 'Deploy key', password: true }
        ],
        run: async (ctx) => {
          await ctx.notify.info(ctx.inputValues.join(':') + ':' + String(ctx.confirmResult));
        }
      };`
    );

    const spec = await runner.inspectScriptPrompts(globalPath, 'global');
    expect(spec.confirmPrompt).toBe('Proceed with deploy?');
    expect(spec.inputFields).toEqual([
      { prompt: 'Environment', default: 'staging', password: false },
      { prompt: 'Deploy key', default: undefined, password: true }
    ]);

    // Cancelled confirmPrompt
    const cancelled = await runner.executeScript({
      scriptPath: globalPath,
      context: makeContext(globalPath, 'global'),
      confirmed: false,
      inputValues: ['prod', 'secret']
    });
    expect(cancelled.ok).toBe(false);

    // Cancelled inputPrompt (missing inputs)
    const cancelledInputs = await runner.executeScript({
      scriptPath: globalPath,
      context: makeContext(globalPath, 'global'),
      confirmed: true,
      inputValues: ['prod']
    });
    expect(cancelledInputs.ok).toBe(false);

    // Complete run
    const ctx = makeContext(globalPath, 'global');
    const ok = await runner.executeScript({
      scriptPath: globalPath,
      context: ctx,
      confirmed: true,
      inputValues: ['prod', 's3cr3t']
    });
    expect(ok.ok).toBe(true);
    expect(ctx.notify.info).toHaveBeenCalledWith('prod:s3cr3t:true');
    expect(fs.existsSync(projectPath)).toBe(true);
  });

  it('detects legacy ctx.vscode scripts and returns a migration hint', async () => {
    const root = createTempScriptsRoot();
    const runner = new ScriptRunner({ scriptsRoot: root });
    const legacyPath = runner.createScript('global', 'legacy');

    runner.saveScriptContent(
      legacyPath,
      `module.exports = {
        run: async (ctx) => {
          await ctx.vscode.window.showInformationMessage('hi');
        }
      };`
    );

    const res = await runner.executeScript({
      scriptPath: legacyPath,
      context: makeContext(legacyPath, 'global')
    });
    expect(res.ok).toBe(false);
    expect(res.legacyVscodeDetected).toBe(true);
    expect(res.message).toMatch(/CUSTOM_SCRIPTS\.md/);
  });

  it('prevents reading or executing scripts outside the user-scripts root', () => {
    const root = createTempScriptsRoot();
    const runner = new ScriptRunner({ scriptsRoot: root });
    expect(() => runner.readScriptContent(path.join(root, '..', 'outside.js'))).toThrow();
  });
});

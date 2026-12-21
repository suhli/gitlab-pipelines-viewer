import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  CustomScriptItem,
  ScriptContext,
  ScriptExecutionResult,
  ScriptInputField,
  ScriptPromptSpec
} from './types';

const SCRIPTS_DIR_NAME = 'user-scripts';
const GLOBAL_DIR_NAME = 'global';
const ALLOWED_EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);

export interface UserScriptExports {
  run: (ctx: ScriptContext) => void | Promise<void>;
  confirmPrompt?: string;
  inputPrompt?: ScriptInputField | ScriptInputField[];
}

export function getDefaultAppDataRoot(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME || env.USERPROFILE || '';
  if (process.platform === 'win32' && env.APPDATA) {
    return env.APPDATA;
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support');
  }
  return env.XDG_CONFIG_HOME || path.join(home, '.config');
}

export function sanitizeScriptName(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, '_').trim();
}

export function sanitizeWorkspaceFolderName(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, '_').trim() || 'default';
}

export function getDefaultScriptTemplate(): string {
  return `/**
 * Orca GitLab Pipelines Viewer - Custom Script
 *
 * Scripts run locally in Node.js ONLY when explicitly triggered by you.
 *
 * Optional exports:
 * - confirmPrompt: string
 * - inputPrompt: { prompt, default?, password? } | Array<{ prompt, default?, password? }>
 * - run(ctx): async function receiving host-agnostic ScriptContext:
 *     ctx.host            ('orca')
 *     ctx.workspaceRoot   (string | undefined)
 *     ctx.workspaceName   (string | undefined)
 *     ctx.workspaceBranch (string | undefined)
 *     ctx.scriptPath      (string)
 *     ctx.scope           ('global' | 'project')
 *     ctx.confirmResult   (boolean | undefined)
 *     ctx.inputValues     (string[] | undefined)
 *     ctx.notify.info / warn / error(message, title?)
 *     ctx.log(message)
 *     ctx.storage.get / set / delete
 *     ctx.gitlab          ({ instanceBaseUrl?, projectId? })
 */
module.exports = {
  // confirmPrompt: 'Are you sure you want to run this script?',
  // inputPrompt: [
  //   { prompt: 'Enter branch name', default: 'main' },
  //   { prompt: 'Enter secret token (optional)', password: true }
  // ],
  run: async (ctx) => {
    await ctx.notify.info('Script ran: ' + ctx.scriptPath);
  },
};
`;
}

export class ScriptRunner {
  private readonly scriptsRoot: string;

  constructor(options?: { scriptsRoot?: string }) {
    this.scriptsRoot =
      options?.scriptsRoot ??
      path.join(getDefaultAppDataRoot(), 'gitlab-pipelines-viewer', SCRIPTS_DIR_NAME);
  }

  getScriptsRoot(): string {
    return this.scriptsRoot;
  }

  getGlobalScriptsDir(): string {
    return path.join(this.scriptsRoot, GLOBAL_DIR_NAME);
  }

  getProjectScriptsDir(workspaceName?: string): string | undefined {
    if (!workspaceName || !workspaceName.trim()) {
      return undefined;
    }
    return path.join(this.scriptsRoot, sanitizeWorkspaceFolderName(workspaceName));
  }

  computeFileSha256(filePath: string): string {
    const content = fs.readFileSync(filePath);
    return createHash('sha256').update(content).digest('hex');
  }

  assertPathWithinScriptsRoot(scriptPath: string): string {
    const resolvedRoot = path.resolve(this.scriptsRoot);
    const resolvedTarget = path.resolve(scriptPath);
    const relative = path.relative(resolvedRoot, resolvedTarget);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('Script path must be inside the plugin user-scripts directory.');
    }
    return resolvedTarget;
  }

  listScripts(
    workspaceName?: string,
    trustedHashes: Record<string, string> = {}
  ): CustomScriptItem[] {
    const globalItems = this.listInDir(this.getGlobalScriptsDir(), 'global', trustedHashes);
    const projectDir = this.getProjectScriptsDir(workspaceName);
    const projectItems = projectDir
      ? this.listInDir(projectDir, 'project', trustedHashes)
      : [];
    return [...globalItems, ...projectItems];
  }

  private listInDir(
    dir: string,
    scope: 'global' | 'project',
    trustedHashes: Record<string, string>
  ): CustomScriptItem[] {
    if (!fs.existsSync(dir)) {return [];}
    const items: CustomScriptItem[] = [];
    try {
      const files = fs.readdirSync(dir).sort((a, b) => a.localeCompare(b));
      for (const file of files) {
        if (file.startsWith('.')) {continue;}
        const ext = path.extname(file).toLowerCase();
        if (!ALLOWED_EXTENSIONS.has(ext)) {continue;}
        const fullPath = path.join(dir, file);
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) {continue;}
        const sha256 = this.computeFileSha256(fullPath);
        items.push({
          name: path.basename(file, ext),
          path: fullPath,
          scope,
          sha256,
          trusted: trustedHashes[fullPath] === sha256
        });
      }
    } catch {
      return [];
    }
    return items;
  }

  createScript(
    scope: 'global' | 'project',
    scriptName: string,
    workspaceName?: string
  ): string {
    const sanitized = sanitizeScriptName(scriptName);
    if (!sanitized) {
      throw new Error('Script name cannot be empty.');
    }
    const hasAllowedExt = ALLOWED_EXTENSIONS.has(path.extname(sanitized).toLowerCase());
    const fileName = hasAllowedExt ? sanitized : `${sanitized}.js`;

    let dir: string;
    if (scope === 'global') {
      dir = this.getGlobalScriptsDir();
    } else {
      const projectDir = this.getProjectScriptsDir(workspaceName);
      if (!projectDir) {
        throw new Error('Please open a workspace first to create a project script.');
      }
      dir = projectDir;
    }

    fs.mkdirSync(dir, { recursive: true });
    const filePath = this.assertPathWithinScriptsRoot(path.join(dir, fileName));
    if (fs.existsSync(filePath)) {
      throw new Error(`Script already exists: ${filePath}`);
    }
    fs.writeFileSync(filePath, getDefaultScriptTemplate(), 'utf8');
    return filePath;
  }

  readScriptContent(scriptPath: string): { path: string; content: string; sha256: string } {
    const safePath = this.assertPathWithinScriptsRoot(scriptPath);
    const content = fs.readFileSync(safePath, 'utf8');
    const sha256 = createHash('sha256').update(content, 'utf8').digest('hex');
    return { path: safePath, content, sha256 };
  }

  saveScriptContent(scriptPath: string, content: string): { path: string; sha256: string } {
    const safePath = this.assertPathWithinScriptsRoot(scriptPath);
    fs.writeFileSync(safePath, content, 'utf8');
    const sha256 = createHash('sha256').update(content, 'utf8').digest('hex');
    return { path: safePath, sha256 };
  }

  /**
   * Loads a user script module dynamically (CommonJS or ESM) with cache busting.
   * Must ONLY be called after the user explicitly triggers execution and approves Node.js execution.
   */
  async loadScriptModule(scriptPath: string): Promise<{
    exports: UserScriptExports;
    sha256: string;
  }> {
    const safePath = this.assertPathWithinScriptsRoot(scriptPath);
    const sha256 = this.computeFileSha256(safePath);
    const ext = path.extname(safePath).toLowerCase();

    let rawMod: unknown;
    if (ext === '.mjs') {
      const fileUrl = `${pathToFileURL(safePath).href}?t=${Date.now()}`;
      const imported = (await import(fileUrl)) as Record<string, unknown>;
      rawMod =
        imported.default && typeof imported.default === 'object'
          ? imported.default
          : imported;
    } else {
      const nodeRequire = createRequire(import.meta.url);
      delete nodeRequire.cache[safePath];
      rawMod = nodeRequire(safePath);
    }

    if (!rawMod || typeof rawMod !== 'object' || typeof (rawMod as UserScriptExports).run !== 'function') {
      throw new Error('Script does not export a `run(ctx)` function.');
    }

    return {
      exports: rawMod as UserScriptExports,
      sha256
    };
  }

  async inspectScriptPrompts(
    scriptPath: string,
    scope: 'global' | 'project'
  ): Promise<ScriptPromptSpec> {
    const { exports: mod, sha256 } = await this.loadScriptModule(scriptPath);
    const rawInputs = mod.inputPrompt;
    const inputFields: ScriptInputField[] = rawInputs
      ? (Array.isArray(rawInputs) ? rawInputs : [rawInputs]).map((item) => ({
          prompt: String(item.prompt ?? ''),
          default: item.default !== undefined ? String(item.default) : undefined,
          password: Boolean(item.password)
        }))
      : [];

    return {
      scriptPath: path.resolve(scriptPath),
      scope,
      sha256,
      confirmPrompt: typeof mod.confirmPrompt === 'string' && mod.confirmPrompt.trim()
        ? mod.confirmPrompt
        : undefined,
      inputFields
    };
  }

  async executeScript(params: {
    scriptPath: string;
    context: ScriptContext;
    confirmed?: boolean;
    inputValues?: string[];
  }): Promise<ScriptExecutionResult> {
    const safePath = this.assertPathWithinScriptsRoot(params.scriptPath);
    const sourceText = fs.readFileSync(safePath, 'utf8');
    const referencesLegacyVscode = /\bctx\.vscode\b/.test(sourceText);

    try {
      const { exports: mod } = await this.loadScriptModule(safePath);

      if (mod.confirmPrompt && params.confirmed !== true) {
        return {
          ok: false,
          message: 'Script execution cancelled.'
        };
      }

      const rawInputs = mod.inputPrompt;
      if (rawInputs) {
        const expectedCount = Array.isArray(rawInputs) ? rawInputs.length : 1;
        if (!params.inputValues || params.inputValues.length < expectedCount) {
          return {
            ok: false,
            message: 'Script execution cancelled before completing input prompts.'
          };
        }
      }

      const runCtx: ScriptContext = {
        ...params.context,
        confirmResult: mod.confirmPrompt ? true : params.context.confirmResult,
        inputValues: params.inputValues ?? params.context.inputValues
      };

      await Promise.resolve(mod.run(runCtx));
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isLegacyVscodeError =
        referencesLegacyVscode &&
        /cannot read propert(?:y|ies) of undefined|vscode/i.test(message);

      if (isLegacyVscodeError) {
        return {
          ok: false,
          legacyVscodeDetected: true,
          message:
            'This script references legacy `ctx.vscode`, which is not available in Orca. Replace `ctx.vscode` with `ctx.notify`, `ctx.storage`, and `ctx.workspaceRoot` (see docs/CUSTOM_SCRIPTS.md).'
        };
      }

      return {
        ok: false,
        message
      };
    }
  }
}

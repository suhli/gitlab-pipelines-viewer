import type { JsonValue, OrcaWorkerApi } from 'orca/worker';
import {
  DEFAULT_JOB_REFRESH_MS,
  DEFAULT_LOG_REFRESH_MS,
  DEFAULT_PIPELINE_REFRESH_MS
} from '../../core/constants';
import { normalizeBaseUrl } from '../../core/security';
import type {
  BranchFilter,
  GitLabInstanceConfig,
  WorkspaceBinding
} from '../../core/types';
import type { PluginSettingsSnapshot, SaveInstanceInput } from '../protocol';

const STORAGE_KEYS = {
  instances: 'gitlab.instances.v1',
  bindings: 'gitlab.workspaceBindings.v1',
  branchFilters: 'gitlab.branchFilters.v1',
  expandedPipelines: 'gitlab.expandedPipelines.v1',
  trustedScripts: 'gitlab.trustedScripts.v1'
} as const;

const DEFAULT_INSTANCE_ID = 'default';

function secretKeyForInstance(instanceId: string): string {
  return `gitlab.pat.${instanceId}`;
}

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

export class SettingsStore {
  /** Session-only tokens held strictly in memory when OS keyring is unavailable or user opts in. */
  private readonly sessionTokens = new Map<string, string>();
  private secretsProtection: 'os-keyring' | 'unavailable' = 'unavailable';

  constructor(private readonly orca: OrcaWorkerApi) {}

  async init(): Promise<void> {
    this.secretsProtection = await this.detectSecretsProtection();
  }

  dispose(): void {
    this.sessionTokens.clear();
  }

  getSecretsProtection(): 'os-keyring' | 'unavailable' {
    return this.secretsProtection;
  }

  async detectSecretsProtection(): Promise<'os-keyring' | 'unavailable'> {
    if (!this.orca.host.has('secrets.protection')) {
      return 'os-keyring';
    }
    try {
      const res = await this.orca.host.call('secrets.protection');
      return res.status === 'os-keyring' ? 'os-keyring' : 'unavailable';
    } catch {
      return 'unavailable';
    }
  }

  async getSettings(): Promise<PluginSettingsSnapshot> {
    let raw: Record<string, JsonValue> = {};
    try {
      raw = await this.orca.settings.get();
    } catch {
      raw = {};
    }

    const baseUrlRaw =
      typeof raw.gitlabBaseUrl === 'string' && raw.gitlabBaseUrl.trim()
        ? raw.gitlabBaseUrl.trim()
        : 'https://gitlab.com';

    let gitlabBaseUrl = 'https://gitlab.com';
    try {
      gitlabBaseUrl = normalizeBaseUrl(baseUrlRaw);
    } catch {
      gitlabBaseUrl = 'https://gitlab.com';
    }

    const pipelineRefreshSeconds = clampInt(
      raw.pipelineRefreshSeconds,
      DEFAULT_PIPELINE_REFRESH_MS / 1000,
      3,
      300
    );
    const jobRefreshSeconds = clampInt(
      raw.jobRefreshSeconds,
      DEFAULT_JOB_REFRESH_MS / 1000,
      2,
      120
    );
    const logRefreshSeconds = clampInt(
      raw.logRefreshSeconds,
      DEFAULT_LOG_REFRESH_MS / 1000,
      2,
      120
    );
    const notificationsEnabled =
      typeof raw.notificationsEnabled === 'boolean' ? raw.notificationsEnabled : true;
    const language =
      raw.language === 'en' || raw.language === 'zh' || raw.language === 'auto'
        ? raw.language
        : 'auto';

    return {
      gitlabBaseUrl,
      pipelineRefreshSeconds,
      jobRefreshSeconds,
      logRefreshSeconds,
      notificationsEnabled,
      language
    };
  }

  async setLanguage(language: 'auto' | 'en' | 'zh'): Promise<void> {
    await this.orca.settings.set('language', language);
  }

  async getInstances(): Promise<GitLabInstanceConfig[]> {
    const settings = await this.getSettings();
    const storedRaw = await this.readStorage(STORAGE_KEYS.instances);
    const storedList = Array.isArray(storedRaw) ? storedRaw : [];

    const instances: GitLabInstanceConfig[] = [];
    for (const item of storedList) {
      const obj = asRecord(item);
      if (typeof obj.id !== 'string' || typeof obj.baseUrl !== 'string') {continue;}
      try {
        const normalized = normalizeBaseUrl(obj.baseUrl);
        instances.push({
          id: obj.id,
          name: typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : normalized,
          baseUrl: normalized
        });
      } catch {
        // Ignore invalid persisted URL
      }
    }

    // Ensure the default instance from Orca Settings always exists and tracks gitlabBaseUrl
    const defaultIndex = instances.findIndex((inst) => inst.id === DEFAULT_INSTANCE_ID);
    if (defaultIndex === -1) {
      instances.unshift({
        id: DEFAULT_INSTANCE_ID,
        name: 'Default GitLab',
        baseUrl: settings.gitlabBaseUrl
      });
    } else if (instances[defaultIndex].baseUrl !== settings.gitlabBaseUrl) {
      instances[defaultIndex] = {
        ...instances[defaultIndex],
        baseUrl: settings.gitlabBaseUrl
      };
    }

    // Attach non-sensitive token status metadata (NEVER return token value!)
    const enriched: GitLabInstanceConfig[] = [];
    for (const inst of instances) {
      const status = await this.getTokenStorageState(inst.id);
      enriched.push({
        ...inst,
        hasToken: status !== 'none',
        tokenStorage: status
      });
    }
    return enriched;
  }

  async saveInstance(input: SaveInstanceInput): Promise<GitLabInstanceConfig[]> {
    const normalizedUrl = normalizeBaseUrl(input.baseUrl);
    const name = input.name.trim() || new URL(normalizedUrl).host;
    const id =
      input.id?.trim() ||
      `inst-${new URL(normalizedUrl).hostname.replace(/[^a-z0-9-]/gi, '-').toLowerCase()}-${Date.now().toString(36)}`;

    const current = await this.getInstances();
    const cleaned: Array<{ id: string; name: string; baseUrl: string }> = current.map((i) => ({
      id: i.id,
      name: i.name,
      baseUrl: i.baseUrl
    }));

    const existingIdx = cleaned.findIndex((i) => i.id === id);
    if (existingIdx >= 0) {
      cleaned[existingIdx] = { id, name, baseUrl: normalizedUrl };
    } else {
      cleaned.push({ id, name, baseUrl: normalizedUrl });
    }

    // Keep Orca Settings `gitlabBaseUrl` synchronized if editing the default instance
    if (id === DEFAULT_INSTANCE_ID) {
      await this.orca.settings.set('gitlabBaseUrl', normalizedUrl);
    }

    await this.writeStorage(STORAGE_KEYS.instances, cleaned);

    if (input.token !== undefined && input.token.trim() !== '') {
      await this.setToken(id, input.token.trim(), Boolean(input.sessionOnly));
    }

    return this.getInstances();
  }

  async deleteInstance(id: string): Promise<GitLabInstanceConfig[]> {
    if (id === DEFAULT_INSTANCE_ID) {
      throw new Error('The default GitLab instance cannot be deleted; update its URL instead.');
    }
    const current = await this.getInstances();
    const next = current
      .filter((i) => i.id !== id)
      .map((i) => ({ id: i.id, name: i.name, baseUrl: i.baseUrl }));

    await this.writeStorage(STORAGE_KEYS.instances, next);
    await this.deleteToken(id);
    return this.getInstances();
  }

  async getToken(instanceId: string): Promise<string | null> {
    const session = this.sessionTokens.get(instanceId);
    if (session) {
      return session;
    }
    try {
      const secret = await this.orca.secrets.get(secretKeyForInstance(instanceId));
      return secret && secret.trim() ? secret.trim() : null;
    } catch {
      return null;
    }
  }

  async setToken(instanceId: string, token: string, sessionOnly: boolean): Promise<void> {
    const trimmed = token.trim();
    if (!trimmed) {
      await this.deleteToken(instanceId);
      return;
    }

    if (sessionOnly) {
      this.sessionTokens.set(instanceId, trimmed);
      try {
        await this.orca.secrets.delete(secretKeyForInstance(instanceId));
      } catch {
        // Ignore if secrets backend is unavailable
      }
      return;
    }

    this.secretsProtection = await this.detectSecretsProtection();
    if (this.secretsProtection === 'unavailable') {
      throw new Error(
        'OS keyring encryption is unavailable on this machine. Enable "Session memory only" to use this token without writing it to disk.'
      );
    }

    await this.orca.secrets.set(secretKeyForInstance(instanceId), trimmed);
    this.sessionTokens.delete(instanceId);
  }

  async deleteToken(instanceId: string): Promise<void> {
    this.sessionTokens.delete(instanceId);
    try {
      await this.orca.secrets.delete(secretKeyForInstance(instanceId));
    } catch {
      // Ignore if absent or unavailable
    }
  }

  async getAllKnownTokens(): Promise<string[]> {
    const tokens: string[] = [];
    for (const val of this.sessionTokens.values()) {
      if (val) {tokens.push(val);}
    }
    const instances = await this.getInstances();
    for (const inst of instances) {
      const t = await this.getToken(inst.id);
      if (t && !tokens.includes(t)) {
        tokens.push(t);
      }
    }
    return tokens;
  }

  private async getTokenStorageState(
    instanceId: string
  ): Promise<'os-keyring' | 'session-memory' | 'none'> {
    if (this.sessionTokens.has(instanceId)) {
      return 'session-memory';
    }
    try {
      const val = await this.orca.secrets.get(secretKeyForInstance(instanceId));
      if (val && val.trim()) {
        return 'os-keyring';
      }
    } catch {
      // Ignore
    }
    return 'none';
  }

  async getWorkspaceBinding(workspaceKey: string): Promise<WorkspaceBinding | null> {
    const map = asRecord(await this.readStorage(STORAGE_KEYS.bindings));
    const entry = asRecord(map[workspaceKey]);
    if (
      typeof entry.instanceId === 'string' &&
      typeof entry.projectId === 'number' &&
      Number.isInteger(entry.projectId) &&
      entry.projectId > 0
    ) {
      return {
        workspaceKey,
        instanceId: entry.instanceId,
        projectId: entry.projectId,
        projectPath: typeof entry.projectPath === 'string' ? entry.projectPath : undefined,
        remoteName: typeof entry.remoteName === 'string' ? entry.remoteName : undefined
      };
    }
    return null;
  }

  async saveWorkspaceBinding(binding: WorkspaceBinding): Promise<void> {
    const map = { ...asRecord(await this.readStorage(STORAGE_KEYS.bindings)) };
    map[binding.workspaceKey] = binding;
    await this.writeStorage(STORAGE_KEYS.bindings, map);
  }

  async deleteWorkspaceBinding(workspaceKey: string): Promise<void> {
    const map = { ...asRecord(await this.readStorage(STORAGE_KEYS.bindings)) };
    delete map[workspaceKey];
    await this.writeStorage(STORAGE_KEYS.bindings, map);
  }

  async getBranchFilter(workspaceKey: string): Promise<BranchFilter> {
    const map = asRecord(await this.readStorage(STORAGE_KEYS.branchFilters));
    const entry = asRecord(map[workspaceKey]);
    const mode =
      entry.mode === 'all' || entry.mode === 'current' || entry.mode === 'custom'
        ? entry.mode
        : 'all';
    const branch = typeof entry.branch === 'string' ? entry.branch : undefined;
    return { mode, branch };
  }

  async saveBranchFilter(workspaceKey: string, filter: BranchFilter): Promise<void> {
    const map = { ...asRecord(await this.readStorage(STORAGE_KEYS.branchFilters)) };
    map[workspaceKey] = filter;
    await this.writeStorage(STORAGE_KEYS.branchFilters, map);
  }

  async getExpandedPipelines(workspaceKey: string): Promise<number[]> {
    const map = asRecord(await this.readStorage(STORAGE_KEYS.expandedPipelines));
    const raw = map[workspaceKey];
    if (!Array.isArray(raw)) {return [];}
    return raw.filter((v): v is number => typeof v === 'number' && Number.isInteger(v));
  }

  async saveExpandedPipelines(workspaceKey: string, ids: number[]): Promise<void> {
    const map = { ...asRecord(await this.readStorage(STORAGE_KEYS.expandedPipelines)) };
    map[workspaceKey] = ids.slice(0, 20);
    await this.writeStorage(STORAGE_KEYS.expandedPipelines, map);
  }

  async getTrustedScripts(): Promise<Record<string, string>> {
    const raw = asRecord(await this.readStorage(STORAGE_KEYS.trustedScripts));
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'string') {
        out[k] = v;
      }
    }
    return out;
  }

  async trustScript(scriptPath: string, sha256: string): Promise<void> {
    const map = await this.getTrustedScripts();
    map[scriptPath] = sha256;
    await this.writeStorage(STORAGE_KEYS.trustedScripts, map);
  }

  private async readStorage(key: string): Promise<JsonValue | null> {
    try {
      return await this.orca.storage.get(key);
    } catch {
      return null;
    }
  }

  private async writeStorage(key: string, value: unknown): Promise<void> {
    await this.orca.storage.set(key, toJsonValue(value));
  }
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) {return fallback;}
  return Math.max(min, Math.min(max, Math.round(val)));
}

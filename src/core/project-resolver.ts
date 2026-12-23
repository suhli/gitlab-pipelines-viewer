import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseGitRemoteUrl, resolveRelativeGitRemoteUrl } from './remote-parser';
import { getUrlHostname, redactSecrets } from './security';
import type {
  GitLabInstanceConfig,
  GitLabProject,
  GitRemoteEntry,
  ProjectResolutionState,
  WorkspaceBinding,
  WorkspaceDescriptor,
  WorkspaceHostKind,
  WorkspaceRepositoryOption
} from './types';

const execFileAsync = promisify(execFile);

export type GitCommandRunner = (
  args: string[],
  options?: { signal?: AbortSignal; timeoutMs?: number }
) => Promise<{ stdout: string; stderr: string }>;

export interface ProjectLookupFn {
  (params: {
    instance: GitLabInstanceConfig;
    token: string;
    projectPathOrId: string | number;
    signal?: AbortSignal;
  }): Promise<GitLabProject>;
}

export interface GitWorkspaceInspection {
  isGitRepo: boolean;
  gitCommonDir: string | null;
  currentBranch: string | null;
  remotes: GitRemoteEntry[];
}

export function classifyWorkspaceHost(
  hostId: string | null | undefined,
  workspacePath: string
): WorkspaceHostKind {
  const normalizedPath = workspacePath.trim();
  if (/^(?:\\\\wsl\.localhost\\|\\\\wsl\$\\|\/\/wsl\.localhost\/|\/\/wsl\$\/)/i.test(normalizedPath)) {
    return 'wsl';
  }
  if (!hostId || hostId === 'local') {
    return 'local';
  }
  if (hostId.startsWith('ssh:')) {
    return 'ssh';
  }
  if (hostId.startsWith('runtime:')) {
    return 'runtime';
  }
  return 'unknown';
}

export function isLocallyAccessibleWorkspace(workspace: WorkspaceDescriptor): boolean {
  return workspace.hostKind === 'local' && Boolean(workspace.path);
}

export function defaultGitRunner(): GitCommandRunner {
  return async (args, options) => {
    const { stdout, stderr } = await execFileAsync('git', args, {
      encoding: 'utf8',
      timeout: options?.timeoutMs ?? 8000,
      signal: options?.signal,
      windowsHide: true,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        LC_ALL: 'C'
      }
    });
    return { stdout, stderr };
  };
}

/**
 * Parses `git remote -v` output into deduplicated fetch remotes (falling back to push URL if needed).
 */
export function parseGitRemoteVerboseOutput(stdout: string): GitRemoteEntry[] {
  const map = new Map<string, { fetch?: string; push?: string }>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {continue;}
    const match = line.match(/^(\S+)\s+(.+?)\s+\((fetch|push)\)$/);
    if (!match) {continue;}
    const [, name, url, direction] = match;
    const entry = map.get(name) ?? {};
    if (direction === 'fetch') {
      entry.fetch = url.trim();
    } else {
      entry.push = url.trim();
    }
    map.set(name, entry);
  }

  const entries: GitRemoteEntry[] = [];
  for (const [name, urls] of map.entries()) {
    const url = urls.fetch ?? urls.push;
    if (!url) {continue;}
    entries.push({
      name,
      url,
      parsed: parseGitRemoteUrl(url)
    });
  }

  // Prefer origin first, then alphabetical order
  entries.sort((a, b) => {
    if (a.name === 'origin' && b.name !== 'origin') {return -1;}
    if (b.name === 'origin' && a.name !== 'origin') {return 1;}
    return a.name.localeCompare(b.name);
  });

  return entries;
}

export interface GitmodulesEntry {
  name: string;
  path: string;
  url?: string;
}

/**
 * Parses a `.gitmodules` INI file into submodule entries.
 */
export function parseGitmodulesContent(content: string): GitmodulesEntry[] {
  const entries: GitmodulesEntry[] = [];
  let currentName: string | null = null;
  let currentPath: string | undefined;
  let currentUrl: string | undefined;

  const flush = () => {
    if (currentName !== null && currentPath) {
      entries.push({
        name: currentName,
        path: currentPath,
        url: currentUrl
      });
    }
    currentName = null;
    currentPath = undefined;
    currentUrl = undefined;
  };

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) {
      continue;
    }

    const headerMatch = line.match(/^\[([A-Za-z0-9-]+)(?:\s+"((?:\\.|[^"\\])*)")?\]$/);
    if (headerMatch) {
      flush();
      if (headerMatch[1].toLowerCase() === 'submodule') {
        currentName = (headerMatch[2] ?? '').replace(/\\(.)/g, '$1');
      }
      continue;
    }

    if (currentName === null) {
      continue;
    }

    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) {
      continue;
    }

    const key = line.slice(0, eqIdx).trim().toLowerCase();
    let value = line.slice(eqIdx + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\(.)/g, '$1');
    }

    if (key === 'path' && value) {
      currentPath = value;
    } else if (key === 'url' && value) {
      currentUrl = value;
    }
  }

  flush();
  return entries;
}

interface CachedProjectEntry {
  projectId: number;
  projectPath: string;
  webUrl: string;
  instanceId: string;
  cachedAt: number;
}

export class ProjectResolver {
  private readonly gitRunner: GitCommandRunner;
  /**
   * Shared cache across multiple worktrees of the same Git repo:
   * key = `${canonicalRepoKey}::${instanceId}::${projectPath}`
   */
  private readonly projectCache = new Map<string, CachedProjectEntry>();
  private readonly cacheTtlMs: number;

  constructor(options?: { gitRunner?: GitCommandRunner; cacheTtlMs?: number }) {
    this.gitRunner = options?.gitRunner ?? defaultGitRunner();
    this.cacheTtlMs = options?.cacheTtlMs ?? 15 * 60 * 1000;
  }

  clearCache(): void {
    this.projectCache.clear();
  }

  invalidateRepoCache(gitCommonDir?: string): void {
    if (!gitCommonDir) {
      this.projectCache.clear();
      return;
    }
    for (const key of this.projectCache.keys()) {
      if (key.startsWith(`${gitCommonDir}::`)) {
        this.projectCache.delete(key);
      }
    }
  }

  async inspectLocalGitWorkspace(
    workspacePath: string,
    signal?: AbortSignal
  ): Promise<GitWorkspaceInspection> {
    try {
      const commonDirRes = await this.gitRunner(
        ['-C', workspacePath, 'rev-parse', '--git-common-dir'],
        { signal }
      );
      const rawCommonDir = commonDirRes.stdout.trim();
      const gitCommonDir = rawCommonDir
        ? path.resolve(workspacePath, rawCommonDir)
        : null;

      let currentBranch: string | null = null;
      try {
        const branchRes = await this.gitRunner(
          ['-C', workspacePath, 'branch', '--show-current'],
          { signal }
        );
        const branch = branchRes.stdout.trim();
        currentBranch = branch || null;
      } catch {
        currentBranch = null;
      }

      let remotes: GitRemoteEntry[] = [];
      try {
        const remoteRes = await this.gitRunner(
          ['-C', workspacePath, 'remote', '-v'],
          { signal }
        );
        remotes = parseGitRemoteVerboseOutput(remoteRes.stdout);
      } catch {
        remotes = [];
      }

      // Fallback to `git -C <workspace> remote get-url origin` if `remote -v` returned empty
      if (remotes.length === 0) {
        try {
          const originRes = await this.gitRunner(
            ['-C', workspacePath, 'remote', 'get-url', 'origin'],
            { signal }
          );
          const originUrl = originRes.stdout.trim();
          if (originUrl) {
            remotes = [
              {
                name: 'origin',
                url: originUrl,
                parsed: parseGitRemoteUrl(originUrl)
              }
            ];
          }
        } catch {
          // No origin remote configured
        }
      }

      return {
        isGitRepo: true,
        gitCommonDir,
        currentBranch,
        remotes
      };
    } catch {
      return {
        isGitRepo: false,
        gitCommonDir: null,
        currentBranch: null,
        remotes: []
      };
    }
  }

  /**
   * Matches a remote entry strictly against configured GitLab instances by hostname.
   * Never redirects a token configured for one host to an unrelated remote host.
   */
  matchRemoteToInstance(
    remotes: GitRemoteEntry[],
    instances: GitLabInstanceConfig[],
    preferredRemoteName?: string
  ): { remote: GitRemoteEntry; instance: GitLabInstanceConfig } | null {
    const orderedRemotes = preferredRemoteName
      ? [
          ...remotes.filter((r) => r.name === preferredRemoteName),
          ...remotes.filter((r) => r.name !== preferredRemoteName)
        ]
      : remotes;

    for (const remote of orderedRemotes) {
      if (!remote.parsed) {continue;}
      const remoteHost = remote.parsed.host.toLowerCase();
      const matched = instances.find((inst) => {
        try {
          return getUrlHostname(inst.baseUrl) === remoteHost;
        } catch {
          return false;
        }
      });
      if (matched) {
        return { remote, instance: matched };
      }
    }

    return null;
  }

  async discoverWorkspaceRepositories(
    workspace: WorkspaceDescriptor | null,
    signal?: AbortSignal
  ): Promise<WorkspaceRepositoryOption[]> {
    if (!workspace) {
      return [];
    }

    const mainRepo: WorkspaceRepositoryOption = {
      id: '',
      name: workspace.name,
      path: workspace.path,
      isSubmodule: false
    };

    if (!isLocallyAccessibleWorkspace(workspace)) {
      return [mainRepo];
    }

    const rootResolved = path.resolve(workspace.path);
    const results: WorkspaceRepositoryOption[] = [mainRepo];
    const seenIds = new Set<string>(['']);
    const visitedDirs = new Set<string>();
    const MAX_DEPTH = 5;

    const rootInspection = await this.inspectLocalGitWorkspace(rootResolved, signal);
    const rootRemoteUrl = rootInspection.remotes[0]?.url ?? null;

    const normalizeDirKey = (dir: string): string => {
      const resolved = path.resolve(dir);
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };

    const getConfiguredSubmoduleUrl = async (
      parentDir: string,
      submoduleName: string
    ): Promise<string | null> => {
      if (!submoduleName) {
        return null;
      }
      try {
        const res = await this.gitRunner(
          ['-C', parentDir, 'config', '--get', `submodule.${submoduleName}.url`],
          { signal }
        );
        const url = res.stdout.trim();
        return url || null;
      } catch {
        return null;
      }
    };

    const scan = async (
      parentDir: string,
      parentRemoteUrl: string | null,
      depth: number
    ): Promise<void> => {
      if (depth > MAX_DEPTH || signal?.aborted) {
        return;
      }

      const dirKey = normalizeDirKey(parentDir);
      if (visitedDirs.has(dirKey)) {
        return;
      }
      visitedDirs.add(dirKey);

      const gitmodulesPath = path.join(parentDir, '.gitmodules');
      if (!fs.existsSync(gitmodulesPath)) {
        return;
      }

      let content: string;
      try {
        content = fs.readFileSync(gitmodulesPath, 'utf8');
      } catch {
        return;
      }

      const entries = parseGitmodulesContent(content);
      for (const entry of entries) {
        if (signal?.aborted) {
          return;
        }

        const subFullPath = path.resolve(parentDir, entry.path);
        const relId = path.relative(rootResolved, subFullPath).replace(/\\/g, '/');
        if (!relId || relId.startsWith('..') || path.isAbsolute(relId)) {
          continue;
        }

        const hasLocalGit = fs.existsSync(path.join(subFullPath, '.git'));
        let fallbackRemoteUrl: string | undefined;
        let resolvedParentUrlForChildren: string | null = null;

        if (hasLocalGit) {
          const subInspection = await this.inspectLocalGitWorkspace(subFullPath, signal);
          resolvedParentUrlForChildren = subInspection.remotes[0]?.url ?? null;
          if (resolvedParentUrlForChildren) {
            fallbackRemoteUrl = resolvedParentUrlForChildren;
          }
        }

        if (!fallbackRemoteUrl) {
          const configuredUrl = await getConfiguredSubmoduleUrl(parentDir, entry.name);
          if (configuredUrl) {
            fallbackRemoteUrl = configuredUrl;
          } else if (entry.url) {
            if (entry.url.startsWith('./') || entry.url.startsWith('../')) {
              const resolved = parentRemoteUrl
                ? resolveRelativeGitRemoteUrl(parentRemoteUrl, entry.url)
                : null;
              if (resolved) {
                fallbackRemoteUrl = resolved;
              }
            } else {
              fallbackRemoteUrl = entry.url;
            }
          }
          resolvedParentUrlForChildren = fallbackRemoteUrl ?? null;
        }

        if (!seenIds.has(relId)) {
          seenIds.add(relId);
          results.push({
            id: relId,
            name: relId,
            path: subFullPath,
            isSubmodule: true,
            fallbackRemoteUrl
          });
        }

        if (fs.existsSync(subFullPath)) {
          await scan(
            subFullPath,
            resolvedParentUrlForChildren ?? parentRemoteUrl,
            depth + 1
          );
        }
      }
    };

    await scan(rootResolved, rootRemoteUrl, 0);
    return results;
  }

  async resolveWorkspaceProject(params: {
    workspace: WorkspaceDescriptor | null;
    repository?: WorkspaceRepositoryOption | null;
    instances: GitLabInstanceConfig[];
    binding?: WorkspaceBinding | null;
    getToken: (instanceId: string) => Promise<string | null>;
    lookupProject: ProjectLookupFn;
    signal?: AbortSignal;
  }): Promise<ProjectResolutionState> {
    const { workspace, repository, instances, binding, getToken, lookupProject, signal } = params;

    if (!workspace) {
      return {
        status: 'unconfigured',
        reason: 'no-workspace',
        message: 'No active Orca workspace.',
        remotes: []
      };
    }

    const isSubmodule = Boolean(repository?.isSubmodule);
    const targetPath = isSubmodule && repository ? repository.path : workspace.path;
    const inspectTargetIfAvailable = async (): Promise<GitWorkspaceInspection | null> => {
      if (!isLocallyAccessibleWorkspace(workspace)) {
        return null;
      }
      if (isSubmodule && !fs.existsSync(path.join(targetPath, '.git'))) {
        const fallbackUrl = repository?.fallbackRemoteUrl;
        return {
          isGitRepo: Boolean(fallbackUrl),
          gitCommonDir: null,
          currentBranch: null,
          remotes: fallbackUrl
            ? [{ name: 'origin', url: fallbackUrl, parsed: parseGitRemoteUrl(fallbackUrl) }]
            : []
        };
      }
      return this.inspectLocalGitWorkspace(targetPath, signal);
    };

    // 1. Check manual workspace binding first (works for remote/SSH/WSL/non-Git/multi-remote workspaces)
    if (binding) {
      const boundInstance = instances.find((i) => i.id === binding.instanceId);
      if (boundInstance) {
        const token = await getToken(boundInstance.id);
        const inspection = await inspectTargetIfAvailable();
        const currentBranch = isSubmodule
          ? inspection?.currentBranch ?? null
          : inspection?.currentBranch ?? workspace.branch;
        if (!token) {
          return {
            status: 'unconfigured',
            reason: 'missing-token',
            message: `Personal Access Token is not configured for ${boundInstance.baseUrl}.`,
            detectedHost: getUrlHostname(boundInstance.baseUrl),
            detectedProjectPath: binding.projectPath,
            currentBranch,
            remotes: inspection?.remotes ?? []
          };
        }
        return {
          status: 'resolved',
          source: 'manual-binding',
          instanceId: boundInstance.id,
          baseUrl: boundInstance.baseUrl,
          projectId: binding.projectId,
          projectPath: binding.projectPath ?? `#${binding.projectId}`,
          remoteName: binding.remoteName,
          gitCommonDir: inspection?.gitCommonDir ?? undefined,
          currentBranch,
          remotes: inspection?.remotes ?? []
        };
      }
    }

    // 2. Guard against SSH / WSL / remote runtime workspaces
    if (!isLocallyAccessibleWorkspace(workspace)) {
      return {
        status: 'unconfigured',
        reason: 'remote-host-unsupported',
        message: `Workspace is hosted on a remote runtime (${workspace.hostKind}${workspace.hostId ? `: ${workspace.hostId}` : ''}). Auto-detection via local Git is skipped; bind a GitLab instance and Project ID manually in Settings.`,
        currentBranch: workspace.branch,
        remotes: []
      };
    }

    // 3. Inspect local Git workspace / worktree / submodule via `git -C <targetPath> ...`
    const inspection = (await inspectTargetIfAvailable()) ?? {
      isGitRepo: false,
      gitCommonDir: null,
      currentBranch: null,
      remotes: []
    };
    const currentBranch = isSubmodule
      ? inspection.currentBranch
      : inspection.currentBranch ?? workspace.branch;

    if (!inspection.isGitRepo) {
      return {
        status: 'unconfigured',
        reason: 'not-git-repo',
        message: isSubmodule
          ? `Submodule "${repository?.name}" is not initialized and has no resolvable remote URL. Initialize it or bind a GitLab Project ID manually.`
          : 'Current workspace is not a Git repository. You can bind a GitLab Project ID manually.',
        currentBranch,
        remotes: []
      };
    }

    if (inspection.remotes.length === 0) {
      return {
        status: 'unconfigured',
        reason: 'no-remote',
        message: 'No Git remote found in this repository. Configure a remote or bind a GitLab Project ID manually.',
        currentBranch,
        remotes: []
      };
    }

    // 4. Match remote strictly against configured GitLab instances (no cross-host token leakage!)
    const matched = this.matchRemoteToInstance(inspection.remotes, instances);
    if (!matched || !matched.remote.parsed) {
      const primary = inspection.remotes[0];
      return {
        status: 'unconfigured',
        reason: 'no-matching-instance',
        message: primary?.parsed
          ? `Git remote host "${primary.parsed.host}" does not match any configured GitLab instance. Add an instance for this host or bind a Project ID manually.`
          : 'Could not parse any Git remote URL. Bind a GitLab Project ID manually.',
        detectedHost: primary?.parsed?.host,
        detectedProjectPath: primary?.parsed?.projectPath,
        currentBranch,
        remotes: inspection.remotes
      };
    }

    const { remote, instance } = matched;
    const parsedRemote = remote.parsed!;
    const projectPath = parsedRemote.projectPath;
    const token = await getToken(instance.id);
    if (!token) {
      return {
        status: 'unconfigured',
        reason: 'missing-token',
        message: `Personal Access Token is not configured for ${instance.baseUrl}.`,
        detectedHost: parsedRemote.host,
        detectedProjectPath: projectPath,
        currentBranch,
        remotes: inspection.remotes
      };
    }

    // 5. Check shared cache (reused across worktrees sharing the same git-common-dir)
    const canonicalRepoKey = inspection.gitCommonDir ?? targetPath;
    const cacheKey = `${canonicalRepoKey}::${instance.id}::${projectPath}`;
    const cached = this.projectCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < this.cacheTtlMs) {
      return {
        status: 'resolved',
        source: 'git-remote',
        instanceId: instance.id,
        baseUrl: instance.baseUrl,
        projectId: cached.projectId,
        projectPath: cached.projectPath,
        webUrl: cached.webUrl,
        remoteName: remote.name,
        gitCommonDir: inspection.gitCommonDir ?? undefined,
        currentBranch,
        remotes: inspection.remotes
      };
    }

    // 6. Resolve numeric project ID via GitLab API
    try {
      const project = await lookupProject({
        instance,
        token,
        projectPathOrId: projectPath,
        signal
      });
      this.projectCache.set(cacheKey, {
        projectId: project.id,
        projectPath: project.path_with_namespace || projectPath,
        webUrl: project.web_url,
        instanceId: instance.id,
        cachedAt: Date.now()
      });
      return {
        status: 'resolved',
        source: 'git-remote',
        instanceId: instance.id,
        baseUrl: instance.baseUrl,
        projectId: project.id,
        projectPath: project.path_with_namespace || projectPath,
        webUrl: project.web_url,
        remoteName: remote.name,
        gitCommonDir: inspection.gitCommonDir ?? undefined,
        currentBranch,
        remotes: inspection.remotes
      };
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), [token]);
      return {
        status: 'unconfigured',
        reason: 'project-lookup-failed',
        message: `Failed to resolve GitLab project "${projectPath}" on ${instance.baseUrl}: ${msg}`,
        detectedHost: parsedRemote.host,
        detectedProjectPath: projectPath,
        currentBranch,
        remotes: inspection.remotes
      };
    }
  }
}

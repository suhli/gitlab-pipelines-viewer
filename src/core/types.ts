export interface GitLabPipeline {
  id: number;
  iid?: number;
  status: string;
  ref: string;
  sha?: string;
  web_url: string;
  created_at: string;
  updated_at?: string;
  source?: string;
}

export interface GitLabJob {
  id: number;
  name: string;
  stage: string;
  status: string;
  web_url: string;
  started_at?: string | null;
  finished_at?: string | null;
  created_at?: string | null;
  duration?: number | null;
  allow_failure?: boolean;
  ref?: string;
}

export interface GitLabProject {
  id: number;
  name: string;
  path_with_namespace: string;
  web_url: string;
  default_branch?: string;
}

export interface GitLabInstanceConfig {
  id: string;
  name: string;
  baseUrl: string;
  /** True when a token is stored in Orca Secrets or session memory (never exposes the token). */
  hasToken?: boolean;
  tokenStorage?: 'os-keyring' | 'session-memory' | 'none';
}

export type WorkspaceHostKind = 'local' | 'ssh' | 'runtime' | 'wsl' | 'unknown';

export interface WorkspaceDescriptor {
  id: string;
  name: string;
  kind: 'worktree' | 'folder';
  path: string;
  branch: string | null;
  hostId: string | null;
  hostKind: WorkspaceHostKind;
  projectId?: string | null;
  projectName?: string | null;
}

export interface WorkspaceRepositoryOption {
  /** Empty string '' for the main workspace repository; POSIX relative path for submodules. */
  id: string;
  /** Display name (workspace name for main repo, or relative path like "libs/common" for submodules). */
  name: string;
  /** Absolute filesystem path to the repository or submodule directory. */
  path: string;
  /** True when discovered via .gitmodules. */
  isSubmodule: boolean;
  /** Resolved remote URL fallback (used when a submodule has not been initialized locally). */
  fallbackRemoteUrl?: string;
}

export interface WorkspaceBinding {
  workspaceKey: string;
  instanceId: string;
  projectId: number;
  projectPath?: string;
  remoteName?: string;
}

export interface ParsedGitRemote {
  rawUrl: string;
  protocol: 'ssh' | 'http' | 'https';
  host: string;
  port: number | null;
  projectPath: string;
}

export interface GitRemoteEntry {
  name: string;
  url: string;
  parsed: ParsedGitRemote | null;
}

export type ProjectResolutionState =
  | {
      status: 'resolved';
      source: 'manual-binding' | 'git-remote';
      instanceId: string;
      baseUrl: string;
      projectId: number;
      projectPath: string;
      webUrl?: string;
      remoteName?: string;
      gitCommonDir?: string;
      currentBranch?: string | null;
      remotes: GitRemoteEntry[];
    }
  | {
      status: 'unconfigured';
      reason:
        | 'no-workspace'
        | 'remote-host-unsupported'
        | 'not-git-repo'
        | 'no-remote'
        | 'no-matching-instance'
        | 'missing-token'
        | 'project-lookup-failed';
      message: string;
      detectedHost?: string;
      detectedProjectPath?: string;
      currentBranch?: string | null;
      remotes: GitRemoteEntry[];
    };

export type BranchFilterMode = 'all' | 'current' | 'custom';

export interface BranchFilter {
  mode: BranchFilterMode;
  branch?: string;
}

export type GitLabErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'rate_limited'
  | 'server_error'
  | 'network_error'
  | 'redirect_blocked'
  | 'origin_mismatch'
  | 'aborted'
  | 'invalid_response';

export class GitLabApiError extends Error {
  readonly code: GitLabErrorCode;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly retryable: boolean;

  constructor(options: {
    code: GitLabErrorCode;
    message: string;
    status?: number;
    retryAfterMs?: number;
    retryable?: boolean;
  }) {
    super(options.message);
    this.name = 'GitLabApiError';
    this.code = options.code;
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
    this.retryable =
      options.retryable ??
      (options.code === 'rate_limited' ||
        options.code === 'server_error' ||
        options.code === 'network_error');
  }
}

export interface StatusTransition {
  kind: 'pipeline' | 'job';
  id: number;
  pipelineId: number;
  name: string;
  ref?: string;
  previousStatus: string;
  currentStatus: string;
  webUrl: string;
}

export interface JobLogChunk {
  jobId: number;
  offset: number;
  nextOffset: number;
  totalBytes: number;
  text: string;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  truncatedHeadBytes: number;
}

export interface JobLogSnapshot {
  job: GitLabJob;
  chunk: JobLogChunk;
  finished: boolean;
}

export interface ScriptInputField {
  prompt: string;
  default?: string;
  password?: boolean;
}

export interface CustomScriptItem {
  name: string;
  path: string;
  scope: 'global' | 'project';
  sha256: string;
  trusted: boolean;
}

export interface ScriptPromptSpec {
  scriptPath: string;
  scope: 'global' | 'project';
  sha256: string;
  confirmPrompt?: string;
  inputFields: ScriptInputField[];
}

export interface ScriptExecutionResult {
  ok: boolean;
  message?: string;
  legacyVscodeDetected?: boolean;
}

export interface ScriptNotifyApi {
  info(message: string, title?: string): Promise<void>;
  warn(message: string, title?: string): Promise<void>;
  error(message: string, title?: string): Promise<void>;
}

export interface ScriptStorageApi {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface ScriptContext {
  host: 'orca';
  workspaceRoot: string | undefined;
  workspaceName: string | undefined;
  workspaceBranch: string | undefined;
  workspaceHostId: string | null;
  scriptPath: string;
  scope: 'global' | 'project';
  confirmResult?: boolean;
  inputValues?: string[];
  notify: ScriptNotifyApi;
  log(message: string): void;
  storage: ScriptStorageApi;
  gitlab: {
    instanceBaseUrl?: string;
    projectId?: number;
  };
}

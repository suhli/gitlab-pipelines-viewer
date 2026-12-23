import type {
  BranchFilter,
  CustomScriptItem,
  GitLabInstanceConfig,
  GitLabJob,
  GitLabPipeline,
  JobLogChunk,
  JobLogSnapshot,
  ProjectResolutionState,
  ScriptExecutionResult,
  ScriptPromptSpec,
  WorkspaceBinding,
  WorkspaceDescriptor,
  WorkspaceRepositoryOption
} from '../core/types';

export interface PluginSettingsSnapshot {
  gitlabBaseUrl: string;
  pipelineRefreshSeconds: number;
  jobRefreshSeconds: number;
  logRefreshSeconds: number;
  notificationsEnabled: boolean;
  language: 'auto' | 'en' | 'zh';
}

export interface PanelStateSnapshot {
  workspace: WorkspaceDescriptor | null;
  repositories: WorkspaceRepositoryOption[];
  selectedRepositoryId: string;
  resolution: ProjectResolutionState;
  pipelines: GitLabPipeline[];
  expandedPipelineIds: number[];
  jobsByPipeline: Record<number, GitLabJob[]>;
  pendingMutations: string[];
  branchFilter: BranchFilter;
  loadingPipelines: boolean;
  error?: {
    code: string;
    message: string;
  } | null;
  lastUpdatedAt: number | null;
  settings: PluginSettingsSnapshot;
  instances: GitLabInstanceConfig[];
  secretsProtection: 'os-keyring' | 'unavailable';
  binding: WorkspaceBinding | null;
}

export interface SaveInstanceInput {
  id?: string;
  name: string;
  baseUrl: string;
  token?: string;
  sessionOnly?: boolean;
}

export interface SaveBindingInput {
  instanceId: string;
  projectId: number;
  projectPath?: string;
  remoteName?: string;
}

export interface ScriptContentPayload {
  path: string;
  content: string;
  sha256: string;
}

declare module 'orca' {
  interface PluginRequests {
    'panel.attach': { input: { panelId?: string }; output: PanelStateSnapshot };
    'panel.detach': { input: { panelId?: string }; output: { ok: true } };
    'state.get': { input: Record<string, never> | undefined; output: PanelStateSnapshot };
    'pipelines.refresh': { input: { force?: boolean } | undefined; output: PanelStateSnapshot };
    'pipelines.selectRepository': { input: { repositoryId: string }; output: PanelStateSnapshot };
    'pipelines.setBranchFilter': { input: BranchFilter; output: PanelStateSnapshot };
    'pipelines.expand': { input: { pipelineId: number; force?: boolean }; output: { pipelineId: number; jobs: GitLabJob[] } };
    'pipelines.collapse': { input: { pipelineId: number }; output: { ok: true } };
    'pipelines.retry': { input: { pipelineId: number }; output: { pipeline: GitLabPipeline } };
    'pipelines.cancel': { input: { pipelineId: number }; output: { pipeline: GitLabPipeline } };
    'jobs.retry': { input: { pipelineId: number; jobId: number }; output: { job: GitLabJob } };
    'jobs.cancel': { input: { pipelineId: number; jobId: number }; output: { job: GitLabJob } };
    'jobLog.open': { input: { jobId: number; chunkBytes?: number }; output: JobLogSnapshot };
    'jobLog.refresh': { input: { jobId: number; sinceOffset?: number; chunkBytes?: number }; output: JobLogSnapshot };
    'jobLog.readChunk': {
      input: { jobId: number; offset: number; limitBytes?: number; direction?: 'forward' | 'backward' };
      output: JobLogChunk;
    };
    'jobLog.close': { input: { jobId?: number } | undefined; output: { ok: true } };
    'settings.saveInstance': { input: SaveInstanceInput; output: { instances: GitLabInstanceConfig[]; state: PanelStateSnapshot } };
    'settings.deleteInstance': { input: { id: string }; output: { instances: GitLabInstanceConfig[]; state: PanelStateSnapshot } };
    'settings.clearToken': { input: { id: string }; output: { instances: GitLabInstanceConfig[]; state: PanelStateSnapshot } };
    'settings.saveBinding': { input: SaveBindingInput; output: PanelStateSnapshot };
    'settings.clearBinding': { input: Record<string, never> | undefined; output: PanelStateSnapshot };
    'settings.setLanguage': { input: { language: 'auto' | 'en' | 'zh' }; output: PanelStateSnapshot };
    'scripts.list': { input: Record<string, never> | undefined; output: { scripts: CustomScriptItem[]; workspaceName?: string } };
    'scripts.create': { input: { scope: 'global' | 'project'; name: string }; output: { path: string; scripts: CustomScriptItem[] } };
    'scripts.read': { input: { path: string }; output: ScriptContentPayload };
    'scripts.save': { input: { path: string; content: string }; output: { path: string; sha256: string; scripts: CustomScriptItem[] } };
    'scripts.prepareRun': {
      input: { path: string; scope: 'global' | 'project'; rememberTrust?: boolean };
      output: ScriptPromptSpec;
    };
    'scripts.execute': {
      input: {
        path: string;
        scope: 'global' | 'project';
        confirmed?: boolean;
        inputValues?: string[];
      };
      output: ScriptExecutionResult;
    };
  }

  interface PluginPanelEvents {
    'state.updated': PanelStateSnapshot;
    'jobLog.updated': JobLogSnapshot;
    'scripts.updated': { scripts: CustomScriptItem[]; workspaceName?: string };
    'toast': { tone: 'info' | 'success' | 'warning' | 'error'; message: string };
  }
}

export {};

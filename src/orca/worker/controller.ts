import type { Disposable, OrcaWorkerApi } from 'orca/worker';
import {
  DEFAULT_JOB_REFRESH_MS,
  DEFAULT_LOG_REFRESH_MS,
  DEFAULT_PIPELINE_REFRESH_MS,
  isFinishedStatus
} from '../../core/constants';
import { GitLabClient } from '../../core/gitlab-client';
import { JobService } from '../../core/job-service';
import { PipelineService } from '../../core/pipeline-service';
import { ProjectResolver } from '../../core/project-resolver';
import { RefreshScheduler } from '../../core/refresh-scheduler';
import { ScriptRunner } from '../../core/script-runner';
import { safeErrorMessage } from '../../core/security';
import {
  GitLabApiError,
  type BranchFilter,
  type CustomScriptItem,
  type GitLabJob,
  type GitLabPipeline,
  type JobLogChunk,
  type JobLogSnapshot,
  type ProjectResolutionState,
  type ScriptContext,
  type ScriptExecutionResult,
  type ScriptPromptSpec,
  type StatusTransition,
  type WorkspaceBinding,
  type WorkspaceDescriptor,
  type WorkspaceRepositoryOption
} from '../../core/types';
import { registerWorkerCommands } from '../commands/register-commands';
import type {
  PanelStateSnapshot,
  PluginSettingsSnapshot,
  SaveBindingInput,
  SaveInstanceInput
} from '../protocol';
import { SettingsStore } from '../settings/settings-store';
import { WorkspaceTracker } from '../workspace/workspace-tracker';

const TASK_PIPELINES = 'pipelines';
const TASK_JOBS = 'jobs';
const TASK_JOB_LOG = 'jobLog';

/** Strips `undefined` object properties so Orca's strict JSON validator always accepts RPC payloads. */
function toStrictJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export class WorkerController {
  private readonly client = new GitLabClient();
  private readonly projectResolver = new ProjectResolver();
  private readonly pipelineService = new PipelineService(this.client);
  private readonly jobService = new JobService(this.client);
  private readonly scriptRunner = new ScriptRunner();
  private readonly scheduler = new RefreshScheduler();
  private readonly settingsStore: SettingsStore;
  private readonly workspaceTracker: WorkspaceTracker;

  private readonly disposables: Disposable[] = [];
  private readonly activePanels = new Set<string>();

  private settingsSnapshot: PluginSettingsSnapshot = {
    gitlabBaseUrl: 'https://gitlab.com',
    pipelineRefreshSeconds: DEFAULT_PIPELINE_REFRESH_MS / 1000,
    jobRefreshSeconds: DEFAULT_JOB_REFRESH_MS / 1000,
    logRefreshSeconds: DEFAULT_LOG_REFRESH_MS / 1000,
    notificationsEnabled: true,
    language: 'auto'
  };

  private resolution: ProjectResolutionState = {
    status: 'unconfigured',
    reason: 'no-workspace',
    message: 'No active Orca workspace.',
    remotes: []
  };

  private repositories: WorkspaceRepositoryOption[] = [];
  private selectedRepositoryId = '';
  private branchFilter: BranchFilter = { mode: 'all' };
  private currentBinding: WorkspaceBinding | null = null;
  private loadingPipelines = false;
  private lastError: { code: string; message: string } | null = null;
  private lastUpdatedAt: number | null = null;
  private activeLogJobId: number | null = null;
  private activeLogOffset = 0;

  constructor(private readonly orca: OrcaWorkerApi) {
    this.settingsStore = new SettingsStore(orca);
    this.workspaceTracker = new WorkspaceTracker(orca);
  }

  async start(): Promise<void> {
    await this.settingsStore.init();
    this.settingsSnapshot = await this.settingsStore.getSettings();

    this.setupSchedulerTasks();
    this.registerPanelHandlers();
    this.disposables.push(...registerWorkerCommands(this.orca, this));
    this.registerHostSubscriptions();

    // Pause background polling until a panel attaches (prevents unnecessary background requests)
    this.scheduler.setPaused(true);

    await this.handleWorkspaceSwitch();
  }

  async dispose(): Promise<void> {
    this.scheduler.dispose();
    this.pipelineService.resetForWorkspace();
    this.jobService.clear();
    this.projectResolver.clearCache();
    this.settingsStore.dispose();
    this.activePanels.clear();
    this.activeLogJobId = null;

    for (const d of this.disposables) {
      try {
        d.dispose();
      } catch {
        // Ignore cleanup errors during shutdown
      }
    }
    this.disposables.length = 0;
  }

  private setupSchedulerTasks(): void {
    this.scheduler.register({
      key: TASK_PIPELINES,
      getIntervalMs: () => this.settingsSnapshot.pipelineRefreshSeconds * 1000,
      run: async (signal, epoch) => {
        await this.executePipelineFetch(signal, epoch);
      }
    });

    this.scheduler.register({
      key: TASK_JOBS,
      getIntervalMs: () => this.settingsSnapshot.jobRefreshSeconds * 1000,
      run: async (signal, epoch) => {
        await this.executeUnfinishedJobsFetch(signal, epoch);
      }
    });

    this.scheduler.register({
      key: TASK_JOB_LOG,
      getIntervalMs: () => this.settingsSnapshot.logRefreshSeconds * 1000,
      run: async (signal, epoch) => {
        await this.executeActiveJobLogPoll(signal, epoch);
      }
    });
  }

  private registerHostSubscriptions(): void {
    this.disposables.push(
      this.orca.events.on('workspace.changed', async (payload) => {
        const prevWs = this.workspaceTracker.getCurrentWorkspace();
        const nextWs = await this.workspaceTracker.refreshCurrentWorkspace(payload.context);
        if (prevWs?.id !== nextWs?.id || prevWs?.path !== nextWs?.path || prevWs?.branch !== nextWs?.branch) {
          await this.handleWorkspaceSwitch(nextWs);
        }
      })
    );

    this.disposables.push(
      this.orca.events.on('workspace.removed', async (payload) => {
        const curr = this.workspaceTracker.getCurrentWorkspace();
        if (curr && (curr.id === payload.workspaceId || curr.id === payload.workspaceListId)) {
          await this.handleWorkspaceSwitch(null);
        }
      })
    );

    this.disposables.push(
      this.orca.settings.onDidChange(async () => {
        this.settingsSnapshot = await this.settingsStore.getSettings();
        this.projectResolver.clearCache();
        await this.resolveCurrentWorkspace(this.scheduler.getEpoch());
        if (this.resolution.status === 'resolved' && this.activePanels.size > 0) {
          await this.refreshPipelines({ force: true });
        } else {
          await this.broadcastState();
        }
      })
    );
  }

  private registerPanelHandlers(): void {
    this.disposables.push(
      this.orca.panels.handle('panel.attach', async (input, ctx) => {
        const panelKey = input?.panelId || ctx.panel.id;
        this.activePanels.add(panelKey);
        this.scheduler.setPaused(false);
        this.settingsSnapshot = await this.settingsStore.getSettings();
        await this.discoverCurrentWorkspaceRepositories(this.scheduler.getEpoch());
        await this.resolveCurrentWorkspace(this.scheduler.getEpoch());
        if (this.resolution.status === 'resolved') {
          this.scheduler.start(TASK_PIPELINES, true);
        }
        return this.buildStateSnapshot();
      })
    );

    this.disposables.push(
      this.orca.panels.handle('panel.detach', async (input, ctx) => {
        const panelKey = input?.panelId || ctx.panel.id;
        this.activePanels.delete(panelKey);
        if (this.activePanels.size === 0) {
          this.scheduler.setPaused(true);
          this.stopJobLogPolling();
        }
        return { ok: true as const };
      })
    );

    this.disposables.push(
      this.orca.panels.handle('state.get', async () => this.buildStateSnapshot())
    );

    this.disposables.push(
      this.orca.panels.handle('pipelines.refresh', async (input) =>
        this.refreshPipelines({ force: input?.force ?? true })
      )
    );

    this.disposables.push(
      this.orca.panels.handle('pipelines.selectRepository', async ({ repositoryId }) =>
        this.selectRepository(repositoryId)
      )
    );

    this.disposables.push(
      this.orca.panels.handle('pipelines.setBranchFilter', async (filter) => {
        this.branchFilter = {
          mode: filter.mode,
          branch: filter.branch?.trim() || undefined
        };
        const wsKey = this.getCurrentWorkspaceKey();
        if (wsKey) {
          await this.settingsStore.saveBranchFilter(wsKey, this.branchFilter);
        }
        return this.refreshPipelines({ force: true });
      })
    );

    this.disposables.push(
      this.orca.panels.handle('pipelines.expand', async ({ pipelineId, force }) => {
        const resolved = await this.requireResolvedProject();
        const epoch = this.scheduler.getEpoch();
        const { jobs, transitions } = await this.pipelineService.expandPipeline({
          config: resolved.config,
          projectId: resolved.projectId,
          pipelineId,
          forceRefresh: force,
          isStale: () => epoch !== this.scheduler.getEpoch()
        });
        await this.persistExpandedPipelines();
        this.syncJobsScheduler();
        await this.emitStatusNotifications(transitions);
        await this.broadcastState();
        return toStrictJson({ pipelineId, jobs });
      })
    );

    this.disposables.push(
      this.orca.panels.handle('pipelines.collapse', async ({ pipelineId }) => {
        this.pipelineService.collapsePipeline(pipelineId);
        await this.persistExpandedPipelines();
        this.syncJobsScheduler();
        await this.broadcastState();
        return { ok: true as const };
      })
    );

    this.disposables.push(
      this.orca.panels.handle('pipelines.retry', async ({ pipelineId }) => {
        const resolved = await this.requireResolvedProject();
        await this.broadcastState();
        try {
          const pipeline = await this.pipelineService.retryPipeline(
            resolved.config,
            resolved.projectId,
            pipelineId
          );
          await this.refreshPipelines({ force: true });
          return { pipeline };
        } finally {
          await this.broadcastState();
        }
      })
    );

    this.disposables.push(
      this.orca.panels.handle('pipelines.cancel', async ({ pipelineId }) => {
        const resolved = await this.requireResolvedProject();
        await this.broadcastState();
        try {
          const pipeline = await this.pipelineService.cancelPipeline(
            resolved.config,
            resolved.projectId,
            pipelineId
          );
          await this.refreshPipelines({ force: true });
          return { pipeline };
        } finally {
          await this.broadcastState();
        }
      })
    );

    this.disposables.push(
      this.orca.panels.handle('jobs.retry', async ({ pipelineId, jobId }) => {
        const resolved = await this.requireResolvedProject();
        await this.broadcastState();
        try {
          const job = await this.pipelineService.retryJob(
            resolved.config,
            resolved.projectId,
            jobId
          );
          await this.pipelineService.expandPipeline({
            config: resolved.config,
            projectId: resolved.projectId,
            pipelineId,
            forceRefresh: true
          });
          this.syncJobsScheduler();
          await this.refreshPipelines({ force: true });
          return { job };
        } finally {
          await this.broadcastState();
        }
      })
    );

    this.disposables.push(
      this.orca.panels.handle('jobs.cancel', async ({ pipelineId, jobId }) => {
        const resolved = await this.requireResolvedProject();
        await this.broadcastState();
        try {
          const job = await this.pipelineService.cancelJob(
            resolved.config,
            resolved.projectId,
            jobId
          );
          await this.pipelineService.expandPipeline({
            config: resolved.config,
            projectId: resolved.projectId,
            pipelineId,
            forceRefresh: true
          });
          this.syncJobsScheduler();
          await this.refreshPipelines({ force: true });
          return { job };
        } finally {
          await this.broadcastState();
        }
      })
    );

    this.disposables.push(
      this.orca.panels.handle('jobLog.open', async ({ jobId, chunkBytes }) => {
        const resolved = await this.requireResolvedProject();
        const epoch = this.scheduler.getEpoch();
        const snapshot = await this.jobService.fetchJobLog({
          config: resolved.config,
          projectId: resolved.projectId,
          jobId,
          chunkBytes,
          isStale: () => epoch !== this.scheduler.getEpoch()
        });
        this.activeLogJobId = jobId;
        this.activeLogOffset = snapshot.chunk.nextOffset;
        if (!snapshot.finished) {
          this.scheduler.start(TASK_JOB_LOG, false);
        } else {
          this.scheduler.stop(TASK_JOB_LOG);
        }
        return toStrictJson(snapshot);
      })
    );

    this.disposables.push(
      this.orca.panels.handle('jobLog.refresh', async ({ jobId, sinceOffset, chunkBytes }) => {
        const resolved = await this.requireResolvedProject();
        const epoch = this.scheduler.getEpoch();
        const snapshot = await this.jobService.fetchJobLog({
          config: resolved.config,
          projectId: resolved.projectId,
          jobId,
          sinceOffset,
          chunkBytes,
          isStale: () => epoch !== this.scheduler.getEpoch()
        });
        this.activeLogJobId = jobId;
        this.activeLogOffset = snapshot.chunk.nextOffset;
        if (snapshot.finished) {
          this.scheduler.stop(TASK_JOB_LOG);
          void this.refreshPipelines({ force: false });
        }
        return toStrictJson(snapshot);
      })
    );

    this.disposables.push(
      this.orca.panels.handle('jobLog.readChunk', async (input) =>
        toStrictJson(this.jobService.readChunk(input))
      )
    );

    this.disposables.push(
      this.orca.panels.handle('jobLog.close', async () => {
        this.stopJobLogPolling();
        return { ok: true as const };
      })
    );

    this.disposables.push(
      this.orca.panels.handle('settings.saveInstance', async (input: SaveInstanceInput) => {
        const instances = await this.settingsStore.saveInstance(input);
        this.settingsSnapshot = await this.settingsStore.getSettings();
        this.projectResolver.clearCache();
        await this.resolveCurrentWorkspace(this.scheduler.getEpoch());
        const state = await this.refreshPipelines({ force: true });
        return { instances, state };
      })
    );

    this.disposables.push(
      this.orca.panels.handle('settings.deleteInstance', async ({ id }) => {
        const instances = await this.settingsStore.deleteInstance(id);
        this.projectResolver.clearCache();
        await this.resolveCurrentWorkspace(this.scheduler.getEpoch());
        const state = await this.refreshPipelines({ force: true });
        return { instances, state };
      })
    );

    this.disposables.push(
      this.orca.panels.handle('settings.clearToken', async ({ id }) => {
        await this.settingsStore.deleteToken(id);
        const instances = await this.settingsStore.getInstances();
        this.projectResolver.clearCache();
        await this.resolveCurrentWorkspace(this.scheduler.getEpoch());
        const state = await this.buildStateSnapshot();
        await this.broadcastState();
        return { instances, state };
      })
    );

    this.disposables.push(
      this.orca.panels.handle('settings.saveBinding', async (input: SaveBindingInput) => {
        const wsKey = this.getCurrentWorkspaceKey();
        if (!wsKey) {
          throw new Error('No active workspace to bind.');
        }
        if (!Number.isInteger(input.projectId) || input.projectId <= 0) {
          throw new Error('Project ID must be a positive integer.');
        }
        const binding: WorkspaceBinding = {
          workspaceKey: wsKey,
          instanceId: input.instanceId,
          projectId: input.projectId,
          projectPath: input.projectPath?.trim() || undefined,
          remoteName: input.remoteName?.trim() || undefined
        };
        await this.settingsStore.saveWorkspaceBinding(binding);
        this.currentBinding = binding;
        this.pipelineService.resetForWorkspace();
        await this.resolveCurrentWorkspace(this.scheduler.getEpoch());
        return this.refreshPipelines({ force: true });
      })
    );

    this.disposables.push(
      this.orca.panels.handle('settings.clearBinding', async () => {
        const wsKey = this.getCurrentWorkspaceKey();
        if (wsKey) {
          await this.settingsStore.deleteWorkspaceBinding(wsKey);
        }
        this.currentBinding = null;
        this.pipelineService.resetForWorkspace();
        await this.resolveCurrentWorkspace(this.scheduler.getEpoch());
        return this.refreshPipelines({ force: true });
      })
    );

    this.disposables.push(
      this.orca.panels.handle('settings.setLanguage', async ({ language }) => {
        await this.settingsStore.setLanguage(language);
        this.settingsSnapshot = await this.settingsStore.getSettings();
        const state = await this.buildStateSnapshot();
        await this.broadcastState();
        return state;
      })
    );

    this.disposables.push(
      this.orca.panels.handle('scripts.list', async () => this.listScripts())
    );

    this.disposables.push(
      this.orca.panels.handle('scripts.create', async ({ scope, name }) =>
        this.createScript(scope, name)
      )
    );

    this.disposables.push(
      this.orca.panels.handle('scripts.read', async ({ path: scriptPath }) =>
        this.scriptRunner.readScriptContent(scriptPath)
      )
    );

    this.disposables.push(
      this.orca.panels.handle('scripts.save', async ({ path: scriptPath, content }) => {
        const saved = this.scriptRunner.saveScriptContent(scriptPath, content);
        const { scripts } = await this.listScripts();
        return { ...saved, scripts };
      })
    );

    this.disposables.push(
      this.orca.panels.handle(
        'scripts.prepareRun',
        async ({ path: scriptPath, scope, rememberTrust }): Promise<ScriptPromptSpec> => {
          const spec = await this.scriptRunner.inspectScriptPrompts(scriptPath, scope);
          if (rememberTrust) {
            await this.settingsStore.trustScript(spec.scriptPath, spec.sha256);
          }
          return toStrictJson(spec);
        }
      )
    );

    this.disposables.push(
      this.orca.panels.handle(
        'scripts.execute',
        async ({ path: scriptPath, scope, confirmed, inputValues }): Promise<ScriptExecutionResult> => {
          const ws = this.workspaceTracker.getCurrentWorkspace();
          const ctx = this.buildScriptContext(scriptPath, scope, ws);
          const result = await this.scriptRunner.executeScript({
            scriptPath,
            context: ctx,
            confirmed,
            inputValues
          });
          if (!result.ok && result.message) {
            this.orca.log(`Custom script failed (${scriptPath}): ${result.message}`);
          }
          return toStrictJson(result);
        }
      )
    );
  }

  async listScripts(): Promise<{ scripts: CustomScriptItem[]; workspaceName?: string }> {
    const ws = this.workspaceTracker.getCurrentWorkspace();
    const trusted = await this.settingsStore.getTrustedScripts();
    const scripts = this.scriptRunner.listScripts(ws?.name, trusted);
    return toStrictJson({ scripts, workspaceName: ws?.name });
  }

  async createScript(
    scope: 'global' | 'project',
    name: string
  ): Promise<{ path: string; scripts: CustomScriptItem[] }> {
    const ws = this.workspaceTracker.getCurrentWorkspace();
    const filePath = this.scriptRunner.createScript(scope, name, ws?.name);
    const { scripts } = await this.listScripts();
    this.orca.panels.post('scripts.updated', toStrictJson({ scripts, workspaceName: ws?.name }));
    return toStrictJson({ path: filePath, scripts });
  }

  async refreshPipelines(options?: { force?: boolean }): Promise<PanelStateSnapshot> {
    const epoch = this.scheduler.getEpoch();
    if (options?.force) {
      await this.discoverCurrentWorkspaceRepositories(epoch);
      await this.resolveCurrentWorkspace(epoch);
    }
    if (this.resolution.status === 'resolved') {
      this.scheduler.start(TASK_PIPELINES, false);
      await this.scheduler.triggerNow(TASK_PIPELINES, { resetBackoff: true });
    } else {
      this.scheduler.stop(TASK_PIPELINES);
      this.scheduler.stop(TASK_JOBS);
      await this.broadcastState();
    }
    return this.buildStateSnapshot();
  }

  async selectRepository(repositoryId: string): Promise<PanelStateSnapshot> {
    const ws = this.workspaceTracker.getCurrentWorkspace();
    if (!ws) {
      return this.buildStateSnapshot();
    }

    const normalizedId = repositoryId.trim();
    if (!this.repositories.some((r) => r.id === normalizedId)) {
      await this.discoverCurrentWorkspaceRepositories(this.scheduler.getEpoch());
    }

    const target =
      this.repositories.find((r) => r.id === normalizedId) ?? this.repositories[0] ?? null;
    const nextId = target?.id ?? '';

    if (nextId === this.selectedRepositoryId) {
      return this.refreshPipelines({ force: true });
    }

    const epoch = this.scheduler.bumpEpoch();
    this.scheduler.stop(TASK_PIPELINES);
    this.scheduler.stop(TASK_JOBS);
    this.stopJobLogPolling();
    this.pipelineService.resetForWorkspace();
    this.jobService.clear();
    this.lastError = null;
    this.lastUpdatedAt = null;
    this.selectedRepositoryId = nextId;

    const repoKey = this.getCurrentWorkspaceKey();
    if (repoKey) {
      this.branchFilter = await this.settingsStore.getBranchFilter(repoKey);
      this.currentBinding = await this.settingsStore.getWorkspaceBinding(repoKey);
      const savedExpanded = await this.settingsStore.getExpandedPipelines(repoKey);
      this.pipelineService.restoreExpandedPipelineIds(savedExpanded);
    } else {
      this.branchFilter = { mode: 'all' };
      this.currentBinding = null;
    }

    await this.resolveCurrentWorkspace(epoch);
    if (epoch !== this.scheduler.getEpoch()) {
      return this.buildStateSnapshot();
    }

    if (this.resolution.status === 'resolved' && this.activePanels.size > 0) {
      this.scheduler.start(TASK_PIPELINES, false);
      await this.scheduler.triggerNow(TASK_PIPELINES, { resetBackoff: true });
    } else {
      await this.broadcastState();
    }

    return this.buildStateSnapshot();
  }

  private async handleWorkspaceSwitch(
    workspaceOverride?: WorkspaceDescriptor | null
  ): Promise<void> {
    const epoch = this.scheduler.bumpEpoch();
    this.scheduler.stop(TASK_PIPELINES);
    this.scheduler.stop(TASK_JOBS);
    this.stopJobLogPolling();
    this.pipelineService.resetForWorkspace();
    this.jobService.clear();
    this.lastError = null;
    this.lastUpdatedAt = null;
    this.selectedRepositoryId = '';

    const ws =
      workspaceOverride !== undefined
        ? workspaceOverride
        : await this.workspaceTracker.refreshCurrentWorkspace();

    await this.discoverCurrentWorkspaceRepositories(epoch);
    if (epoch !== this.scheduler.getEpoch()) {
      return;
    }

    const wsKey = ws ? this.workspaceKeyFor(ws, this.selectedRepositoryId) : null;
    if (wsKey) {
      this.branchFilter = await this.settingsStore.getBranchFilter(wsKey);
      this.currentBinding = await this.settingsStore.getWorkspaceBinding(wsKey);
      const savedExpanded = await this.settingsStore.getExpandedPipelines(wsKey);
      this.pipelineService.restoreExpandedPipelineIds(savedExpanded);
    } else {
      this.branchFilter = { mode: 'all' };
      this.currentBinding = null;
    }

    await this.resolveCurrentWorkspace(epoch);
    if (epoch !== this.scheduler.getEpoch()) {
      return;
    }

    if (this.resolution.status === 'resolved' && this.activePanels.size > 0) {
      this.scheduler.start(TASK_PIPELINES, true);
    } else {
      await this.broadcastState();
    }

    const scriptsPayload = await this.listScripts();
    this.orca.panels.post('scripts.updated', scriptsPayload);
  }

  private async discoverCurrentWorkspaceRepositories(epoch: number): Promise<void> {
    const ws = this.workspaceTracker.getCurrentWorkspace();
    const discovered = await this.projectResolver.discoverWorkspaceRepositories(ws);
    if (epoch !== this.scheduler.getEpoch()) {
      return;
    }
    this.repositories = discovered;
    if (!this.repositories.some((r) => r.id === this.selectedRepositoryId)) {
      // Default to main repository
      this.selectedRepositoryId = this.repositories[0]?.id ?? '';
    }
  }

  private getSelectedRepository(): WorkspaceRepositoryOption | null {
    if (this.repositories.length === 0) {
      return null;
    }
    return (
      this.repositories.find((r) => r.id === this.selectedRepositoryId) ??
      this.repositories[0]
    );
  }

  private async resolveCurrentWorkspace(epoch: number): Promise<void> {
    const ws = this.workspaceTracker.getCurrentWorkspace();
    const instances = await this.settingsStore.getInstances();
    const wsKey = ws ? this.workspaceKeyFor(ws, this.selectedRepositoryId) : null;
    this.currentBinding = wsKey ? await this.settingsStore.getWorkspaceBinding(wsKey) : null;
    const selectedRepo = this.getSelectedRepository();

    const nextResolution = await this.projectResolver.resolveWorkspaceProject({
      workspace: ws,
      repository: selectedRepo,
      instances,
      binding: this.currentBinding,
      getToken: (instanceId) => this.settingsStore.getToken(instanceId),
      lookupProject: ({ instance, token, projectPathOrId, signal }) =>
        this.client.getProject({ baseUrl: instance.baseUrl, token, signal }, projectPathOrId)
    });

    if (epoch !== this.scheduler.getEpoch()) {
      return;
    }
    this.resolution = nextResolution;
  }

  private async executePipelineFetch(signal: AbortSignal, epoch: number): Promise<void> {
    if (this.resolution.status !== 'resolved') {
      return;
    }
    const token = await this.settingsStore.getToken(this.resolution.instanceId);
    if (!token) {
      await this.resolveCurrentWorkspace(epoch);
      await this.broadcastState();
      return;
    }

    const baseUrl = this.resolution.baseUrl;
    const projectId = this.resolution.projectId;
    const ref = this.pipelineService.resolveBranchRef(
      this.branchFilter,
      this.resolution.currentBranch
    );

    this.loadingPipelines = true;
    await this.broadcastState();

    try {
      const { pipelines, transitions } = await this.pipelineService.loadPipelines({
        config: { baseUrl, token, signal },
        projectId,
        ref,
        isStale: () => signal.aborted || epoch !== this.scheduler.getEpoch()
      });

      if (signal.aborted || epoch !== this.scheduler.getEpoch()) {
        return;
      }

      this.lastError = null;
      this.lastUpdatedAt = Date.now();
      await this.emitStatusNotifications(transitions);

      // Re-hydrate expanded pipelines that are still in the visible list
      const visibleIds = new Set(pipelines.map((p) => p.id));
      const expanded = this.pipelineService.getExpandedPipelineIds();
      for (const pid of expanded) {
        if (!visibleIds.has(pid)) {continue;}
        try {
          const jobRes = await this.pipelineService.expandPipeline({
            config: { baseUrl, token, signal },
            projectId,
            pipelineId: pid,
            isStale: () => signal.aborted || epoch !== this.scheduler.getEpoch()
          });
          await this.emitStatusNotifications(jobRes.transitions);
        } catch {
          // Keep pipeline list usable even if a single job expansion fails
        }
      }

      this.syncJobsScheduler();
    } catch (err) {
      if (signal.aborted || epoch !== this.scheduler.getEpoch()) {
        return;
      }
      const tokens = await this.settingsStore.getAllKnownTokens();
      const message = safeErrorMessage(err, tokens);
      const code = err instanceof GitLabApiError ? err.code : 'network_error';
      this.lastError = { code, message };
      this.orca.log(`Pipeline fetch failed [${code}]: ${message}`);
      throw err;
    } finally {
      if (epoch === this.scheduler.getEpoch()) {
        this.loadingPipelines = false;
        await this.broadcastState();
      }
    }
  }

  private async executeUnfinishedJobsFetch(signal: AbortSignal, epoch: number): Promise<void> {
    if (this.resolution.status !== 'resolved') {
      this.scheduler.stop(TASK_JOBS);
      return;
    }
    const pipelineIds = this.pipelineService.getUnfinishedExpandedPipelineIds();
    if (pipelineIds.length === 0) {
      this.scheduler.stop(TASK_JOBS);
      return;
    }
    const token = await this.settingsStore.getToken(this.resolution.instanceId);
    if (!token) {return;}

    const config = { baseUrl: this.resolution.baseUrl, token, signal };
    const projectId = this.resolution.projectId;
    let hadError: unknown = null;

    for (const pipelineId of pipelineIds) {
      if (signal.aborted || epoch !== this.scheduler.getEpoch()) {return;}
      try {
        const { transitions } = await this.pipelineService.loadPipelineJobs({
          config,
          projectId,
          pipelineId,
          isStale: () => signal.aborted || epoch !== this.scheduler.getEpoch()
        });
        await this.emitStatusNotifications(transitions);
      } catch (err) {
        hadError = err;
      }
    }

    if (epoch !== this.scheduler.getEpoch()) {return;}
    this.syncJobsScheduler();
    await this.broadcastState();
    if (hadError) {
      throw hadError;
    }
  }

  private async executeActiveJobLogPoll(signal: AbortSignal, epoch: number): Promise<void> {
    if (this.activeLogJobId === null || this.resolution.status !== 'resolved') {
      this.scheduler.stop(TASK_JOB_LOG);
      return;
    }
    const token = await this.settingsStore.getToken(this.resolution.instanceId);
    if (!token) {return;}

    const jobId = this.activeLogJobId;
    const snapshot = await this.jobService.fetchJobLog({
      config: { baseUrl: this.resolution.baseUrl, token, signal },
      projectId: this.resolution.projectId,
      jobId,
      sinceOffset: this.activeLogOffset,
      isStale: () => signal.aborted || epoch !== this.scheduler.getEpoch()
    });

    if (signal.aborted || epoch !== this.scheduler.getEpoch() || this.activeLogJobId !== jobId) {
      return;
    }

    this.activeLogOffset = snapshot.chunk.nextOffset;
    this.orca.panels.post('jobLog.updated', toStrictJson(snapshot));

    if (snapshot.finished || isFinishedStatus(snapshot.job.status)) {
      this.scheduler.stop(TASK_JOB_LOG);
      void this.refreshPipelines({ force: false });
    }
  }

  private stopJobLogPolling(): void {
    this.activeLogJobId = null;
    this.activeLogOffset = 0;
    this.scheduler.stop(TASK_JOB_LOG);
  }

  private syncJobsScheduler(): void {
    if (this.pipelineService.hasUnfinishedExpandedPipelines() && this.activePanels.size > 0) {
      this.scheduler.start(TASK_JOBS, false);
    } else {
      this.scheduler.stop(TASK_JOBS);
    }
  }

  private async requireResolvedProject(): Promise<{
    config: { baseUrl: string; token: string };
    projectId: number;
  }> {
    if (this.resolution.status !== 'resolved') {
      throw new Error(this.resolution.message);
    }
    const token = await this.settingsStore.getToken(this.resolution.instanceId);
    if (!token) {
      throw new Error(`Personal Access Token not configured for ${this.resolution.baseUrl}.`);
    }
    return {
      config: { baseUrl: this.resolution.baseUrl, token },
      projectId: this.resolution.projectId
    };
  }

  private getCurrentWorkspaceKey(): string | null {
    const ws = this.workspaceTracker.getCurrentWorkspace();
    return ws ? this.workspaceKeyFor(ws, this.selectedRepositoryId) : null;
  }

  private workspaceKeyFor(ws: WorkspaceDescriptor, repositoryId = ''): string {
    const base = `${ws.hostId ?? 'local'}::${ws.id}`;
    return repositoryId ? `${base}::sub::${repositoryId}` : base;
  }

  private async persistExpandedPipelines(): Promise<void> {
    const wsKey = this.getCurrentWorkspaceKey();
    if (!wsKey) {return;}
    await this.settingsStore.saveExpandedPipelines(
      wsKey,
      this.pipelineService.getExpandedPipelineIds()
    );
  }

  private async emitStatusNotifications(transitions: StatusTransition[]): Promise<void> {
    if (!this.settingsSnapshot.notificationsEnabled || transitions.length === 0) {
      return;
    }
    for (const t of transitions) {
      const title =
        t.kind === 'pipeline'
          ? `GitLab Pipeline #${t.id} ${t.currentStatus}`
          : `GitLab Job ${t.name} ${t.currentStatus}`;
      const body =
        t.kind === 'pipeline'
          ? `${t.previousStatus} → ${t.currentStatus}${t.ref ? ` (${t.ref})` : ''}`
          : `Pipeline #${t.pipelineId} · #${t.id} (${t.previousStatus} → ${t.currentStatus})`;

      try {
        await this.orca.host.call('notifications.show', { title, body });
      } catch (err) {
        this.orca.log(
          `notifications.show failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  private buildScriptContext(
    scriptPath: string,
    scope: 'global' | 'project',
    ws: WorkspaceDescriptor | null
  ): ScriptContext {
    const showNotify = async (level: string, message: string, title?: string) => {
      const label = title || `GitLab Script (${level})`;
      try {
        await this.orca.host.call('notifications.show', { title: label, body: message });
      } catch {
        // Fallback to panel toast if notifications unavailable
      }
      this.orca.panels.post('toast', {
        tone: level === 'error' ? 'error' : level === 'warn' ? 'warning' : 'info',
        message: title ? `${title}: ${message}` : message
      });
    };

    return {
      host: 'orca',
      workspaceRoot: ws?.hostKind === 'local' ? ws.path : undefined,
      workspaceName: ws?.name,
      workspaceBranch: ws?.branch ?? undefined,
      workspaceHostId: ws?.hostId ?? null,
      scriptPath,
      scope,
      notify: {
        info: (message, title) => showNotify('info', message, title),
        warn: (message, title) => showNotify('warn', message, title),
        error: (message, title) => showNotify('error', message, title)
      },
      log: (message: string) => {
        this.orca.log(`[script] ${message}`);
      },
      storage: {
        get: (key: string) => this.orca.storage.get(`userScript.${key}`),
        set: (key: string, value: unknown) =>
          this.orca.storage.set(`userScript.${key}`, JSON.parse(JSON.stringify(value))),
        delete: (key: string) => this.orca.storage.delete(`userScript.${key}`)
      },
      gitlab:
        this.resolution.status === 'resolved'
          ? {
              instanceBaseUrl: this.resolution.baseUrl,
              projectId: this.resolution.projectId
            }
          : {}
    };
  }

  private async buildStateSnapshot(): Promise<PanelStateSnapshot> {
    const instances = await this.settingsStore.getInstances();
    return toStrictJson({
      workspace: this.workspaceTracker.getCurrentWorkspace(),
      repositories: this.repositories,
      selectedRepositoryId: this.selectedRepositoryId,
      resolution: this.resolution,
      pipelines: this.pipelineService.getPipelines(),
      expandedPipelineIds: this.pipelineService.getExpandedPipelineIds(),
      jobsByPipeline: this.pipelineService.getJobsMap(),
      pendingMutations: this.pipelineService.getPendingMutations(),
      branchFilter: this.branchFilter,
      loadingPipelines: this.loadingPipelines,
      error: this.lastError,
      lastUpdatedAt: this.lastUpdatedAt,
      settings: this.settingsSnapshot,
      instances,
      secretsProtection: this.settingsStore.getSecretsProtection(),
      binding: this.currentBinding
    });
  }

  private async broadcastState(): Promise<void> {
    if (this.activePanels.size === 0) {return;}
    const snapshot = await this.buildStateSnapshot();
    this.orca.panels.post('state.updated', snapshot);
  }
}

import { DEFAULT_PIPELINES_PER_PAGE, isFinishedStatus } from './constants';
import { GitLabClient, type GitLabRequestConfig } from './gitlab-client';
import { StatusTracker } from './status-tracker';
import type {
  BranchFilter,
  GitLabJob,
  GitLabPipeline,
  StatusTransition
} from './types';

export interface PipelineJobsState {
  pipelineId: number;
  jobs: GitLabJob[];
  loading: boolean;
  error?: string;
}

/**
 * Host-agnostic service managing pipelines, expanded pipeline jobs cache,
 * collapse cleanup, branch filtering, in-flight request deduplication,
 * and write-operation double-click protection.
 */
export class PipelineService {
  private pipelines: GitLabPipeline[] = [];
  private readonly expandedPipelines = new Set<number>();
  private readonly jobsCache = new Map<number, GitLabJob[]>();
  private readonly unfinishedPipelines = new Set<number>();
  private readonly inflightRequests = new Map<string, Promise<unknown>>();
  private readonly pendingMutations = new Set<string>();
  private readonly statusTracker = new StatusTracker();

  constructor(private readonly client: GitLabClient) {}

  resetForWorkspace(): void {
    this.pipelines = [];
    this.expandedPipelines.clear();
    this.jobsCache.clear();
    this.unfinishedPipelines.clear();
    this.inflightRequests.clear();
    this.pendingMutations.clear();
    this.statusTracker.reset();
  }

  getPipelines(): GitLabPipeline[] {
    return this.pipelines;
  }

  getExpandedPipelineIds(): number[] {
    return Array.from(this.expandedPipelines);
  }

  restoreExpandedPipelineIds(ids: number[]): void {
    this.expandedPipelines.clear();
    for (const id of ids) {
      if (Number.isInteger(id) && id > 0) {
        this.expandedPipelines.add(id);
      }
    }
  }

  getJobsMap(): Record<number, GitLabJob[]> {
    const out: Record<number, GitLabJob[]> = {};
    for (const [id, jobs] of this.jobsCache.entries()) {
      out[id] = jobs;
    }
    return out;
  }

  hasUnfinishedExpandedPipelines(): boolean {
    return this.unfinishedPipelines.size > 0;
  }

  getUnfinishedExpandedPipelineIds(): number[] {
    return Array.from(this.unfinishedPipelines);
  }

  getPendingMutations(): string[] {
    return Array.from(this.pendingMutations);
  }

  resolveBranchRef(filter: BranchFilter, currentBranch?: string | null): string | undefined {
    if (filter.mode === 'all') {
      return undefined;
    }
    if (filter.mode === 'current') {
      return currentBranch?.trim() || undefined;
    }
    return filter.branch?.trim() || undefined;
  }

  private dedupe<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inflightRequests.get(key) as Promise<T> | undefined;
    if (existing) {
      return existing;
    }
    const promise = fn().finally(() => {
      if (this.inflightRequests.get(key) === promise) {
        this.inflightRequests.delete(key);
      }
    });
    this.inflightRequests.set(key, promise);
    return promise;
  }

  async loadPipelines(params: {
    config: GitLabRequestConfig;
    projectId: number;
    ref?: string;
    perPage?: number;
    isStale?: () => boolean;
  }): Promise<{ pipelines: GitLabPipeline[]; transitions: StatusTransition[] }> {
    const key = `pipelines:${params.projectId}:${params.ref ?? '*'}`;
    return this.dedupe(key, async () => {
      const data = await this.client.listPipelines(params.config, params.projectId, {
        perPage: params.perPage ?? DEFAULT_PIPELINES_PER_PAGE,
        ref: params.ref
      });
      if (params.isStale?.()) {
        return { pipelines: this.pipelines, transitions: [] };
      }
      // Guarantee descending ID order (matches GitLab default + existing behavior)
      const sorted = [...data].sort((a, b) => b.id - a.id);
      this.pipelines = sorted;
      const transitions = this.statusTracker.observePipelines(sorted);
      return { pipelines: sorted, transitions };
    });
  }

  async expandPipeline(params: {
    config: GitLabRequestConfig;
    projectId: number;
    pipelineId: number;
    forceRefresh?: boolean;
    isStale?: () => boolean;
  }): Promise<{ jobs: GitLabJob[]; transitions: StatusTransition[] }> {
    this.expandedPipelines.add(params.pipelineId);
    const cached = this.jobsCache.get(params.pipelineId);
    if (!params.forceRefresh && cached && !this.unfinishedPipelines.has(params.pipelineId)) {
      return { jobs: cached, transitions: [] };
    }
    return this.loadPipelineJobs(params);
  }

  async loadPipelineJobs(params: {
    config: GitLabRequestConfig;
    projectId: number;
    pipelineId: number;
    isStale?: () => boolean;
  }): Promise<{ jobs: GitLabJob[]; transitions: StatusTransition[] }> {
    const key = `jobs:${params.projectId}:${params.pipelineId}`;
    return this.dedupe(key, async () => {
      const jobs = await this.client.listPipelineJobs(
        params.config,
        params.projectId,
        params.pipelineId
      );
      if (params.isStale?.() || !this.expandedPipelines.has(params.pipelineId)) {
        return { jobs: [], transitions: [] };
      }

      this.jobsCache.set(params.pipelineId, jobs);
      const hasUnfinished = jobs.some((job) => !isFinishedStatus(job.status));
      if (hasUnfinished) {
        this.unfinishedPipelines.add(params.pipelineId);
      } else {
        this.unfinishedPipelines.delete(params.pipelineId);
      }

      const transitions = this.statusTracker.observeJobs(params.pipelineId, jobs);
      return { jobs, transitions };
    });
  }

  /**
   * Matches original VS Code behavior: collapsing a pipeline clears its cached jobs,
   * removes it from auto-refresh tracking, and cleans its job status history.
   */
  collapsePipeline(pipelineId: number): void {
    this.expandedPipelines.delete(pipelineId);
    this.jobsCache.delete(pipelineId);
    this.unfinishedPipelines.delete(pipelineId);
    this.statusTracker.clearPipelineJobs(pipelineId);
  }

  async retryPipeline(
    config: GitLabRequestConfig,
    projectId: number,
    pipelineId: number
  ): Promise<GitLabPipeline> {
    const lockKey = `pipeline:${pipelineId}`;
    if (this.pendingMutations.has(lockKey)) {
      throw new Error(`An action is already in progress for pipeline #${pipelineId}.`);
    }
    this.pendingMutations.add(lockKey);
    try {
      return await this.client.retryPipeline(config, projectId, pipelineId);
    } finally {
      this.pendingMutations.delete(lockKey);
    }
  }

  async cancelPipeline(
    config: GitLabRequestConfig,
    projectId: number,
    pipelineId: number
  ): Promise<GitLabPipeline> {
    const lockKey = `pipeline:${pipelineId}`;
    if (this.pendingMutations.has(lockKey)) {
      throw new Error(`An action is already in progress for pipeline #${pipelineId}.`);
    }
    this.pendingMutations.add(lockKey);
    try {
      return await this.client.cancelPipeline(config, projectId, pipelineId);
    } finally {
      this.pendingMutations.delete(lockKey);
    }
  }

  async retryJob(
    config: GitLabRequestConfig,
    projectId: number,
    jobId: number
  ): Promise<GitLabJob> {
    const lockKey = `job:${jobId}`;
    if (this.pendingMutations.has(lockKey)) {
      throw new Error(`An action is already in progress for job #${jobId}.`);
    }
    this.pendingMutations.add(lockKey);
    try {
      return await this.client.retryJob(config, projectId, jobId);
    } finally {
      this.pendingMutations.delete(lockKey);
    }
  }

  async cancelJob(
    config: GitLabRequestConfig,
    projectId: number,
    jobId: number
  ): Promise<GitLabJob> {
    const lockKey = `job:${jobId}`;
    if (this.pendingMutations.has(lockKey)) {
      throw new Error(`An action is already in progress for job #${jobId}.`);
    }
    this.pendingMutations.add(lockKey);
    try {
      return await this.client.cancelJob(config, projectId, jobId);
    } finally {
      this.pendingMutations.delete(lockKey);
    }
  }
}

import { describe, expect, it, vi } from 'vitest';
import { GitLabClient } from '../src/core/gitlab-client';
import { PipelineService } from '../src/core/pipeline-service';

describe('PipelineService', () => {
  it('sorts pipelines by ID desc, caches expanded jobs, and clears cache on collapse', async () => {
    const listJobsMock = vi.fn(async () => [
      { id: 1, name: 'test', stage: 'test', status: 'success', web_url: 'https://gl/j/1' }
    ]);
    const client = {
      listPipelines: vi.fn(async () => [
        { id: 10, status: 'success', ref: 'main', web_url: '', created_at: '' },
        { id: 25, status: 'running', ref: 'feat', web_url: '', created_at: '' }
      ]),
      listPipelineJobs: listJobsMock
    } as unknown as GitLabClient;

    const svc = new PipelineService(client);
    const cfg = { baseUrl: 'https://gitlab.example.com', token: 'tok' };

    const { pipelines } = await svc.loadPipelines({ config: cfg, projectId: 1 });
    expect(pipelines.map((p) => p.id)).toEqual([25, 10]);

    // First expand hits API
    await svc.expandPipeline({ config: cfg, projectId: 1, pipelineId: 10 });
    expect(listJobsMock).toHaveBeenCalledTimes(1);

    // Second expand uses cached finished jobs without hitting API again
    await svc.expandPipeline({ config: cfg, projectId: 1, pipelineId: 10 });
    expect(listJobsMock).toHaveBeenCalledTimes(1);

    // Collapse clears cache; re-expand fetches fresh jobs
    svc.collapsePipeline(10);
    expect(svc.getJobsMap()[10]).toBeUndefined();

    await svc.expandPipeline({ config: cfg, projectId: 1, pipelineId: 10 });
    expect(listJobsMock).toHaveBeenCalledTimes(2);
  });

  it('prevents duplicate concurrent write operations (double-click guard)', async () => {
    let resolveRetry!: () => void;
    const client = {
      retryPipeline: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveRetry = () =>
              resolve({ id: 50, status: 'pending', ref: 'main', web_url: '', created_at: '' });
          })
      )
    } as unknown as GitLabClient;

    const svc = new PipelineService(client);
    const cfg = { baseUrl: 'https://gitlab.example.com', token: 'tok' };

    const first = svc.retryPipeline(cfg, 1, 50);
    await expect(svc.retryPipeline(cfg, 1, 50)).rejects.toThrow(/already in progress/);

    resolveRetry();
    await first;
    expect(svc.getPendingMutations()).toEqual([]);
  });

  it('resolves branch filter modes correctly', () => {
    const svc = new PipelineService({} as GitLabClient);
    expect(svc.resolveBranchRef({ mode: 'all' }, 'feat/x')).toBeUndefined();
    expect(svc.resolveBranchRef({ mode: 'current' }, 'feat/x')).toBe('feat/x');
    expect(svc.resolveBranchRef({ mode: 'custom', branch: 'release/1.0' }, 'feat/x')).toBe(
      'release/1.0'
    );
  });
});

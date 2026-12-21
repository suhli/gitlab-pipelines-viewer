import { isFinishedStatus } from './constants';
import type { GitLabJob, GitLabPipeline, StatusTransition } from './types';

/**
 * Tracks pipeline and job statuses per workspace and emits transitions ONLY when
 * an already-observed pipeline/job moves into a finished state.
 * The initial snapshot seeds the map silently to avoid flooding historical notifications.
 */
export class StatusTracker {
  private readonly pipelineStatusMap = new Map<number, string>();
  private readonly jobStatusMap = new Map<number, string>();
  private readonly jobPipelineMap = new Map<number, number>();
  private initializedPipelines = false;
  private readonly initializedJobPipelines = new Set<number>();

  reset(): void {
    this.pipelineStatusMap.clear();
    this.jobStatusMap.clear();
    this.jobPipelineMap.clear();
    this.initializedPipelines = false;
    this.initializedJobPipelines.clear();
  }

  observePipelines(pipelines: GitLabPipeline[]): StatusTransition[] {
    const transitions: StatusTransition[] = [];

    for (const pipeline of pipelines) {
      const prev = this.pipelineStatusMap.get(pipeline.id);
      const curr = pipeline.status;
      this.pipelineStatusMap.set(pipeline.id, curr);

      if (!this.initializedPipelines) {
        continue;
      }
      if (!prev || prev === curr) {
        continue;
      }
      if (!isFinishedStatus(curr)) {
        continue;
      }

      transitions.push({
        kind: 'pipeline',
        id: pipeline.id,
        pipelineId: pipeline.id,
        name: `#${pipeline.id}`,
        ref: pipeline.ref,
        previousStatus: prev,
        currentStatus: curr,
        webUrl: pipeline.web_url
      });
    }

    this.initializedPipelines = true;
    return transitions;
  }

  observeJobs(pipelineId: number, jobs: GitLabJob[]): StatusTransition[] {
    const transitions: StatusTransition[] = [];
    const hadBaseline = this.initializedJobPipelines.has(pipelineId);

    for (const job of jobs) {
      this.jobPipelineMap.set(job.id, pipelineId);
      const prev = this.jobStatusMap.get(job.id);
      const curr = job.status;
      this.jobStatusMap.set(job.id, curr);

      if (!hadBaseline) {
        continue;
      }
      if (!prev || prev === curr) {
        continue;
      }
      if (!isFinishedStatus(curr)) {
        continue;
      }

      transitions.push({
        kind: 'job',
        id: job.id,
        pipelineId,
        name: job.name,
        previousStatus: prev,
        currentStatus: curr,
        webUrl: job.web_url
      });
    }

    this.initializedJobPipelines.add(pipelineId);
    return transitions;
  }

  clearPipelineJobs(pipelineId: number): void {
    this.initializedJobPipelines.delete(pipelineId);
    for (const [jobId, ownerPipelineId] of this.jobPipelineMap.entries()) {
      if (ownerPipelineId === pipelineId) {
        this.jobPipelineMap.delete(jobId);
        this.jobStatusMap.delete(jobId);
      }
    }
  }
}

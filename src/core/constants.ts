export const FINISHED_STATUSES = new Set([
  'success',
  'failed',
  'canceled',
  'cancelled',
  'skipped',
  'manual'
]);

export const ACTIVE_STATUSES = new Set([
  'created',
  'waiting_for_resource',
  'preparing',
  'pending',
  'running',
  'scheduled'
]);

export function isFinishedStatus(status: string): boolean {
  return FINISHED_STATUSES.has(status.toLowerCase());
}

export function isActiveStatus(status: string): boolean {
  return ACTIVE_STATUSES.has(status.toLowerCase());
}

export const DEFAULT_PIPELINE_REFRESH_MS = 10_000;
export const DEFAULT_JOB_REFRESH_MS = 5_000;
export const DEFAULT_LOG_REFRESH_MS = 10_000;
export const DEFAULT_PIPELINES_PER_PAGE = 20;

/**
 * Orca panel <-> worker RPC answers are capped at 1 MiB and posts at 256 KiB.
 * Keeping every log chunk <= 128 KiB gives ample JSON envelope headroom.
 */
export const DEFAULT_LOG_CHUNK_BYTES = 64 * 1024;
export const MAX_LOG_CHUNK_BYTES = 128 * 1024;
export const MAX_CACHED_LOG_BYTES = 20 * 1024 * 1024;
export const MAX_BACKOFF_MS = 60_000;
export const MAX_REDIRECT_HOPS = 3;

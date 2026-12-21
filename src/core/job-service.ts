import {
  DEFAULT_LOG_CHUNK_BYTES,
  MAX_LOG_CHUNK_BYTES,
  isFinishedStatus
} from './constants';
import { GitLabClient, type GitLabRequestConfig } from './gitlab-client';
import type { GitLabJob, JobLogChunk, JobLogSnapshot } from './types';

interface CachedJobLog {
  job: GitLabJob;
  buffer: Buffer;
  truncatedHeadBytes: number;
  updatedAt: number;
}

/**
 * Slices a UTF-8 buffer safely without splitting multi-byte characters or ANSI escape sequences across chunk edges.
 */
function alignUtf8Start(buf: Buffer, offset: number): number {
  let pos = Math.max(0, Math.min(offset, buf.byteLength));
  // Skip UTF-8 continuation bytes (10xxxxxx)
  while (pos < buf.byteLength && (buf[pos] & 0xc0) === 0x80) {
    pos += 1;
  }
  return pos;
}

function alignUtf8End(buf: Buffer, end: number): number {
  let pos = Math.max(0, Math.min(end, buf.byteLength));
  if (pos === buf.byteLength) {return pos;}
  // Back up if landing in the middle of a multi-byte UTF-8 sequence
  while (pos > 0 && (buf[pos] & 0xc0) === 0x80) {
    pos -= 1;
  }
  return pos;
}

/**
 * Manages job metadata and trace buffering in the worker so panels ALWAYS receive
 * bounded chunks (<= 128 KiB), respecting Orca's panel <-> worker RPC payload limit.
 */
export class JobService {
  private readonly cache = new Map<number, CachedJobLog>();
  private readonly inflight = new Map<number, Promise<CachedJobLog>>();

  constructor(private readonly client: GitLabClient) {}

  clear(): void {
    this.cache.clear();
    this.inflight.clear();
  }

  evict(jobId: number): void {
    this.cache.delete(jobId);
  }

  getCachedJob(jobId: number): GitLabJob | null {
    return this.cache.get(jobId)?.job ?? null;
  }

  /**
   * Fetches latest job metadata and trace, updates the worker cache, and returns
   * either the tail chunk (initial open) or the incremental delta since `sinceOffset`.
   */
  async fetchJobLog(params: {
    config: GitLabRequestConfig;
    projectId: number;
    jobId: number;
    sinceOffset?: number;
    chunkBytes?: number;
    isStale?: () => boolean;
  }): Promise<JobLogSnapshot> {
    const entry = await this.loadIntoCache(params.config, params.projectId, params.jobId);
    if (params.isStale?.()) {
      return {
        job: entry.job,
        chunk: {
          jobId: params.jobId,
          offset: 0,
          nextOffset: 0,
          totalBytes: 0,
          text: '',
          hasMoreBefore: false,
          hasMoreAfter: false,
          truncatedHeadBytes: 0
        },
        finished: isFinishedStatus(entry.job.status)
      };
    }

    const limit = clampChunkBytes(params.chunkBytes);
    const chunk =
      params.sinceOffset !== undefined && params.sinceOffset >= 0
        ? this.sliceChunk(params.jobId, entry, params.sinceOffset, limit)
        : this.sliceTailChunk(params.jobId, entry, limit);

    return {
      job: entry.job,
      chunk,
      finished: isFinishedStatus(entry.job.status)
    };
  }

  /**
   * Reads an arbitrary bounded chunk from the worker's cached trace (e.g. "Load earlier lines").
   */
  readChunk(params: {
    jobId: number;
    offset: number;
    limitBytes?: number;
    direction?: 'forward' | 'backward';
  }): JobLogChunk {
    const entry = this.cache.get(params.jobId);
    if (!entry) {
      return {
        jobId: params.jobId,
        offset: 0,
        nextOffset: 0,
        totalBytes: 0,
        text: '',
        hasMoreBefore: false,
        hasMoreAfter: false,
        truncatedHeadBytes: 0
      };
    }
    const limit = clampChunkBytes(params.limitBytes);
    if (params.direction === 'backward') {
      const end = Math.max(0, Math.min(params.offset, entry.buffer.byteLength));
      const start = Math.max(0, end - limit);
      return this.sliceRange(params.jobId, entry, start, end);
    }
    return this.sliceChunk(params.jobId, entry, params.offset, limit);
  }

  private async loadIntoCache(
    config: GitLabRequestConfig,
    projectId: number,
    jobId: number
  ): Promise<CachedJobLog> {
    const existing = this.inflight.get(jobId);
    if (existing) {
      return existing;
    }

    const promise = (async () => {
      const [job, trace] = await Promise.all([
        this.client.getJob(config, projectId, jobId),
        this.client.getJobTrace(config, projectId, jobId)
      ]);
      const entry: CachedJobLog = {
        job,
        buffer: trace.buffer,
        truncatedHeadBytes: trace.truncatedHeadBytes,
        updatedAt: Date.now()
      };
      // Keep at most 4 job traces cached in RAM at once
      if (this.cache.size >= 4 && !this.cache.has(jobId)) {
        const oldestKey = this.cache.keys().next().value;
        if (oldestKey !== undefined) {
          this.cache.delete(oldestKey);
        }
      }
      this.cache.set(jobId, entry);
      return entry;
    })().finally(() => {
      if (this.inflight.get(jobId) === promise) {
        this.inflight.delete(jobId);
      }
    });

    this.inflight.set(jobId, promise);
    return promise;
  }

  private sliceTailChunk(jobId: number, entry: CachedJobLog, limit: number): JobLogChunk {
    const total = entry.buffer.byteLength;
    const start = Math.max(0, total - limit);
    return this.sliceRange(jobId, entry, start, total);
  }

  private sliceChunk(
    jobId: number,
    entry: CachedJobLog,
    offset: number,
    limit: number
  ): JobLogChunk {
    const total = entry.buffer.byteLength;
    const clampedStart = Math.max(0, Math.min(offset, total));
    const end = Math.min(total, clampedStart + limit);
    return this.sliceRange(jobId, entry, clampedStart, end);
  }

  private sliceRange(
    jobId: number,
    entry: CachedJobLog,
    rawStart: number,
    rawEnd: number
  ): JobLogChunk {
    const buf = entry.buffer;
    const total = buf.byteLength;
    const start = rawStart === 0 ? 0 : alignUtf8Start(buf, rawStart);
    const end = rawEnd >= total ? total : alignUtf8End(buf, rawEnd);
    const safeEnd = Math.max(start, end);
    const text = buf.subarray(start, safeEnd).toString('utf8');
    return {
      jobId,
      offset: start,
      nextOffset: safeEnd,
      totalBytes: total,
      text,
      hasMoreBefore: start > 0,
      hasMoreAfter: safeEnd < total,
      truncatedHeadBytes: entry.truncatedHeadBytes
    };
  }
}

function clampChunkBytes(requested?: number): number {
  if (!requested || !Number.isFinite(requested) || requested <= 0) {
    return DEFAULT_LOG_CHUNK_BYTES;
  }
  return Math.min(Math.floor(requested), MAX_LOG_CHUNK_BYTES);
}

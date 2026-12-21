import { describe, expect, it, vi } from 'vitest';
import { MAX_LOG_CHUNK_BYTES } from '../src/core/constants';
import { GitLabClient } from '../src/core/gitlab-client';
import { JobService } from '../src/core/job-service';

describe('JobService chunked log delivery', () => {
  it('caps every RPC chunk to MAX_LOG_CHUNK_BYTES and supports backward & incremental reads', async () => {
    // Generate a 1.5 MiB multi-byte UTF-8 log
    const line = '2026-12-21 构建日志 step ok \x1b[32mPASS\x1b[0m\n';
    const bigText = line.repeat(32_000); // > 1.3 MiB
    const fullBuffer = Buffer.from(bigText, 'utf8');
    expect(fullBuffer.byteLength).toBeGreaterThan(1024 * 1024);

    let currentBuffer = fullBuffer;
    const client = {
      getJob: vi.fn(async () => ({
        id: 888,
        name: 'build',
        stage: 'build',
        status: 'running',
        web_url: 'https://gitlab.example.com/j/888'
      })),
      getJobTrace: vi.fn(async () => ({
        buffer: currentBuffer,
        truncatedHeadBytes: 0
      }))
    } as unknown as GitLabClient;

    const jobService = new JobService(client);
    const cfg = { baseUrl: 'https://gitlab.example.com', token: 'tok' };

    // Request an oversized chunk (10 MiB) — must be clamped to MAX_LOG_CHUNK_BYTES
    const initial = await jobService.fetchJobLog({
      config: cfg,
      projectId: 1,
      jobId: 888,
      chunkBytes: 10 * 1024 * 1024
    });

    expect(Buffer.byteLength(initial.chunk.text, 'utf8')).toBeLessThanOrEqual(MAX_LOG_CHUNK_BYTES);
    expect(initial.chunk.hasMoreBefore).toBe(true);
    expect(initial.chunk.hasMoreAfter).toBe(false);
    expect(initial.chunk.nextOffset).toBe(fullBuffer.byteLength);
    // Ensure valid UTF-8 with no replacement characters from split multi-byte chars
    expect(initial.chunk.text).not.toContain('\ufffd');

    // Load earlier chunk backward
    const earlier = jobService.readChunk({
      jobId: 888,
      offset: initial.chunk.offset,
      limitBytes: 64 * 1024,
      direction: 'backward'
    });
    expect(earlier.nextOffset).toBe(initial.chunk.offset);
    expect(Buffer.byteLength(earlier.text, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    expect(earlier.text).not.toContain('\ufffd');

    // Simulate job appending more log lines -> incremental refresh returns only the delta
    const appended = 'NEW TAIL LINE 1\nNEW TAIL LINE 2\n';
    currentBuffer = Buffer.concat([fullBuffer, Buffer.from(appended, 'utf8')]);

    const delta = await jobService.fetchJobLog({
      config: cfg,
      projectId: 1,
      jobId: 888,
      sinceOffset: initial.chunk.nextOffset
    });
    expect(delta.chunk.text).toBe(appended);
    expect(delta.chunk.offset).toBe(fullBuffer.byteLength);
    expect(delta.chunk.nextOffset).toBe(currentBuffer.byteLength);
  });
});

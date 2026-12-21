import { describe, expect, it, vi } from 'vitest';
import { GitLabClient } from '../src/core/gitlab-client';
import { GitLabApiError } from '../src/core/types';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
}

describe('GitLabClient', () => {
  it('encodes multi-level project paths and sends PRIVATE-TOKEN header', async () => {
    const fetchFn = vi.fn(async (url: string | URL, init?: RequestInit) => {
      expect(String(url)).toBe(
        'https://gitlab.example.com/api/v4/projects/org%2Fsub%2Frepo'
      );
      expect((init?.headers as Record<string, string>)['PRIVATE-TOKEN']).toBe('glpat-1234567890');
      expect(init?.redirect).toBe('manual');
      return jsonResponse({
        id: 77,
        name: 'repo',
        path_with_namespace: 'org/sub/repo',
        web_url: 'https://gitlab.example.com/org/sub/repo'
      });
    });

    const client = new GitLabClient({ fetchFn });
    const project = await client.getProject(
      { baseUrl: 'https://gitlab.example.com/', token: 'glpat-1234567890' },
      'org/sub/repo'
    );
    expect(project.id).toBe(77);
  });

  it('handles 401, 403, 404, 429 (with Retry-After), and 5xx errors properly', async () => {
    const cases: Array<{
      status: number;
      code: string;
      headers?: Record<string, string>;
      expectedRetryAfter?: number;
    }> = [
      { status: 401, code: 'unauthorized' },
      { status: 403, code: 'forbidden' },
      { status: 404, code: 'not_found' },
      { status: 429, code: 'rate_limited', headers: { 'retry-after': '12' }, expectedRetryAfter: 12000 },
      { status: 502, code: 'server_error' }
    ];

    for (const c of cases) {
      const client = new GitLabClient({
        fetchFn: async () => jsonResponse({ message: 'err' }, c.status, c.headers)
      });

      await expect(
        client.listPipelines({ baseUrl: 'https://gitlab.example.com', token: 'glpat-topsecret999' }, 1)
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(GitLabApiError);
        const apiErr = err as GitLabApiError;
        expect(apiErr.code).toBe(c.code);
        expect(apiErr.status).toBe(c.status);
        expect(apiErr.message).not.toContain('glpat-topsecret999');
        if (c.expectedRetryAfter !== undefined) {
          expect(apiErr.retryAfterMs).toBe(c.expectedRetryAfter);
        }
        return true;
      });
    }
  });

  it('blocks cross-origin redirects to prevent token leakage', async () => {
    const fetchFn = vi.fn(async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://attacker.example.com/steal' }
      })
    );
    const client = new GitLabClient({ fetchFn });

    await expect(
      client.listPipelines({ baseUrl: 'https://gitlab.example.com', token: 'glpat-topsecret999' }, 1)
    ).rejects.toMatchObject({
      code: 'redirect_blocked'
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('follows same-origin redirects cleanly', async () => {
    let calls = 0;
    const fetchFn = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: '/api/v4/projects/9/pipelines?per_page=20' }
        });
      }
      return jsonResponse([]);
    });

    const client = new GitLabClient({ fetchFn });
    const res = await client.listPipelines(
      { baseUrl: 'https://gitlab.example.com', token: 'glpat-topsecret999' },
      9
    );
    expect(res).toEqual([]);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('supports retry and cancel POST endpoints and respects AbortSignal', async () => {
    const requests: Array<{ url: string; method?: string }> = [];
    const fetchFn = vi.fn(async (url: string | URL, init?: RequestInit) => {
      requests.push({ url: String(url), method: init?.method });
      return jsonResponse({ id: 100, status: 'pending', ref: 'main', web_url: '', created_at: '' });
    });
    const client = new GitLabClient({ fetchFn });
    const cfg = { baseUrl: 'https://gitlab.example.com', token: 'glpat-12345678' };

    await client.retryPipeline(cfg, 5, 100);
    await client.cancelPipeline(cfg, 5, 100);
    await client.retryJob(cfg, 5, 200);
    await client.cancelJob(cfg, 5, 200);

    expect(requests).toEqual([
      { url: 'https://gitlab.example.com/api/v4/projects/5/pipelines/100/retry', method: 'POST' },
      { url: 'https://gitlab.example.com/api/v4/projects/5/pipelines/100/cancel', method: 'POST' },
      { url: 'https://gitlab.example.com/api/v4/projects/5/jobs/200/retry', method: 'POST' },
      { url: 'https://gitlab.example.com/api/v4/projects/5/jobs/200/cancel', method: 'POST' }
    ]);

    const controller = new AbortController();
    controller.abort();
    await expect(
      client.listPipelines({ ...cfg, signal: controller.signal }, 5)
    ).rejects.toMatchObject({ code: 'aborted' });
  });
});

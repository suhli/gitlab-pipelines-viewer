import {
  DEFAULT_PIPELINES_PER_PAGE,
  MAX_CACHED_LOG_BYTES,
  MAX_REDIRECT_HOPS
} from './constants';
import { encodeGitLabProjectPath } from './remote-parser';
import { isSameOrigin, normalizeBaseUrl, redactSecrets } from './security';
import {
  GitLabApiError,
  type GitLabJob,
  type GitLabPipeline,
  type GitLabProject
} from './types';

export type FetchLike = (
  input: string | URL,
  init?: RequestInit
) => Promise<Response>;

export interface GitLabRequestConfig {
  baseUrl: string;
  token: string;
  signal?: AbortSignal;
}

function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) {return undefined;}
  const seconds = Number(headerValue.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 120_000);
  }
  const timestamp = Date.parse(headerValue);
  if (Number.isFinite(timestamp)) {
    const delta = timestamp - Date.now();
    return delta > 0 ? Math.min(delta, 120_000) : 1000;
  }
  return undefined;
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

export class GitLabClient {
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;

  constructor(options?: { fetchFn?: FetchLike; timeoutMs?: number }) {
    this.fetchFn = options?.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options?.timeoutMs ?? 20_000;
  }

  private async request(
    config: GitLabRequestConfig,
    apiPath: string,
    options?: {
      method?: 'GET' | 'POST';
      query?: Record<string, string | number | undefined>;
      acceptText?: boolean;
    }
  ): Promise<Response> {
    const cleanBase = normalizeBaseUrl(config.baseUrl);
    const urlObj = new URL(`${cleanBase}${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`);
    if (options?.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined && value !== '') {
          urlObj.searchParams.set(key, String(value));
        }
      }
    }

    const expectedOrigin = urlObj.origin;
    let currentUrl = urlObj.toString();
    const method = options?.method ?? 'GET';

    const timeoutController = new AbortController();
    const timeoutId = setTimeout(() => timeoutController.abort(), this.timeoutMs);
    const onExternalAbort = () => timeoutController.abort();
    if (config.signal) {
      if (config.signal.aborted) {
        clearTimeout(timeoutId);
        throw new GitLabApiError({
          code: 'aborted',
          message: 'Request aborted',
          retryable: false
        });
      }
      config.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    try {
      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
        if (!isSameOrigin(currentUrl, expectedOrigin)) {
          throw new GitLabApiError({
            code: 'origin_mismatch',
            message: 'Refused to send GitLab token to a different origin.',
            retryable: false
          });
        }

        let response: Response;
        try {
          response = await this.fetchFn(currentUrl, {
            method,
            headers: {
              'PRIVATE-TOKEN': config.token,
              Accept: options?.acceptText ? 'text/plain' : 'application/json'
            },
            redirect: 'manual',
            signal: timeoutController.signal
          });
        } catch (err) {
          if (config.signal?.aborted) {
            throw new GitLabApiError({
              code: 'aborted',
              message: 'Request aborted',
              retryable: false
            });
          }
          const isTimeout = timeoutController.signal.aborted;
          const msg = isTimeout
            ? `GitLab request timed out after ${Math.round(this.timeoutMs / 1000)}s`
            : redactSecrets(err instanceof Error ? err.message : String(err), [config.token]);
          throw new GitLabApiError({
            code: 'network_error',
            message: msg,
            retryable: true
          });
        }

        if (isRedirectStatus(response.status)) {
          const location = response.headers.get('location');
          if (!location) {
            throw new GitLabApiError({
              code: 'redirect_blocked',
              status: response.status,
              message: `GitLab returned HTTP ${response.status} redirect without Location header.`,
              retryable: false
            });
          }
          const resolved = new URL(location, currentUrl).toString();
          if (!isSameOrigin(resolved, expectedOrigin)) {
            throw new GitLabApiError({
              code: 'redirect_blocked',
              status: response.status,
              message: `Blocked cross-origin redirect from ${expectedOrigin} to ${new URL(resolved).origin} to protect your GitLab token.`,
              retryable: false
            });
          }
          if (hop === MAX_REDIRECT_HOPS) {
            throw new GitLabApiError({
              code: 'redirect_blocked',
              status: response.status,
              message: 'Too many redirects from GitLab server.',
              retryable: false
            });
          }
          currentUrl = resolved;
          continue;
        }

        if (!response.ok) {
          throw await this.buildHttpError(response, config.token);
        }

        return response;
      }

      throw new GitLabApiError({
        code: 'redirect_blocked',
        message: 'Too many redirects from GitLab server.',
        retryable: false
      });
    } finally {
      clearTimeout(timeoutId);
      config.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  private async buildHttpError(response: Response, token: string): Promise<GitLabApiError> {
    let detail = '';
    try {
      const bodyText = await response.text();
      if (bodyText) {
        try {
          const parsed = JSON.parse(bodyText) as { message?: unknown; error?: unknown };
          if (typeof parsed.message === 'string') {
            detail = parsed.message;
          } else if (typeof parsed.error === 'string') {
            detail = parsed.error;
          } else if (parsed.message) {
            detail = JSON.stringify(parsed.message);
          }
        } catch {
          detail = bodyText.slice(0, 200);
        }
      }
    } catch {
      // Ignore body read error
    }

    const safeDetail = redactSecrets(detail.trim(), [token]);
    const suffix = safeDetail ? `: ${safeDetail}` : '';

    if (response.status === 401) {
      return new GitLabApiError({
        code: 'unauthorized',
        status: 401,
        message: `GitLab authentication failed (401)${suffix}. Check your Personal Access Token.`,
        retryable: false
      });
    }
    if (response.status === 403) {
      return new GitLabApiError({
        code: 'forbidden',
        status: 403,
        message: `Permission denied by GitLab (403)${suffix}. Your token may be read-only (read_api) or lack permission for this action.`,
        retryable: false
      });
    }
    if (response.status === 404) {
      return new GitLabApiError({
        code: 'not_found',
        status: 404,
        message: `GitLab resource not found (404)${suffix}. Verify the project path/ID and token access.`,
        retryable: false
      });
    }
    if (response.status === 429) {
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
      return new GitLabApiError({
        code: 'rate_limited',
        status: 429,
        retryAfterMs,
        message: `GitLab API rate limit exceeded (429)${suffix}.`,
        retryable: true
      });
    }
    if (response.status >= 500) {
      return new GitLabApiError({
        code: 'server_error',
        status: response.status,
        message: `GitLab server error (HTTP ${response.status})${suffix}.`,
        retryable: true
      });
    }
    return new GitLabApiError({
      code: 'invalid_response',
      status: response.status,
      message: `GitLab request failed (HTTP ${response.status})${suffix}.`,
      retryable: false
    });
  }

  private async requestJson<T>(
    config: GitLabRequestConfig,
    apiPath: string,
    options?: {
      method?: 'GET' | 'POST';
      query?: Record<string, string | number | undefined>;
    }
  ): Promise<T> {
    const response = await this.request(config, apiPath, options);
    try {
      return (await response.json()) as T;
    } catch (err) {
      throw new GitLabApiError({
        code: 'invalid_response',
        status: response.status,
        message: `Invalid JSON from GitLab API: ${redactSecrets(
          err instanceof Error ? err.message : String(err),
          [config.token]
        )}`,
        retryable: false
      });
    }
  }

  async getProject(
    config: GitLabRequestConfig,
    projectPathOrId: string | number
  ): Promise<GitLabProject> {
    const encoded =
      typeof projectPathOrId === 'number'
        ? String(projectPathOrId)
        : encodeGitLabProjectPath(projectPathOrId);
    return this.requestJson<GitLabProject>(config, `/api/v4/projects/${encoded}`);
  }

  async listPipelines(
    config: GitLabRequestConfig,
    projectId: number,
    options?: { perPage?: number; ref?: string }
  ): Promise<GitLabPipeline[]> {
    return this.requestJson<GitLabPipeline[]>(
      config,
      `/api/v4/projects/${projectId}/pipelines`,
      {
        query: {
          per_page: options?.perPage ?? DEFAULT_PIPELINES_PER_PAGE,
          order_by: 'id',
          sort: 'desc',
          ref: options?.ref
        }
      }
    );
  }

  async listPipelineJobs(
    config: GitLabRequestConfig,
    projectId: number,
    pipelineId: number
  ): Promise<GitLabJob[]> {
    return this.requestJson<GitLabJob[]>(
      config,
      `/api/v4/projects/${projectId}/pipelines/${pipelineId}/jobs`,
      {
        query: {
          per_page: 100
        }
      }
    );
  }

  async getJob(
    config: GitLabRequestConfig,
    projectId: number,
    jobId: number
  ): Promise<GitLabJob> {
    return this.requestJson<GitLabJob>(
      config,
      `/api/v4/projects/${projectId}/jobs/${jobId}`
    );
  }

  /**
   * Fetches job trace safely, capping in-memory retention to MAX_CACHED_LOG_BYTES (keeping the tail)
   * so gigantic CI logs never exhaust worker memory.
   */
  async getJobTrace(
    config: GitLabRequestConfig,
    projectId: number,
    jobId: number
  ): Promise<{ buffer: Buffer; truncatedHeadBytes: number }> {
    const response = await this.request(
      config,
      `/api/v4/projects/${projectId}/jobs/${jobId}/trace`,
      { acceptText: true }
    );

    if (!response.body) {
      const text = await response.text();
      const buf = Buffer.from(text, 'utf8');
      if (buf.byteLength > MAX_CACHED_LOG_BYTES) {
        const truncatedHeadBytes = buf.byteLength - MAX_CACHED_LOG_BYTES;
        return {
          buffer: buf.subarray(truncatedHeadBytes),
          truncatedHeadBytes
        };
      }
      return { buffer: buf, truncatedHeadBytes: 0 };
    }

    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let truncatedHeadBytes = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) {break;}
      if (!value || value.byteLength === 0) {continue;}
      const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      chunks.push(buf);
      totalBytes += buf.byteLength;

      // Trim oldest chunks if we exceed the memory cap
      while (totalBytes > MAX_CACHED_LOG_BYTES && chunks.length > 1) {
        const dropped = chunks.shift()!;
        totalBytes -= dropped.byteLength;
        truncatedHeadBytes += dropped.byteLength;
      }
    }

    let combined = Buffer.concat(chunks);
    if (combined.byteLength > MAX_CACHED_LOG_BYTES) {
      const extra = combined.byteLength - MAX_CACHED_LOG_BYTES;
      truncatedHeadBytes += extra;
      combined = combined.subarray(extra);
    }

    return { buffer: combined, truncatedHeadBytes };
  }

  async retryPipeline(
    config: GitLabRequestConfig,
    projectId: number,
    pipelineId: number
  ): Promise<GitLabPipeline> {
    return this.requestJson<GitLabPipeline>(
      config,
      `/api/v4/projects/${projectId}/pipelines/${pipelineId}/retry`,
      { method: 'POST' }
    );
  }

  async cancelPipeline(
    config: GitLabRequestConfig,
    projectId: number,
    pipelineId: number
  ): Promise<GitLabPipeline> {
    return this.requestJson<GitLabPipeline>(
      config,
      `/api/v4/projects/${projectId}/pipelines/${pipelineId}/cancel`,
      { method: 'POST' }
    );
  }

  async retryJob(
    config: GitLabRequestConfig,
    projectId: number,
    jobId: number
  ): Promise<GitLabJob> {
    return this.requestJson<GitLabJob>(
      config,
      `/api/v4/projects/${projectId}/jobs/${jobId}/retry`,
      { method: 'POST' }
    );
  }

  async cancelJob(
    config: GitLabRequestConfig,
    projectId: number,
    jobId: number
  ): Promise<GitLabJob> {
    return this.requestJson<GitLabJob>(
      config,
      `/api/v4/projects/${projectId}/jobs/${jobId}/cancel`,
      { method: 'POST' }
    );
  }
}

/**
 * Security utilities: URL origin validation, host matching, and secret redaction.
 * Zero host/UI dependencies so core modules remain portable and easy to test.
 */

export function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('GitLab base URL cannot be empty');
  }
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported GitLab URL protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('GitLab base URL must not embed credentials');
  }
  // Remove trailing slash while preserving optional relative sub-path (e.g. https://host/gitlab)
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}`;
}

export function getUrlOrigin(rawUrl: string): string {
  return new URL(rawUrl).origin.toLowerCase();
}

export function getUrlHostname(rawUrl: string): string {
  return new URL(rawUrl).hostname.toLowerCase();
}

export function isSameOrigin(urlA: string, urlB: string): boolean {
  try {
    return getUrlOrigin(urlA) === getUrlOrigin(urlB);
  } catch {
    return false;
  }
}

/**
 * Redacts known tokens, GitLab PAT patterns (`glpat-...`), PRIVATE-TOKEN headers,
 * and credentials embedded in URLs (`https://user:secret@host`) before logging or returning errors.
 */
export function redactSecrets(input: string, knownSecrets: Iterable<string> = []): string {
  let result = input;

  for (const secret of knownSecrets) {
    if (secret && secret.length >= 4) {
      result = result.split(secret).join('[REDACTED]');
    }
  }

  // GitLab personal/project/group/runner tokens
  result = result.replace(/\bgl(?:pat|dt|rt|oas|ft)-[A-Za-z0-9._-]{8,}\b/g, '[REDACTED_TOKEN]');
  // PRIVATE-TOKEN header occurrences
  result = result.replace(/(PRIVATE-TOKEN\s*[:=]\s*)([^\s,;'"`]+)/gi, '$1[REDACTED]');
  // Authorization Bearer/Basic tokens
  result = result.replace(/(Authorization\s*[:=]\s*(?:Bearer|Basic)\s+)([^\s,;'"`]+)/gi, '$1[REDACTED]');
  // Credentials embedded in URLs: https://user:pass@host -> https://[REDACTED]@host
  result = result.replace(/(https?:\/\/)([^/@\s:]+:[^/@\s]+@)/gi, '$1[REDACTED]@');
  result = result.replace(/(ssh:\/\/)([^/@\s:]+:[^/@\s]+@)/gi, '$1[REDACTED]@');

  return result;
}

export function safeErrorMessage(err: unknown, knownSecrets: Iterable<string> = []): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactSecrets(raw, knownSecrets);
}

/**
 * Validates that an external URL is safe to open in the user's browser (http/https only).
 */
export function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

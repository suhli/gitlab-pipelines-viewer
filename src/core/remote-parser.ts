import type { ParsedGitRemote } from './types';

function cleanProjectPath(rawPath: string): string | null {
  const trimmed = rawPath
    .trim()
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');

  if (!trimmed || !trimmed.includes('/')) {
    return null;
  }

  const segments = trimmed.split('/').filter(Boolean);
  if (segments.length < 2) {
    return null;
  }
  if (segments.some((seg) => seg === '.' || seg === '..')) {
    return null;
  }
  return segments.join('/');
}

/**
 * Parses common Git remote URLs into normalized host, port, protocol, and multi-level project path.
 * Supports:
 * - HTTPS/HTTP: https://gitlab.com/group/sub/project.git, https://host:8443/group/project
 * - HTTPS with credentials: https://oauth2:token@gitlab.example.com/group/project.git
 * - ssh:// URL: ssh://git@gitlab.example.com:2222/group/subgroup/project.git
 * - SCP-like SSH: git@gitlab.example.com:group/subgroup/project.git
 * - SCP-like SSH with IPv6 or bracketed host: git@[gitlab.example.com]:2222/group/project.git
 */
export function parseGitRemoteUrl(rawUrl: string): ParsedGitRemote | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }

  // 1. Standard URL with scheme: http://, https://, ssh://
  if (/^(https?|ssh):\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const protocol = parsed.protocol.replace(':', '').toLowerCase();
      if (protocol !== 'http' && protocol !== 'https' && protocol !== 'ssh') {
        return null;
      }
      const host = parsed.hostname.toLowerCase();
      if (!host) {
        return null;
      }
      const port = parsed.port ? Number.parseInt(parsed.port, 10) : null;
      const projectPath = cleanProjectPath(decodeURIComponent(parsed.pathname));
      if (!projectPath) {
        return null;
      }
      return {
        rawUrl: trimmed,
        protocol,
        host,
        port: Number.isFinite(port) ? port : null,
        projectPath
      };
    } catch {
      return null;
    }
  }

  // 2. SCP-like SSH: [user@]host:path/to/repo(.git)
  // Also handles bracketed host with optional port: [git@host:2222]:group/project.git or git@[host]:group/project.git
  const bracketedMatch = trimmed.match(/^(?:[^@\s]+@)?\[([^\]]+)\]:(?:(\d+)\/)?(.+)$/);
  if (bracketedMatch) {
    const [, hostRaw, portRaw, pathRaw] = bracketedMatch;
    const host = hostRaw.toLowerCase();
    const port = portRaw ? Number.parseInt(portRaw, 10) : null;
    const projectPath = cleanProjectPath(pathRaw);
    if (!host || !projectPath) {
      return null;
    }
    return {
      rawUrl: trimmed,
      protocol: 'ssh',
      host,
      port: Number.isFinite(port) ? port : null,
      projectPath
    };
  }

  const scpMatch = trimmed.match(/^(?:[^@:\s/]+@)?([^:/\s]+):(.+)$/);
  if (scpMatch) {
    const [, hostRaw, pathRaw] = scpMatch;
    // Guard against Windows drive paths like C:\repo or C:/repo
    if (/^[a-zA-Z]$/.test(hostRaw)) {
      return null;
    }
    const host = hostRaw.toLowerCase();
    const projectPath = cleanProjectPath(pathRaw);
    if (!host || !projectPath) {
      return null;
    }
    return {
      rawUrl: trimmed,
      protocol: 'ssh',
      host,
      port: null,
      projectPath
    };
  }

  return null;
}

/**
 * Resolves a relative submodule URL (e.g. `../common.git` or `./child.git`) against the parent repository's remote URL.
 */
export function resolveRelativeGitRemoteUrl(
  parentRemoteUrl: string,
  relativeUrl: string
): string | null {
  const trimmedParent = parentRemoteUrl.trim().replace(/\/+$/, '');
  const trimmedRel = relativeUrl.trim();
  if (!trimmedParent || !trimmedRel) {
    return null;
  }

  // Standard scheme URL: http://, https://, ssh://
  const schemeMatch = trimmedParent.match(
    /^((?:https?|ssh):\/\/(?:[^@/\s]+@)?[^/:\s]+(?::\d+)?\/)(.+)$/i
  );
  if (schemeMatch) {
    const [, prefix, rawPath] = schemeMatch;
    const parentPath = rawPath.replace(/\.git$/i, '');
    const resolved = normalizePosixRelativePath(parentPath, trimmedRel);
    return resolved ? `${prefix}${resolved}` : null;
  }

  // SCP-like SSH: [user@]host:group/repo.git
  const scpMatch = trimmedParent.match(/^((?:[^@:\s/]+@)?[^:/\s]+:)(.+)$/);
  if (scpMatch) {
    const [, prefix, rawPath] = scpMatch;
    if (/^[a-zA-Z]:$/.test(prefix)) {
      return null;
    }
    const parentPath = rawPath.replace(/\.git$/i, '');
    const resolved = normalizePosixRelativePath(parentPath, trimmedRel);
    return resolved ? `${prefix}${resolved}` : null;
  }

  return null;
}

function normalizePosixRelativePath(parentPath: string, relativeUrl: string): string | null {
  const segments = `${parentPath}/${relativeUrl}`.split('/');
  const stack: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.') {
      continue;
    }
    if (seg === '..') {
      if (stack.length === 0) {
        return null;
      }
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack.length > 0 ? stack.join('/') : null;
}

/**
 * Encodes a multi-level GitLab project path (e.g. `group/subgroup/repo`) for `/api/v4/projects/:id`.
 */
export function encodeGitLabProjectPath(projectPath: string): string {
  const cleaned = projectPath.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  return encodeURIComponent(cleaned);
}

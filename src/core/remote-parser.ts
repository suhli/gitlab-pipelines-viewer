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
 * Encodes a multi-level GitLab project path (e.g. `group/subgroup/repo`) for `/api/v4/projects/:id`.
 */
export function encodeGitLabProjectPath(projectPath: string): string {
  const cleaned = projectPath.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  return encodeURIComponent(cleaned);
}

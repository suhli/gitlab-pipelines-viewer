import * as fs from "fs";
import * as path from "path";

export interface GitRepositoryInfo {
  /** Unique identifier (normalized filesystem path) */
  id: string;
  /** Display name: main folder name or submodule relative path */
  name: string;
  /** Absolute path to the repository working directory */
  fsPath: string;
  /** Whether this repository is a Git submodule */
  isSubmodule: boolean;
  /** Resolved remote URL */
  remoteUrl: string;
  /** GitLab project path (e.g. group/subgroup/project) */
  projectPath: string;
}

interface GitIniSection {
  type: string;
  name: string;
  values: Record<string, string>;
}

/**
 * Parse Git INI-style files (.git/config, .gitmodules) into structured sections.
 */
export function parseGitIniSections(content: string): GitIniSection[] {
  const sections: GitIniSection[] = [];
  let current: GitIniSection | null = null;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) {
      continue;
    }

    const headerMatch = line.match(
      /^\[([A-Za-z0-9-]+)(?:\s+"((?:\\.|[^"\\])*)")?\]$/
    );
    if (headerMatch) {
      const type = headerMatch[1].toLowerCase();
      const rawName = headerMatch[2] ?? "";
      const name = rawName.replace(/\\(.)/g, "$1");
      current = { type, name, values: {} };
      sections.push(current);
      continue;
    }

    if (!current) {
      continue;
    }

    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) {
      continue;
    }

    const key = line.slice(0, eqIdx).trim().toLowerCase();
    let value = line.slice(eqIdx + 1).trim();
    if (
      value.length >= 2 &&
      value.startsWith('"') &&
      value.endsWith('"')
    ) {
      value = value.slice(1, -1).replace(/\\(.)/g, "$1");
    }

    if (key) {
      current.values[key] = value;
    }
  }

  return sections;
}

/**
 * Resolve the actual .git directory for a repository root.
 * Supports both regular repositories (.git directory) and submodules/worktrees (.git file with gitdir:).
 */
export function resolveGitDir(repoRoot: string): string | null {
  const dotGitPath = path.join(repoRoot, ".git");
  if (!fs.existsSync(dotGitPath)) {
    return null;
  }

  try {
    const stat = fs.statSync(dotGitPath);
    if (stat.isDirectory()) {
      return dotGitPath;
    }

    if (stat.isFile()) {
      const content = fs.readFileSync(dotGitPath, "utf8");
      const match = content.match(/^gitdir:\s*(.+)$/m);
      if (!match) {
        return null;
      }

      const resolved = path.resolve(repoRoot, match[1].trim());
      return fs.existsSync(resolved) ? resolved : null;
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Read the Git config file for a repository root (handling submodules and worktrees).
 */
export function readGitConfig(repoRoot: string): string | null {
  const gitDir = resolveGitDir(repoRoot);
  if (!gitDir) {
    return null;
  }

  const directConfig = path.join(gitDir, "config");
  if (fs.existsSync(directConfig)) {
    try {
      return fs.readFileSync(directConfig, "utf8");
    } catch {
      return null;
    }
  }

  // Fallback for linked Git worktrees via commondir
  const commonDirFile = path.join(gitDir, "commondir");
  if (fs.existsSync(commonDirFile)) {
    try {
      const commonRel = fs.readFileSync(commonDirFile, "utf8").trim();
      const commonConfig = path.resolve(gitDir, commonRel, "config");
      if (fs.existsSync(commonConfig)) {
        return fs.readFileSync(commonConfig, "utf8");
      }
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Extract the primary remote URL from a Git config file.
 * Prefers [remote "origin"], falling back to the first [remote "..."] section with a url.
 */
export function getRemoteUrlFromConfig(configContent: string): string | null {
  const sections = parseGitIniSections(configContent);
  const remotes = sections.filter((s) => s.type === "remote" && s.values.url);

  if (remotes.length === 0) {
    return null;
  }

  const origin = remotes.find((r) => r.name === "origin");
  return (origin ?? remotes[0]).values.url.trim() || null;
}

/**
 * Extract [submodule "<name>"] -> url mappings from a parent repository's .git/config.
 */
function getSubmoduleUrlsFromConfig(configContent: string): Map<string, string> {
  const map = new Map<string, string>();
  const sections = parseGitIniSections(configContent);
  for (const s of sections) {
    if (s.type === "submodule" && s.name && s.values.url) {
      map.set(s.name, s.values.url.trim());
    }
  }
  return map;
}

/**
 * Extract GitLab project path (group/subgroup/project) from SSH or HTTP(S) remote URL.
 */
export function extractProjectPath(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim().replace(/\/+$/, "");

  // 1. SSH URL scheme: ssh://git@host[:port]/group/subgroup/project(.git)
  const sshUrl = trimmed.match(
    /^ssh:\/\/(?:[^@\/]+@)?[^\/:]+(?::\d+)?\/(.+?)(?:\.git)?$/
  );
  if (sshUrl) {
    return sshUrl[1].replace(/^\/+|\/+$/g, "") || null;
  }

  // 2. HTTP/HTTPS: https://[user:pass@]host[:port]/group/subgroup/project(.git)
  const http = trimmed.match(
    /^https?:\/\/(?:[^@\/]+@)?[^\/:]+(?::\d+)?\/(.+?)(?:\.git)?$/
  );
  if (http) {
    return http[1].replace(/^\/+|\/+$/g, "") || null;
  }

  // 3. SCP-like SSH: git@host:group/subgroup/project(.git)
  const sshScp = trimmed.match(/^[\w.-]+@[^:]+:(.+?)(?:\.git)?$/);
  if (sshScp) {
    return sshScp[1].replace(/^\/+|\/+$/g, "") || null;
  }

  return null;
}

/**
 * Resolve a relative submodule URL (e.g. "../common.git") against the parent repository's remote URL.
 */
export function resolveRelativeRemoteUrl(
  parentRemoteUrl: string,
  relativeUrl: string
): string | null {
  const trimmedParent = parentRemoteUrl.trim().replace(/\/+$/, "");
  const trimmedRel = relativeUrl.trim();

  // Scheme URLs: http://, https://, ssh://
  const schemeMatch = trimmedParent.match(
    /^((?:https?|ssh):\/\/(?:[^@\/]+@)?[^\/:]+(?::\d+)?\/)(.+)$/
  );
  if (schemeMatch) {
    const prefix = schemeMatch[1];
    const parentPath = schemeMatch[2].replace(/\.git$/, "");
    const resolved = path.posix.normalize(`${parentPath}/${trimmedRel}`);
    if (resolved.startsWith("..") || !resolved || resolved === ".") {
      return null;
    }
    return `${prefix}${resolved.replace(/^\/+/, "")}`;
  }

  // SCP-like SSH: user@host:group/repo.git
  const scpMatch = trimmedParent.match(/^([\w.-]+@[^:]+:)(.+)$/);
  if (scpMatch) {
    const prefix = scpMatch[1];
    const parentPath = scpMatch[2].replace(/\.git$/, "");
    const resolved = path.posix.normalize(`${parentPath}/${trimmedRel}`);
    if (resolved.startsWith("..") || !resolved || resolved === ".") {
      return null;
    }
    return `${prefix}${resolved.replace(/^\/+/, "")}`;
  }

  return null;
}

function normalizeRepoId(fsPath: string): string {
  const resolved = path.resolve(fsPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Discover the main Git repository and all submodules (including nested submodules) in a workspace folder.
 * The main repository is always first in the returned array.
 */
export function discoverRepositoriesInFolder(
  folderPath: string,
  options?: { displayName?: string; namePrefix?: string }
): GitRepositoryInfo[] {
  const results: GitRepositoryInfo[] = [];
  const seenIds = new Set<string>();
  const visitedDirs = new Set<string>();
  const MAX_DEPTH = 5;

  const rootResolved = path.resolve(folderPath);
  const rootConfig = readGitConfig(rootResolved);
  const rootRemoteUrl = rootConfig ? getRemoteUrlFromConfig(rootConfig) : null;

  if (rootRemoteUrl) {
    const projectPath = extractProjectPath(rootRemoteUrl);
    if (projectPath) {
      const id = normalizeRepoId(rootResolved);
      seenIds.add(id);
      results.push({
        id,
        name: options?.displayName || path.basename(rootResolved),
        fsPath: rootResolved,
        isSubmodule: false,
        remoteUrl: rootRemoteUrl,
        projectPath,
      });
    }
  }

  const scanSubmodules = (
    parentDir: string,
    parentRemoteUrl: string | null,
    parentConfigContent: string | null,
    depth: number
  ) => {
    if (depth > MAX_DEPTH) {
      return;
    }

    const dirKey = normalizeRepoId(parentDir);
    if (visitedDirs.has(dirKey)) {
      return;
    }
    visitedDirs.add(dirKey);

    const gitmodulesPath = path.join(parentDir, ".gitmodules");
    if (!fs.existsSync(gitmodulesPath)) {
      return;
    }

    let gitmodulesContent: string;
    try {
      gitmodulesContent = fs.readFileSync(gitmodulesPath, "utf8");
    } catch {
      return;
    }

    const sections = parseGitIniSections(gitmodulesContent);
    const parentConfigSubmoduleUrls = parentConfigContent
      ? getSubmoduleUrlsFromConfig(parentConfigContent)
      : new Map<string, string>();

    for (const section of sections) {
      if (section.type !== "submodule") {
        continue;
      }

      const subPath = section.values.path?.trim();
      if (!subPath) {
        continue;
      }

      const subFullPath = path.resolve(parentDir, subPath);
      const subId = normalizeRepoId(subFullPath);

      // 1. Prefer initialized submodule's own .git config
      const subConfigContent = readGitConfig(subFullPath);
      let resolvedRemoteUrl = subConfigContent
        ? getRemoteUrlFromConfig(subConfigContent)
        : null;

      // 2. Fallback to parent's .git/config [submodule "<name>"] url
      if (!resolvedRemoteUrl && section.name) {
        resolvedRemoteUrl =
          parentConfigSubmoduleUrls.get(section.name) ?? null;
      }

      // 3. Fallback to .gitmodules url (resolving relative URLs against parent remote)
      if (!resolvedRemoteUrl && section.values.url) {
        const rawUrl = section.values.url.trim();
        if (rawUrl.startsWith("./") || rawUrl.startsWith("../")) {
          resolvedRemoteUrl = parentRemoteUrl
            ? resolveRelativeRemoteUrl(parentRemoteUrl, rawUrl)
            : null;
        } else {
          resolvedRemoteUrl = rawUrl;
        }
      }

      if (resolvedRemoteUrl) {
        const projectPath = extractProjectPath(resolvedRemoteUrl);
        if (projectPath && !seenIds.has(subId)) {
          seenIds.add(subId);
          const relPath = path
            .relative(rootResolved, subFullPath)
            .replace(/\\/g, "/");
          const displayName = options?.namePrefix
            ? `${options.namePrefix}/${relPath}`
            : relPath;

          results.push({
            id: subId,
            name: displayName,
            fsPath: subFullPath,
            isSubmodule: true,
            remoteUrl: resolvedRemoteUrl,
            projectPath,
          });
        }
      }

      // Recurse into nested submodules if the directory exists
      if (fs.existsSync(subFullPath)) {
        scanSubmodules(
          subFullPath,
          resolvedRemoteUrl ?? parentRemoteUrl,
          subConfigContent,
          depth + 1
        );
      }
    }
  };

  scanSubmodules(rootResolved, rootRemoteUrl, rootConfig, 0);
  return results;
}

/**
 * Discover repositories across all workspace folders, deduplicated,
 * with the first workspace folder's main repository first (default).
 */
export function discoverWorkspaceRepositories(
  folders: ReadonlyArray<{ fsPath: string; name: string }>
): GitRepositoryInfo[] {
  const results: GitRepositoryInfo[] = [];
  const seenIds = new Set<string>();
  const isMultiRoot = folders.length > 1;

  for (const folder of folders) {
    const found = discoverRepositoriesInFolder(folder.fsPath, {
      displayName: folder.name,
      namePrefix: isMultiRoot ? folder.name : undefined,
    });
    for (const repo of found) {
      if (!seenIds.has(repo.id)) {
        seenIds.add(repo.id);
        results.push(repo);
      }
    }
  }

  return results;
}

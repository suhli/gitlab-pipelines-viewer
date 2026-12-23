import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ProjectResolver,
  classifyWorkspaceHost,
  parseGitRemoteVerboseOutput,
  parseGitmodulesContent
} from '../src/core/project-resolver';
import { resolveRelativeGitRemoteUrl } from '../src/core/remote-parser';
import type { GitLabInstanceConfig, WorkspaceDescriptor } from '../src/core/types';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com'
    }
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('ProjectResolver with real git repo & git worktree', () => {
  it('resolves project from main repo and shares cache across linked git worktree', async () => {
    const root = createTempDir('glpv-git-');
    const mainRepo = path.join(root, 'main-repo');
    const wtDir = path.join(root, 'wt-feature');
    fs.mkdirSync(mainRepo);

    git(mainRepo, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(mainRepo, 'README.md'), 'hello\n');
    git(mainRepo, ['add', '.']);
    git(mainRepo, ['commit', '-m', 'init']);
    git(mainRepo, ['remote', 'add', 'origin', 'git@gitlab.company.com:platform/sub/service.git']);
    git(mainRepo, ['worktree', 'add', '-b', 'feat/worktree-test', wtDir]);

    const resolver = new ProjectResolver();
    const instances: GitLabInstanceConfig[] = [
      { id: 'corp', name: 'Corp GitLab', baseUrl: 'https://gitlab.company.com' }
    ];
    const lookupProject = vi.fn(async () => ({
      id: 4242,
      name: 'service',
      path_with_namespace: 'platform/sub/service',
      web_url: 'https://gitlab.company.com/platform/sub/service'
    }));

    const wsMain: WorkspaceDescriptor = {
      id: 'ws-main',
      name: 'main-repo',
      kind: 'worktree',
      path: mainRepo,
      branch: 'main',
      hostId: 'local',
      hostKind: 'local'
    };

    const wsLinked: WorkspaceDescriptor = {
      id: 'ws-wt',
      name: 'wt-feature',
      kind: 'worktree',
      path: wtDir,
      branch: 'feat/worktree-test',
      hostId: 'local',
      hostKind: 'local'
    };

    const resMain = await resolver.resolveWorkspaceProject({
      workspace: wsMain,
      instances,
      getToken: async () => 'glpat-test-token',
      lookupProject
    });
    expect(resMain.status).toBe('resolved');
    if (resMain.status === 'resolved') {
      expect(resMain.projectId).toBe(4242);
      expect(resMain.currentBranch).toBe('main');
    }

    const resWt = await resolver.resolveWorkspaceProject({
      workspace: wsLinked,
      instances,
      getToken: async () => 'glpat-test-token',
      lookupProject
    });
    expect(resWt.status).toBe('resolved');
    if (resWt.status === 'resolved') {
      expect(resWt.projectId).toBe(4242);
      expect(resWt.currentBranch).toBe('feat/worktree-test');
    }

    // Lookup called only once because both worktrees share the same git-common-dir!
    expect(lookupProject).toHaveBeenCalledTimes(1);
  });

  it('refuses to send configured token to an unrelated remote host', async () => {
    const repo = createTempDir('glpv-host-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['remote', 'add', 'origin', 'https://evil-gitlab.example.net/group/repo.git']);

    const resolver = new ProjectResolver();
    const lookupProject = vi.fn();
    const res = await resolver.resolveWorkspaceProject({
      workspace: {
        id: 'ws-1',
        name: 'repo',
        kind: 'worktree',
        path: repo,
        branch: 'main',
        hostId: 'local',
        hostKind: 'local'
      },
      instances: [{ id: 'corp', name: 'Corp', baseUrl: 'https://gitlab.company.com' }],
      getToken: async () => 'glpat-secret',
      lookupProject
    });

    expect(res.status).toBe('unconfigured');
    if (res.status === 'unconfigured') {
      expect(res.reason).toBe('no-matching-instance');
      expect(res.detectedHost).toBe('evil-gitlab.example.net');
    }
    expect(lookupProject).not.toHaveBeenCalled();
  });

  it('handles non-Git workspace and supports manual binding fallback', async () => {
    const dir = createTempDir('glpv-nongit-');
    const resolver = new ProjectResolver();
    const instances: GitLabInstanceConfig[] = [
      { id: 'default', name: 'GitLab', baseUrl: 'https://gitlab.com' }
    ];
    const ws: WorkspaceDescriptor = {
      id: 'ws-folder',
      name: 'plain-folder',
      kind: 'folder',
      path: dir,
      branch: null,
      hostId: 'local',
      hostKind: 'local'
    };

    const unconfigured = await resolver.resolveWorkspaceProject({
      workspace: ws,
      instances,
      getToken: async () => 'glpat-secret',
      lookupProject: vi.fn()
    });
    expect(unconfigured.status).toBe('unconfigured');
    if (unconfigured.status === 'unconfigured') {
      expect(unconfigured.reason).toBe('not-git-repo');
    }

    const bound = await resolver.resolveWorkspaceProject({
      workspace: ws,
      instances,
      binding: {
        workspaceKey: 'local::ws-folder',
        instanceId: 'default',
        projectId: 9001,
        projectPath: 'acme/app'
      },
      getToken: async () => 'glpat-secret',
      lookupProject: vi.fn()
    });
    expect(bound.status).toBe('resolved');
    if (bound.status === 'resolved') {
      expect(bound.source).toBe('manual-binding');
      expect(bound.projectId).toBe(9001);
    }
  });

  it('skips local git inspection for SSH/WSL/remote runtime workspaces', async () => {
    const gitRunner = vi.fn();
    const resolver = new ProjectResolver({ gitRunner });
    const instances: GitLabInstanceConfig[] = [
      { id: 'default', name: 'GitLab', baseUrl: 'https://gitlab.com' }
    ];

    expect(classifyWorkspaceHost('ssh:devbox', '/home/dev/repo')).toBe('ssh');
    expect(classifyWorkspaceHost('runtime:ubuntu', '/home/dev/repo')).toBe('runtime');
    expect(classifyWorkspaceHost('local', '\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo')).toBe('wsl');

    const res = await resolver.resolveWorkspaceProject({
      workspace: {
        id: 'ws-ssh',
        name: 'remote-repo',
        kind: 'worktree',
        path: '/home/dev/repo',
        branch: 'main',
        hostId: 'ssh:devbox',
        hostKind: 'ssh'
      },
      instances,
      getToken: async () => 'glpat-secret',
      lookupProject: vi.fn()
    });

    expect(res.status).toBe('unconfigured');
    if (res.status === 'unconfigured') {
      expect(res.reason).toBe('remote-host-unsupported');
    }
    expect(gitRunner).not.toHaveBeenCalled();
  });

  it('parses multi-remote output preferring origin first', () => {
    const parsed = parseGitRemoteVerboseOutput(
      [
        'upstream\thttps://github.com/org/repo.git (fetch)',
        'upstream\thttps://github.com/org/repo.git (push)',
        'origin\tgit@gitlab.company.com:team/repo.git (fetch)',
        'origin\tgit@gitlab.company.com:team/repo.git (push)'
      ].join('\n')
    );
    expect(parsed.map((r) => r.name)).toEqual(['origin', 'upstream']);
    expect(parsed[0].parsed?.host).toBe('gitlab.company.com');
  });

  it('discovers main repo, initialized submodules, uninitialized relative submodules, and nested submodules', async () => {
    const root = createTempDir('glpv-sub-');
    const mainRepo = path.join(root, 'main-repo');
    const initSubRepo = path.join(mainRepo, 'libs', 'common');
    const uninitSubDir = path.join(mainRepo, 'libs', 'shared');
    fs.mkdirSync(initSubRepo, { recursive: true });
    fs.mkdirSync(uninitSubDir, { recursive: true });

    // Initialize main repo
    git(mainRepo, ['init', '-b', 'main']);
    git(mainRepo, ['remote', 'add', 'origin', 'git@gitlab.company.com:platform/group/main-app.git']);

    // Initialize a real git repo for libs/common (simulating initialized submodule)
    git(initSubRepo, ['init', '-b', 'sub-dev']);
    git(initSubRepo, ['remote', 'add', 'origin', 'git@gitlab.company.com:platform/group/common-lib.git']);

    // .gitmodules in main repo
    fs.writeFileSync(
      path.join(mainRepo, '.gitmodules'),
      [
        '[submodule "libs/common"]',
        '\tpath = libs/common',
        '\turl = ../common-lib.git',
        '[submodule "libs/shared"]',
        '\tpath = libs/shared',
        '\turl = ../shared-utils.git',
        '[submodule "external/ext"]',
        '\tpath = external/ext',
        '\turl = https://github.com/other/ext.git'
      ].join('\n')
    );

    // Nested .gitmodules inside libs/common
    fs.writeFileSync(
      path.join(initSubRepo, '.gitmodules'),
      [
        '[submodule "vendor/nested"]',
        '\tpath = vendor/nested',
        '\turl = ../../nested-core.git'
      ].join('\n')
    );

    const resolver = new ProjectResolver();
    const ws: WorkspaceDescriptor = {
      id: 'ws-main',
      name: 'main-repo',
      kind: 'worktree',
      path: mainRepo,
      branch: 'main',
      hostId: 'local',
      hostKind: 'local'
    };

    const repos = await resolver.discoverWorkspaceRepositories(ws);
    expect(repos.map((r) => ({ id: r.id, isSubmodule: r.isSubmodule }))).toEqual([
      { id: '', isSubmodule: false },
      { id: 'libs/common', isSubmodule: true },
      { id: 'libs/common/vendor/nested', isSubmodule: true },
      { id: 'libs/shared', isSubmodule: true },
      { id: 'external/ext', isSubmodule: true }
    ]);

    const instances: GitLabInstanceConfig[] = [
      { id: 'corp', name: 'Corp GitLab', baseUrl: 'https://gitlab.company.com' }
    ];
    const lookupProject = vi.fn(async ({ projectPathOrId }: { projectPathOrId: string | number }) => ({
      id: projectPathOrId === 'platform/group/common-lib' ? 2001 : 2002,
      name: String(projectPathOrId),
      path_with_namespace: String(projectPathOrId),
      web_url: `https://gitlab.company.com/${projectPathOrId}`
    }));

    // 1. Initialized submodule resolves its own remote & branch (sub-dev, not parent's main)
    const resCommon = await resolver.resolveWorkspaceProject({
      workspace: ws,
      repository: repos[1],
      instances,
      getToken: async () => 'glpat-token',
      lookupProject
    });
    expect(resCommon.status).toBe('resolved');
    if (resCommon.status === 'resolved') {
      expect(resCommon.projectId).toBe(2001);
      expect(resCommon.projectPath).toBe('platform/group/common-lib');
      expect(resCommon.currentBranch).toBe('sub-dev');
    }

    // 2. Uninitialized submodule resolves relative URL via .gitmodules (does NOT fall back to parent .git)
    const resShared = await resolver.resolveWorkspaceProject({
      workspace: ws,
      repository: repos[3],
      instances,
      getToken: async () => 'glpat-token',
      lookupProject
    });
    expect(resShared.status).toBe('resolved');
    if (resShared.status === 'resolved') {
      expect(resShared.projectId).toBe(2002);
      expect(resShared.projectPath).toBe('platform/group/shared-utils');
      expect(resShared.currentBranch).toBeNull();
    }

    // 3. Nested submodule relative URL resolved against libs/common remote
    expect(repos[2].fallbackRemoteUrl).toBe('git@gitlab.company.com:platform/nested-core.git');

    // 4. External submodule on github.com must NOT leak corp GitLab token
    const resExt = await resolver.resolveWorkspaceProject({
      workspace: ws,
      repository: repos[4],
      instances,
      getToken: async () => 'glpat-token',
      lookupProject
    });
    expect(resExt.status).toBe('unconfigured');
    if (resExt.status === 'unconfigured') {
      expect(resExt.reason).toBe('no-matching-instance');
      expect(resExt.detectedHost).toBe('github.com');
    }
  });

  it('parses .gitmodules content and resolves relative remote URLs', () => {
    const entries = parseGitmodulesContent(
      [
        '# comment',
        '[submodule "a/b"]',
        '  path = a/b',
        '  url = ../repo-b.git'
      ].join('\n')
    );
    expect(entries).toEqual([{ name: 'a/b', path: 'a/b', url: '../repo-b.git' }]);
    expect(
      resolveRelativeGitRemoteUrl('https://gitlab.company.com/team/sub/app.git', '../common.git')
    ).toBe('https://gitlab.company.com/team/sub/common.git');
    expect(
      resolveRelativeGitRemoteUrl('git@gitlab.company.com:team/sub/app.git', '../../shared/lib.git')
    ).toBe('git@gitlab.company.com:team/shared/lib.git');
  });
});

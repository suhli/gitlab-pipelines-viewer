import { describe, expect, it } from 'vitest';
import { encodeGitLabProjectPath, parseGitRemoteUrl } from '../src/core/remote-parser';

describe('parseGitRemoteUrl', () => {
  it('parses standard HTTPS and HTTP remotes', () => {
    expect(parseGitRemoteUrl('https://gitlab.com/group/project.git')).toEqual({
      rawUrl: 'https://gitlab.com/group/project.git',
      protocol: 'https',
      host: 'gitlab.com',
      port: null,
      projectPath: 'group/project'
    });

    expect(parseGitRemoteUrl('http://gitlab.internal/team/sub/service')).toEqual({
      rawUrl: 'http://gitlab.internal/team/sub/service',
      protocol: 'http',
      host: 'gitlab.internal',
      port: null,
      projectPath: 'team/sub/service'
    });
  });

  it('parses HTTPS with custom port and strips embedded credentials', () => {
    expect(
      parseGitRemoteUrl('https://oauth2:secret-token@gitlab.company.com:8443/org/sub/app.git')
    ).toEqual({
      rawUrl: 'https://oauth2:secret-token@gitlab.company.com:8443/org/sub/app.git',
      protocol: 'https',
      host: 'gitlab.company.com',
      port: 8443,
      projectPath: 'org/sub/app'
    });
  });

  it('parses SCP-like SSH remotes with nested subgroups', () => {
    expect(parseGitRemoteUrl('git@gitlab.example.com:a/b/c/repo.git')).toEqual({
      rawUrl: 'git@gitlab.example.com:a/b/c/repo.git',
      protocol: 'ssh',
      host: 'gitlab.example.com',
      port: null,
      projectPath: 'a/b/c/repo'
    });
  });

  it('parses ssh:// remotes with and without custom port', () => {
    expect(
      parseGitRemoteUrl('ssh://git@gitlab.example.com:2222/group/subgroup/repo.git')
    ).toEqual({
      rawUrl: 'ssh://git@gitlab.example.com:2222/group/subgroup/repo.git',
      protocol: 'ssh',
      host: 'gitlab.example.com',
      port: 2222,
      projectPath: 'group/subgroup/repo'
    });

    expect(parseGitRemoteUrl('ssh://git@gitlab.example.com/group/repo')).toEqual({
      rawUrl: 'ssh://git@gitlab.example.com/group/repo',
      protocol: 'ssh',
      host: 'gitlab.example.com',
      port: null,
      projectPath: 'group/repo'
    });
  });

  it('rejects invalid URLs, Windows local paths, and path traversal', () => {
    expect(parseGitRemoteUrl('')).toBeNull();
    expect(parseGitRemoteUrl('C:\\repos\\project')).toBeNull();
    expect(parseGitRemoteUrl('https://gitlab.com/only-one-segment')).toBeNull();
    expect(parseGitRemoteUrl('git@gitlab.com:../escape/repo.git')).toBeNull();
  });
});

describe('encodeGitLabProjectPath', () => {
  it('URL-encodes multi-level group/subgroup/project paths', () => {
    expect(encodeGitLabProjectPath('group/subgroup/deep/project')).toBe(
      'group%2Fsubgroup%2Fdeep%2Fproject'
    );
    expect(encodeGitLabProjectPath('/group/project/')).toBe('group%2Fproject');
  });
});

import type { OrcaWorkerApi } from 'orca/worker';
import type { WorkspaceListRow, WorkspaceReadContextResult } from 'orca/host';
import { classifyWorkspaceHost } from '../../core/project-resolver';
import type { WorkspaceDescriptor } from '../../core/types';

/**
 * Resolves the active Orca workspace using official Host APIs (`workspace.readContext` + `workspace.list`)
 * and classifies whether it is local, SSH, WSL, or a remote runtime.
 */
export class WorkspaceTracker {
  private currentWorkspace: WorkspaceDescriptor | null = null;
  private cachedRows: WorkspaceListRow[] = [];

  constructor(private readonly orca: OrcaWorkerApi) {}

  getCurrentWorkspace(): WorkspaceDescriptor | null {
    return this.currentWorkspace;
  }

  async refreshCurrentWorkspace(
    contextOverride?: WorkspaceReadContextResult
  ): Promise<WorkspaceDescriptor | null> {
    let context: WorkspaceReadContextResult;
    if (contextOverride !== undefined) {
      context = contextOverride;
    } else {
      try {
        context = await this.orca.host.call('workspace.readContext');
      } catch (err) {
        this.orca.log(
          `workspace.readContext failed: ${err instanceof Error ? err.message : String(err)}`
        );
        context = null;
      }
    }

    if (!context) {
      this.currentWorkspace = null;
      return null;
    }

    const row = await this.findMatchingWorkspaceRow(context);
    if (row) {
      const descriptor: WorkspaceDescriptor = {
        id: row.id,
        name: context.displayName || row.name,
        kind: row.kind,
        path: row.path,
        branch: context.branch || row.branch || null,
        hostId: row.hostId,
        hostKind: classifyWorkspaceHost(row.hostId, row.path),
        projectId: row.projectId ?? null,
        projectName: row.project ?? null
      };
      this.currentWorkspace = descriptor;
      return descriptor;
    }

    // Fallback when workspace.list doesn't have the row yet (or older Orca without workspace.list)
    const fallbackId = context.workspaceId || `ctx:${context.displayName}:${context.branch}`;
    const descriptor: WorkspaceDescriptor = {
      id: fallbackId,
      name: context.displayName,
      kind: 'worktree',
      path: '',
      branch: context.branch || null,
      hostId: null,
      hostKind: 'unknown'
    };
    this.currentWorkspace = descriptor;
    return descriptor;
  }

  private async findMatchingWorkspaceRow(
    context: NonNullable<WorkspaceReadContextResult>
  ): Promise<WorkspaceListRow | null> {
    if (!this.orca.host.has('workspace.list')) {
      return null;
    }

    try {
      const listRes = await this.orca.host.call('workspace.list');
      this.cachedRows = listRes.workspaces;
    } catch (err) {
      this.orca.log(
        `workspace.list failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    if (context.workspaceId) {
      const byId = this.cachedRows.find((w) => w.id === context.workspaceId);
      if (byId) {return byId;}
    }

    // Match by displayName + branch when workspaceId is absent or uses an alternate format
    const byNameAndBranch = this.cachedRows.find(
      (w) => w.name === context.displayName && (w.branch ?? '') === (context.branch ?? '')
    );
    if (byNameAndBranch) {return byNameAndBranch;}

    const byName = this.cachedRows.find((w) => w.name === context.displayName);
    if (byName) {return byName;}

    // Optional fallback using project.list (Host API 1.7+, guarded with host.has)
    if (this.orca.host.has('project.list')) {
      try {
        const projectsRes = await this.orca.host.call('project.list');
        const matchedProject = projectsRes.projects.find((p) => p.name === context.displayName);
        if (matchedProject) {
          return {
            id: context.workspaceId || matchedProject.id,
            kind: matchedProject.kind === 'git' ? 'worktree' : 'folder',
            name: matchedProject.name,
            project: matchedProject.name,
            projectId: matchedProject.id,
            path: matchedProject.path,
            branch: context.branch || null,
            hostId: matchedProject.hostId
          };
        }
      } catch {
        // Ignore optional fallback failure
      }
    }

    return null;
  }
}

import * as vscode from "vscode";
import axios from "axios";
import { isFinishedStatus } from "../constants";
import {
  discoverWorkspaceRepositories,
  GitRepositoryInfo,
} from "../utils/git.utils";

export { GitRepositoryInfo };

export interface GitLabPipeline {
  id: number;
  status: string;
  ref: string;
  web_url: string;
  created_at: string;
}

export interface GitLabJob {
  id: number;
  name: string;
  stage: string;
  status: string;
  web_url: string;
  started_at?: string;
  finished_at?: string;
}

// 使用 1.105 及更早版本就存在的主题色，兼容 Cursor (基于 VSCode 1.105.x)
function getStatusIcon(status: string): vscode.ThemeIcon {
  const s = status.toLowerCase();

  // success = 绿色 (terminal.ansiGreen 在旧版中已存在)
  if (s === "success") {
    return new vscode.ThemeIcon(
      "circle-filled",
      new vscode.ThemeColor("terminal.ansiGreen")
    );
  }

  // failed = 红色
  if (s === "failed") {
    return new vscode.ThemeIcon(
      "circle-filled",
      new vscode.ThemeColor("errorForeground")
    );
  }

  // running = 蓝色
  if (s === "running") {
    return new vscode.ThemeIcon(
      "circle-filled",
      new vscode.ThemeColor("terminal.ansiBlue")
    );
  }

  // pending = 黄色
  if (s === "pending") {
    return new vscode.ThemeIcon(
      "circle-filled",
      new vscode.ThemeColor("terminal.ansiYellow")
    );
  }

  // cancel / canceled / skipped = 灰色
  if (s === "cancel" || s === "canceled" || s === "skipped") {
    return new vscode.ThemeIcon(
      "circle-filled",
      new vscode.ThemeColor("disabledForeground")
    );
  }

  // 其他未知状态
  return new vscode.ThemeIcon("circle-outline");
}

export class GitLabRepoSelectorItem extends vscode.TreeItem {
  constructor(
    public readonly repo: GitRepositoryInfo,
    repoCount: number
  ) {
    super(repo.name, vscode.TreeItemCollapsibleState.None);

    const role = repo.isSubmodule ? "Submodule" : "Main";
    this.description = `${role} · Switch ▾`;
    this.tooltip = `${repo.isSubmodule ? "Submodule" : "Main repository"}: ${repo.name}\nProject: ${repo.projectPath}\nClick to switch (${repoCount} repositories)`;
    this.iconPath = new vscode.ThemeIcon(
      repo.isSubmodule ? "file-submodule" : "repo"
    );
    this.contextValue = "gitlabRepoSelector";
    this.command = {
      command: "gitlabPipelines.selectRepository",
      title: "Switch Repository / Submodule",
    };
  }
}

export class GitLabPipelineItem extends vscode.TreeItem {
  constructor(
    public readonly pipeline: GitLabPipeline,
    public readonly projectId: number
  ) {
    super(
      `#${pipeline.id} [${pipeline.status}]`,
      vscode.TreeItemCollapsibleState.Collapsed
    );

    this.description = `${pipeline.ref} · ${new Date(
      pipeline.created_at
    ).toLocaleString()}`;
    this.tooltip = this.pipeline.web_url;
    this.iconPath = getStatusIcon(pipeline.status);

    const s = pipeline.status.toLowerCase();
    if (isFinishedStatus(s)) {
      this.contextValue = "gitlabPipelineFinished";
    } else if (s === "running" || s === "pending") {
      this.contextValue = "gitlabPipelineRunning";
    } else {
      this.contextValue = "gitlabPipelineOther";
    }
  }
}

export class GitLabJobItem extends vscode.TreeItem {
  constructor(
    public readonly job: GitLabJob,
    public readonly projectId: number
  ) {
    super(`${job.name} [${job.status}]`, vscode.TreeItemCollapsibleState.None);

    const time = job.finished_at ?? job.started_at ?? "";
    if (time) {
      this.description = `${job.stage} · ${new Date(time).toLocaleString()}`;
    } else {
      this.description = job.stage;
    }

    this.tooltip = this.job.web_url;
    this.iconPath = getStatusIcon(job.status);

    const s = job.status.toLowerCase();
    if (isFinishedStatus(s)) {
      this.contextValue = "gitlabJobFinished";
    } else if (s === "running" || s === "pending") {
      this.contextValue = "gitlabJobRunning";
    } else {
      this.contextValue = "gitlabJobOther";
    }

    this.command = {
      command: "gitlabPipelines.showJobLog",
      title: "Show Job Log",
      arguments: [this.job, this.projectId],
    };
  }
}

type GitLabTreeItem =
  | GitLabRepoSelectorItem
  | GitLabPipelineItem
  | GitLabJobItem;

export class GitLabPipelinesProvider
  implements vscode.TreeDataProvider<GitLabTreeItem>
{
  private _onDidChangeTreeData: vscode.EventEmitter<
    GitLabTreeItem | undefined | void
  > = new vscode.EventEmitter<GitLabTreeItem | undefined | void>();
  readonly onDidChangeTreeData: vscode.Event<
    GitLabTreeItem | undefined | void
  > = this._onDidChangeTreeData.event;

  private _onDidChangeSelectedRepo =
    new vscode.EventEmitter<GitRepositoryInfo | null>();
  readonly onDidChangeSelectedRepo: vscode.Event<GitRepositoryInfo | null> =
    this._onDidChangeSelectedRepo.event;

  private repositories: GitRepositoryInfo[] = [];
  private hasDiscoveredRepos = false;
  private selectedRepoId: string | null = null;
  private projectIdCache = new Map<string, number>(); // projectPath -> GitLab project id
  private lookupErrorShown = new Set<string>(); // avoid repeated toast spam on auto-refresh

  private pipelineRefreshTimer: NodeJS.Timeout | undefined;
  private readonly PIPELINE_REFRESH_INTERVAL_MS = 10000;

  // 展开的 pipeline 下有未结束 job 时刷新 jobs
  private jobRefreshTimer: NodeJS.Timeout | undefined;
  private readonly JOB_REFRESH_INTERVAL_MS = 5000;
  private jobRefreshingPipelines = new Set<number>(); // 需要刷 jobs 的 pipeline id
  private jobCache = new Map<number, GitLabJobItem[]>(); // pipelineId -> jobs 缓存

  // 记录上一次的状态
  private pipelineStatusMap = new Map<number, string>(); // pipelineId -> lastStatus
  private jobStatusMap = new Map<number, string>(); // jobId -> lastStatus
  private jobPipelineMap = new Map<number, number>(); // jobId -> pipelineId

  constructor(private context: vscode.ExtensionContext) {}

  discoverRepositories(force = false): GitRepositoryInfo[] {
    if (!force && this.hasDiscoveredRepos) {
      return this.repositories;
    }

    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => ({
      fsPath: f.uri.fsPath,
      name: f.name,
    }));

    this.repositories = discoverWorkspaceRepositories(folders);
    this.hasDiscoveredRepos = true;

    const prevSelectedId = this.selectedRepoId;
    const stillExists =
      this.selectedRepoId !== null &&
      this.repositories.some((r) => r.id === this.selectedRepoId);

    if (!stillExists) {
      // 默认选中主仓库（列表第一个）
      this.selectedRepoId = this.repositories[0]?.id ?? null;
    }

    if (prevSelectedId !== this.selectedRepoId || force) {
      this._onDidChangeSelectedRepo.fire(this.getSelectedRepository());
    }

    return this.repositories;
  }

  getRepositories(): GitRepositoryInfo[] {
    return this.discoverRepositories(false);
  }

  getSelectedRepository(): GitRepositoryInfo | null {
    const repos = this.discoverRepositories(false);
    if (repos.length === 0) {
      return null;
    }
    return repos.find((r) => r.id === this.selectedRepoId) ?? repos[0];
  }

  selectRepository(repoId: string): void {
    const repo = this.repositories.find((r) => r.id === repoId);
    if (!repo) {
      return;
    }

    const changed = this.selectedRepoId !== repo.id;
    this.selectedRepoId = repo.id;
    this.lookupErrorShown.delete(repo.projectPath);

    if (changed) {
      this.clearRepoRuntimeState();
      this._onDidChangeSelectedRepo.fire(repo);
    }

    this._onDidChangeTreeData.fire();
  }

  resetConfigCache(): void {
    this.projectIdCache.clear();
    this.lookupErrorShown.clear();
    this.clearRepoRuntimeState();
    this.discoverRepositories(true);
    this._onDidChangeTreeData.fire();
  }

  private clearRepoRuntimeState(): void {
    this.jobCache.clear();
    this.jobRefreshingPipelines.clear();
    this.pipelineStatusMap.clear();
    this.jobStatusMap.clear();
    this.jobPipelineMap.clear();
    if (this.jobRefreshTimer) {
      clearInterval(this.jobRefreshTimer);
      this.jobRefreshTimer = undefined;
    }
  }

  getGitLabConfig() {
    const config = vscode.workspace.getConfiguration("gitlabPipelines");
    const baseUrl = config.get<string>("gitlabBaseUrl") || "";
    const token = config.get<string>("personalAccessToken") || "";
    const selectedRepo = this.getSelectedRepository();
    const projectId = selectedRepo
      ? this.projectIdCache.get(selectedRepo.projectPath) ?? null
      : null;

    return {
      baseUrl,
      token,
      projectId,
    };
  }

  async detectProjectIdPublic(): Promise<number | null> {
    const config = vscode.workspace.getConfiguration("gitlabPipelines");
    const baseUrl = config.get<string>("gitlabBaseUrl") || "";
    const token = config.get<string>("personalAccessToken") || "";

    if (!baseUrl || !token) {
      return null;
    }

    const selectedRepo = this.getSelectedRepository();
    if (!selectedRepo) {
      return null;
    }

    return this.resolveProjectId(baseUrl, token, selectedRepo);
  }

  refresh(rediscover = false): void {
    if (rediscover) {
      this.lookupErrorShown.clear();
      this.discoverRepositories(true);
    }
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: GitLabTreeItem): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: GitLabTreeItem): Promise<GitLabTreeItem[]> {
    const config = vscode.workspace.getConfiguration("gitlabPipelines");
    const baseUrl = config.get<string>("gitlabBaseUrl") || "";
    const token = config.get<string>("personalAccessToken") || "";

    if (!baseUrl || !token) {
      vscode.window.showWarningMessage(
        "Please configure gitlabPipelines.gitlabBaseUrl and personalAccessToken."
      );
      return [];
    }

    // 子节点：pipeline 下面加载 jobs
    if (element instanceof GitLabPipelineItem) {
      const pipelineId = element.pipeline.id;

      // 如果这个 pipeline 当前不在“自动刷新列表”里并且已有缓存 → 直接用缓存（不再打 API）
      const cached = this.jobCache.get(pipelineId);
      if (!this.jobRefreshingPipelines.has(pipelineId) && cached) {
        return cached;
      }

      const items = await this.fetchJobs(
        baseUrl,
        token,
        element.projectId,
        pipelineId
      );

      // 如果期间切换了仓库，不写入当前仓库缓存
      const currentRepo = this.getSelectedRepository();
      const currentProjId = currentRepo
        ? this.projectIdCache.get(currentRepo.projectPath)
        : undefined;
      if (currentProjId === element.projectId) {
        this.jobCache.set(pipelineId, items);
      }
      return items;
    }

    if (element) {
      return [];
    }

    // 根节点：先确定当前选中的仓库（默认主仓库）
    const repos = this.discoverRepositories(false);
    const selectedRepo = this.getSelectedRepository();
    if (!selectedRepo) {
      vscode.window.showErrorMessage("Failed to determine GitLab Project ID.");
      return [];
    }

    const selectorItems: GitLabTreeItem[] =
      repos.length > 1
        ? [new GitLabRepoSelectorItem(selectedRepo, repos.length)]
        : [];

    const projectId = await this.resolveProjectId(baseUrl, token, selectedRepo);
    if (!projectId) {
      return selectorItems;
    }

    // 如果在异步请求期间用户已经切换了仓库，放弃本次过期的渲染
    if (this.selectedRepoId !== selectedRepo.id) {
      return [];
    }

    this.ensurePipelineTimer();
    const pipelines = await this.fetchPipelines(
      baseUrl,
      token,
      projectId,
      selectedRepo.id
    );
    return [...selectorItems, ...pipelines];
  }

  private async fetchPipelines(
    baseUrl: string,
    token: string,
    projectId: number,
    repoId: string
  ): Promise<GitLabPipelineItem[]> {
    const cleanBase = baseUrl.replace(/\/$/, "");
    const url = `${cleanBase}/api/v4/projects/${projectId}/pipelines`;

    try {
      const res = await axios.get<GitLabPipeline[]>(url, {
        headers: {
          "PRIVATE-TOKEN": token,
        },
        params: {
          per_page: 20,
          order_by: "id",
          sort: "desc",
        },
      });

      const pipelines = res.data;
      // 仅在仍处于同一仓库时更新状态和通知
      if (this.selectedRepoId === repoId) {
        this.handlePipelineStatusChanges(pipelines);
      }
      return pipelines.map((p) => new GitLabPipelineItem(p, projectId));
    } catch (err) {
      vscode.window.showErrorMessage(`Failed to load pipelines: ${err}`);
      return [];
    }
  }

  private async fetchJobs(
    baseUrl: string,
    token: string,
    projectId: number,
    pipelineId: number
  ): Promise<GitLabJobItem[]> {
    const cleanBase = baseUrl.replace(/\/$/, "");
    const url = `${cleanBase}/api/v4/projects/${projectId}/pipelines/${pipelineId}/jobs`;

    try {
      const res = await axios.get<GitLabJob[]>(url, {
        headers: {
          "PRIVATE-TOKEN": token,
        },
      });

      const jobs = res.data;
      const currentRepo = this.getSelectedRepository();
      const currentProjId = currentRepo
        ? this.projectIdCache.get(currentRepo.projectPath)
        : undefined;
      if (currentProjId === projectId) {
        const hasUnfinished = jobs.some((j) => !isFinishedStatus(j.status));

        if (hasUnfinished) {
          // 这个 pipeline 有未完成 job → 加入自动刷新集合
          this.jobRefreshingPipelines.add(pipelineId);
          this.ensureJobTimer();
        } else {
          // 所有 job 都完成 → 不再为这个 pipeline 刷新 jobs
          this.jobRefreshingPipelines.delete(pipelineId);
        }

        for (const j of jobs) {
          this.jobPipelineMap.set(j.id, pipelineId);
        }
        // 检测 job 状态变化并推送通知
        this.handleJobStatusChanges(jobs, pipelineId);
      }
      return jobs.map((j) => new GitLabJobItem(j, projectId));
    } catch (err) {
      vscode.window.showErrorMessage(`Failed to load jobs: ${err}`);
      return [];
    }
  }

  /** 根据仓库的 projectPath 查询并缓存 GitLab project id */
  private async resolveProjectId(
    base: string,
    token: string,
    repo: GitRepositoryInfo
  ): Promise<number | null> {
    const cached = this.projectIdCache.get(repo.projectPath);
    if (cached !== undefined) {
      return cached;
    }

    try {
      const encoded = encodeURIComponent(repo.projectPath);
      const apiUrl = `${base.replace(/\/$/, "")}/api/v4/projects/${encoded}`;

      const res = await axios.get(apiUrl, {
        headers: {
          "PRIVATE-TOKEN": token,
        },
      });

      const id = res.data.id as number;
      this.projectIdCache.set(repo.projectPath, id);
      this.lookupErrorShown.delete(repo.projectPath);
      return id;
    } catch (err) {
      if (!this.lookupErrorShown.has(repo.projectPath)) {
        this.lookupErrorShown.add(repo.projectPath);
        vscode.window.showErrorMessage(
          `GitLab API project lookup failed for "${repo.name}" (${repo.projectPath}): ${err}`
        );
      }
      return null;
    }
  }

  private ensurePipelineTimer() {
    if (this.pipelineRefreshTimer) return;
    this.pipelineRefreshTimer = setInterval(() => {
      this.refresh(); // 触发根节点 & 已展开节点重算
    }, this.PIPELINE_REFRESH_INTERVAL_MS);
  }

  private ensureJobTimer() {
    if (this.jobRefreshTimer) return;
    this.jobRefreshTimer = setInterval(() => {
      // 没有需要刷的 pipeline 就啥也不干
      if (this.jobRefreshingPipelines.size === 0) {
        return;
      }
      this.refresh(); // 触发展开的 pipeline 重新 getChildren
    }, this.JOB_REFRESH_INTERVAL_MS);
  }

  onPipelineCollapsed(pipelineId: number) {
    // 清缓存
    this.jobCache.delete(pipelineId);
    this.jobRefreshingPipelines.delete(pipelineId);

    // 清 jobStatusMap + jobPipelineMap（只删除属于此 pipeline 的 job）
    for (const [jobId, pId] of this.jobPipelineMap.entries()) {
      if (pId === pipelineId) {
        this.jobPipelineMap.delete(jobId);
        this.jobStatusMap.delete(jobId);
      }
    }

    // 没 job 需要刷新了，关闭 timer
    if (this.jobRefreshingPipelines.size === 0 && this.jobRefreshTimer) {
      clearInterval(this.jobRefreshTimer);
      this.jobRefreshTimer = undefined;
    }
  }

  dispose() {
    if (this.pipelineRefreshTimer) {
      clearInterval(this.pipelineRefreshTimer);
      this.pipelineRefreshTimer = undefined;
    }
    if (this.jobRefreshTimer) {
      clearInterval(this.jobRefreshTimer);
      this.jobRefreshTimer = undefined;
    }
    this._onDidChangeTreeData.dispose();
    this._onDidChangeSelectedRepo.dispose();
  }

  private handlePipelineStatusChanges(pipelines: GitLabPipeline[]) {
    for (const p of pipelines) {
      const prev = this.pipelineStatusMap.get(p.id);
      const curr = p.status;
      this.pipelineStatusMap.set(p.id, curr);

      // 第一次看到（没有 prev）就不提示，避免一打开就刷一堆
      if (!prev || prev === curr) continue;

      // 只在进入“结束状态”时提示，避免 running/pending 来回抖动
      if (!isFinishedStatus(curr)) continue;

      this.notifyPipelineStatusChange(p, prev);
    }
  }

  private notifyPipelineStatusChange(
    pipeline: GitLabPipeline,
    prevStatus: string
  ) {
    const curr = pipeline.status.toLowerCase();
    const msg = `Pipeline #${pipeline.id} ${prevStatus} → ${pipeline.status} (${pipeline.ref})`;

    if (curr === "success") {
      vscode.window.showInformationMessage(msg);
    } else if (curr === "failed") {
      vscode.window.showErrorMessage(msg);
    } else if (curr === "canceled" || curr === "cancelled") {
      vscode.window.showWarningMessage(msg);
    } else if (curr === "skipped" || curr === "manual") {
      vscode.window.showInformationMessage(msg);
    } else {
      vscode.window.showInformationMessage(msg);
    }
  }

  private handleJobStatusChanges(jobs: GitLabJob[], pipelineId: number) {
    for (const j of jobs) {
      const prev = this.jobStatusMap.get(j.id);
      const curr = j.status;
      this.jobStatusMap.set(j.id, curr);

      if (!prev || prev === curr) continue;

      // 一样，只在 job 进入结束状态时提示
      if (!isFinishedStatus(curr)) continue;

      this.notifyJobStatusChange(j, prev, pipelineId);
    }
  }

  private notifyJobStatusChange(
    job: GitLabJob,
    prevStatus: string,
    pipelineId: number
  ) {
    const curr = job.status.toLowerCase();
    const msg = `Job ${job.name} (#${job.id}, pipeline #${pipelineId}) ${prevStatus} → ${job.status}`;

    if (curr === "success") {
      vscode.window.showInformationMessage(msg);
    } else if (curr === "failed") {
      vscode.window.showErrorMessage(msg);
    } else if (curr === "canceled" || curr === "cancelled") {
      vscode.window.showWarningMessage(msg);
    } else if (curr === "skipped" || curr === "manual") {
      vscode.window.showInformationMessage(msg);
    } else {
      vscode.window.showInformationMessage(msg);
    }
  }
}

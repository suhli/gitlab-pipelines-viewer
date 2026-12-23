import '../protocol';
import type {
  BranchFilterMode,
  CustomScriptItem,
  GitLabJob,
  GitLabPipeline,
  JobLogChunk,
  JobLogSnapshot,
  ScriptPromptSpec
} from '../../core/types';
import { isFinishedStatus } from '../../core/constants';
import { isSafeExternalUrl } from '../../core/security';
import { parseAnsiText, stripAnsi, type AnsiLine } from '../../shared/ansi';
import { formatBytes, formatTimestamp, getStatusTone } from '../../shared/format';
import { formatTemplate, getMessages, resolveUiLocale, type Messages } from '../../shared/i18n';
import type { PanelStateSnapshot } from '../protocol';

type MainTab = 'pipelines' | 'scripts' | 'settings';

interface LogViewState {
  job: GitLabJob;
  rawChunks: Array<{ offset: number; nextOffset: number; text: string }>;
  earliestOffset: number;
  latestOffset: number;
  totalBytes: number;
  hasMoreBefore: boolean;
  truncatedHeadBytes: number;
  finished: boolean;
  loading: boolean;
  loadingEarlier: boolean;
  autoFollow: boolean;
  error: string | null;
}

interface ScriptEditorState {
  path: string;
  name: string;
  scope: 'global' | 'project';
  content: string;
  dirty: boolean;
  saving: boolean;
}

interface ModalState {
  title: string;
  body?: string;
  confirmLabel: string;
  cancelLabel: string;
  danger?: boolean;
  checkboxLabel?: string;
  checkboxDefault?: boolean;
  inputs?: Array<{ prompt: string; value: string; password?: boolean; placeholder?: string }>;
  onConfirm: (result: { checked: boolean; values: string[] }) => void | Promise<void>;
}

const MAX_RENDERED_LOG_LINES = 4000;

class GitLabPipelinesPanel {
  private readonly root: HTMLElement;
  private readonly panelInstanceId = `panel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

  private state: PanelStateSnapshot | null = null;
  private activeTab: MainTab = 'pipelines';
  private selectedKey: string | null = null;
  private loadingPipelineJobs = new Set<number>();
  private customBranchDraft = '';
  private logView: LogViewState | null = null;
  private scripts: CustomScriptItem[] = [];
  private scriptsWorkspaceName: string | undefined;
  private scriptEditor: ScriptEditorState | null = null;
  private modal: ModalState | null = null;
  private toast: { tone: 'info' | 'success' | 'warning' | 'error'; message: string } | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;

  // Settings form state
  private editingInstanceId: string | undefined;
  private formInstanceName = '';
  private formBaseUrl = '';
  private formToken = '';
  private formSessionOnly = false;
  private bindingInstanceId = '';
  private bindingProjectId = '';
  private bindingProjectPath = '';

  // Scroll preservation for main list & job log viewer
  private listScrollTop = 0;
  private logScrollTop = 0;
  private isProgrammaticLogScroll = false;

  constructor(root: HTMLElement) {
    this.root = root;
  }

  private msg(): Messages {
    const locale = resolveUiLocale(this.state?.settings.language, window.orca?.locale);
    return getMessages(locale);
  }

  async init(): Promise<void> {
    this.bindHostListeners();
    this.render();
    try {
      const snapshot = await window.orca.plugin.request('panel.attach', {
        panelId: this.panelInstanceId
      });
      this.applyStateSnapshot(snapshot);
      await this.loadScriptsList();
    } catch (err) {
      this.showToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  private bindHostListeners(): void {
    window.orca.on('theme', ({ colorScheme }) => {
      document.documentElement.classList.toggle('dark', colorScheme === 'dark');
      document.documentElement.classList.toggle('light', colorScheme === 'light');
    });

    window.orca.plugin.on('state.updated', (snapshot) => {
      this.applyStateSnapshot(snapshot);
    });

    window.orca.plugin.on('jobLog.updated', (snapshot) => {
      this.applyJobLogDelta(snapshot);
    });

    window.orca.plugin.on('scripts.updated', (payload) => {
      this.scripts = payload.scripts;
      this.scriptsWorkspaceName = payload.workspaceName;
      if (this.activeTab === 'scripts' && !this.scriptEditor) {
        this.render();
      }
    });

    window.orca.plugin.on('toast', (payload) => {
      this.showToast(payload.tone, payload.message);
    });

    const detach = () => {
      void window.orca.plugin
        .request('panel.detach', { panelId: this.panelInstanceId })
        .catch(() => undefined);
    };
    window.addEventListener('pagehide', detach);
    window.addEventListener('beforeunload', detach);
  }

  private applyStateSnapshot(snapshot: PanelStateSnapshot): void {
    const prevWsId = this.state?.workspace?.id;
    const prevRepoId = this.state?.selectedRepositoryId;
    const prevLang = this.state?.settings.language;
    this.state = snapshot;
    const workspaceChanged = prevWsId !== snapshot.workspace?.id;
    const repoChanged = prevRepoId !== snapshot.selectedRepositoryId;
    if (snapshot.branchFilter.mode === 'custom' && snapshot.branchFilter.branch) {
      this.customBranchDraft = snapshot.branchFilter.branch;
    } else if (workspaceChanged || repoChanged) {
      this.customBranchDraft = '';
    }
    if (!this.bindingInstanceId && snapshot.instances.length > 0) {
      this.bindingInstanceId = snapshot.binding?.instanceId ?? snapshot.instances[0].id;
    }
    if (workspaceChanged || repoChanged) {
      this.logView = null;
      this.selectedKey = null;
      this.bindingInstanceId = snapshot.binding?.instanceId ?? snapshot.instances[0]?.id ?? '';
      this.bindingProjectId = snapshot.binding ? String(snapshot.binding.projectId) : '';
      this.bindingProjectPath = snapshot.binding?.projectPath ?? '';
    }
    if (snapshot.secretsProtection === 'unavailable' && !this.editingInstanceId) {
      this.formSessionOnly = true;
    }
    // Avoid rebuilding the active Job Log or Script Editor DOM on background pipeline/job state polls
    if (
      !workspaceChanged &&
      !repoChanged &&
      prevLang === snapshot.settings.language &&
      (this.logView || this.scriptEditor)
    ) {
      return;
    }
    this.render();
  }

  private showToast(tone: 'info' | 'success' | 'warning' | 'error', message: string): void {
    this.toast = { tone, message };
    if (this.toastTimer) {clearTimeout(this.toastTimer);}
    this.toastTimer = setTimeout(() => {
      this.toast = null;
      this.renderToastOnly();
    }, 4000);
    this.renderToastOnly();
  }

  private renderToastOnly(): void {
    const existing = this.root.querySelector('.toast');
    if (existing) {existing.remove();}
    if (!this.toast) {return;}
    const node = el('div', { className: `toast ${this.toast.tone}` }, this.toast.message);
    this.root.appendChild(node);
  }

  private openExternalUrl(url: string): void {
    if (!isSafeExternalUrl(url)) {
      this.showToast('error', 'Refused to open unsafe URL.');
      return;
    }
    if (window.orca.shell?.openExternal) {
      void window.orca.shell.openExternal(url).catch((err: unknown) => {
        this.showToast('error', err instanceof Error ? err.message : String(err));
      });
    } else {
      this.showToast('warning', 'External browser opening is only available in Orca desktop.');
    }
  }

  private captureScroll(): void {
    const scrollEl = this.root.querySelector('.body-scroll') as HTMLElement | null;
    if (scrollEl) {
      this.listScrollTop = scrollEl.scrollTop;
    }
    const logEl = this.root.querySelector('.log-scroll') as HTMLElement | null;
    if (logEl) {
      this.logScrollTop = logEl.scrollTop;
    }
  }

  private restoreScroll(): void {
    const scrollEl = this.root.querySelector('.body-scroll') as HTMLElement | null;
    if (scrollEl) {
      scrollEl.scrollTop = this.listScrollTop;
    }
  }

  private render(): void {
    this.captureScroll();
    const m = this.msg();

    if (this.logView) {
      this.root.replaceChildren(this.renderJobLogView(m));
      this.appendModalAndToast();
      if (this.logView.autoFollow) {
        this.scrollLogToBottom();
      } else {
        this.setLogScrollTop(this.logScrollTop);
      }
      return;
    }

    if (this.scriptEditor) {
      this.root.replaceChildren(this.renderScriptEditorView(m));
      this.appendModalAndToast();
      return;
    }

    const fragment = document.createDocumentFragment();
    fragment.appendChild(this.renderTopBar(m));

    if (this.activeTab === 'pipelines') {
      fragment.appendChild(this.renderContextBar(m));
      fragment.appendChild(this.renderFilterBar(m));
      fragment.appendChild(this.renderPipelinesBody(m));
    } else if (this.activeTab === 'scripts') {
      fragment.appendChild(this.renderScriptsBody(m));
    } else {
      fragment.appendChild(this.renderSettingsBody(m));
    }

    this.root.replaceChildren(fragment);
    this.restoreScroll();
    this.appendModalAndToast();
  }

  private appendModalAndToast(): void {
    if (this.modal) {
      this.root.appendChild(this.renderModal(this.modal));
    }
    if (this.toast) {
      this.root.appendChild(
        el('div', { className: `toast ${this.toast.tone}` }, this.toast.message)
      );
    }
  }

  private renderTopBar(m: Messages): HTMLElement {
    const tabs = el('div', { className: 'tabs' });
    const tabDefs: Array<{ id: MainTab; label: string }> = [
      { id: 'pipelines', label: m.tabPipelines },
      { id: 'scripts', label: m.tabScripts },
      { id: 'settings', label: m.tabSettings }
    ];
    for (const tab of tabDefs) {
      const btn = el(
        'button',
        {
          className: `tab-btn${this.activeTab === tab.id ? ' active' : ''}`,
          type: 'button'
        },
        tab.label
      );
      btn.addEventListener('click', () => {
        this.activeTab = tab.id;
        if (tab.id === 'scripts') {
          void this.loadScriptsList();
        }
        this.render();
      });
      tabs.appendChild(btn);
    }

    const refreshBtn = el(
      'button',
      {
        className: 'btn ghost sm',
        type: 'button',
        title: m.refresh
      },
      '⟳'
    );
    refreshBtn.addEventListener('click', () => {
      if (this.activeTab === 'scripts') {
        void this.loadScriptsList();
      } else {
        void this.refreshPipelines();
      }
    });

    return el('div', { className: 'top-bar' }, tabs, refreshBtn);
  }

  private renderContextBar(m: Messages): HTMLElement {
    const ws = this.state?.workspace;
    const res = this.state?.resolution;
    const bar = el('div', { className: 'context-bar' });

    if (!ws) {
      bar.appendChild(el('div', { className: 'context-sub' }, m.noWorkspace));
      return bar;
    }

    const activeRepo = this.state?.repositories.find(
      (r) => r.id === this.state?.selectedRepositoryId
    );
    const isSubmodule = Boolean(activeRepo?.isSubmodule);
    const activeBranch = isSubmodule
      ? res?.currentBranch ?? null
      : res?.currentBranch ?? ws.branch;

    const topRow = el('div', { className: 'context-row' });
    topRow.appendChild(
      el(
        'div',
        {
          className: 'context-title',
          title: (isSubmodule && activeRepo ? activeRepo.path : ws.path) || ws.name
        },
        isSubmodule && activeRepo ? activeRepo.name : ws.name
      )
    );

    const badges = el('div', { className: 'context-badges' });
    if (isSubmodule) {
      badges.appendChild(el('span', { className: 'badge running' }, m.repoSubmodule));
    }
    if (ws.hostKind !== 'local') {
      badges.appendChild(
        el('span', { className: 'badge warning' }, `${m.remoteHostBadge} (${ws.hostKind})`)
      );
    } else if (activeBranch) {
      badges.appendChild(el('span', { className: 'badge' }, activeBranch));
    }
    if (badges.childElementCount > 0) {
      topRow.appendChild(badges);
    }
    bar.appendChild(topRow);

    if (res?.status === 'resolved') {
      const subRow = el('div', { className: 'context-row' });
      subRow.appendChild(
        el(
          'div',
          { className: 'context-sub', title: `${res.baseUrl} · ${res.projectPath}` },
          `${res.projectPath} (#${res.projectId})`
        )
      );
      if (res.webUrl) {
        const openBtn = el(
          'button',
          { className: 'btn ghost sm', type: 'button', title: m.openInBrowser },
          '↗'
        );
        const url = res.webUrl;
        openBtn.addEventListener('click', () => this.openExternalUrl(url));
        subRow.appendChild(openBtn);
      }
      bar.appendChild(subRow);
    }

    return bar;
  }

  private renderFilterBar(m: Messages): HTMLElement {
    const bar = el('div', { className: 'filter-bar' });
    const repos = this.state?.repositories ?? [];
    const selectedRepoId = this.state?.selectedRepositoryId ?? '';
    const activeRepo = repos.find((r) => r.id === selectedRepoId);

    if (repos.length > 1) {
      const repoSelect = el('select', {
        className: 'select repo-select',
        title: m.repoSelectLabel
      }) as HTMLSelectElement;
      for (const repo of repos) {
        const label = repo.isSubmodule
          ? `${repo.name} (${m.repoSubmodule})`
          : `${repo.name} (${m.repoMain})`;
        const opt = el('option', { value: repo.id }, label) as HTMLOptionElement;
        if (repo.id === selectedRepoId) {
          opt.selected = true;
        }
        repoSelect.appendChild(opt);
      }
      repoSelect.addEventListener('change', () => {
        void this.selectRepository(repoSelect.value);
      });
      bar.appendChild(repoSelect);
    }

    const mode = this.state?.branchFilter.mode ?? 'all';
    const currentBranch = activeRepo?.isSubmodule
      ? (this.state?.resolution.currentBranch ?? '')
      : (this.state?.resolution.currentBranch ?? this.state?.workspace?.branch ?? '');

    const select = el('select', { className: 'select' }) as HTMLSelectElement;
    const options: Array<{ value: BranchFilterMode; label: string }> = [
      { value: 'all', label: m.branchAll },
      {
        value: 'current',
        label: currentBranch ? `${m.branchCurrent} (${currentBranch})` : m.branchCurrent
      },
      { value: 'custom', label: m.branchCustom }
    ];
    for (const opt of options) {
      const o = el('option', { value: opt.value }, opt.label) as HTMLOptionElement;
      if (opt.value === mode) {o.selected = true;}
      select.appendChild(o);
    }
    select.addEventListener('change', () => {
      const nextMode = select.value as BranchFilterMode;
      if (nextMode === 'custom') {
        if (this.state) {
          this.state = {
            ...this.state,
            branchFilter: { mode: 'custom', branch: this.customBranchDraft }
          };
        }
        this.render();
      } else {
        void this.applyBranchFilter(nextMode);
      }
    });
    bar.appendChild(select);

    if (mode === 'custom') {
      const customRow = el('div', { className: 'filter-custom-row' });
      const input = el('input', {
        className: 'input',
        type: 'text',
        placeholder: m.branchPlaceholder,
        value: this.customBranchDraft
      }) as HTMLInputElement;
      input.addEventListener('input', () => {
        this.customBranchDraft = input.value;
      });
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          void this.applyBranchFilter('custom', this.customBranchDraft);
        }
      });
      const applyBtn = el('button', { className: 'btn sm', type: 'button' }, m.apply);
      applyBtn.addEventListener('click', () => {
        void this.applyBranchFilter('custom', this.customBranchDraft);
      });
      customRow.append(input, applyBtn);
      bar.appendChild(customRow);
    }

    return bar;
  }

  private renderPipelinesBody(m: Messages): HTMLElement {
    const container = el('div', { className: 'body-scroll' });
    const state = this.state;
    if (!state) {
      container.appendChild(el('div', { className: 'empty-state' }, m.loading));
      return container;
    }

    if (state.resolution.status === 'unconfigured') {
      const box = el('div', { className: 'empty-state' });
      box.appendChild(el('div', {}, state.resolution.message));
      if (state.resolution.reason !== 'no-workspace') {
        const cfgBtn = el('button', { className: 'btn primary', type: 'button' }, m.configureNow);
        cfgBtn.addEventListener('click', () => {
          this.prefillSettingsFromUnconfigured();
          this.activeTab = 'settings';
          this.render();
        });
        box.appendChild(cfgBtn);
      }
      container.appendChild(box);
      return container;
    }

    if (state.error) {
      const banner = el('div', { className: 'banner error' });
      banner.appendChild(el('div', {}, state.error.message));
      if (state.error.code === 'forbidden') {
        banner.appendChild(el('div', { className: 'context-sub' }, m.readOnlyHint));
      }
      const retryBtn = el('button', { className: 'btn sm', type: 'button' }, m.refresh);
      retryBtn.addEventListener('click', () => void this.refreshPipelines());
      banner.appendChild(el('div', {}, retryBtn));
      container.appendChild(banner);
    }

    if (state.loadingPipelines && state.pipelines.length === 0) {
      container.appendChild(el('div', { className: 'empty-state' }, m.loading));
      return container;
    }

    if (state.pipelines.length === 0) {
      container.appendChild(el('div', { className: 'empty-state' }, m.emptyPipelines));
      return container;
    }

    const expandedSet = new Set(state.expandedPipelineIds);
    const pendingSet = new Set(state.pendingMutations);
    const locale = resolveUiLocale(state.settings.language, window.orca?.locale);

    for (const pipeline of state.pipelines) {
      const isExpanded = expandedSet.has(pipeline.id);
      const isPending = pendingSet.has(`pipeline:${pipeline.id}`);
      const rowKey = `p:${pipeline.id}`;
      const finished = isFinishedStatus(pipeline.status);

      const row = el('div', {
        className: `tree-item${this.selectedKey === rowKey ? ' selected' : ''}`
      });
      row.addEventListener('click', () => {
        this.selectedKey = rowKey;
        void this.togglePipeline(pipeline.id, !isExpanded);
      });

      row.appendChild(el('span', { className: 'chevron' }, isExpanded ? '▾' : '▸'));
      row.appendChild(
        el('span', { className: `status-dot ${getStatusTone(pipeline.status)}` })
      );

      const main = el('div', { className: 'tree-main' });
      main.appendChild(
        el(
          'div',
          { className: 'tree-line-1' },
          el('span', { className: 'tree-title' }, `#${pipeline.id}`),
          el('span', { className: 'tree-status-tag' }, `[${pipeline.status}]`)
        )
      );
      main.appendChild(
        el(
          'div',
          { className: 'tree-meta', title: `${pipeline.ref} · ${pipeline.created_at}` },
          `${pipeline.ref} · ${formatTimestamp(pipeline.created_at, locale)}`
        )
      );
      row.appendChild(main);

      const actions = el('div', { className: 'row-actions' });
      if (finished) {
        const retryBtn = el(
          'button',
          {
            className: 'icon-action',
            type: 'button',
            title: m.retry,
            disabled: isPending
          },
          '↻'
        );
        retryBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          this.confirmPipelineAction('retry', pipeline);
        });
        actions.appendChild(retryBtn);
      } else {
        const cancelBtn = el(
          'button',
          {
            className: 'icon-action',
            type: 'button',
            title: m.cancel,
            disabled: isPending
          },
          '⏹'
        );
        cancelBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          this.confirmPipelineAction('cancel', pipeline);
        });
        actions.appendChild(cancelBtn);
      }

      const openBtn = el(
        'button',
        { className: 'icon-action', type: 'button', title: m.openInBrowser },
        '↗'
      );
      openBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.openExternalUrl(pipeline.web_url);
      });
      actions.appendChild(openBtn);
      row.appendChild(actions);

      container.appendChild(row);

      if (isExpanded) {
        const jobs = state.jobsByPipeline[pipeline.id];
        if (this.loadingPipelineJobs.has(pipeline.id) && !jobs) {
          container.appendChild(el('div', { className: 'jobs-loading' }, m.loadingJobs));
        } else if (!jobs || jobs.length === 0) {
          container.appendChild(el('div', { className: 'jobs-empty' }, m.emptyJobs));
        } else {
          for (const job of jobs) {
            container.appendChild(
              this.renderJobRow(pipeline.id, job, pendingSet.has(`job:${job.id}`), locale, m)
            );
          }
        }
      }
    }

    return container;
  }

  private renderJobRow(
    pipelineId: number,
    job: GitLabJob,
    isPending: boolean,
    locale: string,
    m: Messages
  ): HTMLElement {
    const rowKey = `j:${job.id}`;
    const finished = isFinishedStatus(job.status);

    const row = el('div', {
      className: `tree-item job-row${this.selectedKey === rowKey ? ' selected' : ''}`
    });
    row.addEventListener('click', () => {
      this.selectedKey = rowKey;
      void this.openJobLog(job);
    });

    row.appendChild(el('span', { className: `status-dot ${getStatusTone(job.status)}` }));

    const time = job.finished_at ?? job.started_at ?? job.created_at ?? '';
    const metaText = time ? `${job.stage} · ${formatTimestamp(time, locale)}` : job.stage;

    const main = el('div', { className: 'tree-main' });
    main.appendChild(
      el(
        'div',
        { className: 'tree-line-1' },
        el('span', { className: 'tree-title', title: job.name }, job.name),
        el('span', { className: 'tree-status-tag' }, `[${job.status}]`)
      )
    );
    main.appendChild(el('div', { className: 'tree-meta' }, metaText));
    row.appendChild(main);

    const actions = el('div', { className: 'row-actions' });
    if (finished) {
      const retryBtn = el(
        'button',
        { className: 'icon-action', type: 'button', title: m.retry, disabled: isPending },
        '↻'
      );
      retryBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.confirmJobAction('retry', pipelineId, job);
      });
      actions.appendChild(retryBtn);
    } else {
      const cancelBtn = el(
        'button',
        { className: 'icon-action', type: 'button', title: m.cancel, disabled: isPending },
        '⏹'
      );
      cancelBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.confirmJobAction('cancel', pipelineId, job);
      });
      actions.appendChild(cancelBtn);
    }

    const openBtn = el(
      'button',
      { className: 'icon-action', type: 'button', title: m.openInBrowser },
      '↗'
    );
    openBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.openExternalUrl(job.web_url);
    });
    actions.appendChild(openBtn);

    row.appendChild(actions);
    return row;
  }

  // ==================== Job Log Detail View ====================

  private async openJobLog(job: GitLabJob): Promise<void> {
    this.logView = {
      job,
      rawChunks: [],
      earliestOffset: 0,
      latestOffset: 0,
      totalBytes: 0,
      hasMoreBefore: false,
      truncatedHeadBytes: 0,
      finished: isFinishedStatus(job.status),
      loading: true,
      loadingEarlier: false,
      autoFollow: true,
      error: null
    };
    this.render();

    try {
      const snapshot = await window.orca.plugin.request('jobLog.open', { jobId: job.id });
      if (!this.logView || this.logView.job.id !== job.id) {return;}
      this.logView.job = snapshot.job;
      this.logView.rawChunks = snapshot.chunk.text
        ? [
            {
              offset: snapshot.chunk.offset,
              nextOffset: snapshot.chunk.nextOffset,
              text: snapshot.chunk.text
            }
          ]
        : [];
      this.logView.earliestOffset = snapshot.chunk.offset;
      this.logView.latestOffset = snapshot.chunk.nextOffset;
      this.logView.totalBytes = snapshot.chunk.totalBytes;
      this.logView.hasMoreBefore = snapshot.chunk.hasMoreBefore;
      this.logView.truncatedHeadBytes = snapshot.chunk.truncatedHeadBytes;
      this.logView.finished = snapshot.finished;
      this.logView.loading = false;
      this.render();
      this.scrollLogToBottom();
    } catch (err) {
      if (!this.logView || this.logView.job.id !== job.id) {return;}
      this.logView.loading = false;
      this.logView.error = err instanceof Error ? err.message : String(err);
      this.render();
    }
  }

  private applyJobLogDelta(snapshot: JobLogSnapshot): void {
    if (!this.logView || this.logView.job.id !== snapshot.job.id) {return;}
    const prevStatus = this.logView.job.status;
    const prevFinished = this.logView.finished;
    const prevTotalBytes = this.logView.totalBytes;

    this.logView.job = snapshot.job;
    this.logView.finished = snapshot.finished;
    this.logView.totalBytes = snapshot.chunk.totalBytes;
    this.logView.truncatedHeadBytes = snapshot.chunk.truncatedHeadBytes;

    const hasNewText = Boolean(
      snapshot.chunk.text && snapshot.chunk.nextOffset > this.logView.latestOffset
    );
    if (hasNewText) {
      this.logView.rawChunks.push({
        offset: snapshot.chunk.offset,
        nextOffset: snapshot.chunk.nextOffset,
        text: snapshot.chunk.text
      });
      this.logView.latestOffset = snapshot.chunk.nextOffset;
    }

    const changed =
      hasNewText ||
      prevStatus !== snapshot.job.status ||
      prevFinished !== snapshot.finished ||
      prevTotalBytes !== snapshot.chunk.totalBytes;

    if (changed) {
      this.render();
    }

    if (snapshot.chunk.hasMoreAfter) {
      void this.drainRemainingLogTail(snapshot.job.id);
    }
  }

  private async drainRemainingLogTail(jobId: number): Promise<void> {
    for (let i = 0; i < 8; i++) {
      if (!this.logView || this.logView.job.id !== jobId) {return;}
      const chunk = await window.orca.plugin.request('jobLog.readChunk', {
        jobId,
        offset: this.logView.latestOffset,
        direction: 'forward'
      });
      if (!this.logView || this.logView.job.id !== jobId) {return;}
      if (chunk.text && chunk.nextOffset > this.logView.latestOffset) {
        this.logView.rawChunks.push({
          offset: chunk.offset,
          nextOffset: chunk.nextOffset,
          text: chunk.text
        });
        this.logView.latestOffset = chunk.nextOffset;
        this.logView.totalBytes = chunk.totalBytes;
        this.render();
      }
      if (!chunk.hasMoreAfter || chunk.nextOffset <= chunk.offset) {
        break;
      }
    }
  }

  private async refreshJobLog(): Promise<void> {
    if (!this.logView) {return;}
    const jobId = this.logView.job.id;
    const sinceOffset = this.logView.latestOffset;
    try {
      const snapshot = await window.orca.plugin.request('jobLog.refresh', {
        jobId,
        sinceOffset
      });
      this.applyJobLogDelta(snapshot);
    } catch (err) {
      if (this.logView && this.logView.job.id === jobId) {
        this.logView.error = err instanceof Error ? err.message : String(err);
        this.render();
      }
    }
  }

  private async loadEarlierLogChunk(): Promise<void> {
    if (!this.logView || this.logView.loadingEarlier || !this.logView.hasMoreBefore) {return;}
    const jobId = this.logView.job.id;
    const prevEl = this.root.querySelector('.log-scroll') as HTMLElement | null;
    const prevScrollHeight = prevEl?.scrollHeight ?? 0;
    const prevScrollTop = prevEl?.scrollTop ?? 0;
    this.logView.loadingEarlier = true;
    this.render();

    try {
      const chunk: JobLogChunk = await window.orca.plugin.request('jobLog.readChunk', {
        jobId,
        offset: this.logView.earliestOffset,
        direction: 'backward'
      });
      if (!this.logView || this.logView.job.id !== jobId) {return;}
      if (chunk.text) {
        this.logView.rawChunks.unshift({
          offset: chunk.offset,
          nextOffset: chunk.nextOffset,
          text: chunk.text
        });
      }
      this.logView.earliestOffset = chunk.offset;
      this.logView.hasMoreBefore = chunk.hasMoreBefore;
      this.logView.loadingEarlier = false;
      this.logView.autoFollow = false;
      this.render();
      const nextEl = this.root.querySelector('.log-scroll') as HTMLElement | null;
      if (nextEl) {
        const delta = Math.max(0, nextEl.scrollHeight - prevScrollHeight);
        this.setLogScrollTop(prevScrollTop + delta);
      }
    } catch (err) {
      if (this.logView && this.logView.job.id === jobId) {
        this.logView.loadingEarlier = false;
        this.showToast('error', err instanceof Error ? err.message : String(err));
        this.render();
      }
    }
  }

  private closeJobLog(): void {
    const jobId = this.logView?.job.id;
    this.logView = null;
    void window.orca.plugin.request('jobLog.close', { jobId }).catch(() => undefined);
    this.render();
  }

  private renderJobLogView(m: Messages): HTMLElement {
    const lv = this.logView!;
    const wrap = el('div', { className: 'detail-view' });

    const header = el('div', { className: 'detail-header' });
    const row1 = el('div', { className: 'detail-header-row' });

    const backBtn = el('button', { className: 'btn sm', type: 'button' }, `← ${m.back}`);
    backBtn.addEventListener('click', () => this.closeJobLog());

    const title = el(
      'div',
      { className: 'detail-title', title: `#${lv.job.id} ${lv.job.name}` },
      el('span', { className: `status-dot ${getStatusTone(lv.job.status)}` }),
      el('span', {}, `#${lv.job.id} · ${lv.job.name}`)
    );

    const statusBadge = el(
      'span',
      { className: `badge ${lv.finished ? '' : 'running'}` },
      lv.job.status
    );

    row1.append(backBtn, title, statusBadge);
    header.appendChild(row1);

    const tools = el('div', { className: 'detail-tools' });
    const refreshBtn = el('button', { className: 'btn sm', type: 'button' }, `⟳ ${m.refresh}`);
    refreshBtn.addEventListener('click', () => void this.refreshJobLog());

    const copyBtn = el('button', { className: 'btn sm', type: 'button' }, m.copy);
    copyBtn.addEventListener('click', async () => {
      const fullText = stripAnsi(lv.rawChunks.map((c) => c.text).join(''));
      try {
        await navigator.clipboard.writeText(fullText);
        this.showToast('success', m.copied);
      } catch {
        this.showToast('error', 'Clipboard copy failed.');
      }
    });

    const followBtn = el(
      'button',
      { className: `btn sm${lv.autoFollow ? ' primary' : ''}`, type: 'button' },
      lv.autoFollow ? m.followTail : m.followingPaused
    );
    followBtn.addEventListener('click', () => {
      lv.autoFollow = !lv.autoFollow;
      this.render();
      if (lv.autoFollow) {this.scrollLogToBottom();}
    });

    const browserBtn = el(
      'button',
      { className: 'btn sm', type: 'button' },
      `↗ ${m.openInBrowser}`
    );
    browserBtn.addEventListener('click', () => this.openExternalUrl(lv.job.web_url));

    tools.append(
      refreshBtn,
      copyBtn,
      followBtn,
      browserBtn,
      el('span', { className: 'context-sub' }, formatBytes(lv.totalBytes))
    );
    header.appendChild(tools);
    wrap.appendChild(header);

    if (lv.error) {
      wrap.appendChild(el('div', { className: 'banner error' }, lv.error));
    }

    if (lv.truncatedHeadBytes > 0) {
      wrap.appendChild(
        el(
          'div',
          { className: 'banner warning' },
          `${m.truncatedLogNotice} (${formatBytes(lv.truncatedHeadBytes)})`
        )
      );
    }

    const logScroll = el('div', { className: 'log-scroll' });
    logScroll.addEventListener('scroll', () => {
      if (this.isProgrammaticLogScroll) {return;}
      this.logScrollTop = logScroll.scrollTop;
      if (logScroll.scrollHeight <= logScroll.clientHeight) {return;}
      const distanceFromBottom =
        logScroll.scrollHeight - logScroll.scrollTop - logScroll.clientHeight;
      if (distanceFromBottom > 36 && lv.autoFollow) {
        lv.autoFollow = false;
        this.updateFollowUiOnly(m);
      } else if (distanceFromBottom <= 8 && !lv.autoFollow) {
        lv.autoFollow = true;
        this.updateFollowUiOnly(m);
      }
    });

    if (lv.hasMoreBefore) {
      const loadEarlierBtn = el(
        'button',
        { className: 'btn sm', type: 'button', disabled: lv.loadingEarlier },
        lv.loadingEarlier
          ? m.loading
          : `${m.loadEarlier} (${formatBytes(lv.earliestOffset)} remaining)`
      );
      loadEarlierBtn.addEventListener('click', () => void this.loadEarlierLogChunk());
      logScroll.appendChild(el('div', { className: 'log-load-earlier' }, loadEarlierBtn));
    }

    if (lv.loading) {
      logScroll.appendChild(el('div', { className: 'context-sub' }, m.loading));
    } else {
      const combinedText = lv.rawChunks.map((c) => c.text).join('');
      if (!combinedText) {
        logScroll.appendChild(el('div', { className: 'context-sub' }, m.emptyLog));
      } else {
        const parsed = parseAnsiText(combinedText);
        const visibleLines =
          parsed.lines.length > MAX_RENDERED_LOG_LINES
            ? parsed.lines.slice(parsed.lines.length - MAX_RENDERED_LOG_LINES)
            : parsed.lines;
        logScroll.appendChild(renderAnsiLinesSafe(visibleLines));
      }
    }

    wrap.appendChild(logScroll);

    const followPill = el(
      'button',
      {
        className: 'btn sm primary log-follow-pill',
        type: 'button'
      },
      `↓ ${m.followTail}`
    );
    followPill.style.display = lv.autoFollow ? 'none' : 'inline-flex';
    followPill.addEventListener('click', () => {
      lv.autoFollow = true;
      this.updateFollowUiOnly(m);
      this.scrollLogToBottom();
    });
    wrap.appendChild(followPill);
    return wrap;
  }

  private updateFollowUiOnly(m: Messages): void {
    const lv = this.logView;
    if (!lv) {return;}
    const tools = this.root.querySelector('.detail-tools');
    if (tools) {
      const btns = tools.querySelectorAll('button');
      const followBtn = btns[2];
      if (followBtn) {
        followBtn.className = `btn sm${lv.autoFollow ? ' primary' : ''}`;
        followBtn.textContent = lv.autoFollow ? m.followTail : m.followingPaused;
      }
    }
    const pill = this.root.querySelector('.log-follow-pill') as HTMLElement | null;
    if (pill) {
      pill.style.display = lv.autoFollow ? 'none' : 'inline-flex';
    }
  }

  private setLogScrollTop(top: number): void {
    const apply = () => {
      const elScroll = this.root.querySelector('.log-scroll') as HTMLElement | null;
      if (!elScroll) {return;}
      this.isProgrammaticLogScroll = true;
      elScroll.scrollTop = top;
      this.logScrollTop = elScroll.scrollTop;
      requestAnimationFrame(() => {
        this.isProgrammaticLogScroll = false;
      });
    };
    apply();
  }

  private scrollLogToBottom(): void {
    const apply = () => {
      const elScroll = this.root.querySelector('.log-scroll') as HTMLElement | null;
      if (!elScroll) {return;}
      this.isProgrammaticLogScroll = true;
      elScroll.scrollTop = elScroll.scrollHeight;
      this.logScrollTop = elScroll.scrollTop;
    };
    apply();
    requestAnimationFrame(() => {
      apply();
      requestAnimationFrame(() => {
        this.isProgrammaticLogScroll = false;
      });
    });
  }

  // ==================== Scripts Tab ====================

  private async loadScriptsList(): Promise<void> {
    try {
      const res = await window.orca.plugin.request('scripts.list', {});
      this.scripts = res.scripts;
      this.scriptsWorkspaceName = res.workspaceName;
      if (this.activeTab === 'scripts' && !this.scriptEditor) {
        this.render();
      }
    } catch (err) {
      this.showToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  private renderScriptsBody(m: Messages): HTMLElement {
    const container = el('div', { className: 'body-scroll' });
    const actionsRow = el('div', { className: 'section' });
    const btnBar = el('div', { className: 'detail-tools' });

    const newGlobalBtn = el('button', { className: 'btn sm primary', type: 'button' }, m.newGlobalScript);
    newGlobalBtn.addEventListener('click', () => this.promptCreateScript('global'));

    const newProjectBtn = el(
      'button',
      {
        className: 'btn sm',
        type: 'button',
        disabled: !this.state?.workspace
      },
      m.newProjectScript
    );
    newProjectBtn.addEventListener('click', () => this.promptCreateScript('project'));

    btnBar.append(newGlobalBtn, newProjectBtn);
    actionsRow.appendChild(btnBar);
    container.appendChild(actionsRow);

    const globals = this.scripts.filter((s) => s.scope === 'global');
    const projects = this.scripts.filter((s) => s.scope === 'project');

    if (globals.length === 0 && projects.length === 0) {
      container.appendChild(el('div', { className: 'empty-state' }, m.noScripts));
      return container;
    }

    if (globals.length > 0) {
      container.appendChild(this.renderScriptGroup(m.scriptsGlobal, globals, m));
    }
    if (projects.length > 0) {
      const label = this.scriptsWorkspaceName
        ? `${m.scriptsProject} (${this.scriptsWorkspaceName})`
        : m.scriptsProject;
      container.appendChild(this.renderScriptGroup(label, projects, m));
    }

    return container;
  }

  private renderScriptGroup(title: string, items: CustomScriptItem[], m: Messages): HTMLElement {
    const sec = el('div', { className: 'section' });
    sec.appendChild(el('div', { className: 'section-title' }, title));

    for (const script of items) {
      const row = el('div', { className: 'tree-item' });
      const main = el('div', { className: 'tree-main' });
      main.appendChild(
        el(
          'div',
          { className: 'tree-line-1' },
          el('span', { className: 'tree-title' }, script.name),
          script.trusted ? el('span', { className: 'badge success' }, 'trusted') : el('span', {})
        )
      );
      main.appendChild(el('div', { className: 'tree-meta', title: script.path }, script.path));
      row.appendChild(main);

      const editBtn = el('button', { className: 'btn sm ghost', type: 'button' }, m.editScript);
      editBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        void this.openScriptEditor(script);
      });

      const runBtn = el('button', { className: 'btn sm', type: 'button' }, `▶ ${m.runScript}`);
      runBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.initiateScriptRun(script);
      });

      row.append(editBtn, runBtn);
      row.addEventListener('click', () => void this.openScriptEditor(script));
      sec.appendChild(row);
    }

    return sec;
  }

  private promptCreateScript(scope: 'global' | 'project'): void {
    const m = this.msg();
    this.modal = {
      title: scope === 'global' ? m.newGlobalScript : m.newProjectScript,
      confirmLabel: m.confirmOk,
      cancelLabel: m.confirmCancel,
      inputs: [{ prompt: m.scriptNamePrompt, value: '', placeholder: 'my-script' }],
      onConfirm: async ({ values }) => {
        const name = values[0]?.trim();
        if (!name) {return;}
        try {
          const res = await window.orca.plugin.request('scripts.create', { scope, name });
          this.scripts = res.scripts;
          const created = res.scripts.find((s) => s.path === res.path);
          if (created) {
            await this.openScriptEditor(created);
          } else {
            this.render();
          }
        } catch (err) {
          this.showToast('error', err instanceof Error ? err.message : String(err));
        }
      }
    };
    this.render();
  }

  private async openScriptEditor(script: CustomScriptItem): Promise<void> {
    try {
      const data = await window.orca.plugin.request('scripts.read', { path: script.path });
      this.scriptEditor = {
        path: data.path,
        name: script.name,
        scope: script.scope,
        content: data.content,
        dirty: false,
        saving: false
      };
      this.render();
    } catch (err) {
      this.showToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  private renderScriptEditorView(m: Messages): HTMLElement {
    const ed = this.scriptEditor!;
    const wrap = el('div', { className: 'detail-view' });

    const header = el('div', { className: 'detail-header' });
    const row1 = el('div', { className: 'detail-header-row' });

    const backBtn = el('button', { className: 'btn sm', type: 'button' }, `← ${m.back}`);
    backBtn.addEventListener('click', () => {
      this.scriptEditor = null;
      this.render();
    });

    const title = el('div', { className: 'detail-title', title: ed.path }, `${ed.name}${ed.dirty ? ' *' : ''}`);
    row1.append(backBtn, title);
    header.appendChild(row1);

    const tools = el('div', { className: 'detail-tools' });
    const saveBtn = el(
      'button',
      { className: 'btn sm primary', type: 'button', disabled: ed.saving || !ed.dirty },
      m.saveScript
    );
    saveBtn.addEventListener('click', async () => {
      ed.saving = true;
      this.render();
      try {
        const res = await window.orca.plugin.request('scripts.save', {
          path: ed.path,
          content: ed.content
        });
        this.scripts = res.scripts;
        ed.dirty = false;
        ed.saving = false;
        this.showToast('success', m.saved);
        this.render();
      } catch (err) {
        ed.saving = false;
        this.showToast('error', err instanceof Error ? err.message : String(err));
        this.render();
      }
    });

    const runBtn = el('button', { className: 'btn sm', type: 'button' }, `▶ ${m.runScript}`);
    runBtn.addEventListener('click', () => {
      const current = this.scripts.find((s) => s.path === ed.path) ?? {
        name: ed.name,
        path: ed.path,
        scope: ed.scope,
        sha256: '',
        trusted: false
      };
      this.initiateScriptRun(current);
    });

    const copyBtn = el('button', { className: 'btn sm', type: 'button' }, m.copyPath);
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(ed.path);
        this.showToast('success', m.copied);
      } catch {
        this.showToast('error', 'Clipboard copy failed.');
      }
    });

    tools.append(saveBtn, runBtn, copyBtn);
    header.appendChild(tools);
    wrap.appendChild(header);

    const area = el('div', { className: 'script-editor-area' });
    const textarea = el('textarea', { className: 'textarea' }) as HTMLTextAreaElement;
    textarea.value = ed.content;
    textarea.addEventListener('input', () => {
      ed.content = textarea.value;
      if (!ed.dirty) {
        ed.dirty = true;
        saveBtn.disabled = false;
        title.textContent = `${ed.name} *`;
      }
    });
    area.appendChild(textarea);
    wrap.appendChild(area);
    return wrap;
  }

  private initiateScriptRun(script: CustomScriptItem): void {
    const m = this.msg();
    if (script.trusted) {
      void this.prepareAndPromptScript(script, false);
      return;
    }

    this.modal = {
      title: `${m.scriptPermissionTitle}: ${script.name}`,
      body: `${m.scriptPermissionBody}\n\n${script.path}`,
      confirmLabel: m.scriptRunProceed,
      cancelLabel: m.confirmCancel,
      checkboxLabel: m.scriptTrustRemember,
      checkboxDefault: true,
      onConfirm: async ({ checked }) => {
        await this.prepareAndPromptScript(script, checked);
      }
    };
    this.render();
  }

  private async prepareAndPromptScript(
    script: CustomScriptItem,
    rememberTrust: boolean
  ): Promise<void> {
    try {
      const spec = await window.orca.plugin.request('scripts.prepareRun', {
        path: script.path,
        scope: script.scope,
        rememberTrust
      });
      await this.loadScriptsList();
      await this.collectScriptPromptsAndExecute(script.name, spec);
    } catch (err) {
      this.showToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  private async collectScriptPromptsAndExecute(
    scriptName: string,
    spec: ScriptPromptSpec
  ): Promise<void> {
    const m = this.msg();
    const needsModal = Boolean(spec.confirmPrompt) || spec.inputFields.length > 0;
    if (!needsModal) {
      await this.executeScriptNow(spec, false, []);
      return;
    }

    this.modal = {
      title: scriptName,
      body: spec.confirmPrompt,
      confirmLabel: m.scriptRunProceed,
      cancelLabel: m.confirmCancel,
      inputs: spec.inputFields.map((f) => ({
        prompt: f.prompt,
        value: f.default ?? '',
        password: f.password
      })),
      onConfirm: async ({ values }) => {
        await this.executeScriptNow(spec, Boolean(spec.confirmPrompt), values);
      }
    };
    this.render();
  }

  private async executeScriptNow(
    spec: ScriptPromptSpec,
    confirmed: boolean,
    inputValues: string[]
  ): Promise<void> {
    try {
      const result = await window.orca.plugin.request('scripts.execute', {
        path: spec.scriptPath,
        scope: spec.scope,
        confirmed,
        inputValues
      });
      if (result.ok) {
        this.showToast('success', 'Script completed.');
      } else {
        this.showToast('error', result.message || 'Script failed.');
      }
    } catch (err) {
      this.showToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  // ==================== Settings Tab ====================

  private prefillSettingsFromUnconfigured(): void {
    const res = this.state?.resolution;
    if (!res || res.status !== 'unconfigured') {return;}
    if (res.reason === 'no-matching-instance' && res.detectedHost) {
      this.editingInstanceId = undefined;
      this.formInstanceName = res.detectedHost;
      this.formBaseUrl = `https://${res.detectedHost}`;
      this.formToken = '';
    } else if (res.reason === 'missing-token' && this.state?.instances.length) {
      const target =
        this.state.instances.find((i) => {
          try {
            return new URL(i.baseUrl).hostname === res.detectedHost;
          } catch {
            return false;
          }
        }) ?? this.state.instances[0];
      this.editingInstanceId = target.id;
      this.formInstanceName = target.name;
      this.formBaseUrl = target.baseUrl;
      this.formToken = '';
    }
  }

  private renderSettingsBody(m: Messages): HTMLElement {
    const container = el('div', { className: 'body-scroll' });
    const state = this.state;
    if (!state) {return container;}

    // 1. Language selector
    const langSec = el('div', { className: 'section' });
    const langCard = el('div', { className: 'card' });
    const langField = el('div', { className: 'field' });
    langField.appendChild(el('label', {}, m.settingsLanguage));
    const langSelect = el('select', { className: 'select' }) as HTMLSelectElement;
    for (const [val, label] of [
      ['auto', m.settingsAuto],
      ['en', 'English'],
      ['zh', '中文']
    ] as const) {
      const opt = el('option', { value: val }, label) as HTMLOptionElement;
      if (state.settings.language === val) {opt.selected = true;}
      langSelect.appendChild(opt);
    }
    langSelect.addEventListener('change', async () => {
      try {
        const next = await window.orca.plugin.request('settings.setLanguage', {
          language: langSelect.value as 'auto' | 'en' | 'zh'
        });
        this.applyStateSnapshot(next);
      } catch (err) {
        this.showToast('error', err instanceof Error ? err.message : String(err));
      }
    });
    langField.appendChild(langSelect);
    langCard.appendChild(langField);
    langSec.appendChild(langCard);
    container.appendChild(langSec);

    // 2. GitLab Instances & Tokens
    const instSec = el('div', { className: 'section' });
    instSec.appendChild(el('div', { className: 'section-title' }, m.settingsInstances));

    if (state.secretsProtection === 'unavailable') {
      instSec.appendChild(el('div', { className: 'banner warning' }, m.settingsSecretsUnavailable));
    }

    for (const inst of state.instances) {
      const card = el('div', { className: 'card' });
      const row = el('div', { className: 'context-row' });
      row.appendChild(el('div', { className: 'context-title' }, inst.name));
      const tokenBadgeClass =
        inst.tokenStorage === 'os-keyring'
          ? 'badge success'
          : inst.tokenStorage === 'session-memory'
            ? 'badge warning'
            : 'badge danger';
      const tokenBadgeText =
        inst.tokenStorage === 'os-keyring'
          ? m.settingsTokenSaved
          : inst.tokenStorage === 'session-memory'
            ? m.settingsTokenSession
            : m.settingsTokenMissing;
      row.appendChild(el('span', { className: tokenBadgeClass }, tokenBadgeText));
      card.appendChild(row);
      card.appendChild(el('div', { className: 'context-sub' }, inst.baseUrl));

      const btns = el('div', { className: 'detail-tools' });
      const editBtn = el('button', { className: 'btn sm', type: 'button' }, m.editScript);
      editBtn.addEventListener('click', () => {
        this.editingInstanceId = inst.id;
        this.formInstanceName = inst.name;
        this.formBaseUrl = inst.baseUrl;
        this.formToken = '';
        this.formSessionOnly =
          inst.tokenStorage === 'session-memory' || state.secretsProtection === 'unavailable';
        this.render();
      });
      btns.appendChild(editBtn);

      if (inst.hasToken) {
        const clearTokBtn = el('button', { className: 'btn sm', type: 'button' }, m.settingsClearToken);
        clearTokBtn.addEventListener('click', async () => {
          try {
            const res = await window.orca.plugin.request('settings.clearToken', { id: inst.id });
            this.applyStateSnapshot(res.state);
          } catch (err) {
            this.showToast('error', err instanceof Error ? err.message : String(err));
          }
        });
        btns.appendChild(clearTokBtn);
      }

      if (inst.id !== 'default') {
        const delBtn = el('button', { className: 'btn sm danger', type: 'button' }, m.settingsDeleteInstance);
        delBtn.addEventListener('click', async () => {
          try {
            const res = await window.orca.plugin.request('settings.deleteInstance', { id: inst.id });
            this.applyStateSnapshot(res.state);
          } catch (err) {
            this.showToast('error', err instanceof Error ? err.message : String(err));
          }
        });
        btns.appendChild(delBtn);
      }

      card.appendChild(btns);
      instSec.appendChild(card);
    }

    // Add / Edit Instance Form
    const formCard = el('div', { className: 'card' });
    formCard.appendChild(
      el(
        'div',
        { className: 'context-title' },
        this.editingInstanceId ? `${m.settingsAddInstance} (${this.editingInstanceId})` : m.settingsAddInstance
      )
    );

    const nameInput = el('input', {
      className: 'input',
      type: 'text',
      placeholder: 'Company GitLab',
      value: this.formInstanceName
    }) as HTMLInputElement;
    nameInput.addEventListener('input', () => (this.formInstanceName = nameInput.value));

    const urlInput = el('input', {
      className: 'input',
      type: 'text',
      placeholder: 'https://gitlab.example.com',
      value: this.formBaseUrl
    }) as HTMLInputElement;
    urlInput.addEventListener('input', () => (this.formBaseUrl = urlInput.value));

    const tokenInput = el('input', {
      className: 'input',
      type: 'password',
      placeholder: 'glpat-...',
      value: this.formToken
    }) as HTMLInputElement;
    tokenInput.addEventListener('input', () => (this.formToken = tokenInput.value));

    const sessionCheckbox = el('input', { type: 'checkbox' }) as HTMLInputElement;
    sessionCheckbox.checked = this.formSessionOnly;
    sessionCheckbox.addEventListener('change', () => {
      this.formSessionOnly = sessionCheckbox.checked;
    });
    const sessionRow = el(
      'label',
      { className: 'checkbox-row' },
      sessionCheckbox,
      el('span', {}, m.settingsSessionOnly)
    );

    const saveInstBtn = el('button', { className: 'btn primary sm', type: 'button' }, m.settingsSaveInstance);
    saveInstBtn.addEventListener('click', async () => {
      try {
        const res = await window.orca.plugin.request('settings.saveInstance', {
          id: this.editingInstanceId,
          name: this.formInstanceName,
          baseUrl: this.formBaseUrl,
          token: this.formToken || undefined,
          sessionOnly: this.formSessionOnly
        });
        this.editingInstanceId = undefined;
        this.formInstanceName = '';
        this.formBaseUrl = '';
        this.formToken = '';
        this.applyStateSnapshot(res.state);
        this.showToast('success', m.saved);
      } catch (err) {
        this.showToast('error', err instanceof Error ? err.message : String(err));
      }
    });

    formCard.append(
      fieldBox(m.settingsInstanceName, nameInput),
      fieldBox(m.settingsBaseUrl, urlInput),
      fieldBox(m.settingsToken, tokenInput),
      sessionRow,
      el('div', { className: 'detail-tools' }, saveInstBtn)
    );
    instSec.appendChild(formCard);
    container.appendChild(instSec);

    // 3. Workspace Manual Binding
    if (state.workspace) {
      const bindSec = el('div', { className: 'section' });
      bindSec.appendChild(el('div', { className: 'section-title' }, m.settingsBindingTitle));
      const bindCard = el('div', { className: 'card' });
      bindCard.appendChild(el('div', { className: 'context-sub' }, m.settingsBindingDesc));

      const instSelect = el('select', { className: 'select' }) as HTMLSelectElement;
      for (const inst of state.instances) {
        const opt = el('option', { value: inst.id }, `${inst.name} (${inst.baseUrl})`) as HTMLOptionElement;
        if (inst.id === (this.bindingInstanceId || state.binding?.instanceId)) {
          opt.selected = true;
        }
        instSelect.appendChild(opt);
      }
      instSelect.addEventListener('change', () => {
        this.bindingInstanceId = instSelect.value;
      });

      const projIdInput = el('input', {
        className: 'input',
        type: 'number',
        placeholder: '12345',
        value: this.bindingProjectId
      }) as HTMLInputElement;
      projIdInput.addEventListener('input', () => {
        this.bindingProjectId = projIdInput.value;
      });

      const projPathInput = el('input', {
        className: 'input',
        type: 'text',
        placeholder: 'group/subgroup/project (optional)',
        value: this.bindingProjectPath
      }) as HTMLInputElement;
      projPathInput.addEventListener('input', () => {
        this.bindingProjectPath = projPathInput.value;
      });

      const bindBtns = el('div', { className: 'detail-tools' });
      const saveBindBtn = el('button', { className: 'btn primary sm', type: 'button' }, m.settingsSaveBinding);
      saveBindBtn.addEventListener('click', async () => {
        const projectId = Number.parseInt(this.bindingProjectId, 10);
        if (!Number.isInteger(projectId) || projectId <= 0) {
          this.showToast('error', 'Project ID must be a positive integer.');
          return;
        }
        try {
          const next = await window.orca.plugin.request('settings.saveBinding', {
            instanceId: this.bindingInstanceId || state.instances[0]?.id || 'default',
            projectId,
            projectPath: this.bindingProjectPath || undefined
          });
          this.applyStateSnapshot(next);
          this.showToast('success', m.saved);
        } catch (err) {
          this.showToast('error', err instanceof Error ? err.message : String(err));
        }
      });
      bindBtns.appendChild(saveBindBtn);

      if (state.binding) {
        const clearBindBtn = el('button', { className: 'btn sm danger', type: 'button' }, m.settingsClearBinding);
        clearBindBtn.addEventListener('click', async () => {
          try {
            const next = await window.orca.plugin.request('settings.clearBinding', {});
            this.bindingProjectId = '';
            this.bindingProjectPath = '';
            this.applyStateSnapshot(next);
          } catch (err) {
            this.showToast('error', err instanceof Error ? err.message : String(err));
          }
        });
        bindBtns.appendChild(clearBindBtn);
      }

      bindCard.append(
        fieldBox(m.settingsInstances, instSelect),
        fieldBox(m.settingsProjectId, projIdInput),
        fieldBox(m.projectLabel, projPathInput),
        bindBtns
      );
      bindSec.appendChild(bindCard);
      container.appendChild(bindSec);
    }

    return container;
  }

  // ==================== Actions & Modals ====================

  private async refreshPipelines(): Promise<void> {
    try {
      const next = await window.orca.plugin.request('pipelines.refresh', { force: true });
      this.applyStateSnapshot(next);
    } catch (err) {
      this.showToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  private async selectRepository(repositoryId: string): Promise<void> {
    try {
      const next = await window.orca.plugin.request('pipelines.selectRepository', {
        repositoryId
      });
      this.applyStateSnapshot(next);
    } catch (err) {
      this.showToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  private async applyBranchFilter(mode: BranchFilterMode, branch?: string): Promise<void> {
    try {
      const next = await window.orca.plugin.request('pipelines.setBranchFilter', {
        mode,
        branch: branch?.trim() || undefined
      });
      this.applyStateSnapshot(next);
    } catch (err) {
      this.showToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  private async togglePipeline(pipelineId: number, expand: boolean): Promise<void> {
    if (!expand) {
      try {
        await window.orca.plugin.request('pipelines.collapse', { pipelineId });
      } catch (err) {
        this.showToast('error', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    this.loadingPipelineJobs.add(pipelineId);
    this.render();
    try {
      await window.orca.plugin.request('pipelines.expand', { pipelineId });
    } catch (err) {
      this.showToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      this.loadingPipelineJobs.delete(pipelineId);
      this.render();
    }
  }

  private confirmPipelineAction(action: 'retry' | 'cancel', pipeline: GitLabPipeline): void {
    const m = this.msg();
    const prompt = formatTemplate(
      action === 'retry' ? m.confirmRetryPipeline : m.confirmCancelPipeline,
      { id: pipeline.id }
    );
    this.modal = {
      title: action === 'retry' ? m.retry : m.cancel,
      body: prompt,
      confirmLabel: m.confirmOk,
      cancelLabel: m.confirmCancel,
      danger: action === 'cancel',
      onConfirm: async () => {
        try {
          if (action === 'retry') {
            await window.orca.plugin.request('pipelines.retry', { pipelineId: pipeline.id });
          } else {
            await window.orca.plugin.request('pipelines.cancel', { pipelineId: pipeline.id });
          }
          this.showToast('success', `${action === 'retry' ? 'Retried' : 'Canceled'} pipeline #${pipeline.id}`);
        } catch (err) {
          this.showToast('error', err instanceof Error ? err.message : String(err));
        }
      }
    };
    this.render();
  }

  private confirmJobAction(action: 'retry' | 'cancel', pipelineId: number, job: GitLabJob): void {
    const m = this.msg();
    const prompt = formatTemplate(
      action === 'retry' ? m.confirmRetryJob : m.confirmCancelJob,
      { id: job.id, name: job.name }
    );
    this.modal = {
      title: action === 'retry' ? m.retry : m.cancel,
      body: prompt,
      confirmLabel: m.confirmOk,
      cancelLabel: m.confirmCancel,
      danger: action === 'cancel',
      onConfirm: async () => {
        try {
          if (action === 'retry') {
            await window.orca.plugin.request('jobs.retry', { pipelineId, jobId: job.id });
          } else {
            await window.orca.plugin.request('jobs.cancel', { pipelineId, jobId: job.id });
          }
          this.showToast('success', `${action === 'retry' ? 'Retried' : 'Canceled'} job #${job.id}`);
        } catch (err) {
          this.showToast('error', err instanceof Error ? err.message : String(err));
        }
      }
    };
    this.render();
  }

  private renderModal(modal: ModalState): HTMLElement {
    const backdrop = el('div', { className: 'modal-backdrop' });
    const card = el('div', { className: 'modal-card' });
    card.appendChild(el('div', { className: 'modal-title' }, modal.title));

    if (modal.body) {
      const bodyEl = el('div', { className: 'context-sub' });
      bodyEl.style.whiteSpace = 'pre-wrap';
      bodyEl.textContent = modal.body;
      card.appendChild(bodyEl);
    }

    const inputEls: HTMLInputElement[] = [];
    if (modal.inputs && modal.inputs.length > 0) {
      for (const spec of modal.inputs) {
        const inp = el('input', {
          className: 'input',
          type: spec.password ? 'password' : 'text',
          placeholder: spec.placeholder ?? '',
          value: spec.value
        }) as HTMLInputElement;
        inputEls.push(inp);
        card.appendChild(fieldBox(spec.prompt, inp));
      }
    }

    let checkboxEl: HTMLInputElement | null = null;
    if (modal.checkboxLabel) {
      checkboxEl = el('input', { type: 'checkbox' }) as HTMLInputElement;
      checkboxEl.checked = Boolean(modal.checkboxDefault);
      card.appendChild(
        el('label', { className: 'checkbox-row' }, checkboxEl, el('span', {}, modal.checkboxLabel))
      );
    }

    const actions = el('div', { className: 'modal-actions' });
    const cancelBtn = el('button', { className: 'btn sm', type: 'button' }, modal.cancelLabel);
    cancelBtn.addEventListener('click', () => {
      this.modal = null;
      this.render();
    });

    const okBtn = el(
      'button',
      { className: `btn sm ${modal.danger ? 'danger' : 'primary'}`, type: 'button' },
      modal.confirmLabel
    );
    okBtn.addEventListener('click', () => {
      const values = inputEls.map((i) => i.value);
      const checked = checkboxEl ? checkboxEl.checked : false;
      const handler = modal.onConfirm;
      this.modal = null;
      this.render();
      void handler({ checked, values });
    });

    actions.append(cancelBtn, okBtn);
    card.appendChild(actions);
    backdrop.appendChild(card);

    if (inputEls[0]) {
      requestAnimationFrame(() => inputEls[0].focus());
    }
    return backdrop;
  }
}

function renderAnsiLinesSafe(lines: AnsiLine[]): HTMLElement {
  const root = el('div', { className: 'log-lines' });
  const frag = document.createDocumentFragment();

  for (const line of lines) {
    const lineEl = document.createElement('div');
    lineEl.className = 'log-line';

    if (line.segments.length === 0) {
      lineEl.textContent = '\u00a0';
    } else {
      for (const seg of line.segments) {
        const span = document.createElement('span');
        span.textContent = seg.text;
        if (seg.style.fg) {span.style.color = seg.style.fg;}
        if (seg.style.bg) {span.style.backgroundColor = seg.style.bg;}
        if (seg.style.bold) {span.style.fontWeight = '700';}
        if (seg.style.dim) {span.style.opacity = '0.7';}
        if (seg.style.italic) {span.style.fontStyle = 'italic';}
        if (seg.style.underline) {span.style.textDecoration = 'underline';}
        lineEl.appendChild(span);
      }
    }
    frag.appendChild(lineEl);
  }

  root.appendChild(frag);
  return root;
}

function fieldBox(labelText: string, control: HTMLElement): HTMLElement {
  return el('div', { className: 'field' }, el('label', {}, labelText), control);
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: Record<string, unknown>,
  ...children: Array<Node | string>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props) {
    for (const [key, val] of Object.entries(props)) {
      if (val === undefined || val === null || val === false) {continue;}
      if (key === 'className') {
        node.className = String(val);
      } else if (key === 'disabled' && 'disabled' in node) {
        (node as HTMLButtonElement).disabled = Boolean(val);
      } else if (key === 'value' && 'value' in node) {
        (node as HTMLInputElement).value = String(val);
      } else {
        node.setAttribute(key, String(val));
      }
    }
  }
  for (const child of children) {
    if (typeof child === 'string') {
      node.appendChild(document.createTextNode(child));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

const appRoot = document.getElementById('app');
if (appRoot) {
  const panel = new GitLabPipelinesPanel(appRoot);
  void panel.init();
}

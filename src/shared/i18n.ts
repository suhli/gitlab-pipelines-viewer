export type UiLocale = 'en' | 'zh';

export interface Messages {
  tabPipelines: string;
  tabScripts: string;
  tabSettings: string;
  refresh: string;
  retry: string;
  cancel: string;
  openInBrowser: string;
  viewLog: string;
  back: string;
  copy: string;
  copied: string;
  followTail: string;
  followingPaused: string;
  loadEarlier: string;
  loading: string;
  loadingJobs: string;
  emptyPipelines: string;
  emptyJobs: string;
  emptyLog: string;
  branchAll: string;
  branchCurrent: string;
  branchCustom: string;
  branchPlaceholder: string;
  apply: string;
  workspaceLabel: string;
  projectLabel: string;
  repoSelectLabel: string;
  repoMain: string;
  repoSubmodule: string;
  noWorkspace: string;
  configureNow: string;
  confirmRetryPipeline: string;
  confirmCancelPipeline: string;
  confirmRetryJob: string;
  confirmCancelJob: string;
  confirmOk: string;
  confirmCancel: string;
  scriptsGlobal: string;
  scriptsProject: string;
  newGlobalScript: string;
  newProjectScript: string;
  editScript: string;
  runScript: string;
  saveScript: string;
  saved: string;
  copyPath: string;
  noScripts: string;
  scriptNamePrompt: string;
  scriptPermissionTitle: string;
  scriptPermissionBody: string;
  scriptTrustRemember: string;
  scriptRunProceed: string;
  settingsInstances: string;
  settingsAddInstance: string;
  settingsInstanceName: string;
  settingsBaseUrl: string;
  settingsToken: string;
  settingsTokenSaved: string;
  settingsTokenMissing: string;
  settingsTokenSession: string;
  settingsSessionOnly: string;
  settingsSecretsUnavailable: string;
  settingsSaveInstance: string;
  settingsDeleteInstance: string;
  settingsClearToken: string;
  settingsBindingTitle: string;
  settingsBindingDesc: string;
  settingsProjectId: string;
  settingsSaveBinding: string;
  settingsClearBinding: string;
  settingsLanguage: string;
  settingsAuto: string;
  truncatedLogNotice: string;
  readOnlyHint: string;
  remoteHostBadge: string;
}

const EN: Messages = {
  tabPipelines: 'Pipelines',
  tabScripts: 'Scripts',
  tabSettings: 'Settings',
  refresh: 'Refresh',
  retry: 'Retry',
  cancel: 'Cancel',
  openInBrowser: 'Open in Browser',
  viewLog: 'View Log',
  back: 'Back',
  copy: 'Copy',
  copied: 'Copied',
  followTail: 'Follow tail',
  followingPaused: 'Scroll paused',
  loadEarlier: 'Load earlier log',
  loading: 'Loading...',
  loadingJobs: 'Loading jobs...',
  emptyPipelines: 'No pipelines found for this project and filter.',
  emptyJobs: 'No jobs in this pipeline.',
  emptyLog: '(empty job log)',
  branchAll: 'All branches',
  branchCurrent: 'Current worktree branch',
  branchCustom: 'Specific branch',
  branchPlaceholder: 'Branch name...',
  apply: 'Apply',
  workspaceLabel: 'Workspace',
  projectLabel: 'Project',
  repoSelectLabel: 'Repository / Submodule',
  repoMain: 'Main',
  repoSubmodule: 'Submodule',
  noWorkspace: 'No active Orca workspace.',
  configureNow: 'Configure GitLab',
  confirmRetryPipeline: 'Retry pipeline #{id}?',
  confirmCancelPipeline: 'Cancel running pipeline #{id}?',
  confirmRetryJob: 'Retry job "{name}" (#{id})?',
  confirmCancelJob: 'Cancel running job "{name}" (#{id})?',
  confirmOk: 'Confirm',
  confirmCancel: 'Cancel',
  scriptsGlobal: 'Global Scripts',
  scriptsProject: 'Project Scripts',
  newGlobalScript: '+ Global',
  newProjectScript: '+ Project',
  editScript: 'Edit',
  runScript: 'Run',
  saveScript: 'Save',
  saved: 'Saved',
  copyPath: 'Copy Path',
  noScripts: 'No custom scripts yet. Create a global or project Node.js script above.',
  scriptNamePrompt: 'Enter script name (e.g. deploy-check)',
  scriptPermissionTitle: 'Run Local Node.js Script',
  scriptPermissionBody:
    'This script runs locally in the Orca plugin worker with your desktop Node.js permissions (filesystem, network, and environment access). Only run scripts you wrote or trust.',
  scriptTrustRemember: 'Remember trust for this exact script version (SHA-256)',
  scriptRunProceed: 'Run Script',
  settingsInstances: 'GitLab Instances & Tokens',
  settingsAddInstance: 'Add / Update Instance',
  settingsInstanceName: 'Display Name',
  settingsBaseUrl: 'GitLab Base URL',
  settingsToken: 'Personal Access Token (api / read_api)',
  settingsTokenSaved: 'Token stored in OS Keyring',
  settingsTokenMissing: 'No token',
  settingsTokenSession: 'Session memory only',
  settingsSessionOnly: 'Keep token in session memory only (cleared when worker stops)',
  settingsSecretsUnavailable:
    'OS keyring encryption is unavailable on this machine. Enable session-only storage below to use a token for this session without saving to disk.',
  settingsSaveInstance: 'Save Instance',
  settingsDeleteInstance: 'Delete',
  settingsClearToken: 'Clear Token',
  settingsBindingTitle: 'Workspace Project Binding',
  settingsBindingDesc:
    'Override auto-detection for the current workspace (required for SSH, WSL, remote runtimes, or non-Git folders).',
  settingsProjectId: 'GitLab Project ID (numeric)',
  settingsSaveBinding: 'Bind Workspace',
  settingsClearBinding: 'Clear Binding',
  settingsLanguage: 'Language',
  settingsAuto: 'Auto (Follow Orca)',
  truncatedLogNotice: 'Older log bytes were trimmed to stay within memory limits.',
  readOnlyHint: 'Your token may be read-only (read_api) or lack write permission.',
  remoteHostBadge: 'Remote Workspace'
};

const ZH: Messages = {
  tabPipelines: '流水线',
  tabScripts: '脚本',
  tabSettings: '设置',
  refresh: '刷新',
  retry: '重试',
  cancel: '取消',
  openInBrowser: '浏览器打开',
  viewLog: '查看日志',
  back: '返回',
  copy: '复制',
  copied: '已复制',
  followTail: '跟随末尾',
  followingPaused: '已暂停跟随',
  loadEarlier: '加载更早日志',
  loading: '加载中...',
  loadingJobs: '正在加载任务...',
  emptyPipelines: '当前项目和筛选条件下暂无流水线。',
  emptyJobs: '该流水线暂无任务。',
  emptyLog: '（日志为空）',
  branchAll: '全部分支',
  branchCurrent: '当前 Worktree 分支',
  branchCustom: '指定分支',
  branchPlaceholder: '输入分支名...',
  apply: '应用',
  workspaceLabel: '工作区',
  projectLabel: '项目',
  repoSelectLabel: '仓库 / 子模块',
  repoMain: '主仓库',
  repoSubmodule: '子模块',
  noWorkspace: '当前未选中 Orca 工作区。',
  configureNow: '前往配置',
  confirmRetryPipeline: '确定重试流水线 #{id} 吗？',
  confirmCancelPipeline: '确定取消正在运行的流水线 #{id} 吗？',
  confirmRetryJob: '确定重试任务 "{name}" (#{id}) 吗？',
  confirmCancelJob: '确定取消正在运行的任务 "{name}" (#{id}) 吗？',
  confirmOk: '确定',
  confirmCancel: '取消',
  scriptsGlobal: '全局脚本',
  scriptsProject: '项目脚本',
  newGlobalScript: '+ 全局脚本',
  newProjectScript: '+ 项目脚本',
  editScript: '编辑',
  runScript: '运行',
  saveScript: '保存',
  saved: '已保存',
  copyPath: '复制路径',
  noScripts: '暂无自定义脚本，可点击上方按钮新建全局或项目 Node.js 脚本。',
  scriptNamePrompt: '输入脚本名称（例如 deploy-check）',
  scriptPermissionTitle: '运行本地 Node.js 脚本',
  scriptPermissionBody:
    '该脚本将在桌面端 Orca 插件 Worker 中以当前用户的本地 Node.js 权限运行（可访问本地文件、网络与环境）。请仅运行您自己编写或完全信任的脚本。',
  scriptTrustRemember: '记住此脚本当前版本的信任状态（按 SHA-256 校验）',
  scriptRunProceed: '确认运行',
  settingsInstances: 'GitLab 实例与 Token',
  settingsAddInstance: '添加 / 更新实例',
  settingsInstanceName: '实例名称',
  settingsBaseUrl: 'GitLab 地址 (Base URL)',
  settingsToken: 'Personal Access Token (api / read_api)',
  settingsTokenSaved: 'Token 已通过系统密钥链加密保存',
  settingsTokenMissing: '未配置 Token',
  settingsTokenSession: '仅当前会话内存保存',
  settingsSessionOnly: '仅保存在当前会话内存（Worker 停止后自动清除）',
  settingsSecretsUnavailable:
    '当前系统密钥链不可用，无法加密落盘保存 Token。您可以勾选下方选项，仅在当前会话内存中临时使用。',
  settingsSaveInstance: '保存实例',
  settingsDeleteInstance: '删除',
  settingsClearToken: '清除 Token',
  settingsBindingTitle: '当前工作区项目绑定',
  settingsBindingDesc:
    '手动指定当前工作区对应的 GitLab 实例与 Project ID（SSH、WSL、远程 Runtime 或非 Git 目录请在此绑定）。',
  settingsProjectId: 'GitLab Project ID（纯数字）',
  settingsSaveBinding: '保存绑定',
  settingsClearBinding: '解除绑定',
  settingsLanguage: '界面语言',
  settingsAuto: '自动（跟随 Orca）',
  truncatedLogNotice: '日志过大，已裁剪最早的部分内容以控制内存占用。',
  readOnlyHint: '当前 Token 可能为只读权限（read_api）或缺少操作权限。',
  remoteHostBadge: '远程工作区'
};

export function resolveUiLocale(setting: string | undefined, hostLocale: string | undefined): UiLocale {
  if (setting === 'zh') {return 'zh';}
  if (setting === 'en') {return 'en';}
  if (hostLocale && hostLocale.toLowerCase().startsWith('zh')) {
    return 'zh';
  }
  return 'en';
}

export function getMessages(locale: UiLocale): Messages {
  return locale === 'zh' ? ZH : EN;
}

export function formatTemplate(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) =>
    vars[key] !== undefined ? String(vars[key]) : `{${key}}`
  );
}

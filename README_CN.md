# GitLab Pipelines Viewer（Orca 原生插件）

[English](README.md) | **中文**

---

一款基于 [Orca](https://github.com/stablyai/orca) 官方原生插件架构（`manifestVersion: 2`、`pluginApi: 1`、`trusted-worker`）实现的 GitLab CI 流水线管理工具，完整支持 Orca 的多 Worktree 工作模式、安全日志查看以及自定义 Node.js 脚本。

> **分支说明：** 本 `orca` 分支独立维护 Orca 原生插件；`main` 分支保留原有 VS Code 扩展实现，并通过独立的手动 GitHub Actions 工作流（`Build Orca Plugin`）构建本分支。

---

## 核心功能

- **Orca 原生侧边栏面板（GitLab Pipelines）**：自动适配 Orca 亮色 / 暗色主题（`--orca-*` 主题变量）、窄侧边栏布局以及中英文界面（自动跟随 Orca 语言，也可手动切换）。
- **多 Worktree 工作区智能识别**：
  - 通过 Orca 官方 `workspace.readContext`、`workspace.list` 与 `workspace.changed` 事件感知工作区切换
  - 使用 `execFile('git', ['-C', workspace, ...])` 读取远程地址，无 shell 拼接风险
  - 支持普通仓库、Git Worktree、HTTPS / SSH / `ssh://`、自定义端口、多级 `group/subgroup/project`、自建 GitLab 与多 remote
  - 同仓库多 Worktree 通过 `--git-common-dir` 共享项目识别缓存，同时完全隔离不同工作区的 UI 与请求生命周期
  - 支持按 **全部分支（默认）**、**当前 Worktree 分支** 或 **指定分支** 筛选
- **远程工作区保护**：自动识别 SSH、WSL 及远程 Runtime 工作区，跳过本地 Git 访问，支持手动绑定 GitLab 实例与 Project ID。
- **流水线与任务管理**：
  - 默认展示最近 20 条 Pipeline（按 ID 倒序）
  - 展开加载 Jobs，折叠自动清理对应缓存与轮询
  - 支持 Pipeline / Job 重试与取消（带二次确认与防重复点击锁），正确处理只读 Token（403）与认证失败（401）
  - 支持通过 Orca `shell.openExternal` 在浏览器中打开对应页面
  - Pipeline / Job 进入终态时发送桌面通知（首次加载不产生历史通知风暴）
- **面板内 ANSI 日志查看器**：
  - 独立详情页与返回按钮，支持手动刷新、复制纯文本、浏览器打开
  - 支持 16 色 / 256 色 / 真彩色 ANSI 渲染，纯 `textContent` 构建 DOM，彻底避免 HTML 注入
  - 分块 RPC 传输（单次 `<= 128 KiB`），支持向上加载更早日志与运行中增量拉取
  - 自动跟随日志末尾，用户主动向上滚动时自动暂停跟随；Job 结束后自动停止轮询
- **自定义脚本（Custom Scripts）**：
  - 保留全局脚本（`<AppData>/gitlab-pipelines-viewer/user-scripts/global`）与项目脚本（`user-scripts/<工作区名>`）
  - 支持新建、面板内直接编辑保存、刷新与运行
  - 完整保留 `confirmPrompt`、单/多字段 `inputPrompt`（含密码框 `password: true`）与 `run(ctx)` 约定
  - 仅支持用户显式触发，运行前明确提示本地 Node.js 权限并按 SHA-256 记录信任状态
- **配置与安全**：
  - 支持配置多个 GitLab 实例，PAT 按实例隔离并使用 Orca 官方 Secrets API（系统密钥链）加密保存
  - 系统密钥链不可用时明确提示，并提供「仅当前会话内存保存」选项
  - 严禁将 Token 发送给未授权的仓库 host 或跨域重定向目标，不关闭 TLS 证书校验，错误与日志自动脱敏

---

## 环境与兼容版本

- **最低 Orca 版本**：`>= 1.4.247`
- **GitLab**：GitLab.com 或自建 GitLab（REST API v4），需配置 Personal Access Token（只读查看需 `read_api`，重试/取消需 `api`）

### 申请的 Orca 权限（Capabilities）

| 权限 | 用途 |
| --- | --- |
| `workspace:read` | 读取当前聚焦工作区、枚举 Worktree 列表、监听工作区切换/移除事件 |
| `notifications:show` | 流水线或任务结束时发送桌面通知 |
| `storage:own` | 保存非敏感配置（实例 URL 列表、工作区绑定、分支筛选、展开状态、脚本信任哈希） |
| `secrets:own` | 使用 Orca 加密密钥库保存/读取各实例的 GitLab PAT |
| `settings:own` | 读取和同步 Orca 设置页中的插件配置 |

---

## 本地安装方法

### 方式一：通过构建产物 ZIP 安装

1. 从 GitHub Actions 的 **Build Orca Plugin** 运行记录下载 `gitlab-pipelines-viewer-orca-<version>.zip`（或本地执行 `pnpm build && pnpm package` 生成）。
2. 将 ZIP 解压到本地目录（例如 `~/orca-plugins/gitlab-pipelines-viewer`），确认目录根部包含 `orca-plugin.json`。
3. 在 Orca 中加载：
   - **界面操作**：打开 **Settings → Plugins → 开启插件 → Development folders…**，选择解压后的目录并审核授权。
   - **命令行操作**：
     ```bash
     orca plugin inspect /path/to/gitlab-pipelines-viewer
     orca plugin install /path/to/gitlab-pipelines-viewer
     ```
     审核权限后按 CLI 提示附带 `--approve <fingerprint>` 完成启用。

### 方式二：本地开发加载

```bash
pnpm install --frozen-lockfile
pnpm build
orca plugin dev watch ./dist/orca
```

---

## 常用开发与构建命令

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
pnpm validate
pnpm package
```

构建产物位于 `dist/orca/`，打包产物位于 `dist/gitlab-pipelines-viewer-orca-<version>.zip`。

---

## 延伸文档

- [架构说明（`docs/ARCHITECTURE.md`）](docs/ARCHITECTURE.md)
- [VS Code 迁移至 Orca 对照说明（`docs/ORCA_MIGRATION.md`）](docs/ORCA_MIGRATION.md)
- [自定义脚本与迁移指南（`docs/CUSTOM_SCRIPTS.md`）](docs/CUSTOM_SCRIPTS.md)

# GitLab Pipelines Viewer (Orca Native Plugin)

**English** | [中文](README_CN.md)

---

A native [Orca](https://github.com/stablyai/orca) plugin (`manifestVersion: 2`, `pluginApi: 1`, `trusted-worker`) for viewing and managing GitLab CI pipelines, jobs, live ANSI logs, and custom Node.js scripts directly in Orca's sidebar — with first-class support for Orca's multi-worktree workflow.

> **Branch note:** This `orca` branch maintains the native Orca plugin independently. The `main` branch continues to maintain the VS Code extension and hosts the manual GitHub Actions workflow (`Build Orca Plugin`) that builds this branch.

---

## Features

- **Native Orca Sidebar Panel** (`GitLab Pipelines`): adapts automatically to Orca light/dark themes (`--orca-*` CSS variables), narrow sidebars, and Orca's UI locale (`en` / `zh`).
- **Git Worktree-Aware Project Detection**: resolves Git remotes safely via `git -C <workspace> ...` (`execFile`, zero shell concatenation), supports HTTPS / SSH / `ssh://` / custom ports / multi-level `group/subgroup/project` / multi-remote repos, shares project-ID cache across linked worktrees via `--git-common-dir`, and never mixes UI state or in-flight requests between workspaces.
- **Branch Filtering**: switch between **All branches** (default), **Current worktree branch**, or a **Specific branch**.
- **Remote Runtime Safety**: automatically detects SSH, WSL, and remote runtime workspaces, skips local Git probing, and provides manual GitLab instance + Project ID binding.
- **Pipelines & Jobs**:
  - Latest 20 pipelines sorted by ID descending
  - Expand pipeline to load jobs; collapse clears cached jobs and stops job polling
  - Retry / Cancel pipelines and jobs with confirmation dialog and double-click lock
  - Open pipelines, jobs, and projects in browser via Orca's `shell.openExternal`
  - Desktop notifications (`notifications.show`) when pipelines/jobs finish (suppressed on initial load)
- **In-Panel ANSI Job Log Viewer**:
  - Dedicated detail view with Back button
  - Safe ANSI color rendering (16/256/RGB colors) using DOM `textContent` only — zero HTML injection risk
  - Chunked RPC delivery (`<= 128 KiB` per request) with backward pagination ("Load earlier log") and incremental tail polling for large logs
  - Auto-follow tail that pauses automatically when scrolling up
  - Stops polling automatically when the job finishes
- **Custom Node.js Scripts**:
  - Preserves global (`<AppData>/gitlab-pipelines-viewer/user-scripts/global`) and project (`user-scripts/<workspace-name>`) scripts
  - Create, edit in-panel, refresh, and run scripts explicitly (never auto-runs workspace code)
  - Supports `confirmPrompt`, single/multi `inputPrompt` (including `password: true`), and explicit local Node.js permission consent with SHA-256 trust tracking
- **Security & Token Isolation**:
  - Multi-instance GitLab configuration with PATs encrypted via Orca Secrets API (`os-keyring`)
  - Session-only memory fallback when OS keyring encryption is unavailable
  - Strict origin isolation: tokens are never sent to unrelated remote hosts or across cross-origin redirects; TLS certificate verification is never disabled

---

## Requirements & Compatibility

- **Orca**: `>= 1.4.247` (`manifestVersion: 2`, `pluginApi: 1`, `execution: trusted-worker`)
- **GitLab**: GitLab.com or self-hosted GitLab (REST API v4) with a Personal Access Token (`read_api` for read-only viewing, `api` for retry/cancel actions)

### Declared Capabilities

| Capability | Purpose |
| --- | --- |
| `workspace:read` | Read focused workspace, list worktrees/folders, and subscribe to `workspace.changed` / `workspace.removed` |
| `notifications:show` | Show desktop notifications when pipelines or jobs reach a finished state |
| `storage:own` | Persist GitLab instance definitions (URLs only), workspace bindings, branch filters, expanded state, and trusted script hashes |
| `secrets:own` | Store and read GitLab Personal Access Tokens via Orca's OS-keyring-backed Secrets API |
| `settings:own` | Read and update plugin settings shown in Orca Settings |

---

## Installation in Orca

### Option 1: Install from Build Artifact ZIP

1. Download `gitlab-pipelines-viewer-orca-<version>.zip` from the **Build Orca Plugin** GitHub Actions workflow artifact (or build locally with `pnpm build && pnpm package`).
2. Extract the ZIP to a local directory (for example `~/orca-plugins/gitlab-pipelines-viewer`). Verify `orca-plugin.json` is at the extracted directory root.
3. Load it in Orca:
   - **UI:** Open **Settings → Plugins → Turn on plugins → Development folders…** → select the extracted folder → review permissions and approve.
   - **CLI:**
     ```bash
     orca plugin inspect /path/to/extracted/gitlab-pipelines-viewer
     orca plugin install /path/to/extracted/gitlab-pipelines-viewer
     ```
     (Follow the printed `--approve <fingerprint>` command after reviewing capabilities.)

### Option 2: Load Directly for Local Development

```bash
pnpm install --frozen-lockfile
pnpm build
orca plugin dev watch ./dist/orca
```

---

## Configuration

1. Open the **GitLab Pipelines** panel in Orca's right sidebar and switch to the **Settings** tab.
2. Add or edit a GitLab instance (e.g. `https://gitlab.com` or `https://gitlab.mycompany.com`) and enter your Personal Access Token.
3. For SSH, WSL, remote runtime, non-Git, or multi-remote workspaces, bind a GitLab instance and numeric Project ID under **Workspace Project Binding**.
4. Polling intervals (`10s` pipelines, `5s` expanded jobs, `10s` running job logs), notifications, and language can also be adjusted in **Orca Settings → Plugins → GitLab Pipelines Viewer**.

---

## Development & Build Commands

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
pnpm validate
pnpm package
```

Outputs:
- Unpacked Orca plugin directory: `dist/orca/`
- Distributable ZIP archive: `dist/gitlab-pipelines-viewer-orca-<version>.zip`

---

## Further Documentation

- [Architecture (`docs/ARCHITECTURE.md`)](docs/ARCHITECTURE.md)
- [VS Code to Orca Migration Guide (`docs/ORCA_MIGRATION.md`)](docs/ORCA_MIGRATION.md)
- [Custom Scripts & Migration (`docs/CUSTOM_SCRIPTS.md`)](docs/CUSTOM_SCRIPTS.md)

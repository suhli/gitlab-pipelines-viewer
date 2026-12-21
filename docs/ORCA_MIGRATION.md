# VS Code to Orca Migration Notes

This document summarizes the architectural and behavioral differences between the VS Code extension (`main` branch) and the native Orca plugin (`orca` branch).

## Minimum Compatible Orca Version

`engines.orca` is set to `>=1.4.247` based on the exact Host API methods and manifest features used:

- `manifestVersion: 2`, `execution: "trusted-worker"` (`>=1.4.245`)
- Omitting deprecated `publisher`, `contributes.settings`, `plugin.request`, `shell.openExternal`, `secrets.protection` (`>=1.4.246`)
- `workspace.list` (Host API 1.3, `>=1.4.247`)
- `project.list` (Host API 1.7, `>=1.4.259`) is strictly feature-detected via `orca.host.has('project.list')`

## Feature Comparison

| Feature | VS Code Extension (`main`) | Orca Native Plugin (`orca`) |
| --- | --- | --- |
| Sidebar Views | Two Explorer TreeViews (`GitLab Pipelines`, `Custom Scripts`) | Unified native right-sidebar panel (`Pipelines`, `Scripts`, `Settings` tabs) |
| Project Detection | Directly reads `.git/config` via `fs.readFileSync` | Runs `git -C <workspace> ...` via `execFile`; supports Git worktrees, multi-remote, SSH/WSL/remote detection, and manual Project ID binding |
| Branch Filtering | All branches only | All branches (default), Current worktree branch, or Specific branch |
| Job Log Viewer | Separate Webview tab using `ansi-to-html` + `innerHTML` | In-panel detail view with Back button, safe `textContent`-based ANSI renderer, chunked RPC (`<= 128 KiB`), backward load, auto-follow pause on scroll up |
| Refresh Timers | `setInterval` (10s / 5s / 10s), no backoff or dedup | Non-reentrant `RefreshScheduler` (10s / 5s / 10s defaults, configurable), dedup, exponential backoff + `Retry-After`, pause when hidden, epoch abort on workspace switch |
| Token Storage | Plaintext VS Code setting (`personalAccessToken`) | Encrypted via Orca Secrets API (`os-keyring`) isolated per GitLab instance, with opt-in session-memory fallback when keyring is unavailable |
| Multi-instance GitLab | Single `gitlabBaseUrl` | Multiple GitLab instances with strict origin isolation and cross-origin redirect blocking |
| Custom Scripts | Opens in VS Code text editor, injects `ctx.vscode` | Built-in in-panel editor + host-agnostic `ScriptContext`, explicit Node.js permission prompt with SHA-256 trust tracking |
| Notifications | `vscode.window.show*Message` | Orca `notifications.show` + in-panel toasts |
| Open in Browser | `vscode.env.openExternal` | Orca `shell.openExternal` (user-gesture gated) |
| HTTP Client | `axios` | Built-in Node.js 22 `fetch` with `AbortSignal` and `redirect: 'manual'` |
| Packaging | `.vsix` via `@vscode/vsce` | Self-contained `dist/orca/` directory + `gitlab-pipelines-viewer-orca-<version>.zip` validated by `orca plugin validate` |

## Known Platform Differences

- **Independent Editor Tabs for Job Logs:** Orca's Plugin Host API 1.x provides sidebar panels and file-backed custom editors rather than arbitrary virtual webview tabs. Job logs therefore render inside a dedicated full-height detail view within the panel with a Back button.
- **Remote Workspaces (SSH / WSL / Paired Runtime):** Because Orca plugin workers always execute on the desktop host, the plugin intentionally refuses to run local `git` commands against remote paths. Users bind those workspaces once via the Settings tab's **Workspace Project Binding** form.
- **Legacy `ctx.vscode` Scripts:** The plugin does not emulate VS Code APIs. Scripts calling `ctx.vscode` receive an actionable migration hint; see [CUSTOM_SCRIPTS.md](CUSTOM_SCRIPTS.md).

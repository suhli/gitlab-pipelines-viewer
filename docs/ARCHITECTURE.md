# Architecture Overview

## Layered Design

The Orca plugin separates host-agnostic business logic (`src/core` and `src/shared`) from Orca-specific adapters (`src/orca`):

```text
src/
  core/                    # Pure Node/TypeScript business logic (NO Orca/VS Code/DOM imports)
    constants.ts           # Status sets, polling intervals, RPC/memory size caps
    types.ts               # Domain models & error classes
    security.ts            # URL normalization, origin checks, secret redaction
    remote-parser.ts       # Pure Git remote URL parser (HTTPS/SSH/ssh:///custom ports/subgroups)
    project-resolver.ts    # Worktree-aware `git -C` inspector, common-dir cache, host matching
    gitlab-client.ts       # Native fetch GitLab v4 API client with same-origin redirect guard
    status-tracker.ts      # Terminal status transition detector (skips initial baseline)
    refresh-scheduler.ts   # Non-reentrant deduped timer scheduler with backoff & epoch isolation
    pipeline-service.ts    # Pipeline list, branch filter, expanded job cache, write-action lock
    job-service.ts         # Trace caching + UTF-8-safe bounded chunk slicing (<= 128 KiB)
    script-runner.ts       # User script discovery, CRUD, SHA-256 hashing, execution
  shared/                  # Pure utilities shared by worker and panel (no Node builtins)
    ansi.ts                # Safe ANSI SGR parser returning structured styled text segments
    format.ts              # Status tone mapping, timestamp & byte formatting
    i18n.ts                # Bilingual English / Chinese message catalogs
  orca/                    # Native Orca plugin runtime (manifestVersion 2, pluginApi 1)
    orca-plugin.json       # Source manifest copied into dist/orca/orca-plugin.json
    types/orca.d.ts        # Official Orca Host API 1.x TypeScript declarations
    protocol.ts            # Shared `PluginRequests` & `PluginPanelEvents` declaration merging
    settings/
      settings-store.ts    # Multi-instance config, workspace bindings, Secrets API + memory fallback
    workspace/
      workspace-tracker.ts # Orca `workspace.readContext` + `workspace.list` + host classification
    commands/
      register-commands.ts # Orca Command Palette commands
    worker/
      controller.ts        # Orchestrates services, lifecycle, events, and typed panel RPCs
      main.ts              # Official ESM default export `activate(orca)` & `deactivate()`
    panels/
      index.html           # Sandboxed panel frame entry
      panel.css            # Native `--orca-*` theme-token styling
      panel.ts             # Lightweight vanilla TS UI (zero heavy UI frameworks)
```

## Runtime Boundaries

1. **Worker (`dist/orca/main.mjs`)**
   - Runs in Orca's out-of-process Node.js ESM worker (`execution: "trusted-worker"`).
   - Performs all GitLab HTTPS requests, local `git` CLI inspections, custom script file I/O, secret retrieval, and polling timers.
   - Never returns PATs to the panel or writes PATs into `storage:own`, settings, or logs.
   - Sanitizes all RPC responses through `toStrictJson()` to guarantee strict Orca JSON compliance.

2. **Sandboxed Panel (`dist/orca/panels/index.html`)**
   - Runs in Orca's isolated frame (`connect-src 'none'`, zero direct filesystem or network access).
   - Communicates exclusively via typed `window.orca.plugin.request(...)` and `window.orca.plugin.on(...)`.
   - Renders untrusted GitLab job traces via `parseAnsiText()` + DOM `textContent` nodes (never `innerHTML`).
   - Attaches/detaches on load/hide so background polling pauses automatically when no panel is visible.

## Multi-Worktree Lifecycle

- Every workspace switch triggers `RefreshScheduler.bumpEpoch()`, aborting all in-flight HTTP and Git operations for the previous workspace and discarding any late responses.
- Multiple local worktrees of the same Git repository share the same `--git-common-dir`, allowing `ProjectResolver` to reuse numeric GitLab project ID lookups without redundant API calls while keeping branch filters, expanded pipelines, job caches, and log viewers isolated per workspace.
- Workspaces on SSH (`ssh:*`), remote runtimes (`runtime:*`), or WSL UNC paths (`\\wsl.localhost\...`) are classified as non-local; local Git commands are skipped and manual workspace bindings take over cleanly.

## Backporting Fixes from `main`

Because `src/core/*` is strictly isolated from Orca UI and VS Code APIs:
1. Inspect bug fixes on `main` (e.g. GitLab API edge cases, status lists, remote URL parsing, or script runner logic).
2. Port the pure business logic directly into the corresponding module under `src/core/` (such as `gitlab-client.ts`, `remote-parser.ts`, `pipeline-service.ts`, or `script-runner.ts`) rather than merging `main` directly into `orca`.
3. Add a unit test under `test/` covering the regression and run `pnpm verify`.

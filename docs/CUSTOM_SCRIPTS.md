# Custom Scripts Guide & Migration

The Orca plugin preserves the custom Node.js scripts feature from the VS Code version, including the same on-disk script directory layout so existing scripts appear automatically.

## Script Locations

- **Global scripts (all workspaces):**
  - Windows: `%APPDATA%\gitlab-pipelines-viewer\user-scripts\global\`
  - macOS: `~/Library/Application Support/gitlab-pipelines-viewer/user-scripts/global/`
  - Linux: `~/.config/gitlab-pipelines-viewer/user-scripts/global/`
- **Project scripts (per workspace name):**
  - `<user-scripts-root>/<sanitized-workspace-name>/`

Supported file extensions: `.js`, `.cjs`, `.mjs`.

## Security Model

- Scripts are **never** executed automatically on workspace open, repo checkout, or file discovery.
- Every run must be explicitly triggered by the user.
- Before loading or executing a new or modified script, the panel displays a clear local Node.js permission warning showing the exact file path.
- You may optionally remember trust for the script's current SHA-256 content hash; any edit to the script invalidates trust and prompts again.

## Script Export Contract

A script exports `run(ctx)` and optionally `confirmPrompt` and `inputPrompt`:

```js
module.exports = {
  // Optional confirmation text before execution
  confirmPrompt: 'Deploy current branch to staging?',

  // Optional single input or array of inputs (supports password: true)
  inputPrompt: [
    { prompt: 'Target environment', default: 'staging' },
    { prompt: 'Release passcode', password: true }
  ],

  /**
   * @param {import('../src/core/types').ScriptContext} ctx
   */
  run: async (ctx) => {
    const [env, passcode] = ctx.inputValues ?? [];
    ctx.log(`Deploying ${ctx.workspaceBranch} to ${env}`);
    await ctx.notify.info(`Triggered deploy to ${env}`, 'Custom Script');
  }
};
```

## `ScriptContext` Reference

| Property | Type | Description |
| --- | --- | --- |
| `ctx.host` | `'orca'` | Current host identifier |
| `ctx.workspaceRoot` | `string \| undefined` | Local workspace directory path (`undefined` for remote SSH/WSL/runtime workspaces) |
| `ctx.workspaceName` | `string \| undefined` | Active Orca workspace display name |
| `ctx.workspaceBranch` | `string \| undefined` | Active workspace Git branch |
| `ctx.workspaceHostId` | `string \| null` | Orca host id (`local`, `ssh:...`, `runtime:...`, or `null`) |
| `ctx.scriptPath` | `string` | Resolved path to the running script |
| `ctx.scope` | `'global' \| 'project'` | Script scope |
| `ctx.confirmResult` | `boolean \| undefined` | `true` when `confirmPrompt` was confirmed |
| `ctx.inputValues` | `string[] \| undefined` | Values entered for `inputPrompt`, in order |
| `ctx.notify.info/warn/error` | `(message, title?) => Promise<void>` | Shows an Orca desktop notification and panel toast |
| `ctx.log` | `(message) => void` | Writes to `orca plugin logs` |
| `ctx.storage` | `{ get, set, delete }` | Plugin-scoped JSON storage (namespaced under `userScript.*`) |
| `ctx.gitlab` | `{ instanceBaseUrl?, projectId? }` | Currently resolved GitLab base URL and numeric project ID (never includes your PAT) |

## Migrating Legacy VS Code Scripts (`ctx.vscode`)

The Orca plugin intentionally does **not** ship a fake VS Code API shim. If an older script accesses `ctx.vscode`, execution fails safely with a migration hint.

### Before (VS Code)

```js
module.exports = {
  confirmPrompt: 'Run tag helper?',
  inputPrompt: { prompt: 'Tag name', default: 'v1.0.0' },
  run: async (ctx) => {
    const vscode = ctx.vscode;
    const tag = ctx.inputValues?.[0];
    await vscode.window.showInformationMessage(`Tagging ${tag} in ${ctx.workspaceRoot}`);
  }
};
```

### After (Orca)

```js
module.exports = {
  confirmPrompt: 'Run tag helper?',
  inputPrompt: { prompt: 'Tag name', default: 'v1.0.0' },
  run: async (ctx) => {
    const tag = ctx.inputValues?.[0];
    if (!ctx.workspaceRoot) {
      await ctx.notify.warn('Workspace is not a local directory.');
      return;
    }
    ctx.log(`Tagging ${tag} in ${ctx.workspaceRoot}`);
    await ctx.notify.info(`Tagging ${tag} in ${ctx.workspaceRoot}`);
  }
};
```

### Common Replacements

| Legacy VS Code Call | Orca Equivalent |
| --- | --- |
| `ctx.vscode.window.showInformationMessage(msg)` | `await ctx.notify.info(msg)` |
| `ctx.vscode.window.showWarningMessage(msg)` | `await ctx.notify.warn(msg)` |
| `ctx.vscode.window.showErrorMessage(msg)` | `await ctx.notify.error(msg)` |
| `ctx.vscode.window.showInputBox(...)` | Declare `inputPrompt` on `module.exports` |
| `ctx.vscode.workspace.workspaceFolders[0].uri.fsPath` | `ctx.workspaceRoot` |
| `console.log(...)` | `ctx.log(...)` (visible in `orca plugin logs`) |

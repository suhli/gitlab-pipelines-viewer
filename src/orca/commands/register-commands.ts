import type { Disposable, OrcaWorkerApi } from 'orca/worker';
import type { WorkerController } from '../worker/controller';

/**
 * Registers Orca Command Palette commands declared in `orca-plugin.json`.
 */
export function registerWorkerCommands(
  orca: OrcaWorkerApi,
  controller: WorkerController
): Disposable[] {
  const disposables: Disposable[] = [];

  disposables.push(
    orca.commands.register('gitlabPipelines.refresh', async () => {
      const state = await controller.refreshPipelines({ force: true });
      if (state.resolution.status === 'resolved') {
        return `Refreshed ${state.pipelines.length} pipeline(s) for ${state.resolution.projectPath}.`;
      }
      return state.resolution.message;
    })
  );

  disposables.push(
    orca.commands.register('gitlabPipelines.refreshScripts', async () => {
      const { scripts } = await controller.listScripts();
      return `Found ${scripts.length} custom script(s).`;
    })
  );

  disposables.push(
    orca.commands.register('gitlabPipelines.createGlobalScript', async (args) => {
      const name = extractScriptNameArg(args) ?? `script-${Date.now().toString(36)}`;
      const res = await controller.createScript('global', name);
      return `Created global script: ${res.path}`;
    })
  );

  disposables.push(
    orca.commands.register('gitlabPipelines.createProjectScript', async (args) => {
      const name = extractScriptNameArg(args) ?? `project-script-${Date.now().toString(36)}`;
      const res = await controller.createScript('project', name);
      return `Created project script: ${res.path}`;
    })
  );

  disposables.push(
    orca.commands.register('gitlabPipelines.runCustomScript', async () => {
      const { scripts } = await controller.listScripts();
      if (scripts.length === 0) {
        return 'No custom scripts found. Open the GitLab Pipelines panel -> Scripts tab to create one.';
      }
      return `Found ${scripts.length} script(s). Open the GitLab Pipelines panel -> Scripts tab to review Node.js permissions and run a script interactively.`;
    })
  );

  return disposables;
}

function extractScriptNameArg(args: unknown): string | undefined {
  if (typeof args === 'string' && args.trim()) {
    return args.trim();
  }
  if (args && typeof args === 'object' && 'name' in args) {
    const candidate = (args as { name?: unknown }).name;
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return undefined;
}

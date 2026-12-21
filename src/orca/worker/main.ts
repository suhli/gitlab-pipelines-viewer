import type { OrcaWorkerApi } from 'orca/worker';
import { WorkerController } from './controller';

let controller: WorkerController | null = null;

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  if (controller) {
    await controller.dispose();
  }
  controller = new WorkerController(orca);
  await controller.start();
  orca.log('GitLab Pipelines Viewer worker activated.');
}

export async function deactivate(): Promise<void> {
  if (!controller) {return;}
  const active = controller;
  controller = null;
  await active.dispose();
}

import { describe, expect, it } from 'vitest';
import { StatusTracker } from '../src/core/status-tracker';

describe('StatusTracker', () => {
  it('suppresses notifications on initial pipeline load and emits only on terminal transitions', () => {
    const tracker = new StatusTracker();

    const first = tracker.observePipelines([
      { id: 10, status: 'running', ref: 'main', web_url: 'https://gl/10', created_at: '' },
      { id: 9, status: 'success', ref: 'main', web_url: 'https://gl/9', created_at: '' }
    ]);
    expect(first).toEqual([]);

    // Non-terminal change (running -> pending) should not notify
    const second = tracker.observePipelines([
      { id: 10, status: 'pending', ref: 'main', web_url: 'https://gl/10', created_at: '' },
      { id: 9, status: 'success', ref: 'main', web_url: 'https://gl/9', created_at: '' }
    ]);
    expect(second).toEqual([]);

    // Transition into terminal state (pending -> failed) notifies
    const third = tracker.observePipelines([
      { id: 10, status: 'failed', ref: 'main', web_url: 'https://gl/10', created_at: '' },
      { id: 9, status: 'success', ref: 'main', web_url: 'https://gl/9', created_at: '' }
    ]);
    expect(third).toHaveLength(1);
    expect(third[0]).toMatchObject({
      kind: 'pipeline',
      id: 10,
      previousStatus: 'pending',
      currentStatus: 'failed'
    });
  });

  it('tracks job transitions and clears them when pipeline collapses', () => {
    const tracker = new StatusTracker();

    expect(
      tracker.observeJobs(10, [
        { id: 101, name: 'build', stage: 'build', status: 'running', web_url: '' }
      ])
    ).toEqual([]);

    const done = tracker.observeJobs(10, [
      { id: 101, name: 'build', stage: 'build', status: 'success', web_url: '' }
    ]);
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ kind: 'job', id: 101, currentStatus: 'success' });

    // Collapse clears history so next expand re-seeds without duplicate alert
    tracker.clearPipelineJobs(10);
    expect(
      tracker.observeJobs(10, [
        { id: 101, name: 'build', stage: 'build', status: 'failed', web_url: '' }
      ])
    ).toEqual([]);
  });
});

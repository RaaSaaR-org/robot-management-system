/**
 * @file SimulationService.dgx.test.ts
 * @description A DGX sim run against a fake runner client (TASK-515): a run the
 *   server stops following (shutdown, cancel) records nothing, and a finished
 *   run writes one EvaluationEpisode per rollout with the task the runner
 *   reported, before it announces completion.
 * @feature simulation
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

process.env.SIMULATION_BACKEND = 'mock';

const fake = vi.hoisted(() => {
  type Event = { type: string; status?: string; [key: string]: unknown };
  const runs: Array<{ args: string[]; resolve: (e: Event) => void; stopped: boolean }> = [];
  return { runs };
});

vi.mock('uuid', () => ({ v4: () => `job-${Math.random().toString(36).slice(2, 10)}` }));

vi.mock('../dgx/DgxRunnerClient.js', () => ({
  DETACHED_STATUS: 'detached',
  parseDgxUri: (uri: string) => (uri.startsWith('dgx://') ? { node: 'gpu-node-1', path: uri.slice(16) } : null),
  dgxRunnerClient: {
    node: 'gpu-node-1',
    isConfigured: () => true,
    ownsUri: (uri: string | null | undefined) => Boolean(uri?.startsWith('dgx://gpu-node-1/')),
    cancel: vi.fn(async () => {}),
    fetchFile: vi.fn(async () => {}),
    startFollow: vi.fn((_kind: string, _jobId: string, args: string[]) => {
      let resolve!: (e: { type: string; status?: string }) => void;
      const done = new Promise((r) => {
        resolve = r;
      });
      const run = { args, resolve, stopped: false };
      fake.runs.push(run);
      return {
        child: null,
        done,
        stop: () => {
          run.stopped = true;
          resolve({ type: 'result', status: 'detached' });
        },
      };
    }),
  },
}));

vi.mock('../../repositories/SimulationJobRepository.js', () => ({
  simulationJobRepository: {
    markFailedOnBoot: vi.fn(async () => 0),
    findAll: vi.fn(async () => []),
    findById: vi.fn(async () => null),
    create: vi.fn(async () => undefined),
    update: vi.fn(async () => undefined),
    createFrames: vi.fn(async () => undefined),
  },
}));

vi.mock('../../repositories/index.js', () => ({
  simSceneRepository: { listAll: vi.fn(async () => []), upsertBuiltin: vi.fn(async () => undefined) },
  digitalTwinRepository: {},
  twinZoneRepository: {},
  modelVersionRepository: {
    findById: vi.fn(async (id: string) => ({ id, version: 'v1', artifactUri: 'dgx://gpu-node-1/runs/rms/train/x/final' })),
  },
}));

vi.mock('../../repositories/ExperimentRepository.js', () => ({
  experimentRepository: { createSimEpisodes: vi.fn(async (rows: unknown[]) => rows.map((_, i) => `ee-${i}`)) },
}));

vi.mock('fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('fs')>()),
  existsSync: vi.fn(() => false),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
}));

import { simulationService, DGX_ISAAC_ENV_ID } from '../SimulationService.js';
import { simulationJobRepository } from '../../repositories/SimulationJobRepository.js';
import { experimentRepository } from '../../repositories/ExperimentRepository.js';
import { dgxRunnerClient } from '../dgx/DgxRunnerClient.js';

const createSimEpisodes = vi.mocked(experimentRepository.createSimEpisodes);
const update = vi.mocked(simulationJobRepository.update);

async function startedRun(rollouts = 2) {
  const job = simulationService.submitJob('mv-1', DGX_ISAAC_ENV_ID, rollouts, 'isaac');
  await vi.waitFor(() => expect(fake.runs.length).toBe(1));
  return { job, run: fake.runs[0] };
}

beforeEach(() => {
  fake.runs.length = 0;
  vi.clearAllMocks();
});

afterEach(() => {
  simulationService.cleanup();
});

describe('a DGX sim run', () => {
  it('records nothing when the server stops following it (shutdown)', async () => {
    const { job, run } = await startedRun();
    run.resolve({ type: 'result', status: 'detached' });
    await new Promise((r) => setTimeout(r, 10));

    expect(simulationService.getJob(job.jobId)?.status).toBe('running');
    expect(update.mock.calls.some(([, patch]) => (patch as { status?: string }).status === 'failed')).toBe(false);
    expect(createSimEpisodes).not.toHaveBeenCalled();
  });

  it('stops following on cancel and cancels it on the node', async () => {
    const { job, run } = await startedRun();
    simulationService.cancelJob(job.jobId);
    expect(run.stopped).toBe(true);
    expect(dgxRunnerClient.cancel).toHaveBeenCalledWith('eval', job.jobId);
  });

  it('writes one episode per rollout with the task the runner reported, before job:completed', async () => {
    const { job, run } = await startedRun(2);
    const completed = new Promise<void>((resolve) =>
      simulationService.once('job:completed', () => {
        // The rows exist by the time listeners (the experiment loop) hear about it.
        expect(createSimEpisodes).toHaveBeenCalledTimes(1);
        resolve();
      })
    );
    run.resolve({
      type: 'result',
      status: 'completed',
      task: 'Open the printer door',
      metrics: { successRate: 0.5, totalEpisodes: 2 },
      episodes: [
        { unit: 0, success: 1, wall_s: 100 },
        { unit: 1, success: 0, wall_s: 120, failure_mode: 'grasp_missed' },
      ],
      frames: [],
    });
    await completed;

    const rows = createSimEpisodes.mock.calls[0][0] as Array<{ taskPrompt: string; success: boolean; metadata: Record<string, unknown> }>;
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.taskPrompt)).toEqual(['Open the printer door', 'Open the printer door']);
    expect(rows.map((r) => r.metadata.simJobId)).toEqual([job.jobId, job.jobId]);
  });

  it('falls back to the scene profile task when the runner reports none', async () => {
    const { run } = await startedRun(1);
    const completed = new Promise((resolve) => simulationService.once('job:completed', resolve));
    run.resolve({ type: 'result', status: 'completed', metrics: {}, episodes: [{ unit: 0, success: 1 }], frames: [] });
    await completed;
    expect((createSimEpisodes.mock.calls[0][0] as Array<{ taskPrompt: string }>)[0].taskPrompt).toBe('Open the door');
  });
});

/**
 * @file SimulationService.dgx.test.ts
 * @description A DGX sim run against a fake runner client (TASK-515): it runs on
 *   the runner of the checkpoint's storage node, a run the server stops
 *   following (shutdown, cancel) records nothing, the contact sheets are read
 *   through the storage node, a run is re-attached after a restart, and a
 *   finished run writes one EvaluationEpisode per rollout with the task the
 *   runner reported, before it announces completion.
 * @feature simulation
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

process.env.SIMULATION_BACKEND = 'mock';

const fake = vi.hoisted(() => {
  type Event = { type: string; status?: string; [key: string]: unknown };
  const runs: Array<{ node: { id: string }; args: string[]; resolve: (e: Event) => void; stopped: boolean }> = [];
  const node = {
    id: 'gpu-node-1',
    label: 'gpu-node-1',
    ssh: { host: 'gpu-node-1' },
    python: 'python3',
    roots: [{ name: 'runs', path: '/home/u/runs' }],
    scan: [],
    maxControlSessions: 4,
    maxStreamSessions: 4,
    runner: { bin: '~/rms/bin/rms-dgx' },
  };
  return { runs, node };
});

vi.mock('uuid', () => ({ v4: () => `job-${Math.random().toString(36).slice(2, 10)}` }));

vi.mock('../dgx/DgxRunnerClient.js', () => ({
  DETACHED_STATUS: 'detached',
  dgxRunnerClient: {
    isConfigured: () => true,
    locate: (uri: string) => {
      const m = /^dgx:\/\/gpu-node-1\/runs\/(.+)$/.exec(uri);
      return m ? { node: fake.node, location: { nodeId: 'gpu-node-1', root: 'runs', rel: m[1] } } : `${uri} is not on a runner node`;
    },
    cancel: vi.fn(async () => {}),
    startFollow: vi.fn((node: { id: string }, _kind: string, _jobId: string, args: string[]) => {
      let resolve!: (e: { type: string; status?: string }) => void;
      const done = new Promise((r) => {
        resolve = r;
      });
      const run = { node, args, resolve, stopped: false };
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

vi.mock('../StorageNodeService.js', () => ({
  storageNodeService: { readWhole: vi.fn(async () => Buffer.from('jpeg bytes')) },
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
    findById: vi.fn(async (id: string) => ({
      id,
      version: 'v1',
      artifactUri: id === 'mv-local' ? 's3://models/x' : 'dgx://gpu-node-1/runs/rms/train/x/final',
    })),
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
import { storageNodeService } from '../StorageNodeService.js';
import { writeFileSync } from 'fs';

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
    expect(dgxRunnerClient.cancel).toHaveBeenCalledWith(fake.node, 'eval', job.jobId);
  });

  it("runs on the runner of the checkpoint's node and passes its root-relative URI", async () => {
    const { run } = await startedRun();
    expect(run.node.id).toBe('gpu-node-1');
    expect(run.args.slice(0, 2)).toEqual(['--checkpoint', 'dgx://gpu-node-1/runs/rms/train/x/final']);
  });

  it('fails a model that is not stored on a node with a runner', async () => {
    const job = simulationService.submitJob('mv-local', DGX_ISAAC_ENV_ID, 1, 'isaac');
    await vi.waitFor(() => expect(simulationService.getJob(job.jobId)?.status).toBe('failed'));
    expect(simulationService.getJob(job.jobId)?.failureReason).toMatch(/not stored on a DGX node with a runner/);
    expect(fake.runs).toHaveLength(0);
  });

  it('reads the contact sheets through the storage node, and skips one outside its roots', async () => {
    const { job, run } = await startedRun(2);
    const completed = new Promise((resolve) => simulationService.once('job:completed', resolve));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    run.resolve({
      type: 'result',
      status: 'completed',
      metrics: {},
      episodes: [{ unit: 0, success: 1 }, { unit: 1, success: 0 }],
      frames: [
        { episode: 0, step: 0, file: 'u0.jpg', uri: 'dgx://gpu-node-1/runs/rms/jobs/eval-x/isaac/eval/sheets/u0.jpg' },
        { episode: 1, step: 0, file: 'u1.jpg', uri: 'dgx://gpu-node-1/etc/u1.jpg' },
      ],
    });
    await completed;
    error.mockRestore();
    expect(storageNodeService.readWhole).toHaveBeenCalledTimes(1);
    expect(vi.mocked(storageNodeService.readWhole).mock.calls[0][1]).toEqual({
      nodeId: 'gpu-node-1',
      root: 'runs',
      rel: 'rms/jobs/eval-x/isaac/eval/sheets/u0.jpg',
    });
    expect(vi.mocked(writeFileSync).mock.calls.some(([file]) => String(file).endsWith('u0.jpg'))).toBe(true);
    expect(simulationService.getJob(job.jobId)?.frames).toEqual([{ episode: 0, step: 0, file: 'u0.jpg' }]);
  });

  it('cancels on its node a run from before a restart that is not followed yet', async () => {
    const jobs = (simulationService as unknown as { jobs: Map<string, Record<string, unknown>> }).jobs;
    jobs.set('job-old', {
      jobId: 'job-old',
      modelId: 'mv-1',
      environment: DGX_ISAAC_ENV_ID,
      rolloutCount: 1,
      status: 'running',
      progress: 40,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    simulationService.cancelJob('job-old');
    await vi.waitFor(() => expect(dgxRunnerClient.cancel).toHaveBeenCalledWith(fake.node, 'eval', 'job-old'));
    jobs.delete('job-old');
  });

  it('re-attaches to a run that was running when the server stopped', async () => {
    const jobs = (simulationService as unknown as { jobs: Map<string, Record<string, unknown>> }).jobs;
    jobs.set('job-resume', {
      jobId: 'job-resume',
      modelId: 'mv-1',
      environment: DGX_ISAAC_ENV_ID,
      rolloutCount: 1,
      status: 'running',
      progress: 40,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await simulationService.resumeDgxJobs();
    await vi.waitFor(() => expect(fake.runs.length).toBe(1));
    expect(dgxRunnerClient.startFollow).toHaveBeenCalledWith(fake.node, 'eval', 'job-resume', expect.any(Array), expect.any(Function));
    jobs.delete('job-resume');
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

/**
 * @file SimulationService.ts
 * @description Async simulation job lifecycle for MuJoCo/Isaac Lab policy testing.
 *
 * When SIMULATION_BACKEND=real (and the Python evaluator is available), jobs are
 * executed via a real MuJoCo closed-loop evaluation subprocess. Otherwise, falls
 * back to mock metric generation for development without Python/MuJoCo installed.
 * @feature simulation
 */

import { runInBackground } from '../utils/backgroundTask.js';
import { EventEmitter } from 'events';
import { v4 as uuid } from 'uuid';
import { spawn, type ChildProcess } from 'child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  createWriteStream,
  rmSync,
} from 'fs';
import { tmpdir } from 'os';
import { pipeline } from 'stream/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { createInterface } from 'readline';
import { simulationJobRepository } from '../repositories/SimulationJobRepository.js';
import {
  simSceneRepository,
  digitalTwinRepository,
  twinZoneRepository,
  modelVersionRepository,
  type SimSceneRecord,
} from '../repositories/index.js';
import { modelStorage } from '../storage/model-storage.js';
import {
  simToRealValidationService,
  type SimToRealComparisonRow,
} from './SimToRealValidationService.js';
import type { ModelVersion } from '../types/vla.types.js';
import { MULTI_TENANCY_ENABLED, DEFAULT_TENANT_ID } from '../config/features.js';
import {
  dgxRunnerClient,
  DETACHED_STATUS,
  type DgxRunHandle,
  type DgxRunnerEvent,
  type RunnerNode,
} from './dgx/DgxRunnerClient.js';
import { storageNodeService } from './StorageNodeService.js';
import { formatNodeUri, parseNodeStoragePath } from '../storage/nodes/nodeUri.js';
import { experimentRepository } from '../repositories/ExperimentRepository.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** True for S3/RustFS "object does not exist" errors (vs. transient failures). */
function isNotFoundError(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name;
  const status = (err as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata
    ?.httpStatusCode;
  return name === 'NoSuchKey' || name === 'NotFound' || status === 404;
}

// ============================================================================
// TYPES
// ============================================================================

export interface SimMetrics {
  successRate: number;
  avgStepsToCompletion: number;
  collisionCount: number;
  avgEpisodeDuration: number;
  simToRealGap?: number;
}

export interface SimFrame {
  episode: number;
  step: number;
  file: string;
}

export interface SimJob {
  jobId: string;
  modelId: string;
  environment: string;
  /** SimScene registry id (TASK-171); null for legacy `environment`-only jobs. */
  sceneId?: string;
  /** Robot embodiment to roll out (e.g. 'g1' | 'so101'); drives env selection. */
  embodiment?: string;
  /** Resolved local MJCF path passed to the evaluator as `--scene-file`. */
  sceneFile?: string;
  rolloutCount: number;
  backend: 'mujoco' | 'isaac';
  status: 'queued' | 'running' | 'completed' | 'failed';
  progress: number;
  /** Human-readable reason a job ended in `failed` (e.g. evaluator stderr tail). */
  failureReason?: string;
  metrics?: SimMetrics;
  frames?: SimFrame[];
  framesDir?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface SimEnvironment {
  id: string;
  name: string;
  description: string;
  backend: 'mujoco' | 'isaac';
  /** Embodiment jobs in this environment roll out (e.g. 'g1_dex3'). Legacy
   *  so101_* environments omit it and fall back to the id-prefix heuristic. */
  embodiment?: string;
  imageUrl?: string;
  /**
   * 'dgx' = closed-loop rollouts run in Isaac Sim on the DGX node through the
   * runner (DgxRunnerClient); listed only while a node is configured.
   */
  runner?: 'dgx';
}

/** The DGX node's Isaac task, evaluated through the runner's `eval` job. */
export const DGX_ISAAC_ENV_ID = 'isaac_g1_door_dgx';

/** Largest contact sheet read off a node (one JPEG per rollout). */
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

export interface SimToRealComparison {
  modelId: string;
  simSuccessRate: number;
  realSuccessRate: number;
  gap: number;
}

export interface SimJobFilter {
  modelId?: string;
  environment?: string;
  status?: SimJob['status'];
}

// ============================================================================
// AVAILABLE ENVIRONMENTS
// ============================================================================

const AVAILABLE_ENVIRONMENTS: SimEnvironment[] = [
  {
    id: 'so101_tabletop',
    name: 'SO-101 Tabletop',
    description: 'Tabletop manipulation environment for SO-101 robot arm with common objects',
    backend: 'mujoco',
  },
  {
    id: 'so101_sorting',
    name: 'SO-101 Sorting',
    description: 'Object sorting task environment for SO-101 with color-coded bins',
    backend: 'mujoco',
  },
  {
    id: 'isaac_manipulation',
    name: 'Isaac Manipulation',
    description: 'NVIDIA Isaac Lab manipulation environment with domain randomization',
    backend: 'isaac',
  },
  {
    id: 'isaac_pick_place',
    name: 'Isaac Pick & Place',
    description: 'High-fidelity pick-and-place environment with physics randomization',
    backend: 'isaac',
  },
  {
    id: 'g1_pickplace',
    name: 'G1 Pick & Place',
    description: 'G1 + Dex3-1 tabletop pick & place (bottle -> crate)',
    backend: 'mujoco',
    embodiment: 'g1_dex3',
  },
  {
    id: 'g1_apple_pnp',
    name: 'G1 Apple to Plate (NVIDIA workflow)',
    description:
      'G1 + Dex3-1 apple-to-plate tabletop task replicating the NVIDIA GR00T E2E apple use case',
    backend: 'mujoco',
    embodiment: 'g1_apple_pnp',
  },
  {
    id: DGX_ISAAC_ENV_ID,
    name: 'G1 Door Opening (Isaac Sim, DGX)',
    // The reference scene the DGX runner was built against (dgx-runner/README.md):
    // the node's own eval_run.py decides success; this text describes the
    // reference task's rule, and every rollout records the task the runner reports.
    description:
      'Unitree G1 + Dex3 opens a hinged door in Isaac Sim 6.0 on the DGX node (the runner\'s reference ' +
      'task). Closed-loop policy rollouts from pinned start poses; success = door open at least 75 ' +
      'degrees at the end.',
    backend: 'isaac',
    embodiment: 'g1_dex3',
    runner: 'dgx',
  },
];

/** True when `env` is runnable here (a DGX env needs a configured node). */
function envAvailable(env: SimEnvironment): boolean {
  return env.runner !== 'dgx' || dgxRunnerClient.isConfigured();
}

// ============================================================================
// PER-EMBODIMENT VLA ROLLOUT PROFILES
// ============================================================================

/** Per-embodiment evaluate_vla.py parameters. `maxSteps` is a server-side
 *  constant (never a request field); `execHorizon` maps to `--exec-horizon`
 *  (steps of each action chunk executed before re-querying the policy) and is
 *  only passed when set — the evaluator's own default applies otherwise. */
export interface VlaEvalProfile {
  task: string;
  maxSteps: number;
  execHorizon?: number;
}

const DEFAULT_VLA_PROFILE: VlaEvalProfile = {
  task: 'Pick up the red cube and place it on the target.',
  maxSteps: 200,
};

const G1_WALK_PROFILE: VlaEvalProfile = {
  task: 'Walk to the goal zone while avoiding keep-out areas.',
  maxSteps: 200,
};

const VLA_EVAL_PROFILES: Record<string, VlaEvalProfile> = {
  // Keyed by environment id, not embodiment: the DGX door task shares the
  // g1_dex3 embodiment with the MuJoCo pick & place. `task` is only the
  // fallback: a DGX rollout records the task the runner reports (RMS_TASK_NAME).
  [DGX_ISAAC_ENV_ID]: { task: 'Open the door', maxSteps: 450 },
  g1: G1_WALK_PROFILE,
  unitree_g1: G1_WALK_PROFILE,
  // GR00T-N1.7 checkpoint contract (n187_real_only_14k): 16-step action
  // chunks, re-plan after 8 executed steps; pick & place needs the longer
  // 600-step horizon.
  g1_dex3: {
    task: 'Put the bottle into the plate.',
    maxSteps: 600,
    execHorizon: 8,
  },
  // NVIDIA GR00T E2E apple workflow (GR00T-N1.7-AppleToPlate contract): the
  // task string is the dataset's exact annotation.human.task_description;
  // 16-step chunks, re-plan after 8 executed steps, 600-step horizon.
  g1_apple_pnp: {
    task: 'move the apple to the plate',
    maxSteps: 600,
    execHorizon: 8,
  },
};

/**
 * The rollout profile an environment is evaluated with: its embodiment's
 * VLA_EVAL_PROFILES entry, or the default. Exported so a caller that records
 * the rollouts (the experiment loop, TASK-242) writes the same task string the
 * evaluator was given.
 */
export function getEvalProfileForEnvironment(environment: string): VlaEvalProfile {
  if (VLA_EVAL_PROFILES[environment]) return VLA_EVAL_PROFILES[environment];
  const env = AVAILABLE_ENVIRONMENTS.find((e) => e.id === environment);
  const embodiment = env?.embodiment;
  return (embodiment ? VLA_EVAL_PROFILES[embodiment] : undefined) ?? DEFAULT_VLA_PROFILE;
}

/** True when `environment` names a built-in evaluation environment. */
export function isKnownEnvironment(environment: string): boolean {
  return AVAILABLE_ENVIRONMENTS.some((e) => e.id === environment);
}

// ============================================================================
// PATHS
// ============================================================================

// Resolve relative to project root (one level up from server/)
const PROJECT_ROOT = path.resolve(process.cwd(), '..');
const EVALUATOR_SCRIPT = path.join(
  PROJECT_ROOT,
  'robot-agent/hardware/sim_evaluator/evaluate_vla.py'
);
// Sim-RL policy evaluator (TASK-172.C Phase 3): scores a trained policy.onnx
// locally by stepping the nav env — no VLA server. Used when the model under
// test is a `rl_policy` ModelVersion.
const EVALUATOR_POLICY_SCRIPT = path.join(
  PROJECT_ROOT,
  'robot-agent/hardware/sim_evaluator/evaluate_policy.py'
);
// Canonical real-to-sim converter. The server spawns its `generate` subcommand
// so the single world->MJCF transform stays defined only in Python (TASK-171).
const SCENE_BUILDER_SCRIPT = path.join(
  PROJECT_ROOT,
  'robot-agent/hardware/sim_evaluator/scene_builder.py'
);

const VLA_SERVER_URL = process.env.VLA_SERVER_URL || 'http://localhost:8000';

// Stable on-disk location for simulation artifacts (survives reboots).
// Layout: <PROJECT_ROOT>/data/sim_runs/<jobId>/{frames/,results.json}
const SIM_RUNS_DIR = path.join(PROJECT_ROOT, 'data', 'sim_runs');

function jobFramesDir(jobId: string): string {
  return path.join(SIM_RUNS_DIR, jobId, 'frames');
}
function jobResultsPath(jobId: string): string {
  return path.join(SIM_RUNS_DIR, jobId, 'results.json');
}

/**
 * Turn an evaluator's stderr tail into a one-line, user-facing failure reason.
 * Prefers the most specific error line (exception/connection refused/missing
 * module) over a bare "exit N", so the Jobs tab can tell operators *why* a run
 * died (e.g. "VLA server unreachable") instead of an opaque exit code.
 */
function summarizeStderr(lines: string[], code: number | null): string {
  const base = `evaluator exit ${code ?? '?'}`;
  if (lines.length === 0) return base;
  // Walk from the end for the first line that looks like a real error.
  const signal = /(Error|Exception|Traceback|refused|Cannot reach|No module|Errno|Failed|Timeout)/i;
  const hit = [...lines].reverse().find((l) => signal.test(l)) ?? lines[lines.length - 1];
  const detail = hit.length > 240 ? `${hit.slice(0, 237)}…` : hit;
  return `${base}: ${detail}`;
}

/** Wall-clock cap on scene generation. CoACD convex decomposition (TASK-173)
 *  now runs inside this subprocess; it is bounded to seconds in practice
 *  (preprocess_resolution=40, max_convex_hull=64), so a minute is a generous
 *  kill-switch against a wedged native call rather than a normal limit. */
const SCENE_BUILDER_TIMEOUT_MS = 120_000;

/**
 * Spawn `uv run python scene_builder.py generate …` and resolve when it exits 0,
 * rejecting with a one-line reason (from its stderr tail) otherwise. Used by
 * generateSceneFromTwin to build a scene MJCF off the canonical converter.
 * Bounded by SCENE_BUILDER_TIMEOUT_MS so a wedged subprocess can't hold the
 * HTTP request (and the child) open indefinitely.
 */
function runSceneBuilder(
  args: string[],
  cwd: string,
  timeoutMs = SCENE_BUILDER_TIMEOUT_MS
): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn('uv', args, { cwd, stdio: ['ignore', 'ignore', 'pipe'] });
    const stderrTail: string[] = [];
    if (proc.stderr) {
      const rl = createInterface({ input: proc.stderr });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (trimmed) {
          stderrTail.push(trimmed);
          if (stderrTail.length > 30) stderrTail.shift();
        }
      });
    }

    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill('SIGTERM');
      // Escalate to SIGKILL if it ignores the term signal.
      killTimer = setTimeout(() => proc.kill('SIGKILL'), 5_000);
    }, timeoutMs);
    const clearTimers = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    };

    proc.on('error', (err) => {
      clearTimers();
      reject(new Error(`scene_builder spawn error: ${err.message}`));
    });
    proc.on('close', (code) => {
      clearTimers();
      if (timedOut) {
        reject(new Error(`scene_builder timed out after ${Math.round(timeoutMs / 1000)}s`));
      } else if (code === 0) {
        resolve();
      } else {
        reject(new Error(summarizeStderr(stderrTail, code)));
      }
    });
  });
}

// ============================================================================
// SERVICE
// ============================================================================

export class SimulationService extends EventEmitter {
  private static instance: SimulationService;
  private jobs: Map<string, SimJob> = new Map();
  private timers: Map<string, ReturnType<typeof setInterval>> = new Map();
  private processes: Map<string, ChildProcess> = new Map();
  /** DGX runs being followed over SSH (they re-attach on their own after a lost connection). */
  private dgxRuns: Map<string, { handle: DgxRunHandle; node: RunnerNode }> = new Map();
  /** The initial load from the database (DGX re-attach waits for it). */
  private readonly loaded: Promise<void>;

  private constructor() {
    super();
    // Fire-and-forget: load historical jobs from DB and mark any
    // queued/running entries as failed (their processes died with the
    // previous server). Any requests that arrive before this finishes
    // will still work — they just query the DB directly on cache miss.
    this.loaded = this.loadFromDatabase();
    // Seed the built-in scenes into the SimScene registry (idempotent).
    void this.seedBuiltinScenes();
  }

  static getInstance(): SimulationService {
    if (!SimulationService.instance) {
      SimulationService.instance = new SimulationService();
    }
    return SimulationService.instance;
  }

  private async loadFromDatabase(): Promise<void> {
    try {
      // A DGX job keeps running on the node when this server restarts (it is a
      // detached session there): `resumeDgxJobs` re-attaches it once the
      // storage nodes are configured, rather than it being failed here.
      const failed = await simulationJobRepository.markFailedOnBoot([DGX_ISAAC_ENV_ID]);
      if (failed > 0) {
        console.log(`[SimulationService] Marked ${failed} orphaned job(s) as failed (server restart)`);
      }
      const jobs = await simulationJobRepository.findAll();
      for (const job of jobs) {
        this.jobs.set(job.jobId, job);
      }
      console.log(`[SimulationService] Loaded ${jobs.length} job(s) from database`);
    } catch (err) {
      console.error('[SimulationService] Failed to load jobs from database:', err);
    }
  }

  /**
   * Re-attach to the DGX runs that were running when the server last stopped.
   * Called at start, after the storage nodes are configured (a run belongs to
   * the runner on its model's node); without one, such a run fails.
   */
  async resumeDgxJobs(): Promise<void> {
    await this.loaded;
    for (const job of this.jobs.values()) {
      if (job.environment !== DGX_ISAAC_ENV_ID || (job.status !== 'running' && job.status !== 'queued')) continue;
      if (this.dgxRuns.has(job.jobId)) continue;
      console.log(`[SimulationService] Re-attaching to DGX job ${job.jobId}`);
      void this.startDgxJobProgression(job.jobId).catch((err) =>
        console.error(`[SimulationService] Re-attaching to ${job.jobId} failed:`, err)
      );
    }
  }

  // ==========================================================================
  // JOB LIFECYCLE
  // ==========================================================================

  /**
   * Submit a new simulation job against a built-in environment string (legacy).
   */
  submitJob(
    modelId: string,
    environment: string,
    rolloutCount: number,
    backend: 'mujoco' | 'isaac'
  ): SimJob {
    if (!modelId) {
      throw new Error('modelId is required');
    }
    if (!environment) {
      throw new Error('environment is required');
    }
    this.assertRolloutCount(rolloutCount);
    if (backend !== 'mujoco' && backend !== 'isaac') {
      throw new Error('backend must be "mujoco" or "isaac"');
    }

    const env = AVAILABLE_ENVIRONMENTS.find((e) => e.id === environment);
    if (!env) {
      throw new Error(`Unknown environment: ${environment}`);
    }

    const now = new Date();
    const job: SimJob = {
      jobId: uuid(),
      modelId,
      environment,
      embodiment: env.embodiment ?? (environment.startsWith('so101') ? 'so101' : undefined),
      rolloutCount,
      backend,
      status: 'queued',
      progress: 0,
      createdAt: now,
      updatedAt: now,
    };

    return this.enqueueJob(job);
  }

  /**
   * Submit a sim evaluation of a model version in a built-in environment, on
   * that environment's own backend, and say which task string it rolls out.
   * The experiment loop's evaluation step (TASK-242).
   */
  submitEvaluation(
    modelVersionId: string,
    environment: string,
    rolloutCount: number
  ): { job: SimJob; taskPrompt: string } {
    const env = AVAILABLE_ENVIRONMENTS.find((e) => e.id === environment);
    if (!env) throw new Error(`Unknown environment: ${environment}`);
    const job = this.submitJob(modelVersionId, environment, rolloutCount, env.backend);
    return { job, taskPrompt: getEvalProfileForEnvironment(environment).task };
  }

  /**
   * Submit a job targeting a registered SimScene (built-in or twin-derived).
   * Resolves the scene's backend/embodiment and — for twin scenes — the MJCF
   * file the evaluator should load (TASK-171 Phase 2).
   */
  async submitJobForScene(modelId: string, sceneId: string, rolloutCount: number): Promise<SimJob> {
    if (!modelId) {
      throw new Error('modelId is required');
    }
    this.assertRolloutCount(rolloutCount);

    const scene = await simSceneRepository.findById(sceneId);
    if (!scene) {
      throw new Error(`Unknown scene: ${sceneId}`);
    }

    const now = new Date();
    const job: SimJob = {
      jobId: uuid(),
      modelId,
      // Keep a human-readable `environment` for back-compat: built-in scenes
      // use their stable env id, twin scenes a `twin:<id>` label.
      environment: scene.builtinEnvId ?? `twin:${scene.twinId}`,
      sceneId: scene.id,
      embodiment: scene.embodimentTag,
      rolloutCount,
      backend: scene.backend,
      status: 'queued',
      progress: 0,
      createdAt: now,
      updatedAt: now,
    };

    return this.enqueueJob(job);
  }

  private assertRolloutCount(rolloutCount: number): void {
    if (rolloutCount < 1 || rolloutCount > 10000) {
      throw new Error('rolloutCount must be between 1 and 10000');
    }
  }

  /** Register a built job, persist it, and kick off real/mock progression. */
  private enqueueJob(job: SimJob): SimJob {
    this.jobs.set(job.jobId, job);
    console.log(
      `[SimulationService] Job queued: ${job.jobId} (model=${job.modelId}, env=${job.environment}` +
        `${job.sceneId ? `, scene=${job.sceneId}` : ''})`,
    );

    // Persist to DB — fire-and-forget; the in-memory copy is authoritative
    // for live progress, the DB is updated on state transitions.
    void simulationJobRepository.create(job).catch((err) => {
      console.error(`[SimulationService] Failed to persist job ${job.jobId}:`, err);
    });

    this.emit('job:created', job);

    // Choose DGX, real or mock execution
    if (this.isDgxJob(job)) {
      runInBackground(`[SimulationService] DGX job progression failed (${job.jobId}):`, () =>
        this.startDgxJobProgression(job.jobId)
      );
    } else if (this.canRunReal()) {
      runInBackground(`[SimulationService] real job progression failed (${job.jobId}):`, () =>
        this.startRealJobProgression(job.jobId)
      );
    } else {
      this.startMockJobProgression(job.jobId);
    }

    return job;
  }

  /**
   * Get a single job by ID
   */
  getJob(jobId: string): SimJob | undefined {
    return this.jobs.get(jobId);
  }

  /**
   * List all jobs with optional filtering
   */
  listJobs(filter?: SimJobFilter): SimJob[] {
    let jobs = Array.from(this.jobs.values());

    if (filter?.modelId) {
      jobs = jobs.filter((j) => j.modelId === filter.modelId);
    }
    if (filter?.environment) {
      jobs = jobs.filter((j) => j.environment === filter.environment);
    }
    if (filter?.status) {
      jobs = jobs.filter((j) => j.status === filter.status);
    }

    return jobs.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  /**
   * Cancel a job (only if queued or running)
   */
  cancelJob(jobId: string): SimJob {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Job not found: ${jobId}`);
    }
    if (job.status !== 'queued' && job.status !== 'running') {
      throw new Error(`Cannot cancel job in status: ${job.status}`);
    }

    // Clear any running timer (mock mode)
    const timer = this.timers.get(jobId);
    if (timer) {
      clearInterval(timer);
      this.timers.delete(jobId);
    }

    // Kill subprocess (real mode)
    const proc = this.processes.get(jobId);
    if (proc) {
      proc.kill('SIGTERM');
      this.processes.delete(jobId);
    }
    // A DGX job keeps running on the node unless it is told to stop.
    const dgxRun = this.dgxRuns.get(jobId);
    if (dgxRun) {
      dgxRun.handle.stop();
      this.dgxRuns.delete(jobId);
      void dgxRunnerClient.cancel(dgxRun.node, 'eval', jobId);
    } else if (this.isDgxJob(job)) {
      void this.cancelDgxRunOnItsNode(job);
    }

    job.status = 'failed';
    job.updatedAt = new Date();
    console.log(`[SimulationService] Job cancelled: ${jobId}`);
    void simulationJobRepository
      .update(jobId, { status: 'failed', failureReason: 'cancelled' })
      .catch((err) => console.error(`[SimulationService] Failed to persist cancel for ${jobId}:`, err));
    this.emit('job:cancelled', job);

    return job;
  }

  // ==========================================================================
  // ENVIRONMENTS
  // ==========================================================================

  /**
   * Get all available simulation environments (legacy built-in list).
   */
  getAvailableEnvironments(): SimEnvironment[] {
    return AVAILABLE_ENVIRONMENTS.filter(envAvailable);
  }

  /**
   * Get all registered simulation scenes — built-ins AND ready twin-derived
   * rooms (TASK-171). Replaces `getAvailableEnvironments` for the picker.
   */
  async getAvailableScenes(): Promise<SimSceneRecord[]> {
    const hidden = new Set(AVAILABLE_ENVIRONMENTS.filter((e) => !envAvailable(e)).map((e) => e.id));
    const scenes = await simSceneRepository.listAll();
    return scenes.filter((s) => !s.builtinEnvId || !hidden.has(s.builtinEnvId));
  }

  /**
   * Idempotently seed the built-in scenes into the SimScene registry so the
   * picker has a stable baseline even before any twin is scanned.
   */
  private async seedBuiltinScenes(): Promise<void> {
    try {
      // Every built-in, the DGX one too: this runs at import, before the
      // storage nodes are configured, and getAvailableScenes hides a scene
      // whose runner is missing at request time.
      for (const env of AVAILABLE_ENVIRONMENTS) {
        await simSceneRepository.upsertBuiltin({
          builtinEnvId: env.id,
          name: env.name,
          description: env.description,
          embodimentTag:
            env.embodiment ?? (env.id.startsWith('so101') ? 'so101' : 'generic'),
          backend: env.backend,
          // This runs at module import, outside any request scope, so the
          // tenant-isolation extension cannot stamp the row (TASK-285). Stamp
          // it here: a null-tenant built-in scene is invisible to the next
          // in-request upsert, which then CREATEs and hits P2002 on the unique
          // builtinEnvId.
          tenantId: MULTI_TENANCY_ENABLED ? DEFAULT_TENANT_ID : null,
        });
      }
    } catch (err) {
      console.error('[SimulationService] Failed to seed built-in scenes:', err);
    }
  }

  /**
   * Get the frames directory path for a job
   */
  getFramesDir(jobId: string): string | null {
    const job = this.jobs.get(jobId);
    return job?.framesDir ?? null;
  }

  /**
   * Get (or generate) an environment preview image path.
   * Returns null if the preview script is not available.
   */
  async getEnvironmentPreview(envId: string): Promise<string | null> {
    const previewPath = `/tmp/sim_preview_${envId}.jpg`;

    if (existsSync(previewPath)) {
      return previewPath;
    }

    // Generate preview via Python script
    const previewScript = path.resolve(
      path.dirname(EVALUATOR_SCRIPT),
      'render_preview.py'
    );
    if (!existsSync(previewScript)) {
      return null;
    }

    return new Promise((resolve) => {
      const proc = spawn('uv', ['run', 'python',
        previewScript,
        '--output', previewPath,
      ], {
        cwd: path.dirname(previewScript),
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      proc.stderr?.on('data', (data: Buffer) => {
        console.log(`[SimPreview] ${data.toString().trim()}`);
      });

      proc.on('close', (code) => {
        if (code === 0 && existsSync(previewPath)) {
          resolve(previewPath);
        } else {
          console.error(`[SimPreview] Preview generation failed with code ${code}`);
          resolve(null);
        }
      });

      proc.on('error', (err) => {
        console.error(`[SimPreview] Spawn error:`, err);
        resolve(null);
      });
    });
  }

  // ==========================================================================
  // SIM-TO-REAL COMPARISON
  // ==========================================================================

  /**
   * Get sim-to-real comparison data for a model — the REAL measured gap from
   * persisted SimToRealValidation rows (TASK-171 Phase 3). An empty array means
   * the model has not been validated against a real robot yet.
   *
   * The previous `sim * random(0.7..0.9)` approximation has been removed: the
   * gap is now `simSuccessRate − realSuccessRate` measured by running the same
   * policy in the twin scene and on the real robot in that physical room.
   */
  async getSimToRealComparison(modelId: string): Promise<SimToRealComparisonRow[]> {
    return simToRealValidationService.getComparisonForModel(modelId);
  }

  // ==========================================================================
  // INTERNAL: REAL JOB EXECUTION (MuJoCo subprocess)
  // ==========================================================================

  /** A job whose environment runs on the DGX node. */
  /**
   * Cancel a DGX run the server is not following (yet): one from before a
   * restart that has not been re-attached. It runs on its model's node.
   */
  private async cancelDgxRunOnItsNode(job: SimJob): Promise<void> {
    const modelVersion = await modelVersionRepository.findById(job.modelId).catch(() => null);
    const where = modelVersion?.artifactUri ? dgxRunnerClient.locate(modelVersion.artifactUri) : null;
    if (where && typeof where !== 'string') await dgxRunnerClient.cancel(where.node, 'eval', job.jobId);
  }

  private isDgxJob(job: SimJob): boolean {
    return AVAILABLE_ENVIRONMENTS.find((e) => e.id === job.environment)?.runner === 'dgx';
  }

  /**
   * Closed-loop evaluation on a DGX node (Isaac Sim): the model's checkpoint
   * must live on a storage node that runs the runner (`dgx://<node>/<root>/…`,
   * which is where that node's training worker registers it), and the run
   * happens there. The runner reports progress lines and a result with
   * per-rollout rows and one head-camera contact sheet per rollout; the sheets
   * are read through the storage node and kept here so the Frames tab can show
   * them, and every rollout becomes an EvaluationEpisode (source 'sim').
   */
  private async startDgxJobProgression(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) return;
    if (!dgxRunnerClient.isConfigured()) {
      return this.failJob(jobId, job, 'No storage node with a DGX runner is configured on this server (runner: in STORAGE_NODES_FILE)');
    }
    const modelVersion = await modelVersionRepository.findById(job.modelId).catch(() => null);
    if (job.status !== 'queued' && job.status !== 'running') return; // cancelled meanwhile
    const where = modelVersion?.artifactUri ? dgxRunnerClient.locate(modelVersion.artifactUri) : null;
    if (!modelVersion || !where || typeof where === 'string') {
      return this.failJob(
        jobId,
        job,
        modelVersion
          ? `Model ${modelVersion.version} is not stored on a DGX node with a runner ` +
              `(artifact ${modelVersion.artifactUri ?? 'none'}${typeof where === 'string' ? `: ${where}` : ''}); ` +
              'evaluate a model trained there'
          : `Model version ${job.modelId} not found — pick a registered model`
      );
    }
    const { node, location } = where;

    const framesDir = jobFramesDir(jobId);
    mkdirSync(framesDir, { recursive: true });
    job.status = 'running';
    job.framesDir = framesDir;
    job.updatedAt = new Date();
    void simulationJobRepository
      .update(jobId, { status: 'running', framesDir })
      .catch((err) => console.error(`[SimulationService] Failed to persist running for ${jobId}:`, err));
    this.emit('job:running', job);

    const profile = getEvalProfileForEnvironment(job.environment);
    const startedAt = new Date();
    const handle = dgxRunnerClient.startFollow(
      node,
      'eval',
      jobId,
      ['--checkpoint', formatNodeUri(location), '--starts', String(job.rolloutCount), '--max-steps', String(profile.maxSteps)],
      (event) => {
        const current = this.jobs.get(jobId);
        if (!current || current.status !== 'running' || event.type !== 'progress') return;
        if (typeof event.progress === 'number') current.progress = event.progress;
        current.updatedAt = new Date();
      }
    );
    this.dgxRuns.set(jobId, { handle, node });
    const result = await handle.done;
    if (this.dgxRuns.get(jobId)?.handle === handle) this.dgxRuns.delete(jobId);
    // Cancelled here, or the server is shutting down: the job is still running
    // on the node (or was cancelled there) and a restart re-attaches to it, so
    // nothing is recorded.
    if (result.status === DETACHED_STATUS) return;
    const current = this.jobs.get(jobId);
    if (!current || current.status !== 'running') return;
    if (result.status !== 'completed') {
      return this.failJob(jobId, current, String(result.error ?? 'evaluation failed on the DGX node'));
    }
    await this.completeDgxJob(jobId, current, result, node, modelVersion.id, profile.task, startedAt);
  }

  private async completeDgxJob(
    jobId: string,
    job: SimJob,
    result: DgxRunnerEvent,
    node: RunnerNode,
    modelVersionId: string,
    fallbackTask: string,
    startedAt: Date
  ): Promise<void> {
    const metrics = (result.metrics ?? {}) as SimMetrics & Record<string, unknown>;
    // The task the node's Isaac task code ran (the runner's RMS_TASK_NAME); the
    // environment's profile only when an older runner reports none.
    const taskPrompt = typeof result.task === 'string' && result.task.trim() ? result.task.trim() : fallbackTask;
    const frameRows = Array.isArray(result.frames)
      ? (result.frames as Array<{ episode: number; step: number; file: string; uri: string }>)
      : [];
    const frames: SimFrame[] = [];
    for (const f of frameRows) {
      const file = path.basename(String(f.file));
      if (!/^[A-Za-z0-9_.-]+\.(jpg|png)$/.test(file)) continue;
      // A contact sheet is a file in one of the node's roots, read like any other node file.
      const location = parseNodeStoragePath(typeof f.uri === 'string' ? f.uri : null, [node]);
      if (!location || typeof location === 'string') {
        console.error(`[SimulationService] Frame ${file} of ${jobId} is not inside a root of ${node.id}: ${String(f.uri)}`);
        continue;
      }
      try {
        writeFileSync(path.join(job.framesDir!, file), await storageNodeService.readWhole(node, location, MAX_FRAME_BYTES));
        frames.push({ episode: Number(f.episode), step: Number(f.step) || 0, file });
      } catch (err) {
        console.error(`[SimulationService] Failed to read frame ${file} for ${jobId}:`, err);
      }
    }

    job.metrics = metrics;
    job.frames = frames;
    job.status = 'completed';
    job.progress = 100;
    job.updatedAt = new Date();
    writeFileSync(jobResultsPath(jobId), JSON.stringify({ ...result, type: undefined }, null, 1));

    // One EvaluationEpisode per rollout, in rollout order, so the Evaluation
    // page and the model's success rate count these sim runs.
    const episodes = Array.isArray(result.episodes)
      ? (result.episodes as Array<Record<string, unknown>>)
      : [];
    let t = startedAt.getTime();
    const rows = episodes.map((ep) => {
      const durationMs = Math.round(Number(ep.wall_s ?? 0) * 1000);
      const begin = new Date(t);
      t += durationMs;
      return {
        modelVersionId,
        taskPrompt,
        startedAt: begin,
        endedAt: new Date(t),
        durationMs,
        success: Boolean(ep.success),
        errorType: ep.success ? null : typeof ep.failure_mode === 'string' ? ep.failure_mode : ep.error ? 'sim_error' : null,
        metadata: {
          source: 'sim',
          simJobId: jobId,
          environment: job.environment,
          rolloutIndex: Number(ep.unit ?? 0),
          rolloutOrderKnown: true,
          seed: ep.seed,
          finalDoorAngleDeg: ep.door_angle_deg,
          maxDoorAngleDeg: ep.max_door_angle_deg,
          ...(ep.error ? { error: ep.error } : {}),
          checkpoint: result.checkpoint,
        },
      };
    });
    await simulationJobRepository
      .update(jobId, { status: 'completed', progress: 100, metrics })
      .then(() => (frames.length > 0 ? simulationJobRepository.createFrames(jobId, frames) : undefined))
      .catch((err) => console.error(`[SimulationService] Failed to persist completion for ${jobId}:`, err));
    if (rows.length > 0) {
      await experimentRepository
        .createSimEpisodes(rows)
        .catch((err) => console.error(`[SimulationService] Failed to record episodes for ${jobId}:`, err));
    }
    console.log(
      `[SimulationService] Job completed (DGX): ${jobId}, success ${metrics.successRate}, frames=${frames.length}`
    );
    this.emit('job:completed', job);
  }

  /**
   * Check if real MuJoCo evaluation is available
   */
  private canRunReal(): boolean {
    if (process.env.SIMULATION_BACKEND === 'mock') {
      return false;
    }
    return existsSync(EVALUATOR_SCRIPT);
  }

  /**
   * Honesty label for API payloads (TASK-184 Phase 3): whether jobs execute on
   * the REAL MuJoCo evaluator subprocess or the mock metric generator. Named
   * `executionBackend` internally because SimJob.backend already means the sim
   * engine ('mujoco' | 'isaac'); routes surface it as `backend: 'mock' | 'real'`
   * at the response-envelope level.
   */
  getExecutionBackend(): 'mock' | 'real' {
    return this.canRunReal() ? 'real' : 'mock';
  }

  /**
   * The honesty label of ONE job: a DGX job is always a real Isaac Sim run,
   * whatever the local MuJoCo evaluator's state.
   */
  executionBackendFor(job: SimJob): 'mock' | 'real' {
    return this.isDgxJob(job) ? 'real' : this.getExecutionBackend();
  }

  /** The job as the API returns it: with its own `backendMode`. */
  withBackendMode<T extends SimJob>(job: T): T & { backendMode: 'mock' | 'real' } {
    return { ...job, backendMode: this.executionBackendFor(job) };
  }

  /**
   * Run a real MuJoCo evaluation via Python subprocess
   */
  private async startRealJobProgression(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) return;

    const outputPath = jobResultsPath(jobId);
    const framesDir = jobFramesDir(jobId);

    // Ensure the run directory exists for the Python subprocess to write into.
    try {
      mkdirSync(framesDir, { recursive: true });
    } catch (err) {
      console.error(`[SimulationService] Failed to create frames dir ${framesDir}:`, err);
    }

    // Transition to running
    job.status = 'running';
    job.framesDir = framesDir;
    job.updatedAt = new Date();
    console.log(`[SimulationService] Job running (real): ${jobId}`);
    void simulationJobRepository
      .update(jobId, { status: 'running', framesDir })
      .catch((err) => console.error(`[SimulationService] Failed to persist running for ${jobId}:`, err));
    this.emit('job:running', job);

    // For twin-derived scenes, download the MJCF into the evaluator's mjcf/
    // dir (so its relative <include> resolves) and pass it via --scene-file.
    if (job.sceneId) {
      try {
        job.sceneFile = await this.materializeSceneFile(job.sceneId, jobId);
      } catch (err) {
        // A scene whose MJCF/meshes can't be materialized must NOT silently fall
        // back to the bundled empty room — the gate would score the policy in the
        // wrong environment and still report a green simSuccessRate to the deploy
        // gate. Fail loudly instead (TASK-172.C review finding). Built-in scenes
        // (no mjcfKey) resolve to `undefined` without throwing and are unaffected.
        return this.failJob(
          jobId,
          job,
          `Failed to materialize scene ${job.sceneId}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }

    // Branch on the model type (TASK-172.C Phase 3): a sim-RL `rl_policy` is
    // scored by stepping evaluate_policy.py against its own policy.onnx (no VLA
    // server); a supervised VLA model goes through evaluate_vla.py as before.
    const modelVersion = await modelVersionRepository
      .findById(job.modelId)
      .catch((err) => {
        console.error(
          `[SimulationService] Failed to load model ${job.modelId} for ${jobId}:`,
          err
        );
        return null;
      });
    const isRlPolicy = modelVersion?.modelType === 'rl_policy';

    let policyDir: string | undefined;
    let args: string[];

    if (isRlPolicy) {
      if (!existsSync(EVALUATOR_POLICY_SCRIPT)) {
        return this.failJob(jobId, job, 'evaluate_policy.py not found (sim-RL gate)');
      }
      let policy: { policyFile: string; manifestFile?: string };
      try {
        policy = await this.materializePolicyFiles(modelVersion!, jobId);
      } catch (err) {
        return this.failJob(
          jobId,
          job,
          `Failed to fetch RL policy artifact: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
      policyDir = path.dirname(policy.policyFile);
      args = [
        'run', 'python',
        EVALUATOR_POLICY_SCRIPT,
        '--policy-file', policy.policyFile,
        '--episodes', String(job.rolloutCount),
        '--max-steps', '200',
        '--output', outputPath,
        '--frames-dir', framesDir,
      ];
      if (policy.manifestFile) {
        args.push('--manifest-file', policy.manifestFile);
      }
      if (job.sceneFile) {
        args.push('--scene-file', job.sceneFile);
      }
    } else {
      const profile =
        (job.embodiment ? VLA_EVAL_PROFILES[job.embodiment] : undefined) ??
        DEFAULT_VLA_PROFILE;

      args = [
        'run', 'python',
        EVALUATOR_SCRIPT,
        '--vla-server', VLA_SERVER_URL,
        '--environment', job.environment,
        '--episodes', String(job.rolloutCount),
        '--max-steps', String(profile.maxSteps),
        '--task', profile.task,
        '--output', outputPath,
        '--frames-dir', framesDir,
      ];
      if (job.embodiment) {
        args.push('--embodiment', job.embodiment);
      }
      if (profile.execHorizon !== undefined) {
        args.push('--exec-horizon', String(profile.execHorizon));
      }
      if (job.sceneFile) {
        args.push('--scene-file', job.sceneFile);
      }
    }

    // A cancel that arrived during the (now network-bound) scene/policy
    // downloads above set status='failed' but found no process to kill yet.
    // Re-check before spawning so we don't launch an un-killable evaluator for
    // an already-abandoned job. No await separates this check from the spawn +
    // processes.set, so the window is closed in single-threaded Node.
    if (this.jobs.get(jobId)?.status !== 'running') {
      this.cleanupSceneFile(job.sceneFile);
      if (policyDir) {
        try {
          rmSync(policyDir, { recursive: true, force: true });
        } catch {
          /* best-effort */
        }
      }
      console.log(`[SimulationService] Job ${jobId} cancelled before spawn; skipping eval`);
      return;
    }

    const proc = spawn('uv', args, {
      cwd: path.dirname(EVALUATOR_SCRIPT),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    this.processes.set(jobId, proc);

    // Parse stdout JSON lines for progress updates
    if (proc.stdout) {
      const rl = createInterface({ input: proc.stdout });
      rl.on('line', (line) => {
        try {
          const msg = JSON.parse(line);
          const current = this.jobs.get(jobId);
          if (!current || current.status !== 'running') return;

          if (msg.type === 'progress') {
            current.progress = msg.percent;
            current.updatedAt = new Date();
          }
        } catch {
          // Non-JSON output (log lines from Python), ignore
        }
      });
    }

    // Log stderr and keep a short tail so a failed job can report *why*.
    const stderrTail: string[] = [];
    if (proc.stderr) {
      const rl = createInterface({ input: proc.stderr });
      rl.on('line', (line) => {
        console.log(`[SimEval:${jobId.slice(0, 8)}] ${line}`);
        const trimmed = line.trim();
        if (trimmed) {
          stderrTail.push(trimmed);
          if (stderrTail.length > 30) stderrTail.shift();
        }
      });
    }

    // Handle process exit
    proc.on('close', (code) => {
      this.processes.delete(jobId);
      this.cleanupSceneFile(job.sceneFile);
      if (policyDir) {
        try {
          rmSync(policyDir, { recursive: true, force: true });
        } catch (err) {
          console.error(`[SimulationService] Failed to clean policy dir ${policyDir}:`, err);
        }
      }
      const current = this.jobs.get(jobId);
      if (!current || current.status !== 'running') return;

      if (code === 0 && existsSync(outputPath)) {
        try {
          const raw = readFileSync(outputPath, 'utf-8');
          const parsed = JSON.parse(raw);
          // Extract frames from output, rest is metrics
          const { frames, ...metrics } = parsed;
          current.metrics = metrics as SimMetrics;
          current.frames = frames as SimFrame[] | undefined;
          current.status = 'completed';
          current.progress = 100;
          current.updatedAt = new Date();
          console.log(`[SimulationService] Job completed (real): ${jobId}, frames=${frames?.length ?? 0}`);
          void simulationJobRepository
            .update(jobId, { status: 'completed', progress: 100, metrics: current.metrics })
            .then(() =>
              current.frames && current.frames.length > 0
                ? simulationJobRepository.createFrames(jobId, current.frames)
                : undefined
            )
            .catch((err) =>
              console.error(`[SimulationService] Failed to persist completion for ${jobId}:`, err)
            );
          this.emit('job:completed', current);
        } catch (err) {
          current.status = 'failed';
          current.updatedAt = new Date();
          console.error(`[SimulationService] Failed to parse results for ${jobId}:`, err);
          void simulationJobRepository
            .update(jobId, { status: 'failed', failureReason: 'parse error' })
            .catch((e) => console.error(`[SimulationService] Failed to persist parse-fail for ${jobId}:`, e));
          this.emit('job:failed', current);
        }
      } else {
        current.status = 'failed';
        current.updatedAt = new Date();
        const reason = summarizeStderr(stderrTail, code);
        current.failureReason = reason;
        console.error(`[SimulationService] Evaluator exited with code ${code} for ${jobId}: ${reason}`);
        void simulationJobRepository
          .update(jobId, { status: 'failed', failureReason: reason })
          .catch((err) => console.error(`[SimulationService] Failed to persist exit-fail for ${jobId}:`, err));
        this.emit('job:failed', current);
      }
    });

    proc.on('error', (err) => {
      this.processes.delete(jobId);
      this.cleanupSceneFile(job.sceneFile);
      const current = this.jobs.get(jobId);
      if (current) {
        current.status = 'failed';
        current.updatedAt = new Date();
        console.error(`[SimulationService] Evaluator spawn error for ${jobId}:`, err);
        void simulationJobRepository
          .update(jobId, { status: 'failed', failureReason: `spawn error: ${err.message}` })
          .catch((e) => console.error(`[SimulationService] Failed to persist spawn-fail for ${jobId}:`, e));
        this.emit('job:failed', current);
      }
    });
  }

  /**
   * Generate (or refresh) a MuJoCo scene for an existing twin on demand,
   * threading the twin's REAL occupancy floor-plan + semantic zones through the
   * canonical scene_builder so the room walls follow the scan (not just the
   * AABB box). Uploads `scene.mjcf.xml` as a twin artifact, records it on the
   * twin, and (up)registers the SimScene. Works even for twins built without
   * `ENABLE_SIM_SCENE` in the twin-builder. (TASK-171 fidelity follow-up.)
   */
  /**
   * Register an Isaac Sim scene for a twin. The USD stage is not built or
   * stored here: it lives where Isaac runs (a GPU node or an object store),
   * and the URI says where. The twin then reports a sim scene with backend
   * `isaac`, and the scene appears in the registry like a generated MuJoCo
   * one. A twin holds one scene, so this replaces a MuJoCo scene it had.
   */
  async registerIsaacSceneForTwin(
    twinId: string,
    input: { usdUri: string; name?: string; description?: string | null; embodimentTag?: string },
  ): Promise<SimSceneRecord> {
    if (!twinId) {
      throw new Error('twinId is required');
    }
    const twin = await digitalTwinRepository.findById(twinId);
    if (!twin) {
      throw new Error(`Unknown twin: ${twinId}`);
    }
    await digitalTwinRepository.update(twinId, {
      simSceneKey: input.usdUri,
      simSceneBackend: 'isaac',
    });
    return simSceneRepository.upsertForTwin({
      twinId,
      name: input.name?.trim() || `${twin.name} (Isaac Sim)`,
      description: input.description ?? 'Isaac Sim stage of this twin, run on the GPU node that holds it',
      embodimentTag: input.embodimentTag?.trim() || 'g1_dex3',
      backend: 'isaac',
      mjcfKey: null,
      usdKey: input.usdUri,
      bounds: {
        minX: twin.minX, minY: twin.minY, minZ: twin.minZ,
        maxX: twin.maxX, maxY: twin.maxY, maxZ: twin.maxZ,
      },
      status: 'ready',
    });
  }

  async generateSceneFromTwin(twinId: string): Promise<SimSceneRecord> {
    if (!twinId) {
      throw new Error('twinId is required');
    }
    const twin = await digitalTwinRepository.findById(twinId);
    if (!twin) {
      throw new Error(`Unknown twin: ${twinId}`);
    }
    const bounds = {
      minX: twin.minX, minY: twin.minY, minZ: twin.minZ,
      maxX: twin.maxX, maxY: twin.maxY, maxZ: twin.maxZ,
    };
    if (!(bounds.maxX > bounds.minX && bounds.maxY > bounds.minY)) {
      throw new Error(`Twin ${twinId} has no usable bounds (scan not complete?)`);
    }

    const workDir = mkdtempSync(path.join(tmpdir(), `twinscene-${twinId}-`));
    const outPath = path.join(workDir, 'scene.mjcf.xml');
    try {
      // Materialize the scanned room mesh (GLB) when present, so the builder can
      // convert + CoACD-decompose it into true convex collision geometry
      // (TASK-173). Degenerate/solid meshes are auto-rejected by the converter,
      // which then falls back to the occupancy floor-plan below — so we always
      // pass the occupancy too. Decomposed pieces are written to a host-local dir
      // (not workDir, which is deleted in finally) and the MJCF references them by
      // ABSOLUTE path. NOTE: only the MJCF is uploaded to durable storage, not the
      // OBJ pieces — so the generated scene resolves its mesh assets only on this
      // same host while twin_meshes/ persists. A job on another host (or after a
      // git-clean of the gitignored dir) fails fast in materializeSceneFile with a
      // "regenerate the scene" error rather than an opaque MuJoCo load failure.
      // Multi-host durability (uploading the OBJs as twin artifacts) is tracked in
      // TASK-172; today the real backend only runs on the single sim host.
      let meshPath: string | undefined;
      let meshOutDir: string | undefined;
      if (twin.meshKey) {
        meshPath = path.join(workDir, 'mesh.glb');
        await pipeline(
          await modelStorage.getTwinArtifactStream(twin.meshKey),
          createWriteStream(meshPath)
        );
        meshOutDir = path.join(
          path.dirname(SCENE_BUILDER_SCRIPT), 'mjcf', 'twin_meshes', twinId
        );
      }

      // Materialize the occupancy floor-plan locally when the twin has one, so
      // the builder extrudes real walls instead of falling back to the AABB box.
      let pgmPath: string | undefined;
      let yamlPath: string | undefined;
      if (twin.occupancyPgmKey) {
        pgmPath = path.join(workDir, 'occupancy.pgm');
        await pipeline(
          await modelStorage.getTwinArtifactStream(twin.occupancyPgmKey),
          createWriteStream(pgmPath)
        );
        if (twin.occupancyYamlKey) {
          yamlPath = path.join(workDir, 'occupancy.yaml');
          await pipeline(
            await modelStorage.getTwinArtifactStream(twin.occupancyYamlKey),
            createWriteStream(yamlPath)
          );
        }
      }

      // Semantic zones (charging→spawn, workcell→goal, keepout→penalty).
      const zones = await twinZoneRepository.listByTwin(twinId);
      const zonesPath = path.join(workDir, 'zones.json');
      writeFileSync(
        zonesPath,
        JSON.stringify(
          zones.map((z) => ({
            name: z.name,
            type: z.type,
            points: z.points.map((p) => [p.x, p.y]),
            minZ: z.minZ,
            maxZ: z.maxZ,
          }))
        )
      );

      const args = [
        'run', 'python', SCENE_BUILDER_SCRIPT, 'generate',
        '--aabb',
        String(bounds.minX), String(bounds.minY), String(bounds.minZ),
        String(bounds.maxX), String(bounds.maxY), String(bounds.maxZ),
        '--out', outPath,
        '--resolution', String(twin.resolution ?? 0.05),
        '--zones-json', zonesPath,
        '--embodiment', 'g1',
      ];
      if (meshPath) {
        args.push('--mesh', meshPath);
        if (meshOutDir) args.push('--mesh-out-dir', meshOutDir);
      }
      if (pgmPath) {
        args.push('--occupancy-pgm', pgmPath);
        if (yamlPath) args.push('--occupancy-yaml', yamlPath);
      }

      await runSceneBuilder(args, path.dirname(SCENE_BUILDER_SCRIPT));

      const mjcf = readFileSync(outPath);
      const mjcfKey = await modelStorage.uploadTwinArtifact(twinId, 'scene.mjcf.xml', mjcf);

      // Record on the twin so its DTO reports a sim scene, and register it.
      await digitalTwinRepository.update(twinId, {
        simSceneKey: mjcfKey,
        simSceneBackend: 'mujoco',
      });
      const scene = await simSceneRepository.upsertForTwin({
        twinId,
        name: `${twin.name} (scanned room)`,
        description: 'Twin-derived MuJoCo scene — Unitree G1 in the scanned room',
        embodimentTag: 'g1',
        backend: 'mujoco',
        mjcfKey,
        bounds,
        status: 'ready',
      });
      console.log(
        `[SimulationService] Generated SimScene for twin ${twinId}` +
          (pgmPath ? ' (occupancy floor-plan)' : ' (AABB perimeter fallback)')
      );
      return scene;
    } finally {
      try {
        rmSync(workDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  }

  /**
   * Download a twin scene's MJCF into the evaluator's mjcf/ directory so its
   * relative `<include file="g1/…">` resolves, returning the local path. The
   * file is unique per job and removed once the evaluator exits.
   */
  private async materializeSceneFile(sceneId: string, jobId: string): Promise<string | undefined> {
    const scene = await simSceneRepository.findById(sceneId);
    if (!scene || !scene.mjcfKey) return undefined;

    const mjcfDir = path.join(path.dirname(EVALUATOR_SCRIPT), 'mjcf');
    const dest = path.join(mjcfDir, `.twinscene_${jobId}.xml`);
    mkdirSync(mjcfDir, { recursive: true });
    const stream = await modelStorage.getTwinArtifactStream(scene.mjcfKey);
    await pipeline(stream, createWriteStream(dest));

    // The MJCF references decomposed room meshes (TASK-173) by ABSOLUTE path into
    // a host-local dir that is not uploaded to durable storage. Verify they exist
    // up front so a cross-host / git-cleaned scene fails with an actionable reason
    // instead of an opaque MuJoCo "file not found". (Relative `<include>` paths —
    // the G1 model + its meshes — resolve against mjcfDir and are not checked.)
    const mjcfText = readFileSync(dest, 'utf8');
    const missing = [...mjcfText.matchAll(/file="([^"]+)"/g)]
      .map((m) => m[1])
      .filter((f) => path.isAbsolute(f) && !existsSync(f));
    if (missing.length > 0) {
      this.cleanupSceneFile(dest);
      throw new Error(
        `Scene ${sceneId} references ${missing.length} missing mesh asset(s) ` +
          `(e.g. ${path.basename(missing[0])}); regenerate the scene for this twin.`
      );
    }

    console.log(`[SimulationService] Materialized scene ${sceneId} → ${dest}`);
    return dest;
  }

  /** Remove a per-job materialized scene file (best-effort). */
  private cleanupSceneFile(sceneFile?: string): void {
    if (!sceneFile) return;
    try {
      rmSync(sceneFile, { force: true });
    } catch {
      // best-effort cleanup
    }
  }

  /**
   * Download a sim-RL policy's artifacts (policy.onnx + optional manifest.json)
   * from the MODEL_CHECKPOINTS bucket into a per-job dir (TASK-172.C Phase 3).
   * The training worker uploads them under `<trainingJobId>/…` and `completeJob`
   * sets `ModelVersion.trainingJobId = jobId`, so that prefix locates them. The
   * manifest carries the VecNormalize obs stats; it is optional (the gate falls
   * back to identity normalization when absent).
   */
  private async materializePolicyFiles(
    modelVersion: ModelVersion,
    jobId: string
  ): Promise<{ policyFile: string; manifestFile?: string }> {
    const prefix = modelVersion.trainingJobId;
    if (!prefix) {
      throw new Error(`ModelVersion ${modelVersion.id} has no trainingJobId`);
    }
    const destDir = path.join(SIM_RUNS_DIR, jobId, 'policy');
    mkdirSync(destDir, { recursive: true });

    const policyFile = path.join(destDir, 'policy.onnx');
    try {
      const policyStream = await modelStorage.getModelCheckpointStream(`${prefix}/policy.onnx`);
      await pipeline(policyStream, createWriteStream(policyFile));
    } catch (err) {
      // No subprocess spawns on this path, so proc 'close' never fires to clean
      // up — remove the empty/partial dir here so failed RL evals don't leak it.
      try {
        rmSync(destDir, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
      throw err;
    }

    let manifestFile: string | undefined = path.join(destDir, 'manifest.json');
    try {
      const manifestStream = await modelStorage.getModelCheckpointStream(`${prefix}/manifest.json`);
      await pipeline(manifestStream, createWriteStream(manifestFile));
    } catch (err) {
      // A genuinely-absent manifest is fine — the gate falls back to identity
      // normalization. A *transient* storage error is not: don't silently
      // conflate the two. Surface non-not-found errors, and drop any partial
      // file so PolicyBackend's sibling auto-discovery can't read a truncated
      // manifest. Either way fall back rather than failing the whole eval.
      if (!isNotFoundError(err)) {
        console.warn(
          `[SimulationService] manifest fetch failed (non-not-found) for ${prefix}/manifest.json:`,
          err
        );
      }
      try {
        rmSync(manifestFile, { force: true });
      } catch {
        /* best-effort */
      }
      manifestFile = undefined;
    }

    console.log(`[SimulationService] Materialized RL policy ${modelVersion.id} → ${policyFile}`);
    return { policyFile, manifestFile };
  }

  /** Mark a real job failed with a reason before its subprocess spawns. */
  private failJob(jobId: string, job: SimJob, reason: string): void {
    console.error(`[SimulationService] ${reason} for ${jobId}`);
    job.status = 'failed';
    job.failureReason = reason;
    job.updatedAt = new Date();
    void simulationJobRepository
      .update(jobId, { status: 'failed', failureReason: reason })
      .catch((err) => console.error(`[SimulationService] Failed to persist fail for ${jobId}:`, err));
    this.emit('job:failed', job);
  }

  // ==========================================================================
  // INTERNAL: MOCK JOB PROGRESSION (fallback)
  // ==========================================================================

  private startMockJobProgression(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job) return;

    console.log(`[SimulationService] Job running (mock): ${jobId}`);

    // Transition to running after 1s
    setTimeout(() => {
      const j = this.jobs.get(jobId);
      if (!j || j.status !== 'queued') return;

      j.status = 'running';
      j.updatedAt = new Date();
      void simulationJobRepository
        .update(jobId, { status: 'running' })
        .catch((err) => console.error(`[SimulationService] Failed to persist running (mock) for ${jobId}:`, err));
      this.emit('job:running', j);

      // Progress increment every 500ms
      const progressStep = Math.max(1, Math.floor(100 / (job.rolloutCount / 5)));
      const timer = setInterval(() => {
        const current = this.jobs.get(jobId);
        if (!current || current.status !== 'running') {
          clearInterval(timer);
          this.timers.delete(jobId);
          return;
        }

        current.progress = Math.min(100, current.progress + progressStep);
        current.updatedAt = new Date();

        if (current.progress >= 100) {
          clearInterval(timer);
          this.timers.delete(jobId);
          current.status = 'completed';
          current.metrics = this.generateMockMetrics();
          current.updatedAt = new Date();
          console.log(`[SimulationService] Job completed (mock): ${jobId}`);
          void simulationJobRepository
            .update(jobId, { status: 'completed', progress: 100, metrics: current.metrics })
            .catch((err) =>
              console.error(`[SimulationService] Failed to persist mock completion for ${jobId}:`, err)
            );
          this.emit('job:completed', current);
        }
      }, 500);

      this.timers.set(jobId, timer);
    }, 1000);
  }

  /**
   * Generate realistic mock metrics for a completed simulation
   */
  private generateMockMetrics(): SimMetrics {
    return {
      successRate: Math.round((0.6 + Math.random() * 0.35) * 1000) / 1000,
      avgStepsToCompletion: Math.floor(15 + Math.random() * 35),
      collisionCount: Math.floor(Math.random() * 6),
      avgEpisodeDuration: Math.round((5 + Math.random() * 25) * 100) / 100,
    };
  }

  // ==========================================================================
  // CLEANUP
  // ==========================================================================

  /**
   * Stop all running timers and processes (for graceful shutdown / tests)
   */
  cleanup(): void {
    for (const [, timer] of this.timers) {
      clearInterval(timer);
    }
    this.timers.clear();

    for (const [, proc] of this.processes) {
      proc.kill('SIGTERM');
    }
    this.processes.clear();
    for (const [, run] of this.dgxRuns) run.handle.stop();
    this.dgxRuns.clear();

    this.jobs.clear();
  }
}

export const simulationService = SimulationService.getInstance();

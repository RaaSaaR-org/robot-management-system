/**
 * @file simulation.routes.ts
 * @description REST API routes for simulation job management
 * @feature simulation
 */

import { Router, type Request, type Response } from 'express';
import { existsSync, createReadStream } from 'fs';
import path from 'path';
import { simulationService } from '../services/SimulationService.js';
import { simToRealValidationService } from '../services/SimToRealValidationService.js';
import { modelVersionRepository } from '../repositories/index.js';
import { sendFailure } from '../utils/routeErrors.js';

export const simulationRoutes = Router();

// ============================================================================
// POST /api/simulation/jobs — Submit a new simulation job
// ============================================================================

simulationRoutes.post('/jobs', async (req: Request, res: Response) => {
  try {
    const { modelId, environment, sceneId, rolloutCount, backend } = req.body;

    if (!modelId) {
      return res.status(400).json({ error: 'modelId is required' });
    }
    if (!rolloutCount || typeof rolloutCount !== 'number') {
      return res.status(400).json({ error: 'rolloutCount is required and must be a number' });
    }

    // Scene-registry path (TASK-171): backend + embodiment + scene file are
    // resolved from the SimScene. Legacy path still accepts environment+backend.
    let job;
    if (sceneId) {
      job = await simulationService.submitJobForScene(modelId, sceneId, rolloutCount);
    } else {
      if (!environment) {
        return res.status(400).json({ error: 'environment or sceneId is required' });
      }
      if (!backend) {
        return res.status(400).json({ error: 'backend is required' });
      }
      job = simulationService.submitJob(modelId, environment, rolloutCount, backend);
    }

    res.status(201).json({
      job: simulationService.withBackendMode(job),
      // Honesty label (TASK-184 Phase 3): 'real' = MuJoCo evaluator subprocess,
      // 'mock' = generated metrics. NOT the sim engine (that is job.backend).
      backend: simulationService.getExecutionBackend(),
      message: 'Simulation job submitted successfully',
    });
  } catch (error) {
    console.error('[SimulationRoutes] Error submitting job:', error);
    sendFailure(res, error, 'Failed to submit simulation job', 400);
  }
});

// ============================================================================
// GET /api/simulation/jobs — List all simulation jobs
// ============================================================================

simulationRoutes.get('/jobs', async (req: Request, res: Response) => {
  try {
    const filter: { modelId?: string; environment?: string; status?: 'queued' | 'running' | 'completed' | 'failed' } = {};

    if (req.query.modelId) {
      filter.modelId = req.query.modelId as string;
    }
    if (req.query.environment) {
      filter.environment = req.query.environment as string;
    }
    if (req.query.status) {
      filter.status = req.query.status as 'queued' | 'running' | 'completed' | 'failed';
    }

    const jobs = simulationService.listJobs(filter);

    res.json({
      jobs: jobs.map((j) => simulationService.withBackendMode(j)),
      backend: simulationService.getExecutionBackend(),
    });
  } catch (error) {
    console.error('[SimulationRoutes] Error listing jobs:', error);
    sendFailure(res, error, 'Failed to list simulation jobs', 500);
  }
});

// ============================================================================
// GET /api/simulation/jobs/:id — Get a specific simulation job
// ============================================================================

simulationRoutes.get('/jobs/:id', async (req: Request, res: Response) => {
  try {
    const job = simulationService.getJob(req.params.id);

    if (!job) {
      return res.status(404).json({ error: 'Simulation job not found' });
    }

    res.json({ job: simulationService.withBackendMode(job), backend: simulationService.getExecutionBackend() });
  } catch (error) {
    console.error('[SimulationRoutes] Error getting job:', error);
    sendFailure(res, error, 'Failed to get simulation job', 500);
  }
});

// ============================================================================
// DELETE /api/simulation/jobs/:id — Cancel a simulation job
// ============================================================================

simulationRoutes.delete('/jobs/:id', async (req: Request, res: Response) => {
  try {
    const job = simulationService.cancelJob(req.params.id);

    res.json({
      job,
      backend: simulationService.getExecutionBackend(),
      message: 'Simulation job cancelled',
    });
  } catch (error) {
    console.error('[SimulationRoutes] Error cancelling job:', error);
    sendFailure(res, error, 'Failed to cancel simulation job', 400);
  }
});

// ============================================================================
// GET /api/simulation/environments — List available simulation environments
// ============================================================================

simulationRoutes.get('/environments', async (_req: Request, res: Response) => {
  try {
    const environments = simulationService.getAvailableEnvironments();

    res.json({ environments });
  } catch (error) {
    console.error('[SimulationRoutes] Error listing environments:', error);
    sendFailure(res, error, 'Failed to list environments', 500);
  }
});

// ============================================================================
// GET /api/simulation/scenes — Registered scenes (built-ins + ready twins)
// ============================================================================

simulationRoutes.get('/scenes', async (_req: Request, res: Response) => {
  try {
    const scenes = await simulationService.getAvailableScenes();
    res.json({ scenes });
  } catch (error) {
    console.error('[SimulationRoutes] Error listing scenes:', error);
    sendFailure(res, error, 'Failed to list scenes', 500);
  }
});

// ============================================================================
// POST /api/simulation/scenes/generate — build/refresh a twin's MuJoCo scene
// from its real occupancy floor-plan + zones (works for any ready twin).
// ============================================================================

simulationRoutes.post('/scenes/generate', async (req: Request, res: Response) => {
  try {
    const { twinId } = req.body ?? {};
    if (!twinId || typeof twinId !== 'string') {
      return res.status(400).json({ error: 'twinId is required' });
    }
    const scene = await simulationService.generateSceneFromTwin(twinId);
    res.status(201).json({ scene });
  } catch (error) {
    console.error('[SimulationRoutes] Error generating scene:', error);
    // Both sentences are SimulationService's own, so they stay readable.
    if (error instanceof Error && /Unknown twin|no usable bounds/.test(error.message)) {
      return res.status(404).json({ error: error.message });
    }
    sendFailure(res, error, 'Failed to generate scene', 500);
  }
});

// ============================================================================
// POST /api/simulation/scenes/isaac — register a twin's Isaac Sim stage (USD)
// that lives on a GPU node or in an object store; nothing is uploaded.
// ============================================================================

/** Where a USD stage may live: a storage node, an object store, or a path on the sim host. */
const USD_URI = /^(dgx|s3|file):\/\/\S+\.usd[acz]?$/i;

simulationRoutes.post('/scenes/isaac', async (req: Request, res: Response) => {
  try {
    const { twinId, usdUri, name, description, embodimentTag } = req.body ?? {};
    if (!twinId || typeof twinId !== 'string') {
      return res.status(400).json({ error: 'twinId is required' });
    }
    if (typeof usdUri !== 'string' || usdUri.length > 1024 || !USD_URI.test(usdUri)) {
      return res.status(400).json({ error: 'usdUri must be a dgx://, s3:// or file:// URI of a .usd, .usda, .usdc or .usdz stage' });
    }
    for (const [key, value, max] of [['name', name, 200], ['description', description, 2000], ['embodimentTag', embodimentTag, 100]] as const) {
      if (value !== undefined && value !== null && (typeof value !== 'string' || value.length > max)) {
        return res.status(400).json({ error: `${key} must be a string of at most ${max} characters` });
      }
    }
    const scene = await simulationService.registerIsaacSceneForTwin(twinId, { usdUri, name, description, embodimentTag });
    res.status(201).json({ scene });
  } catch (error) {
    console.error('[SimulationRoutes] Error registering Isaac scene:', error);
    if (error instanceof Error && /^Unknown twin/.test(error.message)) {
      return res.status(404).json({ error: error.message });
    }
    sendFailure(res, error, 'Failed to register Isaac scene', 500);
  }
});

// ============================================================================
// GET /api/simulation/comparison/:modelId — Sim-to-real comparison
// ============================================================================

simulationRoutes.get('/comparison/:modelId', async (req: Request, res: Response) => {
  try {
    const comparisons = await simulationService.getSimToRealComparison(req.params.modelId);

    res.json({ comparisons });
  } catch (error) {
    console.error('[SimulationRoutes] Error getting comparison:', error);
    sendFailure(res, error, 'Failed to get sim-to-real comparison', 500);
  }
});

// ============================================================================
// Sim-to-Real validations (TASK-171 Phase 3)
// ============================================================================

// POST /api/simulation/validations — record a measured sim-to-real gap. The
// real success rate is derived from real-hardware EvaluationEpisodes when not
// supplied explicitly.
simulationRoutes.post('/validations', async (req: Request, res: Response) => {
  try {
    const {
      modelVersionId,
      modelVersion,
      twinId,
      simSceneId,
      embodimentTag,
      simSuccessRate,
      simOnly,
      realSuccessRate,
      realTestCount,
      realRobotId,
      period,
      taskCategories,
      notes,
    } = req.body;

    if (!modelVersionId) {
      return res.status(400).json({ error: 'modelVersionId is required' });
    }
    if (typeof simSuccessRate !== 'number') {
      return res.status(400).json({ error: 'simSuccessRate (0–1) is required and must be a number' });
    }

    // Sim-only gate (TASK-172.C): an `rl_policy` has no real-hardware
    // counterpart, so its validation must store a null gap and let the deploy
    // gate fall back to an absolute simSuccessRate threshold. Honour an explicit
    // `simOnly`, else auto-derive it from the model type so a caller that forgets
    // the flag does not get a bogus realSuccessRate=0 → domainGap=simSuccessRate.
    let resolvedSimOnly = simOnly;
    if (resolvedSimOnly === undefined) {
      const mv = await modelVersionRepository.findById(modelVersionId).catch(() => null);
      resolvedSimOnly = mv?.modelType === 'rl_policy';
    }

    const validation = await simToRealValidationService.createValidation({
      modelVersionId,
      modelVersion,
      twinId,
      simSceneId,
      embodimentTag,
      simSuccessRate,
      simOnly: resolvedSimOnly,
      realSuccessRate,
      realTestCount,
      realRobotId,
      period,
      taskCategories,
      notes,
    });

    res.status(201).json({ validation, message: 'Sim-to-real validation recorded' });
  } catch (error) {
    console.error('[SimulationRoutes] Error creating validation:', error);
    sendFailure(res, error, 'Failed to record validation', 400);
  }
});

// GET /api/simulation/validations/:modelVersionId — list validations for a model
simulationRoutes.get('/validations/:modelVersionId', async (req: Request, res: Response) => {
  try {
    const validations = await simToRealValidationService.listForModelVersion(
      req.params.modelVersionId,
    );
    res.json({ validations });
  } catch (error) {
    console.error('[SimulationRoutes] Error listing validations:', error);
    sendFailure(res, error, 'Failed to list validations', 500);
  }
});

// ============================================================================
// GET /api/simulation/jobs/:id/frames/:filename — Serve a captured frame image
// ============================================================================

simulationRoutes.get('/jobs/:id/frames/:filename', async (req: Request, res: Response) => {
  try {
    const framesDir = simulationService.getFramesDir(req.params.id);
    if (!framesDir) {
      return res.status(404).json({ error: 'No frames available for this job' });
    }

    const filename = path.basename(req.params.filename); // Prevent path traversal
    const framePath = path.join(framesDir, filename);

    if (!existsSync(framePath)) {
      return res.status(404).json({ error: 'Frame not found' });
    }

    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    createReadStream(framePath).pipe(res);
  } catch (error) {
    console.error('[SimulationRoutes] Error serving frame:', error);
    res.status(500).json({ error: 'Failed to serve frame' });
  }
});

// ============================================================================
// GET /api/simulation/preview/:environment — Serve environment preview image
// ============================================================================

simulationRoutes.get('/preview/:environment', async (req: Request, res: Response) => {
  try {
    const previewPath = await simulationService.getEnvironmentPreview(req.params.environment);

    if (!previewPath) {
      return res.status(404).json({ error: 'Preview not available' });
    }

    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    createReadStream(previewPath).pipe(res);
  } catch (error) {
    console.error('[SimulationRoutes] Error serving preview:', error);
    res.status(500).json({ error: 'Failed to serve preview' });
  }
});

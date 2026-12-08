/**
 * @file models.routes.ts
 * @description REST API for the VLA model registry: list, register (POST), amend
 *   (PATCH), read one with its relations and evaluation rollup, and walk its
 *   lineage. The deployment UI (deploymentApi `GET /api/models/versions`) needs
 *   the list to populate the "Select Model Version" step; it filters client-side
 *   to deploymentStatus === 'staging'.
 * @feature deployment
 */
import { Router, type Request, type Response } from 'express';
import { modelVersionRepository } from '../repositories/index.js';
import { modelRegistryService } from '../services/ModelRegistryService.js';
import { modelUploadService } from '../services/modelUpload/ModelUploadService.js';
import { datasetRepository } from '../repositories/index.js';
import {
  ModelDeploymentStatuses,
  type CreateModelVersionInput,
  type ModelDeploymentStatus,
  type ModelType,
  type TrainingMetrics,
  type UpdateModelVersionInput,
} from '../types/vla.types.js';
import { sendFailure } from '../utils/routeErrors.js';
import { parseIntegerParam } from '../utils/pagination.js';
import { auditBuildAct } from '../services/buildAudit.js';
import type { AuthenticatedRequest } from '../middleware/auth.middleware.js';

export const modelsRoutes = Router();

function actorOf(req: Request): string | undefined {
  return (req as AuthenticatedRequest).user?.id;
}

/**
 * Schemes an `artifactUri` may carry, following the `TrainingRunManifestDataset.uri`
 * convention in `types/mixture.types.ts` — and enforced for the same reason: a
 * bare path is not portable, so a machine handed one fails in a way nobody can
 * debug.
 */
const ACCEPTED_ARTIFACT_URI_SCHEMES = ['hf://', 's3://', 'file://'] as const;

const ARTIFACT_URI_SCHEME_ERROR =
  `artifactUri must be scheme-tagged with one of ${ACCEPTED_ARTIFACT_URI_SCHEMES.join(', ')} — ` +
  'a bare path is not portable and fails on another machine in a way nobody can debug';

const MODEL_TYPES: readonly ModelType[] = ['vla', 'rl_policy'];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** A nullable string field: present-and-string, present-and-null, or absent. */
function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function hasAcceptedScheme(uri: string): boolean {
  return ACCEPTED_ARTIFACT_URI_SCHEMES.some(
    (scheme) => uri.startsWith(scheme) && uri.length > scheme.length
  );
}

/**
 * GET /api/models
 * Base-path index: serves the model-version collection (same data as
 * /versions) so the base path answers like its sibling collections instead
 * of 404ing.
 */
modelsRoutes.get('/', async (_req: Request, res: Response) => {
  try {
    const result = await modelVersionRepository.findAll();
    res.json({ modelVersions: result.data, pagination: result.pagination });
  } catch (err) {
    sendFailure(res, err, 'Failed to list model versions', 500);
  }
});

/**
 * GET /api/models/versions
 * List model versions, newest first (created by TrainingOrchestrator.completeJob).
 * Response shape matches the deployment client: `{ modelVersions, pagination }`.
 * Optional query: `artifactUriPrefix` (e.g. `dgx://` — the models whose weights
 * stay on a DGX node, TASK-515), `page`, `pageSize` (default 50, at most 200).
 */
modelsRoutes.get('/versions', async (req: Request, res: Response) => {
  try {
    const prefix = typeof req.query.artifactUriPrefix === 'string' ? req.query.artifactUriPrefix.trim() : '';
    if (prefix.length > 200) {
      return res.status(400).json({ error: 'artifactUriPrefix must be at most 200 characters' });
    }
    const page = parseIntegerParam(req.query.page, 'page', { min: 1 });
    const pageSize = parseIntegerParam(req.query.pageSize, 'pageSize', { min: 1, max: 200 });
    const result = await modelVersionRepository.findAll(
      prefix || page !== undefined || pageSize !== undefined
        ? { ...(prefix ? { artifactUriPrefix: prefix } : {}), page, pageSize }
        : undefined
    );
    res.json({ modelVersions: result.data, pagination: result.pagination });
  } catch (err) {
    sendFailure(res, err, 'Failed to list model versions', 500);
  }
});

/**
 * POST /api/models/versions
 * Register a model version. `trainingJobId` is optional: an imported checkpoint
 * was trained somewhere this server cannot see, so there is no TrainingJob row
 * to point at.
 */
modelsRoutes.post('/versions', async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;

  if (!isNonEmptyString(body.version)) {
    return res.status(400).json({ error: 'version is required' });
  }
  if (!isNonEmptyString(body.artifactUri)) {
    return res.status(400).json({ error: 'artifactUri is required' });
  }
  if (!hasAcceptedScheme(body.artifactUri)) {
    return res.status(400).json({ error: ARTIFACT_URI_SCHEME_ERROR });
  }
  if (body.modelType !== undefined && !MODEL_TYPES.includes(body.modelType as ModelType)) {
    return res.status(400).json({ error: `modelType must be one of ${MODEL_TYPES.join(', ')}` });
  }
  if (
    body.deploymentStatus !== undefined &&
    !ModelDeploymentStatuses.includes(body.deploymentStatus as ModelDeploymentStatus)
  ) {
    return res
      .status(400)
      .json({ error: `deploymentStatus must be one of ${ModelDeploymentStatuses.join(', ')}` });
  }

  const parentModelVersionId = isNonEmptyString(body.parentModelVersionId)
    ? body.parentModelVersionId
    : null;

  try {
    // Checked here rather than left to the foreign key, so a bad parent comes
    // back as a 400 naming the field instead of an opaque write failure.
    if (parentModelVersionId && !(await modelVersionRepository.findById(parentModelVersionId))) {
      return res
        .status(400)
        .json({ error: `parentModelVersionId ${parentModelVersionId} does not exist` });
    }

    const input: CreateModelVersionInput = {
      skillId: isNonEmptyString(body.skillId) ? body.skillId : null,
      trainingJobId: isNonEmptyString(body.trainingJobId) ? body.trainingJobId : null,
      name: isNonEmptyString(body.name) ? body.name : null,
      // Nothing registered through this endpoint came out of this server's
      // orchestrator; one registered against a parent is a fine-tune of it.
      sourceKind: parentModelVersionId ? 'derived' : 'imported',
      parentModelVersionId,
      version: body.version,
      artifactUri: body.artifactUri,
      trainingMetrics: body.trainingMetrics as TrainingMetrics | undefined,
      validationMetrics: body.validationMetrics as TrainingMetrics | undefined,
    };
    if (body.modelType !== undefined) input.modelType = body.modelType as ModelType;
    if (body.deploymentStatus !== undefined) {
      input.deploymentStatus = body.deploymentStatus as ModelDeploymentStatus;
    }

    // Through the service, not the repository: a registration that names a
    // skill has to move the skill's own pointer too (TASK-238).
    const modelVersion = await modelRegistryService.register(input);
    await auditBuildAct({
      resourceType: 'model_version',
      resourceId: modelVersion.id,
      action: 'create',
      actorId: actorOf(req),
      metadata: { version: modelVersion.version, artifactUri: modelVersion.artifactUri },
    });
    res.status(201).json({ modelVersion });
  } catch (err) {
    sendFailure(res, err, 'Failed to register model version', 500);
  }
});

/** Longest `notes` a PATCH accepts — the same limit a model upload has. */
const MAX_NOTES_LENGTH = 4000;
/** Longest `version` a PATCH accepts — the same limit a model upload has. */
const MAX_VERSION_LENGTH = 100;

/**
 * PATCH /api/models/versions/:id
 * Amend a registered model: link it to a skill, rename it, correct its
 * `version` or `notes` (TASK-505), or move it along the deployment ladder. An
 * explicit `null` clears `skillId` / `name` / `notes`; an absent key leaves the
 * column untouched. `version` cannot be cleared.
 */
modelsRoutes.patch('/versions/:id', async (req: Request, res: Response) => {
  const { id } = req.params;
  const body = (req.body ?? {}) as Record<string, unknown>;

  if ('skillId' in body && !isNullableString(body.skillId)) {
    return res.status(400).json({ error: 'skillId must be a string or null' });
  }
  if ('name' in body && !isNullableString(body.name)) {
    return res.status(400).json({ error: 'name must be a string or null' });
  }
  if (
    'notes' in body &&
    !(body.notes === null || (typeof body.notes === 'string' && body.notes.length <= MAX_NOTES_LENGTH))
  ) {
    return res
      .status(400)
      .json({ error: `notes must be a string of at most ${MAX_NOTES_LENGTH} characters, or null` });
  }
  if (
    'version' in body &&
    !(
      typeof body.version === 'string' &&
      body.version.trim().length > 0 &&
      body.version.trim().length <= MAX_VERSION_LENGTH
    )
  ) {
    return res
      .status(400)
      .json({ error: `version must be a string of 1 to ${MAX_VERSION_LENGTH} characters` });
  }
  if (
    'deploymentStatus' in body &&
    !ModelDeploymentStatuses.includes(body.deploymentStatus as ModelDeploymentStatus)
  ) {
    return res
      .status(400)
      .json({ error: `deploymentStatus must be one of ${ModelDeploymentStatuses.join(', ')}` });
  }

  const input: UpdateModelVersionInput = {};
  if ('skillId' in body) input.skillId = body.skillId as string | null;
  if ('name' in body) input.name = body.name as string | null;
  if ('version' in body) input.version = (body.version as string).trim();
  // Blank notes are no notes, as on upload.
  if ('notes' in body) input.notes = body.notes === null ? null : (body.notes as string).trim() || null;
  if ('deploymentStatus' in body) {
    input.deploymentStatus = body.deploymentStatus as ModelDeploymentStatus;
  }

  try {
    // The repository returns null for both "no such row" and "the write was
    // rejected", so existence is established first to tell 404 from 400.
    if (!(await modelVersionRepository.findById(id))) {
      return res.status(404).json({ error: 'Model version not found' });
    }

    // Deleting an uploaded model removed its files (TASK-498). Its row stays
    // archived for the record; back on the deployment ladder it would be a
    // model a rollout can pick with nothing behind its artifactUri.
    if (input.deploymentStatus !== undefined && input.deploymentStatus !== 'archived') {
      const storage = await modelUploadService.storageOf(id);
      if (storage?.filesRemovedAt) {
        return res.status(409).json({
          error: `The stored files of this model were removed on ${storage.filesRemovedAt} when it was deleted; `
            + 'it stays archived. Upload the checkpoint again to use it.',
          code: 'ARTIFACT_REMOVED',
          filesRemovedAt: storage.filesRemovedAt,
        });
      }
    }

    const modelVersion = await modelRegistryService.update(id, input);
    if (!modelVersion) {
      return res.status(400).json({
        error: 'Update rejected — check skillId, and that no other model of that skill has this version',
      });
    }

    res.json({ modelVersion });
  } catch (err) {
    sendFailure(res, err, 'Failed to update model version', 500);
  }
});

/**
 * DELETE /api/models/versions/:id
 * The registry's delete archives (TASK-272): deploymentStatus becomes
 * 'archived' and the row stays, because deployments, evaluations, checkpoints
 * and lineage point at it. 409 while a deployment of it is unfinished or a
 * skill runs it. Answers { id, outcome: 'archived' }.
 *
 * A model whose files were uploaded to this instance (TASK-498) gives its
 * storage back: the files are removed, the answer adds
 * `storedFilesRemoved: true` and `freedBytes`, and the archived row says when.
 * Deleting an already archived one still removes files that are left.
 */
modelsRoutes.delete('/versions/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { before } = await modelRegistryService.archive(id);
    if (before.deploymentStatus !== 'archived') {
      await auditBuildAct({
        resourceType: 'model_version',
        resourceId: id,
        action: 'archive',
        actorId: actorOf(req),
        metadata: {
          version: before.version,
          name: before.name,
          previousDeploymentStatus: before.deploymentStatus,
          artifactUri: before.artifactUri,
        },
      });
    }
    // After the archive, so a model that may not be archived (a deployment
    // still runs it) keeps its files.
    const files = await modelUploadService.removeStoredFiles(id);
    if (files.removed) {
      await auditBuildAct({
        resourceType: 'model_version',
        resourceId: id,
        action: 'delete',
        actorId: actorOf(req),
        metadata: { what: 'stored files', artifactUri: before.artifactUri, freedBytes: files.freedBytes },
      });
    }
    res.json({
      id,
      outcome: 'archived',
      ...(files.removed ? { storedFilesRemoved: true, freedBytes: files.freedBytes } : {}),
    });
  } catch (err) {
    sendFailure(res, err, 'Failed to archive model version', 500);
  }
});

/**
 * GET /api/models/versions/:id/lineage
 * The ancestor chain to the root (nearest parent first) plus the direct
 * children, for a lineage view.
 */
modelsRoutes.get('/versions/:id/lineage', async (req: Request, res: Response) => {
  try {
    const lineage = await modelVersionRepository.getLineage(req.params.id);
    if (!lineage) {
      return res.status(404).json({ error: 'Model version not found' });
    }
    res.json({ lineage });
  } catch (err) {
    sendFailure(res, err, 'Failed to resolve model lineage', 500);
  }
});

/**
 * GET /api/models/versions/:id
 * One version with its skill, training job, parent, children and persisted
 * checkpoints, plus the evaluation rollup counted over EvaluationEpisode rows
 * that carry this model's id.
 */
modelsRoutes.get('/versions/:id', async (req: Request, res: Response) => {
  try {
    const modelVersion = await modelVersionRepository.findByIdWithRelations(req.params.id);
    if (!modelVersion) {
      return res.status(404).json({ error: 'Model version not found' });
    }

    const evaluation = await modelVersionRepository.getEvaluationSummary(modelVersion.id);
    // Two facts the row only points at (TASK-498): the dataset it names as its
    // training data, when that still exists, and whether this server stores
    // the model's files. Both null for a model that says neither.
    const [dataset, storage] = await Promise.all([
      modelVersion.datasetId ? datasetRepository.findById(modelVersion.datasetId) : null,
      modelUploadService.storageOf(modelVersion.id),
    ]);
    res.json({
      modelVersion,
      evaluation,
      trainedOnDataset: dataset ? { id: dataset.id, name: dataset.name } : null,
      storage,
    });
  } catch (err) {
    sendFailure(res, err, 'Failed to load model version', 500);
  }
});

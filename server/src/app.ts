/**
 * @file app.ts
 * @description Express application configuration
 */

import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { createAuthLimiter } from './middleware/authRateLimit.js';
import { apiRateLimit, parseTrustProxy, readRateLimitConfig } from './middleware/rateLimit.js';

// Structured logging & metrics
import { logger, requestIdMiddleware, httpLogger } from './utils/logger.js';
import { metricsMiddleware } from './middleware/metricsMiddleware.js';
import { metricsRoutes } from './routes/metrics.routes.js';
import { workerAuthMiddleware } from './middleware/workerAuth.middleware.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8'));
const startedAtMs = Date.now();
const startedAt = new Date(startedAtMs).toISOString();

// Import routes
import { authRoutes } from './routes/auth.routes.js';
import { conversationRoutes } from './routes/conversation.routes.js';
import { messageRoutes } from './routes/message.routes.js';
import { taskRoutes } from './routes/task.routes.js';
import { agentRoutes } from './routes/agent.routes.js';
import { eventsRoutes } from './routes/events.routes.js';
import { robotRoutes } from './routes/robot.routes.js';
import { voiceRoutes } from './routes/voice.routes.js';
import { agentModeRoutes } from './routes/agent-mode.routes.js';
import { controlLeaseDenialAudit, controlLeaseRoutes } from './routes/control-lease.routes.js';
import { baseModeRoutes } from './routes/base-mode.routes.js';
import { bringupDenialAudit, robotBringupRoutes } from './routes/robot-bringup.routes.js';
import { patrolRoutes, patrolRobotRoutes } from './routes/patrol.routes.js';
import { tourRoutes } from './routes/tour.routes.js';
import { wellKnownRoutes } from './routes/wellknown.routes.js';
import { alertRoutes } from './routes/alert.routes.js';
import { commandRoutes } from './routes/command.routes.js';
import { processRoutes } from './routes/process.routes.js';
import { safetyRoutes } from './routes/safety.routes.js';
import { explainabilityRoutes } from './routes/explainability.routes.js';
import { complianceLogRoutes } from './routes/compliance-log.routes.js';
import { retentionRoutes } from './routes/retention.routes.js';
import { legalHoldRoutes } from './routes/legal-hold.routes.js';
import { ropaRoutes } from './routes/ropa.routes.js';
import { providerDocsRoutes } from './routes/provider-docs.routes.js';
import { gdprRoutes } from './routes/gdpr.routes.js';
import { incidentRoutes, templateRoutes } from './routes/incident.routes.js';
import { oversightRoutes } from './routes/oversight.routes.js';
import { approvalRoutes } from './routes/approval.routes.js';
import { complianceTrackerRoutes } from './routes/compliance-tracker.routes.js';
import { trainingRoutes, trainingWorkerRoutes } from './routes/training.routes.js';
import { storageRoutes } from './routes/storage.routes.js';
import { storageNodeRoutes } from './routes/storage-nodes.routes.js';
import { getRustFSStatus, probeRustFS } from './storage/index.js';
import { datasetRoutes } from './routes/datasets.routes.js';
import { datasetUploadRoutes, isDatasetUploadPart } from './routes/dataset-uploads.routes.js';
import { datasetFileRoutes } from './routes/dataset-files.routes.js';
import { datasetViewRoutes } from './routes/dataset-views.routes.js';
import { deploymentsRoutes } from './routes/deployments.routes.js';
import { modelsRoutes } from './routes/models.routes.js';
import { modelUploadRoutes, isModelUploadPart } from './routes/model-uploads.routes.js';
import { skillsRoutes } from './routes/skills.routes.js';
import { embodimentsRoutes } from './routes/embodiments.routes.js';
import { teleoperationRoutes } from './routes/teleoperation.routes.js';
import { sensorScanRoutes } from './routes/sensorscan.routes.js';
import { motionClipRoutes } from './routes/motionclip.routes.js';
import { scanSessionRoutes } from './routes/scansession.routes.js';
import { twinWorkerRoutes, digitalTwinRoutes } from './routes/twin.routes.js';
import { trainingDocsRoutes } from './routes/training-docs.routes.js';
import { curationRoutes } from './routes/curation.routes.js';
import { activeLearningRoutes } from './routes/active-learning.routes.js';
import { syntheticRoutes } from './routes/synthetic.routes.js';
import { syntheticJobsRoutes } from './routes/synthetic-jobs.routes.js';
import { cosmosSyntheticRoutes } from './routes/cosmos-synthetic.routes.js';
import { federatedRoutes } from './routes/federated.routes.js';
import { aggregationRoutes } from './routes/aggregation.routes.js';
import { contributionsRoutes } from './routes/contributions.routes.js';
import { marketplaceRoutes } from './routes/marketplace.routes.js';
import { evaluationRoutes } from './routes/evaluation.routes.js';
import { socialRoutes } from './routes/social.routes.js';
import { experimentsRoutes } from './routes/experiments.routes.js';
import { securityRoutes } from './routes/security.routes.js';
import { updateRoutes } from './routes/update.routes.js';
import { settingsRoutes } from './routes/settings.routes.js';
import { uncertaintyRoutes } from './routes/uncertainty.routes.js';
import { isaacLabRoutes } from './routes/isaac-lab.routes.js';
import { simulationRoutes } from './routes/simulation.routes.js';
import { vlaSessionRoutes } from './routes/vla-session.routes.js';
import { configRoutes } from './routes/config.routes.js';
import { tenantsRoutes } from './routes/tenants.routes.js';
import { teamRoutes } from './routes/team.routes.js';
import { serviceAccountRoutes } from './routes/service-accounts.routes.js';
import { researchRoutes } from './routes/research.routes.js';

// Import middleware
import { authMiddleware, cameraStreamTicket, datasetVideoTicket, writeRoleGuard } from './middleware/auth.middleware.js';

// Import services
import { robotManager } from './services/RobotManager.js';
import { taskDistributor } from './services/TaskDistributor.js';
import { incidentService } from './services/IncidentService.js';
import { notificationWorkflowService } from './services/NotificationWorkflowService.js';
import { approvalWorkflowService } from './services/ApprovalWorkflowService.js';
import { safetyService } from './services/SafetyService.js';
import { alertService } from './services/AlertService.js';

// Default CORS origins for development
const DEFAULT_CORS_ORIGINS = ['http://localhost:1420', 'http://localhost:5173', 'http://localhost:3000'];

// Parse CORS origins from environment variable (comma-separated)
function getCorsOrigins(): string[] {
  const envOrigins = process.env.CORS_ORIGINS;
  if (envOrigins) {
    return envOrigins.split(',').map((origin) => origin.trim()).filter(Boolean);
  }
  return DEFAULT_CORS_ORIGINS;
}

/**
 * The mounts that deliberately do NOT carry `writeRoleGuard` (TASK-283).
 *
 * This is the complete declared exception to "every write requires `member` or
 * above". `__tests__/write-route-authorization.test.ts` drives a viewer JWT at
 * every enumerated write verb and demands a 403 unless the path sits under one
 * of these prefixes or matches `SELF_SERVICE_WRITES` — there is no third state
 * and no skip list, so a new mount that forgets `...protect` fails the suite.
 *
 * Each entry is open for a reason that cannot be satisfied by a user JWT:
 *
 * - `/api/config` — client bootstrap, read before any session exists.
 * - `/api/auth` — the 13 public writes that create a session in the first
 *   place (login, register, refresh, forgot-password, MFA). Guarding these
 *   would make logging in require being logged in.
 * - `/api/training/workers`, `/api/twin/workers` — `workerAuthMiddleware`, a
 *   shared worker token that carries no `role` at all, so `memberOrAbove`
 *   would reject every worker claim and stall both job fleets.
 * - `/metrics` — Prometheus scrape endpoint.
 * - `/.well-known/a2a` — A2A agent discovery.
 */
export const UNGUARDED_WRITE_MOUNTS = [
  '/api/config',
  '/api/auth',
  '/api/training/workers',
  '/api/twin/workers',
  '/metrics',
  '/.well-known/a2a',
] as const;

// The API's budgets per client address (TASK-482): general, dataset browsing
// and writes — see `middleware/rateLimit.ts`. `RATE_LIMIT_MAX`,
// `RATE_LIMIT_MEDIA_MAX`, `RATE_LIMIT_WRITE_MAX` and `RATE_LIMIT_WINDOW_MS`
// size them; RATE_LIMIT_DISABLED=true turns all of it off for dev and tests.
const rateLimitConfig = readRateLimitConfig();

// A dataset is hundreds to thousands of upload parts (TASK-480), a model
// checkpoint hundreds (TASK-498); they are counted by no budget and bounded by
// the upload services' own concurrency limits instead.
const rateLimitOptions = {
  exempt: (method: string, path: string): boolean =>
    isDatasetUploadPart(method, path) || isModelUploadPart(method, path),
};

// Strict rate limit for credential endpoints (login, register, password reset):
// 5 req/min per IP. Session upkeep (/me, /refresh, /logout) is not counted —
// it stays under the general API budget (TASK-362).
const authLimiter = createAuthLimiter({ disabled: rateLimitConfig.disabled });

/**
 * Create and configure Express application
 */
export function createApp(): Express {
  const app = express();

  // Whose address a request is counted against: `req.ip` comes out of
  // X-Forwarded-For, and only the hops named here are believed. One proxy by
  // default; `TRUST_PROXY=2` behind Cloudflare plus one ingress (TASK-482).
  app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY));

  // Security headers (CSP, X-Frame-Options, HSTS, etc.)
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        connectSrc: ["'self'", ...getCorsOrigins()],
      },
    },
    // Allow cross-origin requests from the Tauri/React frontend
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  }));

  // CORS - use environment variable or defaults
  app.use(cors({
    origin: getCorsOrigins(),
    credentials: true,
    // A cross-origin app must be able to read how long a 429 asks it to wait.
    exposedHeaders: ['Retry-After'],
  }));

  // Request ID + structured logging
  app.use(requestIdMiddleware);
  app.use(httpLogger);

  // Prometheus metrics collection
  app.use(metricsMiddleware);

  // Rate limiting - apply to all API routes
  app.use('/api/', ...apiRateLimit(rateLimitConfig, rateLimitOptions));

  // Body parsing
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true }));

  // Health check
  // Stays 200 whatever storage says: it is the liveness/readiness probe, and a
  // pod restart does not bring RustFS back. `errorDetail` is left out because
  // this route is unauthenticated.
  //
  // `ready` is checked live (TASK-359): the client existing only means RustFS
  // answered ONCE, and the route said `ready` for as long as the process lived,
  // including with the store scaled to zero. A failed probe (HeadBucket, 2 s,
  // cached 10 s) reports `unavailable` with its errorKind and `checkedAt`.
  app.get('/health', async (_req: Request, res: Response) => {
    const status = getRustFSStatus();
    let { state, errorKind } = status;
    let checkedAt: string | undefined;
    if (state === 'ready') {
      const probe = await probeRustFS().catch(() => undefined);
      if (probe) {
        checkedAt = probe.checkedAt;
        if (!probe.ok) {
          state = 'unavailable';
          errorKind = probe.errorKind;
        }
      }
    }
    const { configured, lastAttemptAt, attempts } = status;
    res.json({
      status: 'ok', timestamp: new Date().toISOString(), version: pkg.version, startedAt,
      uptimeSeconds: Math.floor((Date.now() - startedAtMs) / 1000), nodeVersion: process.version,
      environment: process.env.NODE_ENV || 'development',
      dependencies: { storage: { configured, state, errorKind, lastAttemptAt, attempts, checkedAt } },
    });
  });

  // Feature flags (public) — frontend fetches this before login to
  // decide which UI to render (TASK-155 multi-tenancy gate).
  app.use('/api/config', configRoutes);

  // Auth Routes (public) - with stricter rate limiting
  app.use('/api/auth', authLimiter, authRoutes);

  // Authenticate, then require `member` or above for every write (TASK-282,
  // extended to every mount by TASK-283).
  //
  // Mounted per-router rather than once on `/api`: Express runs middleware in
  // mount order, so a guard registered before these routers sees no `req.user`
  // and one registered after them never runs.
  //
  // Every authenticated mount below uses `...protect`. The only mounts that do
  // NOT are the ones named in `UNGUARDED_WRITE_MOUNTS`, and that list is what
  // `__tests__/write-route-authorization.test.ts` enforces: a write route that
  // is neither refused to a viewer nor declared there fails the suite, so a
  // newly added mount is guarded by default rather than by remembering.
  const protect = [authMiddleware, writeRoleGuard];

  // Protected API Routes
  app.use('/api/a2a/conversation', ...protect, conversationRoutes);
  app.use('/api/a2a/message', ...protect, messageRoutes);
  app.use('/api/a2a/task', ...protect, taskRoutes);
  app.use('/api/a2a/agent', ...protect, agentRoutes);
  app.use('/api/a2a/events', ...protect, eventsRoutes);

  // Robot routes (protected). `cameraStreamTicket` runs first and only ever
  // authenticates a GET on the MJPEG stream path from a `?ticket=` — the header
  // an `<img>` cannot set — for the one robot and one camera that ticket names.
  // See its docstring. Every other route here is bearer-authenticated as before.
  //
  // Mount order is load-bearing: `voiceRoutes` and `agentModeRoutes` below share
  // this prefix and do NOT get the ticket middleware, so a ticket is inert on
  // them. There are tests that hold that property down.
  // Control-lease denial audit (TASK-317). It must run ahead of the FIRST
  // `...protect` on this prefix: `writeRoleGuard` refuses a viewer's lease
  // write right here, on the robotRoutes mount, before the lease router below
  // is ever reached. It only watches the two lease write paths.
  app.use('/api/robots', controlLeaseDenialAudit());
  // Same for a viewer's robot-side Start/Stop (TASK-409): audited, then refused.
  app.use('/api/robots', bringupDenialAudit());
  app.use('/api/robots', cameraStreamTicket, ...protect, robotRoutes);

  // Voice service proxy (say / events / volume) — robot-scoped, live-only
  app.use('/api/robots', ...protect, voiceRoutes);

  // Agent Mode (TASK-194) — robot-scoped ingest + proxies, in-memory only
  app.use('/api/robots', ...protect, agentModeRoutes);

  // Control leases (TASK-317) — acquire / release / observe one robot-wide
  // lease. Behind CONTROL_LEASES_ENABLED (default on). Its role-denial audit
  // is mounted above, ahead of the robotRoutes guard.
  app.use('/api/robots', ...protect, controlLeaseRoutes);

  // Robot mode without the Unitree remote (TASK-398): limp / stand / balance,
  // proxied to the agent with the lease, audited once per attempt.
  app.use('/api/robots', ...protect, baseModeRoutes);

  // Robot readiness + robot-side Start/Stop through the robot supervisor
  // (TASK-409): one merged snapshot, and audited, role- and lease-checked
  // proxies to the supervisor named in ROBOT_SUPERVISORS.
  app.use('/api/robots', ...protect, robotBringupRoutes);

  // Patrol (TASK-212): routes/runs/findings at /api/patrol, the robot's photo
  // upload + the spec-named /agent-mode/patrol aliases at /api/robots.
  app.use('/api/robots', ...protect, patrolRobotRoutes);
  app.use('/api/patrol', ...protect, patrolRoutes);

  // Host mode (TASK-213): tour routes/runs at /api/tour. No /api/robots half —
  // a tour stores no photos, so the robot has nothing to upload.
  app.use('/api/tour', ...protect, tourRoutes);

  // Alert routes (protected)
  app.use('/api/alerts', ...protect, alertRoutes);

  // Command routes (protected)
  app.use('/api/command', ...protect, commandRoutes);

  // Process routes (protected) - workflow management
  app.use('/api/processes', ...protect, processRoutes);

  // Safety routes (protected) - E-stop and fleet safety
  app.use('/api/safety', ...protect, safetyRoutes);

  // Explainability routes (protected) - AI transparency (EU AI Act)
  app.use('/api/explainability', ...protect, explainabilityRoutes);

  // Compliance logging routes (protected) - EU AI Act Art. 12, GDPR Art. 30
  app.use('/api/compliance', ...protect, complianceLogRoutes);

  // Retention policy routes (protected) - Log retention management
  app.use('/api/compliance/retention', ...protect, retentionRoutes);

  // Legal hold routes (protected) - Prevent deletion during investigations
  app.use('/api/compliance/legal-holds', ...protect, legalHoldRoutes);

  // RoPA routes (protected) - GDPR Article 30 Records of Processing Activities
  app.use('/api/compliance/ropa', ...protect, ropaRoutes);

  // Provider documentation routes (protected) - AI provider transparency docs
  app.use('/api/compliance/providers', ...protect, providerDocsRoutes);

  // Compliance tracker routes (protected) - Dashboard, deadlines, gaps, training, inspections
  app.use('/api/compliance/tracker', ...protect, complianceTrackerRoutes);

  // GDPR rights self-service routes (protected) - Articles 15-22
  app.use('/api/gdpr', ...protect, gdprRoutes);

  // Incident reporting routes (protected) - EU AI Act Art. 73, GDPR Art. 33-34, NIS2, CRA
  app.use('/api/incidents', ...protect, incidentRoutes);

  // Notification template routes (protected)
  app.use('/api/notification-templates', ...protect, templateRoutes);

  // Human oversight routes (protected) - EU AI Act Art. 14
  app.use('/api/oversight', ...protect, oversightRoutes);

  // Human approval workflow routes (protected) - GDPR Art. 22, AI Act Art. 14
  app.use('/api/approvals', ...protect, approvalRoutes);

  // Training job routes (protected) - VLA model training management
  // Worker callbacks authenticate independently; ordinary training APIs keep user auth.
  app.use('/api/training/workers', trainingWorkerRoutes);
  app.use('/api/training', ...protect, trainingRoutes);

  // Storage routes (protected) - RustFS object storage
  app.use('/api/storage', ...protect, storageRoutes);

  // Storage nodes (TASK-514) — datasets that stay on GPU boxes, read over SSH
  app.use('/api/storage-nodes', ...protect, storageNodeRoutes);

  // Dataset routes (protected) - VLA training dataset management
  //
  // Views first (TASK-240). A view is a Dataset row, so its endpoints live
  // under the same prefix; declared ahead of the main dataset router so that
  // nothing in it can shadow `/views/:id`, and anything these do not match
  // falls straight through.
  //
  // `datasetVideoTicket` runs ahead of the FIRST `...protect` on this prefix
  // (TASK-478): that `authMiddleware` sees every `/api/datasets` request, the
  // episode video included, before the main router is reached. It only ever
  // authenticates a GET on `/:id/episodes/:index/video/:camera` from a
  // `?ticket=` naming that dataset — the header a `<video>` cannot set.
  app.use('/api/datasets', datasetVideoTicket, ...protect, datasetViewRoutes);
  // Direct upload (TASK-480): its own router, ahead of the main one for the
  // same reason as the views. `/uploads` and `/:id/upload` do not collide with
  // the presigned-archive routes `/:id/upload/initiate|complete` further down.
  app.use('/api/datasets', ...protect, datasetUploadRoutes);
  // The stored files of a dataset, for taking it back out (TASK-496): `/:id/files`
  // and `/:id/files/content`, which nothing in the main router matches.
  app.use('/api/datasets', ...protect, datasetFileRoutes);
  app.use('/api/datasets', ...protect, datasetRoutes);

  // Deployment routes (protected) - VLA model fleet deployment
  app.use('/api/deployments', ...protect, deploymentsRoutes);

  // Direct model upload and the stored files of a model (TASK-498): its own
  // router, ahead of the registry. `/uploads…` and `/versions/:id/files…` are
  // paths the registry router does not have.
  app.use('/api/models', ...protect, modelUploadRoutes);
  // Model versions (listing for the deployment UI)
  app.use('/api/models', ...protect, modelsRoutes);

  // Skills routes (protected) - VLA skill library management
  app.use('/api/skills', ...protect, skillsRoutes);

  // Embodiments routes (protected) - VLA embodiment configuration management
  app.use('/api/embodiments', ...protect, embodimentsRoutes);

  // Teleoperation routes (protected) - VLA data collection via teleoperation
  app.use('/api/teleoperation', ...protect, teleoperationRoutes);

  // Sensor scan routes (protected) - recorded point-cloud scans
  app.use('/api/sensor-scans', ...protect, sensorScanRoutes);

  // Motion clip routes (protected) - TASK-193 retargeted video-to-motion clips
  app.use('/api/motion-clips', ...protect, motionClipRoutes);

  // Digital twin scan-session routes (protected) - TASK-170 sweep lifecycle
  app.use('/api/scan-sessions', ...protect, scanSessionRoutes);

  // Digital twin sidecar worker routes (protected) - build-job poll/claim.
  // Shared-token auth falls back to user auth when no worker token is configured.
  app.use('/api/twin/workers', workerAuthMiddleware, twinWorkerRoutes);

  // Digital twin CRUD + artifacts + zones + export (protected) - TASK-170
  app.use('/api/digital-twins', ...protect, digitalTwinRoutes);

  // Training data documentation routes (protected) - EU AI Act GPAI compliance
  app.use('/api/training-docs', ...protect, trainingDocsRoutes);

  // Data curation & augmentation routes (protected) - VLA training data optimization
  app.use('/api/curation', ...protect, curationRoutes);

  // Active learning routes (protected) - Data collection prioritization
  app.use('/api/active-learning', ...protect, activeLearningRoutes);

  // Synthetic data generation routes (protected) - Isaac Lab integration
  app.use('/api/synthetic', ...protect, syntheticRoutes);

  // Synthetic data NATS job queue routes (protected) - TASK-068
  app.use('/api/synthetic-jobs', ...protect, syntheticJobsRoutes);

  // Cosmos 3 synthetic-episode generation (protected) - TASK-178
  app.use('/api/synthetic-cosmos', ...protect, cosmosSyntheticRoutes);

  // Secure aggregation routes (protected) - Masked gradient aggregation (TASK-071)
  // Mounted on its own prefix, NOT on /api/federated: both routers define
  // POST /rounds/:id/aggregate, and sharing a prefix let whichever mounted first
  // swallow the other. Secure aggregation won, so the ordinary round-completion
  // endpoint answered every call with its "expectedParticipants is required"
  // 400 and no federated round could ever be finalised. Each router mounts its
  // own path so neither can shadow the other again.
  app.use('/api/federated/secure', ...protect, aggregationRoutes);

  // Federated learning routes (protected) - Fleet learning infrastructure
  app.use('/api/federated', ...protect, federatedRoutes);

  // Customer data contribution routes (protected) - Data contribution portal
  app.use('/api/contributions', ...protect, contributionsRoutes);

  // Skill & Data Marketplace routes (protected) - TASK-156
  app.use('/api/marketplace', ...protect, marketplaceRoutes);

  // Evaluation routes (protected) - VLA model evaluation dashboard
  app.use('/api/evaluation', ...protect, evaluationRoutes);

  // Comments and ratings by people and agents (TASK-241)
  app.use('/api/social', ...protect, socialRoutes);

  // The experiment loop: propose, approve, train, evaluate, rate (TASK-242)
  app.use('/api/experiments', ...protect, experimentsRoutes);

  // Security routes (protected) - Device identity & certificate management (CRA Annex I)
  app.use('/api/security', ...protect, securityRoutes);

  // Secure OTA update routes (protected) - CRA Art. 13, MR Art. 10
  app.use('/api/updates', ...protect, updateRoutes);

  // User settings routes (protected) - TASK-014
  app.use('/api/settings', ...protect, settingsRoutes);

  // Tenant (Organization) management routes (protected) - TASK-155 Wave 2
  app.use('/api/tenants', ...protect, tenantsRoutes);
  app.use('/api/team', ...protect, teamRoutes);
  app.use('/api/team/service-accounts', ...protect, serviceAccountRoutes);
  app.use('/api/research', ...protect, researchRoutes);

  // Uncertainty routes (protected) - TASK-073 Ensemble uncertainty for active learning
  app.use('/api/uncertainty', ...protect, uncertaintyRoutes);

  // Isaac Lab REST client routes (protected) - TASK-069 Synthetic data generation
  app.use('/api/isaac-lab', ...protect, isaacLabRoutes);

  // Simulation routes (protected) - TASK-081 MuJoCo/Isaac Lab policy testing
  app.use('/api/simulation', ...protect, simulationRoutes);

  // VLA session routes (protected) - TASK-077 VLA session compliance logging
  app.use('/api/robots', ...protect, vlaSessionRoutes);

  // Prometheus metrics (no auth — scraped by monitoring infra)
  app.use('/metrics', metricsRoutes);

  // Well-known routes (for A2A agent discovery)
  app.use('/.well-known/a2a', wellKnownRoutes);

  // Start robot health checks
  robotManager.startHealthChecks(30000);

  // Start safety heartbeats to robot agents. The agents' SafetyMonitor treats
  // a missing server heartbeat (>30 s, communicationTimeoutMs) as
  // "communication lost" and raises a protective stop — so the server must
  // send them continuously, not only after a manual
  // POST /api/safety/heartbeats/start. 5 s gives a 6x margin; the per-cycle
  // robot listing means reconnecting robots resume receiving heartbeats
  // automatically once health checks mark them connected.
  safetyService.startHeartbeats(5000);

  // Start stale-alert sweep: expires elapsed auto-dismiss alerts, resolves
  // alerts for robots that no longer exist, and clears offline/error alerts
  // for robots that have recovered. Runs immediately (cleans rows left over
  // from previous runs) and then every 60 s.
  alertService.startStaleAlertSweep(60000);

  // Start task distributor (push model for task assignment)
  taskDistributor.start();

  // Initialize incident reporting services
  incidentService.initialize();
  notificationWorkflowService.initialize().catch((err) => {
    logger.error({ err }, '[App] Failed to initialize notification workflow service');
  });

  // Initialize approval workflow service (SLA monitoring, escalations)
  approvalWorkflowService.initialize();

  // 404 handler
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not found' });
  });

  // Error handler
  app.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
    // Body-parser failures are client errors with a known cause; reporting them as
    // "Internal server error" sends the user hunting for a server bug when the fix
    // is on their side (e.g. importing a >10 MB motion clip, or truncated JSON).
    const bodyParserType = (err as { type?: string }).type;
    if (bodyParserType === 'entity.too.large') {
      return res.status(413).json({ error: 'Request body too large' });
    }
    if (bodyParserType === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Request body is not valid JSON' });
    }
    logger.error({ err, reqId: (req as unknown as Record<string, unknown>).id }, 'Unhandled server error');
    res.status(500).json({
      error: 'Internal server error',
      message: process.env.NODE_ENV === 'development' ? err.message : undefined,
    });
  });

  return app;
}

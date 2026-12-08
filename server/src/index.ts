/**
 * @file index.ts
 * @description A2A Server entry point
 */

// First: loads server/.env before any module reads process.env (TASK-389).
import './config/env.js';
import { createServer } from 'http';
import { createApp } from './app.js';
import { logger } from './utils/logger.js';
import { registerProcessHandlers } from './utils/processHandlers.js';
import { setupWebSocket } from './websocket/index.js';
import { teleopProxyRoute } from './websocket/teleopProxyRoute.js';
import { connectDatabase, disconnectDatabase } from './database/index.js';
import { seedDemoWarehouse } from './database/seedDemoWarehouse.js';
import { seedStandardRobotTypes } from './database/seedStandardRobotTypes.js';
import { seedDefaultTenant } from './database/seedTenant.js';
import { conversationManager } from './services/ConversationManager.js';
import { robotManager } from './services/RobotManager.js';
import { telemetryIngestionService } from './services/TelemetryIngestionService.js';
import { retentionCleanupJob } from './jobs/RetentionCleanupJob.js';
import { telemetryCleanupJob } from './jobs/telemetry-cleanup.js';
import { retentionPolicyService } from './services/RetentionPolicyService.js';
import { ropaService } from './services/RopaService.js';
import { providerDocumentationService } from './services/ProviderDocumentationService.js';
import { complianceTrackerService } from './services/ComplianceTrackerService.js';
import { natsClient, createStreams, createKVStores, initializeJobQueue } from './messaging/index.js';
import { trainingJobService } from './services/TrainingJobService.js';
import { datasetService } from './services/DatasetService.js';
import { datasetValidationWorker } from './workers/dataset-validation.worker.js';
import { trainingWorker } from './workers/training.worker.js';
import { syntheticDataWorker } from './workers/SyntheticDataWorker.js';
import {
  initializeRustFSClient,
  isRustFSConfigured,
  startRustFSRecovery,
  RustFSConnectionError,
} from './storage/index.js';
import { storageCleanupJob } from './jobs/storage-cleanup.js';
import { multipartUploadSweep } from './jobs/multipart-upload-sweep.js';
import { datasetUploadService } from './services/datasetUpload/DatasetUploadService.js';
import { modelUploadService } from './services/modelUpload/ModelUploadService.js';
import { trainingOrchestrator } from './services/TrainingOrchestrator.js';
import { experimentService } from './services/ExperimentService.js';
import { digitalTwinService } from './services/DigitalTwinService.js';
import { processSchedulerService } from './services/ProcessSchedulerService.js';
import { patrolSchedulerService } from './services/PatrolSchedulerService.js';
import { patrolPhotoCleanupJob } from './jobs/patrol-photo-cleanup.js';
import { tourTranscriptCleanupJob } from './jobs/tour-transcript-cleanup.js';
import { ControlLeaseSweeper } from './jobs/control-lease-sweeper.js';
import { getDefaultControlLeaseService } from './routes/control-lease.routes.js';
import { MULTI_TENANCY_ENABLED } from './config/features.js';
import { bootstrapSuperAdmin } from './database/bootstrapSuperAdmin.js';
import { assertComplianceKeyUsable } from './security/encryption.js';
import { huggingFaceImportService } from './services/HuggingFaceImportService.js';
import { storageNodeService } from './services/StorageNodeService.js';
import { dgxRunnerClient } from './services/dgx/DgxRunnerClient.js';
import { simulationService } from './services/SimulationService.js';

const PORT = process.env.PORT || 3001;

/**
 * Take dataset work a previous process left half-done out of limbo (TASK-359):
 * fail the imports it was running, and queue again the validations NATS closed
 * under. Never throws — recovery failing must not stop the server.
 */
async function recoverInterruptedDatasetWork(): Promise<void> {
  try {
    const failed = await huggingFaceImportService.failInterruptedImports();
    if (failed.length > 0) logger.warn({ datasetIds: failed }, '[Datasets] Imports cut off by a restart marked failed');
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : error }, '[Datasets] Could not sweep interrupted imports');
  }
  await requeueInterruptedValidations();
  await resumeInterruptedUploads();
}

/** Direct uploads cut off between `finish` and validation (TASK-480). */
async function resumeInterruptedUploads(): Promise<void> {
  try {
    const resumed = await datasetUploadService.resumeInterrupted();
    if (resumed.length > 0) logger.info({ datasetIds: resumed }, '[Datasets] Interrupted uploads being finished');
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : error }, '[Datasets] Could not resume interrupted uploads');
  }
  // Model checkpoint uploads cut off between `finish` and the registry (TASK-498).
  try {
    const resumed = await modelUploadService.resumeInterrupted();
    if (resumed.length > 0) logger.info({ uploadIds: resumed }, '[Models] Interrupted uploads being finished');
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : error }, '[Models] Could not resume interrupted uploads');
  }
}

async function requeueInterruptedValidations(): Promise<void> {
  try {
    const { requeued, waiting } = await datasetService.requeueInterruptedValidations();
    if (requeued.length > 0) logger.info({ datasetIds: requeued }, '[Datasets] Interrupted validations queued again');
    if (waiting.length > 0) logger.warn({ datasetIds: waiting }, '[Datasets] Validations waiting for storage');
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : error }, '[Datasets] Could not requeue interrupted validations');
  }
}

async function main() {
  // Before anything can run in the background: an unhandled rejection is
  // logged, and only ends the process where the policy says so (TASK-433).
  registerProcessHandlers();

  logger.info('Starting A2A Server...');

  // Before anything is accepted: a production key that cannot encrypt would
  // otherwise fail every audit write for the life of the process (TASK-359).
  assertComplianceKeyUsable();

  // Multi-tenancy flag (TASK-155) — mirrors NATS/RustFS pattern so
  // single-tenant deployments see a clear "disabled" line at boot.
  if (MULTI_TENANCY_ENABLED) {
    logger.info('[MULTI_TENANCY] enabled (row-level isolation active)');
  } else {
    logger.info('[MULTI_TENANCY] disabled (single-tenant mode)');
  }

  // Connect to database
  await connectDatabase();

  // Seed DEFAULT tenant + backfill pilot models when multi-tenancy is on
  // (no-op when MULTI_TENANCY_ENABLED=false). Must run before any service
  // initialises its in-memory cache so cached reads see tenantId-stamped
  // rows from the start.
  await seedDefaultTenant();

  // First super-admin of an auth-on install, from BOOTSTRAP_ADMIN_* (TASK-367)
  await bootstrapSuperAdmin();

  // Seed the "Demo Warehouse" site matching the sim's warehouse scene (TASK-327)
  await seedDemoWarehouse();

  // Seed the standard robot types the dataset robot-type picker offers (TASK-363)
  await seedStandardRobotTypes();

  // Initialize managers (load cached data from database)
  await conversationManager.initialize();
  await robotManager.initialize();

  // Start telemetry ingestion (TASK-184): WS-client connections to each
  // registered robot agent's telemetry stream. Also hooks the registration/
  // unregistration events so new robots start streaming immediately.
  await telemetryIngestionService.initialize();

  // Initialize retention policies, RoPA, provider docs, and compliance tracker defaults
  await retentionPolicyService.initializeDefaults();
  await ropaService.initializeDefaults();
  await providerDocumentationService.initializeDefaults();
  await complianceTrackerService.initializeDefaults();

  // Start retention cleanup job (daily at 2 AM)
  retentionCleanupJob.startSchedule(24);

  // Start telemetry retention cleanup (daily at 4 AM, TELEMETRY_RETENTION_DAYS)
  telemetryCleanupJob.startSchedule(24);

  // Start process scheduler (TASK-143) — fires scheduled ProcessDefinitions
  processSchedulerService.start();

  // Start patrol scheduler (TASK-212) — fires cron-scheduled PatrolRoutes on
  // their robot (PATROL_SCHEDULER_ENABLED, default true) and the hourly photo
  // retention sweep (control 72 h, baseline/finding 30 d).
  patrolSchedulerService.start();
  patrolPhotoCleanupJob.startSchedule(1);
  // Host-mode visitor transcripts (TASK-213) — daily, 30 d by default.
  tourTranscriptCleanupJob.startSchedule(24);
  // Control leases (TASK-318) — fences leases nobody renewed within their TTL,
  // every renew interval. A no-op tick while CONTROL_LEASES_ENABLED is off.
  const controlLeaseSweeper = new ControlLeaseSweeper(getDefaultControlLeaseService);
  controlLeaseSweeper.start();

  // Initialize digital-twin build orchestrator (TASK-170) — reaps any scan
  // sessions left stuck in 'processing' from a prior run. No NATS dependency:
  // the sidecar claims sessions over the HTTP worker endpoints.
  await digitalTwinService.initialize();

  // The experiment loop (TASK-242) listens for finished runs and evaluations.
  // In-process events, so it needs no NATS: a run completed over the HTTP
  // worker endpoints still advances its arm.
  experimentService.attach();

  // Initialize NATS JetStream (optional - graceful degradation if not available)
  try {
    await natsClient.connect();
    if (natsClient.isConnected()) {
      const jsm = natsClient.getJetStreamManager();
      const js = natsClient.getJetStream();
      await createStreams(jsm);
      await createKVStores(js);
      await initializeJobQueue();
      await trainingJobService.initialize();
      await datasetService.initialize();
      await datasetValidationWorker.start();
      await trainingOrchestrator.initialize();
      // Legacy NATS training-worker stub — disabled in favour of the HTTP
      // polling worker (separate training-worker repo, see TASK-136). The stub was
      // prematurely transitioning pending jobs to 'running' which blocked
      // the external worker from claiming them. Set TRAINING_NATS_STUB=true
      // to re-enable (e.g. if no HTTP worker is available).
      if (process.env.TRAINING_NATS_STUB === 'true') {
        await trainingWorker.start();
      } else {
        logger.info('[TrainingWorker] NATS stub disabled (TRAINING_NATS_STUB!=true) — HTTP claim endpoint is primary');
      }
      await syntheticDataWorker.start();
      logger.info('[NATS] JetStream initialized with streams and KV stores');
    }
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : error }, '[NATS] Failed to initialize (training features disabled)');
  }

  // Initialize RustFS Object Storage (optional - graceful degradation if not available)
  try {
    await initializeRustFSClient();
    storageCleanupJob.startSchedule(24); // Daily at 3 AM
    multipartUploadSweep.start(); // Now, then every RUSTFS_MULTIPART_SWEEP_INTERVAL_HOURS (TASK-379)
    logger.info('[RustFS] Object storage initialized');
  } catch (error) {
    const errorKind = error instanceof RustFSConnectionError ? error.kind : 'unknown';
    if (isRustFSConfigured()) {
      // Configured means wanted: keep trying rather than run without it until
      // the next restart (#368).
      logger.warn({ err: error instanceof Error ? error.message : error, errorKind }, '[RustFS] Failed to initialize (storage features disabled until it connects; retrying)');
      startRustFSRecovery({
        onReady: () => {
          storageCleanupJob.startSchedule(24);
          multipartUploadSweep.start();
          logger.info('[RustFS] Object storage recovered');
          void requeueInterruptedValidations();
          void resumeInterruptedUploads();
        },
      });
    } else {
      logger.warn({ err: error instanceof Error ? error.message : error, errorKind }, '[RustFS] Failed to initialize (storage features disabled)');
    }
  }

  // Storage nodes (TASK-514): GPU boxes whose datasets stay on their own disk,
  // read over SSH. Declared in STORAGE_NODES_FILE / STORAGE_NODES; none is fine.
  storageNodeService.configure();
  storageNodeService.start(); // periodic scan + auto-register (STORAGE_NODE_SCAN_INTERVAL_MIN)
  // DGX evaluations kept running on their node while the server was down (TASK-515).
  void simulationService.resumeDgxJobs();

  await recoverInterruptedDatasetWork();
  // Uploads nobody has sent to for DATASET_UPLOAD_IDLE_MINUTES are removed (TASK-480).
  datasetUploadService.startReaper();
  // The same for model uploads, by MODEL_UPLOAD_IDLE_MINUTES (TASK-498).
  modelUploadService.startReaper();

  // Create Express app
  const app = createApp();

  // Create HTTP server
  const server = createServer(app);

  // Setup WebSocket: the A2A event socket, and the same-origin teleop socket
  // (TASK-393) on the same port through one upgrade dispatcher.
  setupWebSocket(server, [teleopProxyRoute()]);

  // Start server. HOST (e.g. 127.0.0.1) limits the interface; unset = all.
  const onListening = () => {
    logger.info(`A2A Server running on http://localhost:${PORT}`);
    logger.info(`WebSocket available at ws://localhost:${PORT}/api/a2a/ws`);
    logger.info(`Teleop socket at ws://localhost:${PORT}/api/robots/:id/teleop/ws`);
    logger.info(`Agent card at http://localhost:${PORT}/.well-known/a2a/agent_card.json`);
  };
  if (process.env.HOST) server.listen(Number(PORT), process.env.HOST, onListening);
  else server.listen(PORT, onListening);

  // Graceful shutdown
  const shutdown = async () => {
    logger.info('Shutting down...');
    // First, so no ssh connection that ends from here on is read as a failed
    // DGX job: those jobs keep running on the node and are re-attached later.
    dgxRunnerClient.shutdown();
    processSchedulerService.stop();
    patrolSchedulerService.stop();
    patrolPhotoCleanupJob.stopSchedule();
    tourTranscriptCleanupJob.stopSchedule();
    controlLeaseSweeper.stop();
    telemetryIngestionService.stopAll();
    retentionCleanupJob.stopSchedule();
    telemetryCleanupJob.stopSchedule();
    storageCleanupJob.stopSchedule();
    multipartUploadSweep.stop();
    datasetUploadService.stopReaper();
    modelUploadService.stopReaper();
    storageNodeService.stop();
    digitalTwinService.stopReaper();
    trainingJobService.stopAllWatchers();
    await syntheticDataWorker.stop();
    await trainingWorker.stop();
    await datasetValidationWorker.stop();
    await natsClient.close();
    await disconnectDatabase();
    server.close(() => {
      logger.info('Server closed');
      process.exit(0);
    });
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch(async (err) => {
  logger.error({ err }, 'Failed to start server');
  await disconnectDatabase();
  process.exit(1);
});

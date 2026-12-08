/**
 * @file DatasetService.test.ts
 * @description Unit tests for DatasetService — VLA dataset CRUD, upload workflow,
 *              LeRobot v3 structure validation, quality scoring, and stats jobs.
 * @feature datasets
 */

import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import { Readable } from 'stream';
import { mkdtemp, rm, mkdir, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import type { DatasetValidationResult } from '../../types/dataset.types.js';
import type { DatasetStructureReport } from '../lerobot/validateDataset.js';

// ---------------------------------------------------------------------------
// Mocks for external boundaries (DB repos, storage, NATS/messaging, KV)
// ---------------------------------------------------------------------------

const {
  getDatasetUploadUrl,
  deleteDatasetFromStorage,
  rustfsExists,
  rustfsDownload,
  rustfsList,
  jsPublish,
  findMixtureMembers,
  findDerivedViews,
  findDatasetRow,
  deleteDatasetPrefix,
  updateManyDatasets,
  findDirectUpload,
} = vi.hoisted(() => ({
  getDatasetUploadUrl: vi.fn(),
  deleteDatasetFromStorage: vi.fn(),
  rustfsExists: vi.fn(),
  rustfsDownload: vi.fn(),
  rustfsList: vi.fn(async (_prefix: string) => [] as string[]),
  // A real PubAck shape: the publisher reads `duplicate` off it to tell "on the
  // stream" from "discarded by the server" (TASK-219).
  jsPublish: vi.fn(
    async (_subject: string, _payload: Uint8Array, _options?: { msgID?: string }) => ({
      stream: 'DATASET_VALIDATION',
      seq: 1,
      duplicate: false,
    }),
  ),
  // Which training mixtures name the dataset being deleted. Default: none, so
  // every pre-existing delete test keeps describing the ordinary case.
  findMixtureMembers: vi.fn(async () => [] as { trainingJobId: string }[]),
  // Which views were forked from the dataset being read or deleted (TASK-240).
  // Default: none, so every pre-existing case is an ordinary dataset.
  findDerivedViews: vi.fn(async () => [] as { id: string; name: string }[]),
  findDatasetRow: vi.fn(async () => null),
  // TASK-359: the import's own `<uuid>/` prefix, removed on delete.
  deleteDatasetPrefix: vi.fn(async (_prefix: string) => 0),
  // TASK-359: the conditional writes of the startup sweep.
  updateManyDatasets: vi.fn(async (_args: unknown) => ({ count: 1 })),
  findDirectUpload: vi.fn(async (_args: unknown): Promise<{ state: string } | null> => null),
}));

vi.mock('../../database/index.js', () => ({
  prisma: {
    trainingJobDataset: { findMany: findMixtureMembers },
    // TASK-240: the service reads the view columns (kind/parentDatasetId/…)
    // that `dbDatasetToDomain` does not carry, and asks which views were
    // forked from a dataset before deleting it. Empty by default, so every
    // pre-existing case still describes an ordinary materialized dataset.
    dataset: { findMany: findDerivedViews, findUnique: findDatasetRow, updateMany: updateManyDatasets },
    // TASK-480: no direct upload is filling the dataset unless a case says so.
    datasetUpload: { findUnique: findDirectUpload },
  },
}));

vi.mock('../../repositories/index.js', () => ({
  datasetRepository: {
    create: vi.fn(),
    findById: vi.fn(),
    tenantOf: vi.fn(),
    findAll: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
  robotTypeRepository: {
    findById: vi.fn(),
  },
  skillDefinitionRepository: {
    findById: vi.fn(),
  },
}));

vi.mock('../../storage/model-storage.js', () => ({
  BUCKETS: {
    TRAINING_DATASETS: 'training-datasets',
    MODEL_CHECKPOINTS: 'model-checkpoints',
    PRODUCTION_MODELS: 'production-models',
    ROBOT_LOGS: 'robot-logs',
  },
  modelStorage: {
    getDatasetUploadUrl,
    deleteDataset: deleteDatasetFromStorage,
    deleteDatasetPrefix,
    // The upload is streamed to the scratch file rather than buffered whole:
    // a multi-GB dataset tarball was materialised twice in the API process
    // before a byte reached disk.
    getDatasetStream: async (id: string, version: string) => {
      const buffer = await rustfsDownload('training-datasets', `${id}/${version}/data.bin`);
      return Readable.from([buffer]);
    },
  },
}));

vi.mock('../../storage/rustfs-client.js', () => ({
  isRustFSInitialized: vi.fn(),
  isRustFSConfigured: vi.fn(() => false),
  getRustFSStatus: vi.fn(() => ({ configured: true, state: 'unavailable', errorKind: 'connectivity', attempts: 1 })),
  getRustFSClient: vi.fn(() => ({
    exists: rustfsExists,
    download: rustfsDownload,
    // `RustFsDatasetTree` asks for a size, not a boolean: validation now cares
    // that a file is non-empty, not only that it is listed.
    getMetadata: async (_bucket: string, key: string) => {
      if (!(await rustfsExists(_bucket, key))) {
        // Shaped like the AWS SDK's HeadObject 404, because that is what the
        // tree branches on: anything that is NOT a 404 is now a store outage,
        // and an outage must not be recorded as a broken dataset.
        const err = new Error('NotFound');
        err.name = 'NotFound';
        throw err;
      }
      return { contentLength: 1024 };
    },
    listAll: async function* (bucket: string, prefix: string) {
      for (const key of await rustfsList(prefix)) {
        // The REAL size, because as of TASK-219 the listing is what tells the
        // parquet reader where the footer is — a fake 1024 would put the
        // footer read in the middle of the file.
        let size = 1024;
        try {
          size = (await rustfsDownload(bucket, key)).length;
        } catch {
          // Nothing to serve for that key: the fake store's own business.
        }
        yield { key, size, lastModified: new Date() };
      }
    },
    // A ranged GET. Validation reads parquet footers rather than whole files,
    // so the fake store has to be able to answer for a window (TASK-219).
    downloadRange: async (bucket: string, key: string, start: number, length: number) => {
      const buffer = (await rustfsDownload(bucket, key)) as Buffer;
      return buffer.subarray(start, start + length);
    },
  })),
}));

vi.mock('../../messaging/index.js', () => ({
  natsClient: {
    isConnected: vi.fn(),
    getKV: vi.fn(),
    getJetStream: vi.fn(() => ({ publish: jsPublish })),
  },
}));

vi.mock('../../messaging/kv-stores.js', () => ({
  KV_STORE_NAMES: {
    JOB_PROGRESS: 'JOB_PROGRESS',
    MODEL_REGISTRY: 'MODEL_REGISTRY',
    FLEET_CONFIG: 'FLEET_CONFIG',
  },
  kvGet: vi.fn(),
  kvPut: vi.fn(),
}));

vi.mock('uuid', () => ({
  v4: vi.fn(() => 'generated-uuid'),
}));

import { existsSync, readFileSync } from 'fs';
import { datasetService, DatasetService, datasetStorageRoot, objectStoragePrefixOf } from '../DatasetService.js';
import {
  datasetRepository,
  robotTypeRepository,
  skillDefinitionRepository,
} from '../../repositories/index.js';
import { isRustFSConfigured, isRustFSInitialized } from '../../storage/rustfs-client.js';
import { StorageUnavailableError } from '../../storage/availability.js';
import { natsClient } from '../../messaging/index.js';
import { kvGet } from '../../messaging/kv-stores.js';
import { v4 as uuidv4 } from 'uuid';
import { importActivityLog } from '../ImportActivityLog.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/**
 * A real .tar.gz holding a minimal dataset, built once.
 *
 * A real archive rather than a stub, because the thing under test is that
 * `completeUpload` UNPACKS what was uploaded — a mocked extractor would only
 * prove the call was made.
 */
let tarballCache: Buffer | null = null;
async function tarballFixture(): Promise<Buffer> {
  if (tarballCache) return tarballCache;
  const { execFile } = await import('child_process');
  const { promisify } = await import('util');
  const { mkdtemp, mkdir, readFile, writeFile } = await import('fs/promises');
  const { join } = await import('path');
  const { tmpdir } = await import('os');
  const dir = await mkdtemp(join(tmpdir(), 'dataset-tarball-'));
  await mkdir(join(dir, 'src', 'meta'), { recursive: true });
  await writeFile(
    join(dir, 'src', 'meta', 'info.json'),
    JSON.stringify({ codebase_version: 'v2.1', robot_type: 'so101', fps: 30, features: {} }),
  );
  const archive = join(dir, 'ds.tar.gz');
  await promisify(execFile)('tar', ['-czf', archive, '-C', join(dir, 'src'), 'meta']);
  tarballCache = await readFile(archive);
  return tarballCache;
}

function makeDataset(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ds1',
    name: 'My Dataset',
    description: 'desc',
    robotTypeId: 'rt1',
    skillId: null,
    storagePath: 'ds1/',
    lerobotVersion: 'v3.0',
    fps: 30,
    totalFrames: 0,
    totalDuration: 0,
    demonstrationCount: 0,
    qualityScore: 0,
    infoJson: null,
    statsJson: null,
    status: 'uploading',
    huggingFaceRepoId: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    ...overrides,
  } as never;
}

function makeRobotType(overrides: Record<string, unknown> = {}) {
  return {
    id: 'rt1',
    name: 'SO-101',
    manufacturer: 'TheRobotStudio',
    model: 'so101',
    ...overrides,
  } as never;
}

function makeValidation(overrides: Partial<DatasetValidationResult> = {}): DatasetValidationResult {
  return {
    valid: true,
    errors: [],
    warnings: [],
    episodeCount: 0,
    totalFrames: 0,
    totalDuration: 0,
    lerobotVersion: 'v3.0',
    fps: 30,
    ...overrides,
  };
}

/**
 * Where the upload test unpacks.
 *
 * It used to unpack into `server/data/uploaded-datasets` — inside the
 * developer's checkout — and leave the tree there. Gitignored, so it never
 * showed up in a commit, which is exactly why it went unnoticed.
 */
let uploadDir: string;

beforeAll(async () => {
  uploadDir = await mkdtemp(join(tmpdir(), 'dataset-upload-test-'));
  process.env.DATASET_UPLOAD_DIR = uploadDir;
});

afterAll(async () => {
  delete process.env.DATASET_UPLOAD_DIR;
  await rm(uploadDir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  // Default: storage and NATS unavailable unless a test opts in.
  vi.mocked(isRustFSInitialized).mockReturnValue(false);
  vi.mocked(natsClient.isConnected).mockReturnValue(false);
  // `clearAllMocks` clears calls but keeps implementations, so a test that
  // makes a dataset a mixture member would otherwise make every later test's
  // delete refuse.
  findMixtureMembers.mockResolvedValue([]);
  findDerivedViews.mockReset();
  findDerivedViews.mockResolvedValue([]);
  vi.mocked(isRustFSConfigured).mockReturnValue(false);
  deleteDatasetPrefix.mockResolvedValue(0);
});

// ===========================================================================
// create
// ===========================================================================

describe('create', () => {
  it('throws when robotTypeId is missing', async () => {
    await expect(datasetService.create({ name: 'x' } as never)).rejects.toThrow(
      'robotTypeId is required'
    );
    expect(datasetRepository.create).not.toHaveBeenCalled();
  });

  it('throws when robot type does not exist', async () => {
    vi.mocked(robotTypeRepository.findById).mockResolvedValue(null as never);
    await expect(
      datasetService.create({ name: 'x', robotTypeId: 'nope' } as never)
    ).rejects.toThrow('Robot type not found: nope');
  });

  it('throws when a provided skillId does not exist', async () => {
    vi.mocked(robotTypeRepository.findById).mockResolvedValue(makeRobotType());
    vi.mocked(skillDefinitionRepository.findById).mockResolvedValue(null as never);
    await expect(
      datasetService.create({ name: 'x', robotTypeId: 'rt1', skillId: 'bad' } as never)
    ).rejects.toThrow('Skill not found: bad');
  });

  it('creates the dataset with uploading status and generated storage path, and emits an event', async () => {
    vi.mocked(robotTypeRepository.findById).mockResolvedValue(makeRobotType());
    const created = makeDataset({ id: 'newds' });
    vi.mocked(datasetRepository.create).mockResolvedValue(created);

    const events: unknown[] = [];
    const unsub = datasetService.onDatasetEvent((e) => events.push(e));

    const result = await datasetService.create({
      name: 'My Dataset',
      description: 'desc',
      robotTypeId: 'rt1',
    } as never);

    expect(datasetRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'My Dataset',
        robotTypeId: 'rt1',
        status: 'uploading',
        lerobotVersion: 'v3.0',
        storagePath: 'generated-uuid/',
      })
    );
    expect(result.id).toBe('newds');
    expect(events).toHaveLength(1);
    expect((events[0] as { type: string }).type).toBe('dataset:created');
    unsub();
  });
});

// ===========================================================================
// get
// ===========================================================================

describe('get', () => {
  it('returns null when the dataset does not exist', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(null as never);
    expect(await datasetService.get('missing')).toBeNull();
  });

  it('returns a response with robot type relation populated', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(robotTypeRepository.findById).mockResolvedValue(makeRobotType());

    const result = await datasetService.get('ds1');
    expect(result?.id).toBe('ds1');
    expect(result?.robotType).toEqual({
      id: 'rt1',
      name: 'SO-101',
      manufacturer: 'TheRobotStudio',
      model: 'so101',
    });
  });
});

// ===========================================================================
// list
// ===========================================================================

describe('list', () => {
  it('maps query params and pagination, resolving each row to a response', async () => {
    vi.mocked(datasetRepository.findAll).mockResolvedValue({
      data: [makeDataset({ id: 'a' }), makeDataset({ id: 'b' })],
      pagination: { page: 2, pageSize: 5, total: 12, totalPages: 3 },
    } as never);
    vi.mocked(robotTypeRepository.findById).mockResolvedValue(makeRobotType());

    const result = await datasetService.list({ page: 2, limit: 5, status: 'ready' } as never);

    expect(datasetRepository.findAll).toHaveBeenCalledWith(
      expect.objectContaining({ page: 2, pageSize: 5, status: 'ready' })
    );
    expect(result.data.map((d) => d.id)).toEqual(['a', 'b']);
    expect(result.pagination).toEqual({ page: 2, limit: 5, total: 12, totalPages: 3 });
  });

  it('applies default page=1 and limit=20 when omitted', async () => {
    vi.mocked(datasetRepository.findAll).mockResolvedValue({
      data: [],
      pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 },
    } as never);

    await datasetService.list({} as never);
    expect(datasetRepository.findAll).toHaveBeenCalledWith(
      expect.objectContaining({ page: 1, pageSize: 20 })
    );
  });
});

// ===========================================================================
// update
// ===========================================================================

describe('update', () => {
  it('returns null when the dataset does not exist', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(null as never);
    expect(await datasetService.update('missing', { name: 'new' } as never)).toBeNull();
    expect(datasetRepository.update).not.toHaveBeenCalled();
  });

  it('throws when a provided skillId does not exist', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(skillDefinitionRepository.findById).mockResolvedValue(null as never);
    await expect(
      datasetService.update('ds1', { skillId: 'bad' } as never)
    ).rejects.toThrow('Skill not found: bad');
  });

  it('updates and emits dataset:updated', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(datasetRepository.update).mockResolvedValue(
      makeDataset({ name: 'Renamed' })
    );
    vi.mocked(robotTypeRepository.findById).mockResolvedValue(makeRobotType());

    const events: { type: string }[] = [];
    const unsub = datasetService.onDatasetEvent((e) => events.push(e as { type: string }));

    const result = await datasetService.update('ds1', { name: 'Renamed' } as never);
    expect(result?.name).toBe('Renamed');
    expect(datasetRepository.update).toHaveBeenCalledWith(
      'ds1',
      expect.objectContaining({ name: 'Renamed' })
    );
    expect(events.some((e) => e.type === 'dataset:updated')).toBe(true);
    unsub();
  });

  it('returns null when the repository update yields nothing', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(datasetRepository.update).mockResolvedValue(null as never);
    expect(await datasetService.update('ds1', { name: 'x' } as never)).toBeNull();
  });
});

// ===========================================================================
// delete
// ===========================================================================

describe('delete', () => {
  it('returns false when the dataset does not exist', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(null as never);
    expect(await datasetService.delete('missing')).toBe(false);
    expect(datasetRepository.delete).not.toHaveBeenCalled();
  });

  it('deletes the db record and emits dataset:deleted (no storage when RustFS off)', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(datasetRepository.delete).mockResolvedValue(true as never);

    const events: { type: string }[] = [];
    const unsub = datasetService.onDatasetEvent((e) => events.push(e as { type: string }));

    const result = await datasetService.delete('ds1');
    expect(result).toBe(true);
    expect(deleteDatasetFromStorage).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === 'dataset:deleted')).toBe(true);
    unsub();
  });

  it('forgets what the browser had read of a deleted dataset, and of one changed by another service (TASK-490)', async () => {
    const { cachedEpisodeTable, episodeTableCache } = await import('../lerobot/DatasetReadCache.js');
    const remember = (id: string) =>
      cachedEpisodeTable(`${id}@1`, async () => ({
        layout: 'v2' as const,
        episodes: [{ index: 0, frameCount: 3, durationSeconds: 0.1, flagged: false }],
      }));
    await Promise.all(['ds1', 'imported', 'other'].map(remember));

    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(datasetRepository.delete).mockResolvedValue(true as never);
    expect(await datasetService.delete('ds1')).toBe(true);
    expect(episodeTableCache.get('ds1@1#episodes')).toBeUndefined();

    // The Hub importer and the upload service announce on the same emitter.
    datasetService.emit('dataset:event', { type: 'dataset:import:progress', datasetId: 'imported' });
    expect(episodeTableCache.get('imported@1#episodes')).toBeDefined();
    datasetService.emit('dataset:event', { type: 'dataset:import:completed', datasetId: 'imported' });
    expect(episodeTableCache.get('imported@1#episodes')).toBeUndefined();

    expect(episodeTableCache.get('other@1#episodes')).toBeDefined();
    episodeTableCache.clear();
  });

  it('carries the tenant of the row it deleted on dataset:deleted (TASK-375)', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(datasetRepository.tenantOf).mockResolvedValue('tenant-a');
    // The tenant is read before the row goes, not after.
    vi.mocked(datasetRepository.delete).mockImplementation(async () => {
      vi.mocked(datasetRepository.tenantOf).mockResolvedValue(undefined);
      return true;
    });

    const events: { type: string; deletedRowTenantId?: string | null }[] = [];
    const unsub = datasetService.onDatasetEvent((e) => events.push(e));

    await datasetService.delete('ds1');
    expect(events.find((e) => e.type === 'dataset:deleted')).toMatchObject({ deletedRowTenantId: 'tenant-a' });
    unsub();
  });

  it('forgets the import log, so the log route stops answering for a deleted id', async () => {
    importActivityLog.start('ds1');
    importActivityLog.append('ds1', 'info', 'Downloading 3 files from the Hub');
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(datasetRepository.delete).mockResolvedValue(true as never);

    await datasetService.delete('ds1');
    expect(importActivityLog.get('ds1')).toBeNull();
  });

  it('attempts storage deletion when RustFS is initialized', async () => {
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(datasetRepository.delete).mockResolvedValue(true as never);
    deleteDatasetFromStorage.mockResolvedValue(undefined);

    await datasetService.delete('ds1');
    expect(deleteDatasetFromStorage).toHaveBeenCalledWith('ds1', 'latest');
  });

  it('still deletes the db record when storage deletion throws', async () => {
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    deleteDatasetFromStorage.mockRejectedValue(new Error('storage down'));
    vi.mocked(datasetRepository.delete).mockResolvedValue(true as never);

    const result = await datasetService.delete('ds1');
    expect(result).toBe(true);
    expect(datasetRepository.delete).toHaveBeenCalledWith('ds1');
  });

  it('does not emit when the db delete reports failure', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(datasetRepository.delete).mockResolvedValue(false as never);

    const events: { type: string }[] = [];
    const unsub = datasetService.onDatasetEvent((e) => events.push(e as { type: string }));

    const result = await datasetService.delete('ds1');
    expect(result).toBe(false);
    expect(events.some((e) => e.type === 'dataset:deleted')).toBe(false);
    unsub();
  });

  // -------------------------------------------------------------------------
  // A dataset a training mixture still names.
  //
  // `TrainingJobDataset.datasetId` is ON DELETE RESTRICT, and this method
  // removes the bytes BEFORE the row. Without the pre-flight below, deleting a
  // mixture member ran `rm -rf` over the tree and emptied the bucket, then the
  // row delete failed, `datasetRepository.delete` swallowed it and returned
  // false, and the route answered "Dataset not found" — leaving a dataset
  // listed as `ready` whose 960 MB no longer exist. These tests are about the
  // ORDER, which is why they assert on the storage mocks, not just the throw.
  // -------------------------------------------------------------------------

  it('refuses before touching storage when a training mixture names it', async () => {
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    findMixtureMembers.mockResolvedValue([{ trainingJobId: 'job-7' }]);

    await expect(datasetService.delete('ds1')).rejects.toThrow(/member of 1 training job/);

    // The bytes are the point: nothing was removed from the bucket, and the
    // row delete was never attempted either.
    expect(deleteDatasetFromStorage).not.toHaveBeenCalled();
    expect(datasetRepository.delete).not.toHaveBeenCalled();
  });

  it('names the jobs holding it, so the operator knows what to delete first', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    findMixtureMembers.mockResolvedValue([
      { trainingJobId: 'job-a' },
      { trainingJobId: 'job-b' },
    ]);

    await expect(datasetService.delete('ds1')).rejects.toThrow(/job-a, job-b/);
  });

  // -------------------------------------------------------------------------
  // Two directory conventions, one delete.
  //
  // `unpackUploadedArchive` names its directory after the dataset id. The Hub
  // importer mints a fresh uuid for the prefix (`createSink(uuidv4())`), so an
  // imported tree lives under a name that appears nowhere but `storagePath`.
  // Removing only `<id>/` left every imported dataset's bytes on disk for ever
  // — and the bigger the import, the more it cost: 960 MB for one GR00T repo.
  //
  // These assert against the real filesystem, because the thing under test is
  // that bytes stop existing.
  // -------------------------------------------------------------------------

  it('removes the imported tree, which is not named after the dataset id', async () => {
    const root = datasetStorageRoot();
    const importedId = '7eb3aa57-5b35-4c90-9b1e-67b335236b7a';
    await mkdir(join(root, importedId, 'meta'), { recursive: true });
    await writeFile(join(root, importedId, 'meta', 'info.json'), '{}');
    await mkdir(join(root, 'ds1'), { recursive: true });

    vi.mocked(datasetRepository.findById).mockResolvedValue(
      makeDataset({ storagePath: `${join(root, importedId)}/` }),
    );
    vi.mocked(datasetRepository.delete).mockResolvedValue(true as never);

    await datasetService.delete('ds1');

    expect(existsSync(join(root, importedId))).toBe(false);
    // …and still the by-id directory, which is where an uploaded archive lands.
    expect(existsSync(join(root, 'ds1'))).toBe(false);
  });

  it('leaves a storagePath that points outside the dataset root alone', async () => {
    // `storagePath` is a database column. `rm -rf` on an unvalidated column is
    // how a bug becomes a catastrophe, so anything resolving outside the root
    // is ignored rather than removed.
    const outside = await mkdtemp(join(tmpdir(), 'not-the-dataset-root-'));
    await writeFile(join(outside, 'precious.txt'), 'do not delete me');

    vi.mocked(datasetRepository.findById).mockResolvedValue(
      makeDataset({ storagePath: `${outside}/` }),
    );
    vi.mocked(datasetRepository.delete).mockResolvedValue(true as never);

    await datasetService.delete('ds1');

    expect(existsSync(join(outside, 'precious.txt'))).toBe(true);
    await rm(outside, { recursive: true, force: true });
  });

  it('does not let a traversal in storagePath climb out of the root', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'traversal-target-'));
    await writeFile(join(outside, 'precious.txt'), 'do not delete me');

    vi.mocked(datasetRepository.findById).mockResolvedValue(
      makeDataset({ storagePath: `${datasetStorageRoot()}/../${basename(outside)}/` }),
    );
    vi.mocked(datasetRepository.delete).mockResolvedValue(true as never);

    await datasetService.delete('ds1');

    expect(existsSync(join(outside, 'precious.txt'))).toBe(true);
    await rm(outside, { recursive: true, force: true });
  });

  it('does not emit dataset:deleted for a refused delete', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    findMixtureMembers.mockResolvedValue([{ trainingJobId: 'job-7' }]);

    const events: { type: string }[] = [];
    const unsub = datasetService.onDatasetEvent((e) => events.push(e as { type: string }));

    await expect(datasetService.delete('ds1')).rejects.toThrow();
    expect(events.some((e) => e.type === 'dataset:deleted')).toBe(false);
    unsub();
  });
});

// ===========================================================================
// initiateUpload
// ===========================================================================

describe('initiateUpload', () => {
  it('throws when the dataset is not found', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(null as never);
    await expect(datasetService.initiateUpload('missing')).rejects.toThrow(
      'Dataset not found: missing'
    );
  });

  it('throws when the dataset is not in uploading state', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(
      makeDataset({ status: 'ready' })
    );
    await expect(datasetService.initiateUpload('ds1')).rejects.toThrow(
      'Dataset upload already completed or in progress: ds1'
    );
  });

  it('throws when storage is unavailable', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(isRustFSInitialized).mockReturnValue(false);
    await expect(datasetService.initiateUpload('ds1')).rejects.toThrow(
      'Storage service not available'
    );
  });

  // TASK-350: configured ⇒ required — a 503 naming the errorKind.
  it('refuses with STORAGE_UNAVAILABLE while RustFS is configured but down', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(isRustFSInitialized).mockReturnValue(false);
    vi.mocked(isRustFSConfigured).mockReturnValue(true);
    const err = await datasetService.initiateUpload('ds1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageUnavailableError);
    expect(err).toMatchObject({ statusCode: 503, code: 'STORAGE_UNAVAILABLE', errorKind: 'connectivity' });
    expect(getDatasetUploadUrl).not.toHaveBeenCalled();
  });

  // TASK-480: a direct upload's row is `uploading` too.
  it('refuses a dataset a direct upload is filling, and signs nothing', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    findDirectUpload.mockResolvedValueOnce({ state: 'uploading' });

    await expect(datasetService.initiateUpload('ds1')).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('direct upload'),
    });
    expect(findDirectUpload).toHaveBeenCalledWith({ where: { datasetId: 'ds1' }, select: { state: true } });
    expect(getDatasetUploadUrl).not.toHaveBeenCalled();
  });

  it('returns a presigned upload URL and emits upload:initiated', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    getDatasetUploadUrl.mockResolvedValue('https://signed-url');

    const events: { type: string }[] = [];
    const unsub = datasetService.onDatasetEvent((e) => events.push(e as { type: string }));

    const result = await datasetService.initiateUpload('ds1', 'application/x-tar', 123);
    // ONE key, named once. The response used to say `<id>/data.tar.gz` while
    // the presigned URL wrote `<id>/latest/data.bin` and validation looked for
    // `<id>/meta/info.json` — three strings for one object.
    expect(result).toEqual({
      uploadUrl: 'https://signed-url',
      expiresIn: 3600,
      storagePath: 'ds1/upload/data.bin',
    });
    // And the key the URL is signed against is the key the response names.
    expect(getDatasetUploadUrl).toHaveBeenCalledWith('ds1', 'upload', 'application/x-tar');
    expect(events.some((e) => e.type === 'dataset:upload:initiated')).toBe(true);
    unsub();
  });
});

// ===========================================================================
// completeUpload
// ===========================================================================

describe('completeUpload', () => {
  it('refuses a dataset a direct upload is filling (TASK-480)', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    findDirectUpload.mockResolvedValueOnce({ state: 'processing' });

    await expect(datasetService.completeUpload('ds1')).rejects.toMatchObject({ statusCode: 409 });
    expect(datasetRepository.update).not.toHaveBeenCalled();
  });

  it('throws when the dataset is not found', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(null as never);
    await expect(datasetService.completeUpload('missing')).rejects.toThrow(
      'Dataset not found: missing'
    );
  });

  it('throws when not in uploading state', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(
      makeDataset({ status: 'ready' })
    );
    await expect(datasetService.completeUpload('ds1')).rejects.toThrow(
      'Dataset not in uploading state: ds1 (status: ready)'
    );
  });

  // TASK-350: refused before the status moves, so the row stays `uploading`
  // and nothing is downloaded or unpacked onto local disk.
  it('refuses with STORAGE_UNAVAILABLE, touching nothing, while RustFS is configured but down', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(isRustFSInitialized).mockReturnValue(false);
    vi.mocked(isRustFSConfigured).mockReturnValue(true);
    await expect(datasetService.completeUpload('ds1')).rejects.toBeInstanceOf(StorageUnavailableError);
    expect(datasetRepository.update).not.toHaveBeenCalled();
    expect(rustfsDownload).not.toHaveBeenCalled();
  });

  it('unpacks the uploaded archive, then queues validation against the tree', async () => {
    // The step that was missing entirely. `completeUpload` used to go straight
    // to validation against a `storagePath` that pointed at an object nothing
    // had unpacked, so the modal's only outcome was `failed`.
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(datasetRepository.update).mockResolvedValue(makeDataset() as never);
    vi.mocked(natsClient.isConnected).mockReturnValue(true);
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    rustfsDownload.mockResolvedValue(await tarballFixture());

    await datasetService.completeUpload('ds1');

    expect(datasetRepository.update).toHaveBeenCalledWith('ds1', { status: 'validating' });
    // The row now points at the unpacked tree, not at the archive.
    const moved = vi.mocked(datasetRepository.update).mock.calls
      .map((c) => c[1] as { storagePath?: string })
      .find((input) => typeof input.storagePath === 'string');
    expect(moved?.storagePath?.startsWith(uploadDir)).toBe(true);
    expect(jsPublish).toHaveBeenCalledWith(
      'jobs.dataset.validate',
      expect.any(Uint8Array),
      expect.objectContaining({ msgID: expect.stringMatching(/^validate-ds1-/) })
    );
  });

  it('marks the dataset failed, with the reason, when the archive will not unpack', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(datasetRepository.update).mockResolvedValue(makeDataset() as never);
    vi.mocked(natsClient.isConnected).mockReturnValue(true);
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    rustfsDownload.mockResolvedValue(Buffer.from(''));

    await datasetService.completeUpload('ds1');

    // The reason is on the row, not only in the progress channel (TASK-359).
    expect(datasetRepository.update).toHaveBeenCalledWith('ds1', expect.objectContaining({
      status: 'failed',
      validation: expect.objectContaining({ error: expect.stringMatching(/^Could not unpack the uploaded archive: /) }),
    }));
    expect(jsPublish).not.toHaveBeenCalled();
  });

  it('runs validation synchronously when NATS is unavailable', async () => {
    // First findById = uploading; subsequent calls inside validateAndUpdateDataset.
    vi.mocked(datasetRepository.findById)
      .mockResolvedValueOnce(makeDataset())
      .mockResolvedValue(makeDataset({ status: 'ready' }));
    vi.mocked(datasetRepository.update).mockResolvedValue(makeDataset() as never);
    vi.mocked(robotTypeRepository.findById).mockResolvedValue(makeRobotType());
    // Storage off => validateStructure pushes an error, marks dataset failed.
    vi.mocked(isRustFSInitialized).mockReturnValue(false);

    await datasetService.completeUpload('ds1');

    expect(jsPublish).not.toHaveBeenCalled();
    // Synchronous validation path marks dataset failed (storage unavailable),
    // and says why on the row (TASK-359).
    expect(datasetRepository.update).toHaveBeenCalledWith('ds1', expect.objectContaining({
      status: 'failed',
      validation: expect.objectContaining({ error: expect.any(String) }),
    }));
  });
});

// ===========================================================================
// getUploadProgress
// ===========================================================================

describe('getUploadProgress', () => {
  it('returns null for a dataset nothing has reported on, and asks no KV it has not got', async () => {
    // The shared singleton has not been initialized with a KV store, and no
    // pass has been run here for this dataset — so there is genuinely nothing
    // to report, and the caller falls back to the row.
    expect(await datasetService.getUploadProgress('ds-never-validated')).toBeNull();
    expect(kvGet).not.toHaveBeenCalled();
  });

  it('reports what this process recorded when there is no KV to record it in', async () => {
    // NATS is optional, so on most deployments there is no KV — and
    // `GET /:id/progress` is where `POST /:id/validate` sends the caller for
    // the verdict. Reporting nothing there sent them back to the row, which
    // holds the PREVIOUS pass's status at 100%.
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(datasetRepository.update).mockResolvedValue(makeDataset() as never);
    vi.mocked(robotTypeRepository.findById).mockResolvedValue(makeRobotType());
    vi.mocked(isRustFSInitialized).mockReturnValue(false);

    await datasetService.validateAndUpdateDataset('ds-recorded', 'ds-recorded/');

    // Storage off: nothing was opened, and the channel says so rather than
    // saying nothing.
    expect(await datasetService.getUploadProgress('ds-recorded')).toMatchObject({
      datasetId: 'ds-recorded',
      status: 'failed',
      progress: 100,
    });
    expect(kvGet).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// validateStructure
// ===========================================================================

/**
 * Real parquet buffers, built once with the library the reader uses.
 *
 * "Not a parquet" would be honestly reported as unreadable, which is right and
 * is not what these cases are about — a dataset whose files are all present and
 * all readable is the baseline the failure cases are measured against.
 */
let parquetCache: { data: Buffer; episodes: Buffer } | null = null;
async function parquetFixtures(): Promise<{ data: Buffer; episodes: Buffer }> {
  if (parquetCache) return parquetCache;
  const { ParquetSchema, ParquetWriter, ParquetFieldBuilder } = await import('@dsnp/parquetjs');
  const { mkdtemp, readFile } = await import('fs/promises');
  const { join } = await import('path');
  const { tmpdir } = await import('os');
  const dir = await mkdtemp(join(tmpdir(), 'dataset-parquet-'));

  const dataPath = join(dir, 'data.parquet');
  const dataWriter = await ParquetWriter.openFile(
    new ParquetSchema({
      'observation.state': ParquetFieldBuilder.createListField('FLOAT', false),
      action: ParquetFieldBuilder.createListField('FLOAT', false),
    }),
    dataPath,
  );
  const asList = (v: number[]) => ({ list: v.map((element) => ({ element })) });
  const vec = [0, 1, 2, 3, 4, 5];
  for (let i = 0; i < 150; i++) {
    await dataWriter.appendRow({ 'observation.state': asList(vec), action: asList(vec) });
  }
  await dataWriter.close();

  const episodesPath = join(dir, 'episodes.parquet');
  const episodesWriter = await ParquetWriter.openFile(
    new ParquetSchema({ episode_index: { type: 'INT64' }, length: { type: 'INT64' } }),
    episodesPath,
  );
  for (let ep = 0; ep < 5; ep++) await episodesWriter.appendRow({ episode_index: ep, length: 30 });
  await episodesWriter.close();

  parquetCache = { data: await readFile(dataPath), episodes: await readFile(episodesPath) };
  return parquetCache;
}

/**
 * A RustFS dataset that is COMPLETE — info.json plus every file it names.
 *
 * Building the whole tree is the point. Until TASK-217 `validateStructure`
 * asked whether `meta/info.json` existed and read four fields out of it, so a
 * manifest with nothing behind it validated clean; these tests describe a check
 * that opens what the manifest names.
 */
async function mockCompleteDataset(options: {
  version?: string;
  cameras?: string[];
  withStats?: boolean;
  omit?: string[];
} = {}): Promise<Record<string, unknown>> {
  const parquets = await parquetFixtures();
  const version = options.version ?? 'v3.0';
  const cameras = options.cameras ?? ['observation.images.cam_high'];
  const omit = new Set(options.omit ?? []);
  const features: Record<string, unknown> = {};
  for (const cam of cameras) features[cam] = { dtype: 'video', shape: [64, 64, 3] };
  features['observation.state'] = { dtype: 'float32', shape: [6] };
  features.action = { dtype: 'float32', shape: [6] };
  // Declared because the fixture parquet carries them and nothing else:
  // a column in the file that `features` does not declare is a hard CastError
  // inside lerobot, so validation reports it.

  const info = {
    codebase_version: version,
    robot_type: 'so101',
    fps: 30,
    total_episodes: 5,
    total_frames: 150,
    total_chunks: 1,
    chunks_size: 1000,
    features,
  };

  const present = new Set<string>(['meta/info.json']);
  present.add('data/chunk-000/file-000.parquet');
  for (const cam of cameras) present.add(`videos/${cam}/chunk-000/file-000.mp4`);
  if (options.withStats) present.add('meta/stats.json');
  const episodeShard = 'meta/episodes/chunk-000/file-000.parquet';

  for (const path of omit) present.delete(path);

  rustfsExists.mockImplementation(async (_bucket: string, key: string) => {
    const rel = key.replace(/^ds1\//, '');
    if (rel === episodeShard) return !omit.has(episodeShard);
    return present.has(rel);
  });
  // The store answers PREFIX LISTINGS now, not one HEAD per file the manifest
  // names (TASK-219). `present` is still the single source of truth for what is
  // there; both the listing and the HEAD are views of it.
  rustfsList.mockImplementation(async (prefix: string) => {
    const rel = prefix.replace(/^ds1\//, '');
    if (rel.startsWith('meta/episodes')) {
      return omit.has(episodeShard) ? [] : [`ds1/${episodeShard}`];
    }
    return [...present].filter((path) => path.startsWith(rel)).map((path) => `ds1/${path}`);
  });
  rustfsDownload.mockImplementation(async (_bucket: string, key: string) => {
    if (key.endsWith('info.json')) return Buffer.from(JSON.stringify(info));
    if (key.endsWith('stats.json')) return Buffer.from(JSON.stringify({ mean: [1, 2, 3] }));
    if (key.includes('meta/episodes/')) return parquets.episodes;
    if (key.endsWith('.parquet')) return parquets.data;
    return Buffer.from('mp4-ish');
  });
  return info;
}

describe('validateStructure', () => {
  it('separates "the file is not there" from "the store did not answer"', async () => {
    // `RustFsDatasetTree.stat` caught every exception and returned null, so a
    // timeout, a 500 or an expired credential all read as a missing parquet —
    // and the dataset was written `failed` for files that were all present.
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    await mockCompleteDataset();
    rustfsExists.mockImplementation(async () => {
      const err = new Error('connection reset by peer');
      err.name = 'TimeoutError';
      throw err;
    });

    const result = await datasetService.validateStructure('ds1/');

    expect(result.storeUnavailable).toBe(true);
    expect(result.valid).toBe(false);
    expect(result.errors.join(' ')).toContain('could not reach the object store');
  });

  it('returns invalid with an error when storage is unavailable', async () => {
    vi.mocked(isRustFSInitialized).mockReturnValue(false);
    const result = await datasetService.validateStructure('ds1/');
    expect(result.valid).toBe(false);
    // NOT "this dataset is broken" — nowhere to look. Recording it as a
    // validation failure would mark a good dataset failed because a store was
    // briefly down.
    expect(result.errors).toContain('Storage service not available');
  });

  it('fails when meta/info.json is missing', async () => {
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    rustfsExists.mockResolvedValue(false);
    const result = await datasetService.validateStructure('ds1/');
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('Missing required file: meta/info.json');
    expect(result.report?.errors.map((e) => e.code)).toEqual(['MISSING_INFO']);
  });

  it('collects errors for missing required info.json fields', async () => {
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    rustfsExists.mockImplementation(async (_bucket: string, path: string) =>
      path.endsWith('info.json')
    );
    rustfsDownload.mockResolvedValue(Buffer.from(JSON.stringify({})));

    const result = await datasetService.validateStructure('ds1/');
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual(
      expect.arrayContaining([
        'info.json missing required field: codebase_version',
        'info.json missing required field: robot_type',
        'info.json missing or invalid field: fps',
        'info.json missing required field: features',
      ])
    );
  });

  it('FAILS a manifest with nothing behind it — the case that used to pass', async () => {
    // THE regression this task exists for. `info.json` alone, complete and
    // well-formed, naming a parquet and a video that are not there. The old
    // check called this valid and scored it; a training run found out hours
    // later.
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    await mockCompleteDataset({
      omit: [
        'data/chunk-000/file-000.parquet',
        'videos/observation.images.cam_high/chunk-000/file-000.mp4',
        'meta/episodes/chunk-000/file-000.parquet',
      ],
    });

    const result = await datasetService.validateStructure('ds1/');
    expect(result.valid).toBe(false);
    const codes = result.report!.errors.map((e) => e.code);
    expect(codes).toContain('MISSING_DATA_FILE');
    expect(codes).toContain('MISSING_VIDEO_FILE');
    expect(codes).toContain('MISSING_EPISODE_META');
  });

  it('reports the files it opened, and still warns about a missing stats.json', async () => {
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    await mockCompleteDataset();

    const result = await datasetService.validateStructure('ds1/');
    expect(result.lerobotVersion).toBe('v3.0');
    expect(result.fps).toBe(30);
    expect(result.report!.files.map((f) => f.path)).toEqual(expect.arrayContaining([
      'meta/info.json',
      'data/chunk-000/file-000.parquet',
      'videos/observation.images.cam_high/chunk-000/file-000.mp4',
    ]));
    expect(result.warnings.join(' ')).toContain('stats.json');
  });

  it('parses stats.json when present', async () => {
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    await mockCompleteDataset({ withStats: true });

    const result = await datasetService.validateStructure('ds1/');
    expect(result.stats).toEqual({ mean: [1, 2, 3] });
    expect(result.report!.warnings.map((w) => w.code)).not.toContain('MISSING_STATS');
  });

  it('warns when the dataset declares no camera at all', async () => {
    // A warning and not an error — a state-only dataset is a legitimate thing
    // to hold. What it cannot do is train a VLA, and that used to surface only
    // inside the training job as "All image features are missing from the batch".
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    await mockCompleteDataset({ cameras: [] });

    const result = await datasetService.validateStructure('ds1/');
    expect(result.report!.warnings.map((w) => w.code)).toContain('NO_IMAGE_FEATURES');
    expect(result.report!.imageKeys).toEqual([]);
  });

  it('captures download/parse exceptions as a validation error', async () => {
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    rustfsExists.mockResolvedValue(true);
    rustfsDownload.mockRejectedValue(new Error('boom'));

    const result = await datasetService.validateStructure('ds1/');
    expect(result.valid).toBe(false);
    expect(result.errors.join(' ')).toMatch(/boom|not valid JSON/);
  });
});

/** A structural report, for the coverage half of the score. */
function makeReport(over: Partial<DatasetStructureReport> = {}): DatasetStructureReport {
  return {
    valid: true,
    layout: 'v3',
    lerobotVersion: 'v3.0',
    errors: [],
    warnings: [],
    fps: 30,
    episodeCount: 0,
    totalFrames: 0,
    totalDuration: 0,
    imageKeys: [],
    observedStateWidth: null,
    observedActionWidth: null,
    files: [],
    ...over,
  };
}

describe('computeQualityScore', () => {
  it('gives no coverage points to a dataset nothing has opened', () => {
    // The 20-point slot used to be `episodeCount > 10 ? 16 : 8` under the name
    // "diversity", with a comment admitting it analysed nothing. A component
    // that takes one of two values and measures nothing is worse than a missing
    // one, because it moves the total and so reads as information. With no
    // report there is nothing measured, and the slot scores zero.
    const score = datasetService.computeQualityScore(
      makeValidation({ episodeCount: 0, totalDuration: 0, valid: true })
    );
    expect(score.demonstrationCount).toBe(0);
    expect(score.duration).toBe(0);
    expect(score.diversity).toBe(0);
    expect(score.formatCompliance).toBe(3); // valid only
    expect(score.total).toBe(3);
  });

  it('scores sensor coverage from the cameras the files actually declare', () => {
    // Two cameras and a clean structural report is the whole 20: 70% for
    // sensors, 30% for every promised file being present and non-empty.
    const twoCameras = datasetService.computeQualityScore(
      makeValidation({
        episodeCount: 0,
        totalDuration: 0,
        valid: true,
        report: makeReport({ imageKeys: ['observation.images.a', 'observation.images.b'] }),
      })
    );
    expect(twoCameras.diversity).toBe(20);

    const oneCamera = datasetService.computeQualityScore(
      makeValidation({
        episodeCount: 0, totalDuration: 0, valid: true,
        report: makeReport({ imageKeys: ['observation.images.a'] }),
      })
    );
    expect(oneCamera.diversity).toBe(13); // 20*0.7*0.5 + 20*0.3

    // A state-only dataset gets the integrity share and none of the sensor
    // share, because it cannot train a vision-language-action policy at all.
    const noCamera = datasetService.computeQualityScore(
      makeValidation({
        episodeCount: 0, totalDuration: 0, valid: true,
        report: makeReport({ imageKeys: [] }),
      })
    );
    expect(noCamera.diversity).toBe(6); // 20*0.3
  });

  it('withholds the integrity share from a dataset with structural errors', () => {
    const score = datasetService.computeQualityScore(
      makeValidation({
        episodeCount: 0, totalDuration: 0, valid: false,
        report: makeReport({
          valid: false,
          imageKeys: ['observation.images.a', 'observation.images.b'],
          errors: [{ code: 'MISSING_DATA_FILE', message: 'gone' }],
        }),
      })
    );
    expect(score.diversity).toBe(14); // sensors only: 20*0.7
  });

  it('awards full marks at or beyond thresholds and caps total at 100', () => {
    const score = datasetService.computeQualityScore(
      makeValidation({
        episodeCount: 100, // beyond DEMO_COUNT_MAX (50) => capped 40
        totalDuration: 7200, // beyond DURATION_MAX (3600) => capped 30
        valid: true,
        info: { codebase_version: 'v3.0' } as never,
        stats: { mean: [] } as never,
        report: makeReport({ imageKeys: ['observation.images.a', 'observation.images.b'] }),
      })
    );
    expect(score.demonstrationCount).toBe(40);
    expect(score.duration).toBe(30);
    expect(score.diversity).toBe(20);
    expect(score.formatCompliance).toBe(10); // info(4) + stats(3) + valid(3)
    expect(score.total).toBe(100);
    expect(score.total).toBeLessThanOrEqual(100);
  });
});

// ===========================================================================
// getStats
// ===========================================================================

describe('getStats', () => {
  it('throws when the dataset is not found', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(null as never);
    await expect(datasetService.getStats('missing')).rejects.toThrow(
      'Dataset not found: missing'
    );
  });

  it('reports hasStats=false when statsJson is empty', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(
      makeDataset({ statsJson: null })
    );
    const result = await datasetService.getStats('ds1');
    expect(result.datasetId).toBe('ds1');
    expect(result.hasStats).toBeFalsy();
    expect(result.stats).toBeUndefined();
  });

  it('returns stats and computedAt when statsJson is populated', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(
      makeDataset({ statsJson: { mean: [1] } })
    );
    const result = await datasetService.getStats('ds1');
    expect(result.hasStats).toBe(true);
    expect(result.stats).toEqual({ mean: [1] });
    expect(result.computedAt).toBe('2026-01-02T00:00:00.000Z');
  });
});

// ===========================================================================
// GR00T-style v2.1 metadata (TASK-476): episodes_stats.jsonl and modality.json
// ===========================================================================

describe('a GR00T v2.1 dataset: aggregated stats and joint groups', () => {
  const FIXTURES = join(__dirname, '..', 'lerobot', '__tests__', 'fixtures', 'gr00t-apple-to-plate');
  const fixtureFile = (name: string) => readFileSync(join(FIXTURES, name));
  const info = JSON.parse(fixtureFile('info.json').toString());
  let localRoot: string;

  beforeAll(async () => {
    localRoot = await mkdtemp(join(tmpdir(), 'gr00t-meta-'));
    await mkdir(join(localRoot, 'meta'), { recursive: true });
    for (const name of ['info.json', 'modality.json', 'episodes_stats.jsonl']) {
      await writeFile(join(localRoot, 'meta', name), fixtureFile(name));
    }
  });
  afterAll(async () => {
    await rm(localRoot, { recursive: true, force: true });
  });

  /** The same three meta files, served from the fake RustFS under `ds1/`. */
  function serveFromRustFs(present: string[]) {
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    const keys = new Set(present.map((name) => `ds1/meta/${name}`));
    rustfsExists.mockImplementation(async (_bucket: string, key: string) => keys.has(key));
    rustfsDownload.mockImplementation(async (_bucket: string, key: string) => {
      if (!keys.has(key)) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
      return fixtureFile(key.replace('ds1/meta/', ''));
    });
  }

  it('aggregates episodes_stats.jsonl for a dataset on local disk and keeps the result', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(
      makeDataset({ storagePath: `${localRoot}/`, statsJson: {}, infoJson: info }),
    );
    const result = await datasetService.getStats('ds1');
    expect(result.hasStats).toBe(true);
    const state = (result.stats as Record<string, { mean: number[]; count: number[] }>)['observation.state']!;
    expect(state.mean).toHaveLength(43);
    expect(state.count).toEqual([1603]);
    expect(result.computedAt).toBeDefined();
    expect(datasetRepository.update).toHaveBeenCalledWith('ds1', { statsJson: result.stats });
  });

  it('aggregates episodes_stats.jsonl for a dataset stored in RustFS', async () => {
    serveFromRustFs(['episodes_stats.jsonl']);
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset({ statsJson: {} }));
    const result = await datasetService.getStats('ds1');
    expect(result.hasStats).toBe(true);
    expect(Object.keys(result.stats!)).toEqual(
      expect.arrayContaining(['observation.state', 'action']),
    );
  });

  it('does not re-read the files when the row already has stats', async () => {
    serveFromRustFs(['episodes_stats.jsonl']);
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset({ statsJson: { action: { mean: [1] } } }));
    const result = await datasetService.getStats('ds1');
    expect(result.stats).toEqual({ action: { mean: [1] } });
    expect(rustfsDownload).not.toHaveBeenCalled();
    expect(datasetRepository.update).not.toHaveBeenCalled();
  });

  it('answers hasStats=false, not an error, when the store fails mid-read', async () => {
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    rustfsExists.mockRejectedValue(Object.assign(new Error('connection reset'), { name: 'TimeoutError' }));
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset({ statsJson: {} }));
    const result = await datasetService.getStats('ds1');
    expect(result.hasStats).toBe(false);
    expect(datasetRepository.update).not.toHaveBeenCalled();
  });

  it('reads the joint groups from modality.json on local disk', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(
      makeDataset({ storagePath: `${localRoot}/`, infoJson: info }),
    );
    const { modality } = await datasetService.getModality('ds1');
    expect(modality!.state.map((g) => g.name)).toEqual(
      ['left_leg', 'right_leg', 'waist', 'left_arm', 'right_arm', 'left_hand', 'right_hand'],
    );
    expect(modality!.action).toEqual(modality!.state);
  });

  it('reads the joint groups from modality.json in RustFS', async () => {
    serveFromRustFs(['modality.json']);
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset({ infoJson: info }));
    const { modality } = await datasetService.getModality('ds1');
    expect(modality!.state.find((g) => g.name === 'left_arm')).toEqual({ name: 'left_arm', start: 15, end: 22 });
  });

  it('answers a view with the joint groups of the dataset that holds its bytes', async () => {
    // A view's own storagePath is empty; the files are its root's.
    const { datasetViewService } = await import('../DatasetViewService.js');
    const resolve = vi.spyOn(datasetViewService, 'resolve').mockResolvedValue(
      { rootDatasetId: 'root1', episodes: [], isView: true, depth: 1, viewChain: ['view1'] },
    );
    vi.mocked(datasetRepository.findById).mockImplementation(async (id: string) =>
      (id === 'view1'
        ? makeDataset({ id: 'view1', storagePath: '', infoJson: info })
        : makeDataset({ id: 'root1', storagePath: `${localRoot}/`, infoJson: info })) as never,
    );
    try {
      const answer = await datasetService.getModality('view1');
      expect(answer.datasetId).toBe('view1');
      expect(answer.modality!.action.find((g) => g.name === 'right_hand')).toEqual({ name: 'right_hand', start: 36, end: 43 });
    } finally {
      resolve.mockRestore();
    }
  });

  it('answers modality=null for a view whose chain cannot be resolved', async () => {
    const { datasetViewService } = await import('../DatasetViewService.js');
    const resolve = vi.spyOn(datasetViewService, 'resolve').mockRejectedValue(new Error('View selects no episodes'));
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset({ id: 'view1', storagePath: '' }));
    try {
      expect(await datasetService.getModality('view1')).toEqual({ datasetId: 'view1', modality: null });
    } finally {
      resolve.mockRestore();
    }
  });

  it('answers modality=null for a dataset without modality.json', async () => {
    serveFromRustFs([]);
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    expect(await datasetService.getModality('ds1')).toEqual({ datasetId: 'ds1', modality: null });
  });

  it('answers modality=null when modality.json is not JSON', async () => {
    serveFromRustFs(['modality.json']);
    rustfsDownload.mockResolvedValue(Buffer.from('<html>not json</html>'));
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    expect((await datasetService.getModality('ds1')).modality).toBeNull();
  });

  it('throws for an unknown dataset', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(null as never);
    await expect(datasetService.getModality('nope')).rejects.toThrow('Dataset not found: nope');
  });
});

// ===========================================================================
// computeStats
// ===========================================================================

describe('computeStats', () => {
  it('throws when the dataset is not found', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(null as never);
    await expect(datasetService.computeStats('missing')).rejects.toThrow(
      'Dataset not found: missing'
    );
  });

  it('throws when the dataset is not ready', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(
      makeDataset({ status: 'uploading' })
    );
    await expect(datasetService.computeStats('ds1')).rejects.toThrow(
      'Dataset not ready for stats computation: ds1'
    );
  });

  it('throws when stats already exist and force is false', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(
      makeDataset({ status: 'ready', statsJson: { mean: [1] } })
    );
    await expect(datasetService.computeStats('ds1')).rejects.toThrow(
      'Dataset already has stats'
    );
  });

  it('throws when NATS is unavailable (worker required)', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(
      makeDataset({ status: 'ready', statsJson: null })
    );
    vi.mocked(natsClient.isConnected).mockReturnValue(false);
    await expect(datasetService.computeStats('ds1')).rejects.toThrow(
      'Stats computation worker not available'
    );
  });

  it('publishes a stats job when NATS is connected', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(
      makeDataset({ status: 'ready', statsJson: null })
    );
    vi.mocked(natsClient.isConnected).mockReturnValue(true);

    await datasetService.computeStats('ds1');
    expect(jsPublish).toHaveBeenCalledWith(
      'jobs.dataset.compute-stats',
      expect.any(Uint8Array),
      expect.objectContaining({ msgID: expect.stringContaining('stats-ds1-') })
    );
  });

  it('recomputes existing stats when force=true', async () => {
    vi.mocked(datasetRepository.findById).mockResolvedValue(
      makeDataset({ status: 'ready', statsJson: { mean: [1] } })
    );
    vi.mocked(natsClient.isConnected).mockReturnValue(true);

    await expect(datasetService.computeStats('ds1', true)).resolves.toBeUndefined();
    expect(jsPublish).toHaveBeenCalled();
  });
});

// ===========================================================================
// validateAndUpdateDataset (orchestration)
// ===========================================================================

describe('validateAndUpdateDataset', () => {
  it('marks the dataset failed and emits validation:failed when structure is invalid', async () => {
    // A REACHABLE store holding a manifest with nothing behind it. This used to
    // be written as "turn RustFS off", which is a different thing entirely —
    // see the test below.
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    await mockCompleteDataset({ omit: ['data/chunk-000/file-000.parquet'] });
    vi.mocked(datasetRepository.update).mockResolvedValue(makeDataset() as never);
    vi.mocked(robotTypeRepository.findById).mockResolvedValue(makeRobotType());

    const events: { type: string }[] = [];
    const unsub = datasetService.onDatasetEvent((e) => events.push(e as { type: string }));

    const outcome = await datasetService.validateAndUpdateDataset('ds1', 'ds1/');

    expect(outcome).toBe('failed');
    expect(datasetRepository.update).toHaveBeenCalledWith('ds1', expect.objectContaining({
      status: 'failed',
    }));
    expect(events.some((e) => e.type === 'dataset:validation:failed')).toBe(true);
    unsub();
  });

  it('leaves the row ALONE when the store cannot be reached', async () => {
    // The comment in `validateStructure` says an unreachable store must not be
    // recorded as a validation failure — and then the caller wrote
    // `status: 'failed'` on exactly that, so one RustFS outage turned every
    // dataset anyone revalidated red. Nothing was opened, so nothing is known.
    vi.mocked(isRustFSInitialized).mockReturnValue(false);
    vi.mocked(datasetRepository.update).mockResolvedValue(makeDataset() as never);

    const outcome = await datasetService.validateAndUpdateDataset('ds1', 'ds1/');

    expect(outcome).toBe('unavailable');
    expect(datasetRepository.update).not.toHaveBeenCalled();
  });

  it('marks the dataset ready with a quality score on a valid structure', async () => {
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    // A COMPLETE tree, not a lone manifest: a manifest with nothing behind it
    // now fails, which is the point of the task.
    await mockCompleteDataset();
    vi.mocked(datasetRepository.update).mockResolvedValue(makeDataset() as never);
    vi.mocked(datasetRepository.findById).mockResolvedValue(
      makeDataset({ status: 'ready', qualityScore: 50 })
    );
    vi.mocked(robotTypeRepository.findById).mockResolvedValue(makeRobotType());

    const events: { type: string }[] = [];
    const unsub = datasetService.onDatasetEvent((e) => events.push(e as { type: string }));

    await datasetService.validateAndUpdateDataset('ds1', 'ds1/');

    expect(datasetRepository.update).toHaveBeenCalledWith(
      'ds1',
      expect.objectContaining({ status: 'ready', qualityScore: expect.any(Number) })
    );
    expect(events.some((e) => e.type === 'dataset:validation:completed')).toBe(true);
    unsub();
  });

  it('marks the dataset failed when an unexpected error is thrown mid-validation', async () => {
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    // exists throws synchronously inside validateStructure's try, which is
    // caught there; to hit the outer catch we make update throw on first call.
    rustfsExists.mockImplementation(async (_bucket: string, path: string) =>
      path.endsWith('info.json')
    );
    rustfsDownload.mockResolvedValue(
      Buffer.from(
        JSON.stringify({
          codebase_version: 'v3.0',
          robot_type: 'so101',
          fps: 30,
          features: { x: {} },
          total_episodes: 5,
          total_frames: 150,
        })
      )
    );
    // First update (to 'ready') throws -> outer catch -> second update to 'failed'.
    vi.mocked(datasetRepository.update)
      .mockRejectedValueOnce(new Error('db write failed'))
      .mockResolvedValue(makeDataset() as never);
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(robotTypeRepository.findById).mockResolvedValue(makeRobotType());

    const events: { type: string }[] = [];
    const unsub = datasetService.onDatasetEvent((e) => events.push(e as { type: string }));

    await datasetService.validateAndUpdateDataset('ds1', 'ds1/');

    // The reason goes on the row with the status (TASK-353), not only into a log.
    expect(datasetRepository.update).toHaveBeenCalledWith('ds1', expect.objectContaining({
      status: 'failed',
      validation: expect.objectContaining({ error: expect.stringContaining('db write failed') }),
    }));
    expect(events.some((e) => e.type === 'dataset:validation:failed')).toBe(true);
    unsub();
  });
});

// ===========================================================================
// singleton + initialization
// ===========================================================================

describe('singleton & lifecycle', () => {
  it('getInstance returns the shared singleton', () => {
    expect(DatasetService.getInstance()).toBe(datasetService);
  });

  it('initialize is idempotent and sets isInitialized', async () => {
    await datasetService.initialize();
    expect(datasetService.isInitialized()).toBe(true);
    // second call is a no-op (does not query NATS again)
    vi.mocked(natsClient.isConnected).mockClear();
    await datasetService.initialize();
    expect(natsClient.isConnected).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// requestValidation — the manual re-validate, off the request thread (TASK-219)
// ===========================================================================

describe('requestValidation', () => {
  /** A real directory, so `openDatasetTree` has something to open. */
  let treeDir: string;

  beforeAll(async () => {
    treeDir = await mkdtemp(join(tmpdir(), 'dataset-revalidate-'));
  });

  afterAll(async () => {
    await rm(treeDir, { recursive: true, force: true });
  });

  it('hands the work to the NATS queue instead of running it inline', async () => {
    // `POST /:id/validate` used to await the whole pass. The queue path already
    // existed — `completeUpload` has always used it — and this is the same one.
    vi.mocked(natsClient.isConnected).mockReturnValue(true);
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());

    const state = await datasetService.requestValidation('ds-queued', `${treeDir}/`);

    expect(state).toBe('queued');
    expect(jsPublish).toHaveBeenCalledWith(
      'jobs.dataset.validate',
      expect.any(Uint8Array),
      expect.objectContaining({ msgID: expect.stringMatching(/^validate-ds-queued-/) }),
    );
    // Nothing was validated on the caller's thread.
    expect(datasetRepository.update).not.toHaveBeenCalled();
  });

  it('gives every attempt its own message id, so JetStream cannot swallow the second', async () => {
    // The stream this publishes onto has a 5-minute `duplicate_window`, so a
    // stable `validate-<id>` msgID meant the second validation of a dataset
    // inside that window was discarded by the SERVER: acked, never stored,
    // never delivered. The route would have answered 202 and marked the dataset
    // in flight over work that no worker was ever given. `HuggingFaceImport`
    // was wedged by exactly this and fixed it the same way.
    vi.mocked(natsClient.isConnected).mockReturnValue(true);
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(datasetRepository.update).mockResolvedValue(makeDataset() as never);
    vi.mocked(robotTypeRepository.findById).mockResolvedValue(makeRobotType());
    // The id this file mocks `uuid` to is constant, which is the one thing a
    // uniqueness test cannot use. Two known-different ones instead.
    // `as never` only because `uuid`'s overload set makes the byte-buffer
    // signature the one vitest infers here.
    vi.mocked(uuidv4)
      .mockReturnValueOnce('attempt-1' as never)
      .mockReturnValueOnce('attempt-2' as never);

    await datasetService.requestValidation('ds-remsg', `${treeDir}/`);
    // The worker ran it and finished; the dataset is validatable again.
    await datasetService.validateAndUpdateDataset('ds-remsg', `${treeDir}/`);
    // Second click, two minutes later — inside the dedup window.
    await datasetService.requestValidation('ds-remsg', `${treeDir}/`);

    const ids = jsPublish.mock.calls
      .filter((call) => call[0] === 'jobs.dataset.validate')
      .map((call) => call[2]?.msgID);
    expect(ids).toEqual(['validate-ds-remsg-attempt-1', 'validate-ds-remsg-attempt-2']);
  });

  it('does not claim a job the server discarded as a duplicate', async () => {
    // The backstop for the above: a duplicate ack means the message is NOT on
    // the stream. Reporting that as queued — and holding the in-flight marker
    // for the 15-minute lease — is how a dataset becomes unvalidatable with
    // nothing in the log to say why.
    vi.mocked(natsClient.isConnected).mockReturnValue(true);
    jsPublish.mockResolvedValueOnce({ stream: 'DATASET_VALIDATION', seq: 0, duplicate: true });

    await expect(datasetService.requestValidation('ds-dup', `${treeDir}/`)).rejects.toThrow(
      /duplicate/,
    );
    expect(datasetService.isValidating('ds-dup')).toBe(false);
    // And the next attempt is free to go.
    expect(await datasetService.requestValidation('ds-dup', `${treeDir}/`)).toBe('queued');
  });

  it('refuses the second of two requests that land in the same tick', async () => {
    // The guard has to be synchronous with the check. While the marker was set
    // only AFTER the JetStream publish resolved, two clicks both passed
    // `isValidating` and both published — the queue's own dedup was the thing
    // preventing a double pass, and that dedup is exactly what must not be
    // relied on (see the msgID test above).
    vi.mocked(natsClient.isConnected).mockReturnValue(true);

    const states = await Promise.all([
      datasetService.requestValidation('ds-race', `${treeDir}/`),
      datasetService.requestValidation('ds-race', `${treeDir}/`),
    ]);

    expect([...states].sort()).toEqual(['in-flight', 'queued']);
    expect(jsPublish.mock.calls.filter((c) => c[0] === 'jobs.dataset.validate')).toHaveLength(1);
  });

  it('refuses a second request while the first is still in flight', async () => {
    // Two clicks used to start two full passes over the same files, each
    // reading every parquet and both writing the same row.
    vi.mocked(natsClient.isConnected).mockReturnValue(true);

    const first = await datasetService.requestValidation('ds-twice', `${treeDir}/`);
    const second = await datasetService.requestValidation('ds-twice', `${treeDir}/`);

    expect(first).toBe('queued');
    expect(second).toBe('in-flight');
    // Refused, not queued behind it: one job, not two.
    expect(jsPublish).toHaveBeenCalledTimes(1);
    expect(datasetService.isValidating('ds-twice')).toBe(true);
  });

  it('runs it detached when there is no NATS, and answers before it finishes', async () => {
    // NATS is optional in this project and a dev box has none, so this is the
    // path that actually runs in development. It must not hang and it must not
    // validate inside the call.
    vi.mocked(natsClient.isConnected).mockReturnValue(false);
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(datasetRepository.update).mockResolvedValue(makeDataset() as never);
    vi.mocked(robotTypeRepository.findById).mockResolvedValue(makeRobotType());

    const state = await datasetService.requestValidation('ds-detached', `${treeDir}/`);

    expect(state).toBe('started');
    expect(jsPublish).not.toHaveBeenCalled();
    // The answer came back BEFORE the pass ran: nothing has touched the row yet.
    expect(datasetRepository.update).not.toHaveBeenCalled();
    expect(datasetService.isValidating('ds-detached')).toBe(true);

    // And it really does run — an empty directory is a dataset with no
    // meta/info.json, which is a failure the row records.
    await vi.waitFor(() => {
      expect(datasetRepository.update).toHaveBeenCalledWith(
        'ds-detached',
        expect.objectContaining({ status: 'failed' }),
      );
    });
    expect(datasetService.isValidating('ds-detached')).toBe(false);
  });

  it('says the store is unreachable rather than queueing a job with nothing to open', async () => {
    vi.mocked(natsClient.isConnected).mockReturnValue(true);
    vi.mocked(isRustFSInitialized).mockReturnValue(false);

    const state = await datasetService.requestValidation('ds-nostore', 'ds-nostore/');

    expect(state).toBe('store-unavailable');
    expect(jsPublish).not.toHaveBeenCalled();
    expect(datasetRepository.update).not.toHaveBeenCalled();
    expect(datasetService.isValidating('ds-nostore')).toBe(false);
  });

  it('makes the progress channel say a pass was accepted, not what the last one concluded', async () => {
    // `POST /:id/validate` answers 202 and points the caller at
    // `GET /:id/progress` for the verdict. There is no NATS KV on a deployment
    // without NATS, so that endpoint had nothing to report and fell back to the
    // dataset ROW — which still holds the PREVIOUS pass's status at 100%. A
    // validation that had not begun read exactly like one that had passed.
    //
    // The queue path, deliberately: the job goes to a worker that is not this
    // process, so nothing can advance the record between the two lines below.
    vi.mocked(natsClient.isConnected).mockReturnValue(true);

    expect(await datasetService.getUploadProgress('ds-progress')).toBeNull();
    expect(await datasetService.requestValidation('ds-progress', `${treeDir}/`)).toBe('queued');

    expect(await datasetService.getUploadProgress('ds-progress')).toEqual({
      datasetId: 'ds-progress',
      status: 'validating',
      progress: 0,
      message: 'Queued for validation',
    });
  });

  it('stops reporting an unfinished pass once its lease is up', async () => {
    // The other half of the same promise. A job handed to a worker in another
    // process finishes somewhere this one cannot hear, so an in-memory
    // "validating" would otherwise stand forever and the row — which the worker
    // DID update — would never be shown again.
    vi.mocked(natsClient.isConnected).mockReturnValue(true);
    await datasetService.requestValidation('ds-lease', `${treeDir}/`);
    expect(await datasetService.getUploadProgress('ds-lease')).toMatchObject({
      status: 'validating',
    });

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60 * 1000);
    try {
      expect(await datasetService.getUploadProgress('ds-lease')).toBeNull();
      expect(datasetService.isValidating('ds-lease')).toBe(false);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('reports the verdict on the same channel when the pass ran here', async () => {
    vi.mocked(natsClient.isConnected).mockReturnValue(false);
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(datasetRepository.update).mockResolvedValue(makeDataset() as never);
    vi.mocked(robotTypeRepository.findById).mockResolvedValue(makeRobotType());

    expect(await datasetService.requestValidation('ds-verdict', `${treeDir}/`)).toBe('started');

    // An empty directory has no meta/info.json, so the pass fails — and the
    // caller polling the URL the 202 handed back is told so, with the reason,
    // rather than being left reading a stale 100%.
    await vi.waitFor(async () => {
      expect(await datasetService.getUploadProgress('ds-verdict')).toMatchObject({
        datasetId: 'ds-verdict',
        status: 'failed',
        progress: 100,
      });
    });
    const done = await datasetService.getUploadProgress('ds-verdict');
    expect(done?.errors?.length).toBeGreaterThan(0);
  });

  it('lets the next request through once the pass has finished', async () => {
    vi.mocked(natsClient.isConnected).mockReturnValue(false);
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset());
    vi.mocked(datasetRepository.update).mockResolvedValue(makeDataset() as never);
    vi.mocked(robotTypeRepository.findById).mockResolvedValue(makeRobotType());

    await datasetService.requestValidation('ds-again', `${treeDir}/`);
    await vi.waitFor(() => expect(datasetService.isValidating('ds-again')).toBe(false));

    expect(await datasetService.requestValidation('ds-again', `${treeDir}/`)).toBe('started');
    await vi.waitFor(() => expect(datasetService.isValidating('ds-again')).toBe(false));
  });
});

// ===========================================================================
// TASK-359 — the storage lifecycle at its edges
// ===========================================================================

describe('TASK-359: delete removes the import prefix', () => {
  const STORE = '0b6f3c1e-2a4d-4e8f-9c1a-5d7e3f2b1a90';

  it('only a bare uuid is ever a prefix', () => {
    expect(objectStoragePrefixOf(`${STORE}/`)).toBe(`${STORE}/`);
    expect(objectStoragePrefixOf(STORE)).toBe(`${STORE}/`);
    expect(objectStoragePrefixOf('')).toBeNull();
    expect(objectStoragePrefixOf('/')).toBeNull();
    expect(objectStoragePrefixOf('ds1/')).toBeNull();
    expect(objectStoragePrefixOf(`/data/datasets/${STORE}/`)).toBeNull();
    expect(objectStoragePrefixOf(`${STORE}/upload/data.bin`)).toBeNull();
    expect(objectStoragePrefixOf(`../${STORE}/`)).toBeNull();
    expect(objectStoragePrefixOf(null)).toBeNull();
  });

  it('removes every object under storagePath before the row', async () => {
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset({ storagePath: `${STORE}/` }));
    vi.mocked(datasetRepository.delete).mockResolvedValue(true as never);
    deleteDatasetPrefix.mockResolvedValue(42);

    expect(await datasetService.delete('ds1')).toBe(true);
    expect(deleteDatasetPrefix).toHaveBeenCalledWith(`${STORE}/`);
    expect(deleteDatasetPrefix.mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(datasetRepository.delete).mock.invocationCallOrder[0]);
  });

  it('never turns a non-uuid storagePath into a prefix', async () => {
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset({ storagePath: '/' }));
    vi.mocked(datasetRepository.delete).mockResolvedValue(true as never);

    await datasetService.delete('ds1');
    expect(deleteDatasetPrefix).not.toHaveBeenCalled();
  });

  it('leaves a prefix another row also names', async () => {
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset({ storagePath: `${STORE}/` }));
    vi.mocked(datasetRepository.delete).mockResolvedValue(true as never);
    // Only the prefix lookup finds anything: no views, one row sharing the prefix.
    findDerivedViews.mockImplementation((async (args: { where?: { storagePath?: unknown } }) =>
      (args?.where?.storagePath ? [{ id: 'other' }] : [])) as never);

    expect(await datasetService.delete('ds1')).toBe(true);
    expect(deleteDatasetPrefix).not.toHaveBeenCalled();
  });

  it('keeps the row (503) when the prefix cannot be removed', async () => {
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset({ storagePath: `${STORE}/` }));
    deleteDatasetPrefix.mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(datasetService.delete('ds1')).rejects.toMatchObject({ statusCode: 503 });
    expect(datasetRepository.delete).not.toHaveBeenCalled();
  });

  it('keeps the row (503) while configured storage is not connected', async () => {
    vi.mocked(isRustFSInitialized).mockReturnValue(false);
    vi.mocked(isRustFSConfigured).mockReturnValue(true);
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset({ storagePath: `${STORE}/` }));

    await expect(datasetService.delete('ds1')).rejects.toMatchObject({ statusCode: 503 });
    expect(datasetRepository.delete).not.toHaveBeenCalled();
  });
});

describe('TASK-514: a dataset on a storage node', () => {
  it.each([
    'dgx://gpu-node-1/datasets/lab/lerobot/pick_place_sim_v3',
    'gpu-node-1:/home/robot/datasets/lab/lerobot/pick_place_sim_v1',
  ])('deleting %s removes the registration only, never a file', async (storagePath) => {
    vi.mocked(isRustFSInitialized).mockReturnValue(true);
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset({ storagePath }));
    vi.mocked(datasetRepository.delete).mockResolvedValue(true as never);
    const events: { type: string }[] = [];
    const unsub = datasetService.onDatasetEvent((e) => events.push(e as { type: string }));

    expect(await datasetService.delete('ds1')).toBe(true);
    expect(deleteDatasetPrefix).not.toHaveBeenCalled();
    expect(deleteDatasetFromStorage).not.toHaveBeenCalled();
    expect(datasetRepository.delete).toHaveBeenCalledWith('ds1');
    expect(events.some((e) => e.type === 'dataset:deleted')).toBe(true);
    unsub();
  });

  it('is not held up by object storage being down', async () => {
    vi.mocked(isRustFSInitialized).mockReturnValue(false);
    vi.mocked(isRustFSConfigured).mockReturnValue(true);
    vi.mocked(datasetRepository.findById).mockResolvedValue(makeDataset({ storagePath: 'dgx://gpu-node-1/datasets/x' }));
    vi.mocked(datasetRepository.delete).mockResolvedValue(true as never);
    expect(await datasetService.delete('ds1')).toBe(true);
  });

  it.each([
    'dgx://gpu-node-1/datasets',
    'dgx://gpu-node-1/datasets/lab/lerobot/door_v3',
    'gpu-node-1:/home/robot/datasets/lab',
  ])('is never created through the generic create with storagePath %s', async (storagePath) => {
    vi.mocked(robotTypeRepository.findById).mockResolvedValue(makeRobotType());
    const error = await datasetService.create({ name: 'x', robotTypeId: 'rt1', storagePath } as never).catch((e) => e);
    expect(error).toMatchObject({ statusCode: 400, code: 'NODE_STORAGE_PATH_REFUSED' });
    expect(datasetRepository.create).not.toHaveBeenCalled();
  });

  it('is created by the storage-node register path, as a ready registration', async () => {
    vi.mocked(robotTypeRepository.findById).mockResolvedValue(makeRobotType());
    vi.mocked(datasetRepository.create).mockResolvedValue(makeDataset({ id: 'ds-node' }));
    const storagePath = 'dgx://gpu-node-1/datasets/lab/lerobot/door_v3';
    await datasetService.createOnStorageNode({ name: 'door_v3', robotTypeId: 'rt1', storagePath, fps: 30, totalFrames: 60 } as never);
    expect(datasetRepository.create).toHaveBeenCalledWith(expect.objectContaining({ storagePath, status: 'ready', fps: 30, totalFrames: 60 }));
    await expect(datasetService.createOnStorageNode({ name: 'x', robotTypeId: 'rt1', storagePath: '/data/x' } as never)).rejects.toThrow(/storage-node path/);
  });

  it('refreshes a registered row from info.json and announces it', async () => {
    vi.mocked(datasetRepository.update).mockResolvedValue(makeDataset({ totalFrames: 60 }) as never);
    const events: { type: string }[] = [];
    const unsub = datasetService.onDatasetEvent((e) => events.push(e as { type: string }));
    await datasetService.refreshRegisteredMetadata('ds1', {
      lerobotVersion: 'v3.0', fps: 30, totalFrames: 60, totalDuration: 2, demonstrationCount: 2, infoJson: { fps: 30 },
    });
    expect(datasetRepository.update).toHaveBeenCalledWith('ds1', expect.objectContaining({ totalFrames: 60, demonstrationCount: 2, infoJson: { fps: 30 } }));
    expect(events.some((e) => e.type === 'dataset:updated')).toBe(true);
    unsub();
  });
});

describe('TASK-359: work a previous process left half-done', () => {
  it('fails orphaned imports with the reason, skipping the ones this process runs', async () => {
    findDerivedViews.mockResolvedValueOnce([
      { id: 'orphan', huggingFaceRepoId: 'lerobot/xarm' },
      { id: 'mine', huggingFaceRepoId: 'lerobot/pusht' },
    ] as never);

    const failed = await datasetService.failOrphanedImports(new Set(['mine']), 'Server restarted during import');

    expect(failed).toEqual(['orphan']);
    expect(updateManyDatasets).toHaveBeenCalledTimes(1);
    const args = updateManyDatasets.mock.calls[0][0] as {
      where: { id: string; status: string };
      data: { status: string; importErrorJson: string };
    };
    expect(args.where).toEqual({ id: 'orphan', status: 'importing' });
    expect(args.data.status).toBe('failed');
    expect(JSON.parse(args.data.importErrorJson)).toMatchObject({
      error: 'Server restarted during import',
      repoId: 'lerobot/xarm',
      phase: 'downloading',
    });
  });

  it('a row that moved on since it was listed is not counted', async () => {
    findDerivedViews.mockResolvedValueOnce([{ id: 'orphan', huggingFaceRepoId: null }] as never);
    updateManyDatasets.mockResolvedValueOnce({ count: 0 });

    expect(await datasetService.failOrphanedImports(new Set(), 'x')).toEqual([]);
  });

  it('claimForImport takes an importing row only when reclaiming an orphan', async () => {
    await datasetService.claimForImport('ds1');
    await datasetService.claimForImport('ds1', { reclaimOrphan: true });
    const wheres = updateManyDatasets.mock.calls.map((c) => (c[0] as { where: unknown }).where);
    expect(wheres[0]).toEqual({ id: 'ds1', status: { notIn: ['importing', 'validating'] } });
    expect(wheres[1]).toEqual({ id: 'ds1', status: { notIn: ['validating'] } });
  });

  it('requeues validating rows, and counts the ones whose store is not up yet', async () => {
    findDerivedViews.mockResolvedValueOnce([{ id: 'v1', storagePath: 'v1/' }] as never);
    vi.mocked(isRustFSInitialized).mockReturnValue(false);

    const result = await datasetService.requeueInterruptedValidations();
    expect(result).toEqual({ requeued: [], waiting: ['v1'] });
  });
});

describe('TASK-359: NATS closing is not a verdict', () => {
  it('leaves the row alone when NATS closes mid-validation', async () => {
    const closed = Object.assign(new Error('CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' });
    vi.mocked(datasetRepository.findById).mockRejectedValue(closed);

    const outcome = await datasetService.validateAndUpdateDataset('ds1', 'ds1/');

    expect(outcome).toBe('unavailable');
    expect(datasetRepository.update).not.toHaveBeenCalled();
  });

  it('a failure before the row was read still records the reason on it', async () => {
    vi.mocked(datasetRepository.findById)
      .mockRejectedValueOnce(new Error('db hiccup'))
      .mockResolvedValue(makeDataset({ status: 'validating' }));
    vi.mocked(datasetRepository.update).mockResolvedValue(makeDataset() as never);

    const outcome = await datasetService.validateAndUpdateDataset('ds1', 'ds1/');

    expect(outcome).toBe('failed');
    expect(datasetRepository.update).toHaveBeenCalledWith('ds1', expect.objectContaining({
      status: 'failed',
      validation: expect.objectContaining({ error: 'Validation error: db hiccup' }),
    }));
    expect(datasetRepository.update).not.toHaveBeenCalledWith('ds1', { status: 'failed' });
  });
});

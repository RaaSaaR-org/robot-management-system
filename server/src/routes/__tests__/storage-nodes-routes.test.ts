/**
 * @file storage-nodes-routes.test.ts
 * @description Storage nodes over HTTP: status, scan, browse, content with Range, checksum, register — and a registered node dataset through the files API (TASK-514)
 * @feature storage
 *
 * The node is a temp directory served by the real remote helper through a
 * local python3, so every answer here is what a DGX would give minus the ssh hop.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createHash } from 'crypto';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const db = vi.hoisted(() => ({ rows: [] as Array<{ id: string; name: string; storagePath: string; totalFrames: number; demonstrationCount: number; fps: number }> }));
const datasets = vi.hoisted(() => ({
  createOnStorageNode: vi.fn(),
  get: vi.fn(),
  refreshRegisteredMetadata: vi.fn(),
}));
const flags = vi.hoisted(() => ({ multiTenancy: false }));

// Read per access, so one file can drive the routes with multi-tenancy off and on.
vi.mock('../../config/features.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config/features.js')>()),
  get MULTI_TENANCY_ENABLED() {
    return flags.multiTenancy;
  },
}));
const robotTypes = vi.hoisted(() => ({
  all: [
    { id: 'rt-so101', name: 'SO-101', model: 'so101', manufacturer: 'TheRobotStudio' },
    { id: 'rt-g1', name: 'Unitree G1 arms + Dex3-1 hands', model: 'Unitree_G1_Dex3', manufacturer: 'Unitree' },
  ],
}));

vi.mock('../../database/index.js', () => ({
  prisma: {
    dataset: {
      findMany: vi.fn(async ({ where }: { where: { OR: Array<{ storagePath: { startsWith: string } }> } }) =>
        db.rows.filter((r) => where.OR.some((c) => r.storagePath.startsWith(c.storagePath.startsWith)))),
    },
  },
}));
vi.mock('../../repositories/index.js', () => ({
  robotTypeRepository: { findAll: async () => robotTypes.all },
  skillDefinitionRepository: { findById: async (id: string) => (id === 'skill-door' ? { id, name: 'Open door R4' } : null) },
}));
vi.mock('../../repositories/DatasetUploadRepository.js', () => ({ datasetUploadRepository: { find: async () => null } }));
vi.mock('../../services/DatasetService.js', () => ({
  datasetService: { ...datasets, on: vi.fn(), off: vi.fn(), emit: vi.fn() },
  datasetStorageRoot: () => '/nonexistent-dataset-root',
}));

import { storageNodeRoutes } from '../storage-nodes.routes.js';
import { datasetFileRoutes } from '../dataset-files.routes.js';
import { storageNodeService } from '../../services/StorageNodeService.js';
import { parseStorageNodes } from '../../storage/nodes/nodeConfig.js';
import { LocalPythonLauncher, NodeTransport } from '../../storage/nodes/nodeTransport.js';
import { openDatasetTree } from '../../services/lerobot/DatasetTree.js';

let base: string;
let root: string;
const VIDEO = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251));
const INFO = { codebase_version: 'v3.0', fps: 30, total_episodes: 2, total_frames: 60, robot_type: 'Unitree_G1_Dex3', features: {} };
const URI = 'dgx://local-node/datasets/lab/lerobot/door_v3';

function write(rel: string, body: string | Buffer): void {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, body);
  const t = Date.now() / 1000 - 3600;
  utimesSync(full, t, t);
}

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'node-routes-')));
  root = join(base, 'datasets');
  write('lab/lerobot/door_v3/meta/info.json', JSON.stringify(INFO));
  write('lab/lerobot/door_v3/data/chunk-000/file-000.parquet', Buffer.from('PAR1....PAR1'));
  write('lab/lerobot/door_v3/videos/observation.images.head/chunk-000/file-000.mp4', VIDEO);
  write('lab/raw/door_v3/episode_000000/DONE', '');
  write('lab/raw/door_v3/episode_000000/meta.json', '{"fps":30}');
  write('lab/notes/readme.txt', 'not a dataset');
  write('lab/notes/Tür-测试.txt', 'a name that is not Latin-1');
  const hourAgo = Date.now() / 1000 - 3600;
  utimesSync(join(root, 'lab/lerobot/door_v3'), hourAgo, hourAgo);

  storageNodeService.configure({
    ...parseStorageNodes({ nodes: [{ id: 'local-node', label: 'Test DGX', ssh: 'localhost', roots: { datasets: root }, scan: [{ path: 'datasets/lab/lerobot', autoRegister: true }, 'datasets/lab/raw'] }] }),
    source: 'test',
  });
  storageNodeService.useTransport(new NodeTransport(new LocalPythonLauncher()));
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

beforeEach(() => {
  db.rows = [];
  flags.multiTenancy = false;
  datasets.createOnStorageNode.mockReset();
  datasets.get.mockReset();
  datasets.refreshRegisteredMetadata.mockReset();
  datasets.createOnStorageNode.mockImplementation(async (dto: Record<string, unknown>) => {
    const row = { id: 'ds-new', ...dto };
    db.rows.push({ id: 'ds-new', name: dto.name as string, storagePath: dto.storagePath as string, totalFrames: dto.totalFrames as number, demonstrationCount: dto.demonstrationCount as number, fps: dto.fps as number });
    return row;
  });
  datasets.get.mockImplementation(async (id: string) => db.rows.find((r) => r.id === id) ?? null);
});

/** The signed-in user is a `member` unless a test names another role in `x-test-role`. */
function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as express.Request & { user?: unknown }).user = { id: 'u-1', email: 'u@lab', name: 'U', role: req.header('x-test-role') ?? 'member', tenantId: 'default' };
    next();
  });
  a.use('/api/storage-nodes', storageNodeRoutes);
  a.use('/api/datasets', datasetFileRoutes);
  return a;
}

const binary = (r: request.Test) =>
  r.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });

describe('GET /api/storage-nodes', () => {
  it('lists the configured node with its roots, probe and link state', async () => {
    const res = await request(app()).get('/api/storage-nodes').expect(200);
    expect(res.body.configErrors).toEqual([]);
    const [node] = res.body.nodes;
    expect(node).toMatchObject({ id: 'local-node', label: 'Test DGX', sshHost: 'localhost', link: { state: 'online' } });
    expect(node.roots).toEqual([{ name: 'datasets', path: root, uri: 'dgx://local-node/datasets' }]);
    expect(node.probe.roots[0]).toMatchObject({ name: 'datasets', exists: true });
  });

  it('answers 404 for a node that is not configured', async () => {
    const res = await request(app()).get('/api/storage-nodes/dgx-nope').expect(404);
    expect(res.body.code).toBe('STORAGE_NODE_NOT_FOUND');
  });
});

describe('GET /api/storage-nodes/:id/datasets', () => {
  it('finds the LeRobot dataset and the raw episode set, and which are registered', async () => {
    db.rows = [{ id: 'ds-old', name: 'door v3', storagePath: `local-node:${root}/lab/lerobot/door_v3`, totalFrames: 30, demonstrationCount: 1, fps: 30 }];
    const res = await request(app()).get('/api/storage-nodes/local-node/datasets?refresh=1').expect(200);
    const byPath = Object.fromEntries(res.body.datasets.map((d: { path: string }) => [d.path, d]));
    expect(Object.keys(byPath)).toEqual(['datasets/lab/lerobot/door_v3', 'datasets/lab/raw/door_v3']);
    expect(byPath['datasets/lab/lerobot/door_v3']).toMatchObject({
      uri: URI, kind: 'lerobot', settled: true, autoRegister: true,
      lerobot: { totalEpisodes: 2, totalFrames: 60 },
      // registered under the older `node:/abs` spelling, with numbers that no longer match info.json
      registered: { datasetId: 'ds-old', stale: true },
    });
    expect(byPath['datasets/lab/raw/door_v3']).toMatchObject({ kind: 'raw', episodes: 1, episodesDone: 1, autoRegister: false, registered: null });
  });
});

describe('browse, stat, content, checksum', () => {
  it('lists a directory', async () => {
    const res = await request(app()).get('/api/storage-nodes/local-node/browse').query({ path: 'datasets/lab/lerobot/door_v3' }).expect(200);
    expect(res.body).toMatchObject({ path: 'datasets/lab/lerobot/door_v3', uri: URI, nextCursor: null });
    expect(res.body.entries.map((e: { name: string }) => e.name)).toEqual(['data', 'meta', 'videos']);
  });

  it('streams a file whole and by Range, and offers it as a download', async () => {
    const path = 'datasets/lab/lerobot/door_v3/videos/observation.images.head/chunk-000/file-000.mp4';
    const whole = await binary(request(app()).get('/api/storage-nodes/local-node/content').query({ path, download: '1' })).expect(200);
    expect(Buffer.compare(whole.body, VIDEO)).toBe(0);
    expect(whole.headers['content-disposition']).toBe(`attachment; filename="file-000.mp4"; filename*=UTF-8''file-000.mp4`);
    const part = await binary(request(app()).get('/api/storage-nodes/local-node/content').query({ path }).set('Range', 'bytes=100-199')).expect(206);
    expect(part.headers['content-range']).toBe(`bytes 100-199/${VIDEO.length}`);
    expect(Buffer.compare(part.body, VIDEO.subarray(100, 200))).toBe(0);
    await request(app()).get('/api/storage-nodes/local-node/content').query({ path }).set('Range', 'bytes=9999-').expect(416);
  });

  it('offers a file whose name is not Latin-1 as a download: an ASCII filename and the exact one as filename*', async () => {
    const res = await binary(request(app()).get('/api/storage-nodes/local-node/content').query({ path: 'datasets/lab/notes/Tür-测试.txt', download: '1' })).expect(200);
    expect(res.headers['content-disposition']).toBe(`attachment; filename="T_r-__.txt"; filename*=UTF-8''${encodeURIComponent('Tür-测试.txt')}`);
    expect(res.body.toString()).toBe('a name that is not Latin-1');
  });

  it('refuses a directory, a traversal and an unknown root', async () => {
    expect((await request(app()).get('/api/storage-nodes/local-node/content').query({ path: 'datasets/lab' }).expect(409)).body.code).toBe('NOT_A_FILE');
    expect((await request(app()).get('/api/storage-nodes/local-node/content').query({ path: 'datasets/../x' }).expect(400)).body.code).toBe('INVALID_PATH');
    expect((await request(app()).get('/api/storage-nodes/local-node/stat').query({ path: 'home/x' }).expect(404)).body.code).toBe('UNKNOWN_ROOT');
    expect((await request(app()).get('/api/storage-nodes/local-node/stat').query({ path: 'datasets/nope' }).expect(404)).body.code).toBe('NOT_FOUND');
  });

  it('computes a checksum on the node', async () => {
    const res = await request(app()).get('/api/storage-nodes/local-node/checksum')
      .query({ path: 'datasets/lab/lerobot/door_v3/videos/observation.images.head/chunk-000/file-000.mp4' }).expect(200);
    expect(res.body).toMatchObject({ sha256: createHash('sha256').update(VIDEO).digest('hex'), size: VIDEO.length });
  });

  it('resolves a dgx:// URI', async () => {
    const res = await request(app()).get('/api/storage-nodes/resolve').query({ uri: `${URI}/meta/info.json` }).expect(200);
    expect(res.body).toMatchObject({ nodeId: 'local-node', path: 'datasets/lab/lerobot/door_v3/meta/info.json', type: 'file' });
    await request(app()).get('/api/storage-nodes/resolve').query({ uri: 'https://example.com' }).expect(400);
  });
});

describe('POST /api/storage-nodes/:id/register', () => {
  it('registers a LeRobot dataset from its info.json, matching the robot type, then answers the same row again', async () => {
    const first = await request(app()).post('/api/storage-nodes/local-node/register').send({ path: 'datasets/lab/lerobot/door_v3' }).expect(201);
    expect(first.body).toMatchObject({ created: true, updated: false });
    expect(datasets.createOnStorageNode).toHaveBeenCalledWith(expect.objectContaining({
      name: 'door_v3', robotTypeId: 'rt-g1', storagePath: URI,
      lerobotVersion: 'v3.0', fps: 30, totalFrames: 60, totalDuration: 2, demonstrationCount: 2, infoJson: INFO,
    }));
    const again = await request(app()).post('/api/storage-nodes/local-node/register').send({ uri: URI }).expect(200);
    expect(again.body).toMatchObject({ created: false, updated: false });
    expect(datasets.createOnStorageNode).toHaveBeenCalledTimes(1);
  });

  it('refreshes the numbers of a row registered before the dataset grew', async () => {
    db.rows = [{ id: 'ds-old', name: 'door v3', storagePath: URI, totalFrames: 30, demonstrationCount: 1, fps: 30 }];
    const res = await request(app()).post('/api/storage-nodes/local-node/register').send({ path: 'datasets/lab/lerobot/door_v3' }).expect(200);
    expect(res.body).toMatchObject({ created: false, updated: true });
    expect(datasets.refreshRegisteredMetadata).toHaveBeenCalledWith('ds-old', expect.objectContaining({ totalFrames: 60, demonstrationCount: 2 }));
  });

  it('asks for a robot type when none matches, listing the choices', async () => {
    const saved = robotTypes.all;
    robotTypes.all = [saved[0]];
    try {
      const res = await request(app()).post('/api/storage-nodes/local-node/register').send({ path: 'datasets/lab/lerobot/door_v3' }).expect(422);
      expect(res.body.code).toBe('ROBOT_TYPE_REQUIRED');
      expect(res.body.robotTypes).toEqual([{ id: 'rt-so101', name: 'SO-101', model: 'so101' }]);
    } finally {
      robotTypes.all = saved;
    }
  });

  it('answers 404 for a skill that does not exist, and passes one that does', async () => {
    const res = await request(app()).post('/api/storage-nodes/local-node/register').send({ path: 'datasets/lab/lerobot/door_v3', skillId: 'skill-nope' }).expect(404);
    expect(res.body.code).toBe('SKILL_NOT_FOUND');
    expect(datasets.createOnStorageNode).not.toHaveBeenCalled();
    await request(app()).post('/api/storage-nodes/local-node/register').send({ path: 'datasets/lab/lerobot/door_v3', skillId: 'skill-door' }).expect(201);
    expect(datasets.createOnStorageNode).toHaveBeenCalledWith(expect.objectContaining({ skillId: 'skill-door' }));
  });

  it('refuses a directory that is not a LeRobot dataset', async () => {
    const res = await request(app()).post('/api/storage-nodes/local-node/register').send({ path: 'datasets/lab/notes' }).expect(422);
    expect(res.body.code).toBe('NOT_A_LEROBOT_DATASET');
  });
});

describe('a registered node dataset through the files API', () => {
  const NODE_DATASET = { id: 'ds-node', storagePath: URI, status: 'ready', kind: 'materialized' };

  it('lists its files and streams one by Range, read from the node', async () => {
    datasets.get.mockResolvedValue(NODE_DATASET);
    const list = await request(app()).get('/api/datasets/ds-node/files').expect(200);
    expect(list.body.storage).toBe('node');
    expect(list.body.files.map((f: { path: string }) => f.path)).toEqual([
      'data/chunk-000/file-000.parquet',
      'meta/info.json',
      'videos/observation.images.head/chunk-000/file-000.mp4',
    ]);
    const part = await binary(request(app()).get('/api/datasets/ds-node/files/content')
      .query({ path: 'videos/observation.images.head/chunk-000/file-000.mp4' }).set('Range', 'bytes=0-9')).expect(206);
    expect(Buffer.compare(part.body, VIDEO.subarray(0, 10))).toBe(0);
    await request(app()).get('/api/datasets/ds-node/files/content').query({ path: 'meta/nope.json' }).expect(404);
  });

  it('answers 409 naming the node when the dataset points at a node this server does not know', async () => {
    datasets.get.mockResolvedValue({ ...NODE_DATASET, storagePath: 'dgx://dgx-gone/datasets/x' });
    const res = await request(app()).get('/api/datasets/ds-node/files').expect(409);
    expect(res.body.code).toBe('STORAGE_NODE_NOT_CONFIGURED');
    expect(res.body.error).toMatch(/dgx-gone/);
  });

  it('refuses a row that names a whole root of the node rather than a dataset inside it', async () => {
    datasets.get.mockResolvedValue({ ...NODE_DATASET, storagePath: 'dgx://local-node/datasets' });
    expect((await request(app()).get('/api/datasets/ds-node/files').expect(409)).body.code).toBe('NODE_ROOT_NOT_A_DATASET');
    expect((await request(app()).get('/api/datasets/ds-node/files/content').query({ path: 'lab/notes/readme.txt' }).expect(409)).body.code)
      .toBe('NODE_ROOT_NOT_A_DATASET');
    datasets.get.mockResolvedValue({ ...NODE_DATASET, storagePath: `local-node:${root}` }); // the legacy spelling of the same root
    expect((await request(app()).get('/api/datasets/ds-node/files').expect(409)).body.code).toBe('NODE_ROOT_NOT_A_DATASET');
  });

  it('opens as a dataset tree for validation and stats', async () => {
    const tree = openDatasetTree(URI);
    expect(tree?.kind).toBe('node');
    expect(JSON.parse((await tree!.read('meta/info.json')).toString())).toEqual(INFO);
    expect(await tree!.stat('meta/missing.json')).toBeNull();
    expect((await tree!.list('data')).map((e) => e.path)).toEqual(['data/chunk-000/file-000.parquet']);
    expect((await tree!.readRange('data/chunk-000/file-000.parquet', 0, 4)).toString()).toBe('PAR1');
    expect(openDatasetTree('dgx://dgx-gone/datasets/x')).toBeNull();
  });
});

describe('who may read a storage node', () => {
  const NODE_DATASET = { id: 'ds-node', storagePath: URI, status: 'ready', kind: 'materialized' };
  const saved = process.env.AUTH_DISABLED;
  // Role checks are real here: with AUTH_DISABLED every role middleware lets everyone through.
  beforeAll(() => { process.env.AUTH_DISABLED = 'false'; });
  afterAll(() => { process.env.AUTH_DISABLED = saved; });

  it('with multi-tenancy off: any signed-in user reads the node and its datasets; a scan needs a member', async () => {
    datasets.get.mockResolvedValue(NODE_DATASET);
    await request(app()).get('/api/storage-nodes').set('x-test-role', 'viewer').expect(200);
    await request(app()).get('/api/datasets/ds-node/files').set('x-test-role', 'viewer').expect(200);
    await request(app()).get('/api/storage-nodes/local-node/datasets').set('x-test-role', 'viewer').expect(200);
    // `?refresh=1` runs the same scan as POST /scan, which a viewer may not start.
    await request(app()).get('/api/storage-nodes/local-node/datasets?refresh=1').set('x-test-role', 'viewer').expect(403);
    await request(app()).get('/api/storage-nodes/local-node/datasets?refresh=1').set('x-test-role', 'member').expect(200);
  });

  it("with multi-tenancy on: a tenant member reads neither the node nor a node dataset's files; a super-admin reads both", async () => {
    flags.multiTenancy = true;
    datasets.get.mockResolvedValue(NODE_DATASET);
    for (const role of ['member', 'owner']) {
      await request(app()).get('/api/storage-nodes').set('x-test-role', role).expect(403);
      await request(app()).get('/api/storage-nodes/local-node/content').set('x-test-role', role)
        .query({ path: 'datasets/lab/notes/readme.txt' }).expect(403);
      const files = await request(app()).get('/api/datasets/ds-node/files').set('x-test-role', role).expect(403);
      expect(files.body.code).toBe('STORAGE_NODE_FORBIDDEN');
      const content = await request(app()).get('/api/datasets/ds-node/files/content').set('x-test-role', role)
        .query({ path: 'meta/info.json' }).expect(403);
      expect(content.body.code).toBe('STORAGE_NODE_FORBIDDEN');
    }
    await request(app()).get('/api/storage-nodes').set('x-test-role', 'super-admin').expect(200);
    const files = await request(app()).get('/api/datasets/ds-node/files').set('x-test-role', 'super-admin').expect(200);
    expect(files.body.storage).toBe('node');
    const info = await binary(request(app()).get('/api/datasets/ds-node/files/content').set('x-test-role', 'super-admin')
      .query({ path: 'meta/info.json' })).expect(200);
    expect(JSON.parse((info.body as Buffer).toString())).toEqual(INFO);
  });

  it('with multi-tenancy on: a dataset that is not on a node is read as before', async () => {
    flags.multiTenancy = true;
    datasets.get.mockResolvedValue({ ...NODE_DATASET, storagePath: '/nonexistent-dataset-root/ds-node' });
    const res = await request(app()).get('/api/datasets/ds-node/files').set('x-test-role', 'member');
    expect(res.body.code).not.toBe('STORAGE_NODE_FORBIDDEN');
  });
});

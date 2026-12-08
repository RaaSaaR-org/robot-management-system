/**
 * @file datasets-node-episodes-routes.test.ts
 * @description The episode viewer on a dataset that stays on a storage node: episodes, frames and video read over the node's helper (TASK-514)
 * @feature datasets
 *
 * The same v3.0 reader the RustFS datasets use, fed by the node: the episode
 * table and frames come from ranged parquet reads, the mp4 window from a
 * ranged stream. The node is a temp directory served by the real helper.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { FRAME_FIELDS, frameRows, parquetBuffer } from '../../services/lerobot/__tests__/parquetFixtures.js';

const datasets = vi.hoisted(() => ({ get: vi.fn() }));
const flags = vi.hoisted(() => ({ multiTenancy: false }));

vi.mock('../../config/features.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config/features.js')>()),
  get MULTI_TENANCY_ENABLED() {
    return flags.multiTenancy;
  },
}));

vi.mock('../../services/DatasetService.js', () => ({
  datasetService: { get: datasets.get, on: vi.fn(), off: vi.fn(), emit: vi.fn() },
  datasetStorageRoot: () => '/nonexistent-dataset-root',
}));
vi.mock('../../repositories/DatasetEpisodeFlagRepository.js', () => ({
  datasetEpisodeFlagRepository: { flaggedIndices: vi.fn(async () => new Set([2])) },
}));

import { datasetRoutes, NODE_VIDEO_WINDOW_BYTES } from '../datasets.routes.js';
import { storageNodeService } from '../../services/StorageNodeService.js';
import { parseStorageNodes } from '../../storage/nodes/nodeConfig.js';
import { LocalPythonLauncher, NodeTransport } from '../../storage/nodes/nodeTransport.js';

const INFO = { codebase_version: 'v3.0', fps: 30, total_episodes: 6, total_frames: 60, chunks_size: 1000 };
const VIDEO = Buffer.from('0123456789abcdef');
/** Longer than one node video window. */
const LONG_VIDEO = Buffer.from(Array.from({ length: NODE_VIDEO_WINDOW_BYTES + 1024 * 1024 }, (_, i) => i % 253));
let base: string;

const DATASET = {
  id: 'ds-dgx',
  storagePath: 'dgx://local-node/datasets/lerobot/door_v3',
  lerobotVersion: 'v3.0',
  fps: 30,
  infoJson: JSON.stringify(INFO),
  updatedAt: new Date('2026-12-08T08:00:00Z'),
};

beforeAll(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'node-episodes-')));
  const dir = join(base, 'datasets', 'lerobot', 'door_v3');
  const put = (rel: string, body: Buffer) => {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), body);
  };
  const episodeFields = {
    episode_index: { type: 'INT64' as const },
    length: { type: 'INT64' as const },
    'data/chunk_index': { type: 'INT64' as const },
    'data/file_index': { type: 'INT64' as const },
    'videos/observation.images.head/chunk_index': { type: 'INT64' as const },
    'videos/observation.images.head/file_index': { type: 'INT64' as const },
    'videos/observation.images.head/from_timestamp': { type: 'DOUBLE' as const },
    'videos/observation.images.head/to_timestamp': { type: 'DOUBLE' as const },
  };
  const episodes = Array.from({ length: 6 }, (_, i) => ({
    episode_index: i,
    length: 10,
    'data/chunk_index': 0,
    'data/file_index': 0,
    'videos/observation.images.head/chunk_index': 0,
    'videos/observation.images.head/file_index': 0,
    'videos/observation.images.head/from_timestamp': i,
    'videos/observation.images.head/to_timestamp': i + 1,
  }));
  put('meta/info.json', Buffer.from(JSON.stringify(INFO)));
  put('meta/episodes/chunk-000/file-000.parquet', await parquetBuffer(episodeFields, episodes, { rowGroupSize: 2 }));
  put('data/chunk-000/file-000.parquet', await parquetBuffer(FRAME_FIELDS, episodes.flatMap((e) => frameRows(e.episode_index, 10, 31)), { rowGroupSize: 10 }));
  put('videos/observation.images.head/chunk-000/file-000.mp4', VIDEO);
  put('videos/observation.images.wrist/chunk-000/file-000.mp4', LONG_VIDEO);

  storageNodeService.configure({
    ...parseStorageNodes({ nodes: [{ id: 'local-node', ssh: 'localhost', roots: { datasets: join(base, 'datasets') } }] }),
    source: 'test',
  });
  storageNodeService.useTransport(new NodeTransport(new LocalPythonLauncher()));
  datasets.get.mockResolvedValue(DATASET);
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

/** The signed-in user is a `member` unless a test names another role in `x-test-role`. */
function app() {
  const a = express();
  a.use((req, _res, next) => {
    (req as express.Request & { user?: unknown }).user = { id: 'u-1', email: 'u@lab', name: 'U', role: req.header('x-test-role') ?? 'member', tenantId: 'default' };
    next();
  });
  a.use('/api/datasets', datasetRoutes);
  return a;
}

const binary = (r: request.Test) =>
  r.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });

describe('a v3.0 dataset on a storage node in the episode viewer', () => {
  it('lists its episodes from the node, with flags and video windows', async () => {
    const res = await request(app()).get('/api/datasets/ds-dgx/episodes').expect(200);
    expect(res.body.episodes).toHaveLength(6);
    expect(res.body.episodes[4].videoWindows['observation.images.head']).toEqual({ from: 4, to: 5, chunk: 0, file: 0 });
    expect(res.body.episodes.filter((e: { flagged: boolean }) => e.flagged).map((e: { index: number }) => e.index)).toEqual([2]);
  });

  it("reads an episode's frames from the node's data parquet", async () => {
    const res = await request(app()).get('/api/datasets/ds-dgx/episodes/3/frames').expect(200);
    expect(res.body.total).toBe(10);
    expect(res.body.frames.length).toBeGreaterThan(0);
    expect(res.body.frames[0].observationState).toHaveLength(31);
  });

  it('streams the camera video by Range from the node', async () => {
    const res = await request(app())
      .get('/api/datasets/ds-dgx/episodes/3/video/observation.images.head?chunk=0&file=0')
      .set('Range', 'bytes=2-5')
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(206);
    expect(res.headers['content-range']).toBe(`bytes 2-5/${VIDEO.length}`);
    expect((res.body as Buffer).toString()).toBe('2345');
  });

  it("answers a player's open range with one window of the file, as a 206, so a camera never holds the node for the whole file", async () => {
    const url = '/api/datasets/ds-dgx/episodes/3/video/observation.images.wrist?chunk=0&file=0';
    const open = await binary(request(app()).get(url).set('Range', 'bytes=0-')).expect(206);
    expect(open.headers['content-range']).toBe(`bytes 0-${NODE_VIDEO_WINDOW_BYTES - 1}/${LONG_VIDEO.length}`);
    expect(Buffer.compare(open.body, LONG_VIDEO.subarray(0, NODE_VIDEO_WINDOW_BYTES))).toBe(0);

    const next = await binary(request(app()).get(url).set('Range', `bytes=${NODE_VIDEO_WINDOW_BYTES}-`)).expect(206);
    expect(next.headers['content-range']).toBe(`bytes ${NODE_VIDEO_WINDOW_BYTES}-${LONG_VIDEO.length - 1}/${LONG_VIDEO.length}`);
    expect(Buffer.compare(next.body, LONG_VIDEO.subarray(NODE_VIDEO_WINDOW_BYTES))).toBe(0);

    const none = await binary(request(app()).get(url)).expect(206);
    expect(none.headers['content-length']).toBe(String(NODE_VIDEO_WINDOW_BYTES));
  });

  it('with multi-tenancy on, reads a node dataset for a super-admin only', async () => {
    flags.multiTenancy = true;
    try {
      for (const path of ['/episodes', '/episodes/3/frames', '/episodes/3/video/observation.images.head?chunk=0&file=0']) {
        const res = await request(app()).get(`/api/datasets/ds-dgx${path}`).set('x-test-role', 'member').expect(403);
        expect(res.body.code).toBe('STORAGE_NODE_FORBIDDEN');
      }
      await request(app()).get('/api/datasets/ds-dgx/episodes').set('x-test-role', 'super-admin').expect(200);
      await request(app()).get('/api/datasets/ds-dgx/episodes/3/frames').set('x-test-role', 'super-admin').expect(200);
      // The episode table and frames are cached now; the cache does not answer a member either.
      await request(app()).get('/api/datasets/ds-dgx/episodes').set('x-test-role', 'member').expect(403);
      await request(app()).get('/api/datasets/ds-dgx/episodes/3/frames').set('x-test-role', 'member').expect(403);
    } finally {
      flags.multiTenancy = false;
    }
  });

  it('answers 409 with a code when the node is not configured here', async () => {
    datasets.get.mockResolvedValueOnce({ ...DATASET, id: 'ds-gone', storagePath: 'dgx://dgx-gone/datasets/x', updatedAt: new Date() });
    const res = await request(app()).get('/api/datasets/ds-gone/episodes').expect(409);
    expect(res.body.code).toBe('STORAGE_NODE_NOT_CONFIGURED');
  });
});

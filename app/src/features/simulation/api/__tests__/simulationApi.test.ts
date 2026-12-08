/**
 * @file simulationApi.test.ts
 * @description The DGX model picker's list comes filtered from the server, so
 *   DGX models past the registry's first page still show up (TASK-515).
 * @feature simulation
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { get, defaults: { baseURL: '/api' } } }));

import { simulationApi } from '../simulationApi';

describe('simulationApi.listDgxModels', () => {
  beforeEach(() => get.mockReset());

  it('asks the server for dgx:// models only and lists them newest first', async () => {
    get.mockResolvedValue({
      data: {
        modelVersions: [
          { id: 'a', version: 'v1', artifactUri: 'dgx://gpu-node-1/runs/rms/train/a/final', createdAt: '2026-12-01T10:00:00Z' },
          { id: 'b', version: 'v2', artifactUri: 'dgx://gpu-node-1/runs/rms/train/b/final', createdAt: '2026-12-08T10:00:00Z' },
        ],
      },
    });

    const models = await simulationApi.listDgxModels();

    expect(get).toHaveBeenCalledWith('/models/versions', { params: { artifactUriPrefix: 'dgx://', pageSize: 200 } });
    expect(models.map((m) => m.id)).toEqual(['b', 'a']);
  });

  it('still drops anything that is not on a node (an older server ignores the filter)', async () => {
    get.mockResolvedValue({
      data: {
        modelVersions: [
          { id: 'local', version: 'v1', artifactUri: 's3://models/x', createdAt: '2026-12-08T10:00:00Z' },
          { id: 'dgx', version: 'v2', artifactUri: 'dgx://gpu-node-1/runs/x/final', createdAt: '2026-12-07T10:00:00Z' },
        ],
      },
    });
    expect((await simulationApi.listDgxModels()).map((m) => m.id)).toEqual(['dgx']);
  });
});

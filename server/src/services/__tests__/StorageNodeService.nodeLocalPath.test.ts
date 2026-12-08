/**
 * @file StorageNodeService.nodeLocalPath.test.ts
 * @description A training worker on a storage node gets the dataset's directory in its own filesystem
 * @feature storage
 */

import { describe, expect, it } from 'vitest';
import { StorageNodeService } from '../StorageNodeService.js';
import { parseStorageNodes } from '../../storage/nodes/nodeConfig.js';

function serviceWith(nodes: unknown[]): StorageNodeService {
  const { nodes: parsed, errors } = parseStorageNodes({ nodes });
  expect(errors).toEqual([]);
  return new StorageNodeService({ config: { nodes: parsed, errors: [], source: 'test' } });
}

const DGX = { id: 'gpu-node-1', label: 'DGX', ssh: 'gpu-node-1', roots: { datasets: '/home/robot/datasets', runs: '/home/robot/runs' } };

describe('StorageNodeService.nodeLocalPath', () => {
  const service = serviceWith([DGX]);

  it('maps a node URI to the absolute directory under its root', () => {
    expect(service.nodeLocalPath('dgx://gpu-node-1/datasets/lab/lerobot/door_v1')).toEqual({
      nodeId: 'gpu-node-1',
      path: '/home/robot/datasets/lab/lerobot/door_v1',
    });
    expect(service.nodeLocalPath('dgx://gpu-node-1/runs')).toEqual({ nodeId: 'gpu-node-1', path: '/home/robot/runs' });
  });

  it('reads the legacy scp spelling when the path lies inside a root', () => {
    expect(service.nodeLocalPath('gpu-node-1:/home/robot/datasets/a')).toEqual({ nodeId: 'gpu-node-1', path: '/home/robot/datasets/a' });
  });

  it('is null for local datasets, unknown nodes, unknown roots and escapes', () => {
    expect(service.nodeLocalPath('datasets/abc')).toBeNull();
    expect(service.nodeLocalPath(null)).toBeNull();
    expect(service.nodeLocalPath('dgx://dgx-b/datasets/a')).toBeNull();
    expect(service.nodeLocalPath('dgx://gpu-node-1/scratch/a')).toBeNull();
    expect(service.nodeLocalPath('dgx://gpu-node-1/datasets/../../etc')).toBeNull();
  });
});

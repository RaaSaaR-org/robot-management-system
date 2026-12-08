/**
 * @file StorageNodeService.test.ts
 * @description Storage-node status and scans against a scripted transport: an unreachable node never holds up the answer, and a scan sends only the raw sets it last saw (TASK-514)
 * @feature storage
 */

import { describe, it, expect, vi } from 'vitest';

vi.mock('../../database/index.js', () => ({ prisma: { dataset: { findMany: vi.fn(async () => []) } } }));
vi.mock('../../repositories/index.js', () => ({
  robotTypeRepository: { findAll: async () => [] },
  skillDefinitionRepository: { findById: async () => null },
}));
vi.mock('../DatasetService.js', () => ({
  datasetService: { createOnStorageNode: vi.fn(), get: vi.fn(), refreshRegisteredMetadata: vi.fn(), on: vi.fn(), off: vi.fn(), emit: vi.fn() },
  datasetStorageRoot: () => '/nonexistent-dataset-root',
}));

import { StorageNodeService } from '../StorageNodeService.js';
import { parseStorageNodes, type StorageNodeConfig } from '../../storage/nodes/nodeConfig.js';
import { NodeTransport, nodeUnavailable, type CallOptions } from '../../storage/nodes/nodeTransport.js';

const PROBE = { helperVersion: 1, hostname: 'gpu', machine: 'aarch64', python: '3.12.3', roots: [] };

/** A transport whose answers the test writes: `answer(node, request, options)` per call. */
class ScriptedTransport extends NodeTransport {
  readonly calls: Array<{ nodeId: string; request: Record<string, unknown>; options: CallOptions }> = [];
  constructor(private readonly answer: (node: StorageNodeConfig, request: Record<string, unknown>, options: CallOptions) => Promise<unknown>) {
    super();
  }
  override async call<T>(node: StorageNodeConfig, request: Record<string, unknown>, options: CallOptions = {}): Promise<T> {
    this.calls.push({ nodeId: node.id, request, options });
    return this.answer(node, request, options) as Promise<T>;
  }
}

function service(transport: NodeTransport, ids: string[], probeWaitMs = 50): StorageNodeService {
  const s = new StorageNodeService({ transport, probeWaitMs });
  s.configure({ ...parseStorageNodes({ nodes: ids.map((id) => ({ id, ssh: id, roots: { datasets: `/data/${id}` } })) }), source: 'test' });
  return s;
}

describe('node status', () => {
  it('answers within the wait while one node hangs: the others are reported, the hung one is "checking"', async () => {
    const transport = new ScriptedTransport(async (node) => (node.id === 'gpu-hung' ? new Promise(() => {}) : PROBE));
    const s = service(transport, ['gpu-up', 'gpu-hung']);
    const started = Date.now();
    const nodes = await s.listNodes();
    expect(Date.now() - started).toBeLessThan(1000);
    const byId = Object.fromEntries(nodes.map((n) => [n.id, n]));
    expect(byId['gpu-up']).toMatchObject({ checking: false, probe: { hostname: 'gpu' } });
    expect(byId['gpu-hung']).toMatchObject({ checking: true, probe: null });

    // Asked again while the probe still runs: it is not started a second time.
    await s.listNodes();
    expect(transport.calls.filter((c) => c.nodeId === 'gpu-hung')).toHaveLength(1);
  });

  it('does not ask a node that just failed again on the next list, and answers from its last known state', async () => {
    const transport = new ScriptedTransport(async (node) => {
      throw nodeUnavailable(node.id, 'No route to host', 10);
    });
    const s = service(transport, ['gpu-down']);
    await s.listNodes();
    await s.listNodes();
    await s.getNode('gpu-down');
    expect(transport.calls).toHaveLength(1);
    expect((await s.listNodes())[0]).toMatchObject({ checking: false, probe: null });
  });

  it('respects the breaker on an ordinary list and asks the node anyway on an explicit refresh', async () => {
    const transport = new ScriptedTransport(async () => PROBE);
    const s = service(transport, ['gpu-up']);
    await s.listNodes();
    expect(transport.calls[0].options.force).toBeFalsy();
    await s.listNodes({ refresh: true });
    expect(transport.calls).toHaveLength(2);
    expect(transport.calls[1].options.force).toBe(true);
  });
});

describe('the scan request', () => {
  it('sends the sizes of the raw sets the last scan saw, and forgets the ones that are gone', async () => {
    let sets = ['lab/raw/a', 'lab/raw/b'];
    const transport = new ScriptedTransport(async (_node, request) => {
      if (request.op !== 'scan') return PROBE;
      return {
        items: sets.map((rel) => ({ kind: 'raw', root: 'datasets', rel, name: rel.split('/').pop(), sizeBytes: 10, fileCount: 1, modifiedAt: 0, stamp: `${rel}:1` })),
        errors: [],
        scannedAt: 0,
        durationSeconds: 0,
      };
    });
    const s = service(transport, ['gpu-up']);
    await s.scan('gpu-up', { refresh: true });
    expect(s.knownRawSets('gpu-up').sort()).toEqual(['datasets/lab/raw/a', 'datasets/lab/raw/b']);

    sets = ['lab/raw/a']; // b was deleted on the node
    await s.scan('gpu-up', { refresh: true });
    expect(s.knownRawSets('gpu-up')).toEqual(['datasets/lab/raw/a']);

    await s.scan('gpu-up', { refresh: true });
    const last = transport.calls.filter((c) => c.request.op === 'scan').pop()!;
    expect(Object.keys(last.request.known as Record<string, unknown>)).toEqual(['datasets/lab/raw/a']);
  });
});

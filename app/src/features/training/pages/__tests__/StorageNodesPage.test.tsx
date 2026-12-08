/**
 * @file StorageNodesPage.test.tsx
 * @description The storage nodes page: node status, what a scan found, registering in place, browsing (TASK-514)
 * @feature training
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { StorageNodesPage, datasetState, linkTag } from '../StorageNodesPage';
import type { DiscoveredDataset, NodeScan, StorageNodesResponse } from '../../types/storageNode.types';

const api = vi.hoisted(() => ({
  listNodes: vi.fn(),
  listDatasets: vi.fn(),
  scan: vi.fn(),
  browse: vi.fn(),
  register: vi.fn(),
  checksum: vi.fn(),
  fetchFile: vi.fn(),
  contentPath: vi.fn((id: string, path: string) => `/storage-nodes/${id}/content?path=${path}`),
  getNode: vi.fn(),
}));
vi.mock('../../api/storageNodesApi', () => ({ storageNodesApi: api }));

const NODES: StorageNodesResponse = {
  configErrors: [],
  nodes: [
    {
      id: 'gpu-node-1',
      label: 'DGX Spark (train)',
      sshHost: 'gpu-node-1',
      roots: [{ name: 'datasets', path: '/home/robot/datasets', uri: 'dgx://gpu-node-1/datasets' }],
      scan: [{ path: 'datasets/lab', maxDepth: 3, autoRegister: false }],
      link: { state: 'online', lastOkAt: '2026-12-08T08:00:00Z', lastErrorAt: null, lastError: null, retryAt: null },
      probe: {
        at: '2026-12-08T08:00:00Z',
        hostname: 'spark-1',
        machine: 'aarch64',
        python: '3.12.3',
        helperVersion: 1,
        roots: [{ name: 'datasets', path: '/home/robot/datasets', exists: true, totalBytes: 4e12, freeBytes: 3e12 }],
      },
    },
    {
      id: 'gpu-node-2',
      label: 'DGX B',
      sshHost: 'gpu-node-2',
      roots: [{ name: 'datasets', path: '/data/datasets', uri: 'dgx://gpu-node-2/datasets' }],
      scan: [{ path: 'datasets', maxDepth: 3, autoRegister: true }],
      link: { state: 'unreachable', lastOkAt: null, lastErrorAt: '2026-12-08T08:00:00Z', lastError: 'No route to host', retryAt: null },
      probe: null,
    },
  ],
};

function found(over: Partial<DiscoveredDataset>): DiscoveredDataset {
  return {
    uri: 'dgx://gpu-node-1/datasets/lab/lerobot/pick_place_sim_v3',
    nodeId: 'gpu-node-1',
    path: 'datasets/lab/lerobot/pick_place_sim_v3',
    name: 'pick_place_sim_v3',
    kind: 'lerobot',
    sizeBytes: 2.5e9,
    modifiedAt: '2026-12-07T08:00:00Z',
    settled: true,
    lerobot: { codebaseVersion: 'v3.0', fps: 30, totalEpisodes: 200, totalFrames: 60000 },
    autoRegister: false,
    registered: null,
    ...over,
  };
}

const SCAN: NodeScan = {
  nodeId: 'gpu-node-1',
  scannedAt: '2026-12-08T08:00:00Z',
  durationSeconds: 0.2,
  errors: [],
  datasets: [
    found({}),
    found({
      uri: 'dgx://gpu-node-1/datasets/lab/lerobot/pick_place_sim_v1',
      path: 'datasets/lab/lerobot/pick_place_sim_v1',
      name: 'pick_place_sim_v1',
      registered: { datasetId: 'ds-1', name: 'Door sim v1', stale: false },
    }),
  ],
};

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/datasets/storage']}>
      <StorageNodesPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  api.listNodes.mockResolvedValue(NODES);
  api.listDatasets.mockImplementation(async (id: string) => {
    if (id === 'gpu-node-2') throw new Error('Storage node gpu-node-2 is unreachable');
    return SCAN;
  });
});

describe('StorageNodesPage', () => {
  it("shows each node's state and free space, and an unreachable node without hiding the others", async () => {
    renderPage();
    const train = await screen.findByTestId('storage-node-gpu-node-1');
    expect(within(train).getByText('Online')).toBeInTheDocument();
    expect(within(train).getByText(/free of/)).toBeInTheDocument();
    const b = screen.getByTestId('storage-node-gpu-node-2');
    expect(within(b).getByText('Unreachable')).toBeInTheDocument();
    expect(within(b).getByText(/No route to host/)).toBeInTheDocument();
    expect(await screen.findByTestId('node-dataset-pick_place_sim_v3')).toBeInTheDocument();
    expect(screen.getByTestId('stat-nodes-online')).toHaveTextContent('1 / 2');
  });

  it('lists what the scan found with its registration state', async () => {
    renderPage();
    const v3 = await screen.findByTestId('node-dataset-pick_place_sim_v3');
    expect(within(v3).getByText('Not registered')).toBeInTheDocument();
    const v1 = screen.getByTestId('node-dataset-pick_place_sim_v1');
    expect(within(v1).getByText('Door sim v1')).toBeInTheDocument();
    expect(within(v1).getByText('Registered')).toBeInTheDocument();
  });

  it('registers a found dataset in place and re-reads the scan', async () => {
    api.register.mockResolvedValue({ dataset: { id: 'ds-2', name: 'pick_place_sim_v3' }, created: true, updated: false });
    renderPage();
    const row = await screen.findByTestId('node-dataset-pick_place_sim_v3');
    fireEvent.click(within(row).getByRole('button', { name: /Actions for pick_place_sim_v3/ }));
    fireEvent.click(await screen.findByText('Register dataset'));
    await waitFor(() => expect(api.register).toHaveBeenCalledWith('gpu-node-1', { path: 'datasets/lab/lerobot/pick_place_sim_v3' }));
    await waitFor(() => expect(api.listDatasets.mock.calls.filter(([id]) => id === 'gpu-node-1').length).toBe(2));
  });

  it('scans again on demand', async () => {
    api.scan.mockResolvedValue(SCAN);
    renderPage();
    const train = await screen.findByTestId('storage-node-gpu-node-1');
    await screen.findByTestId('node-dataset-pick_place_sim_v3');
    fireEvent.click(within(train).getByRole('button', { name: /Scan now/ }));
    await waitFor(() => expect(api.scan).toHaveBeenCalledWith('gpu-node-1'));
  });

  it("opens a root's files from the node", async () => {
    api.browse.mockResolvedValue({
      nodeId: 'gpu-node-1',
      path: 'datasets',
      uri: 'dgx://gpu-node-1/datasets',
      entries: [{ name: 'lab', type: 'dir', mtime: 1765180800 }, { name: 'README.md', type: 'file', size: 120, mtime: 1765180800 }],
      nextCursor: null,
    });
    renderPage();
    const train = await screen.findByTestId('storage-node-gpu-node-1');
    fireEvent.click(within(train).getByRole('button', { name: /datasets \/home\/robot\/datasets/ }));
    expect(await screen.findByTestId('node-entry-lab')).toBeInTheDocument();
    expect(api.browse).toHaveBeenCalledWith('gpu-node-1', 'datasets', undefined);
  });

  it('shows a node the server is still probing as checking, and asks again until it has an answer', async () => {
    const pending = { ...NODES.nodes[1], link: { ...NODES.nodes[1].link, state: 'unknown' as const, lastError: null }, checking: true };
    api.listNodes
      .mockResolvedValueOnce({ ...NODES, nodes: [NODES.nodes[0], pending] })
      .mockResolvedValue(NODES);
    renderPage();
    const b = await screen.findByTestId('storage-node-gpu-node-2');
    expect(within(b).getByText('Checking…')).toBeInTheDocument();
    expect(screen.getByTestId('storage-node-gpu-node-1')).toBeInTheDocument(); // the answered node is shown at once
    await waitFor(() => expect(within(screen.getByTestId('storage-node-gpu-node-2')).getByText('Unreachable')).toBeInTheDocument(), { timeout: 4000 });
    expect(api.listNodes).toHaveBeenCalledTimes(2);
    expect(api.listNodes).toHaveBeenLastCalledWith(); // a plain re-read: it neither forces a probe nor rescans
  });

  it('says how to configure nodes when there are none', async () => {
    api.listNodes.mockResolvedValue({ nodes: [], configErrors: ['entry 1: roots must not be empty'] });
    renderPage();
    expect(await screen.findByText('No storage nodes configured')).toBeInTheDocument();
    expect(screen.getByText('entry 1: roots must not be empty')).toBeInTheDocument();
  });
});

describe('linkTag', () => {
  it('says checking only while a node has no known state yet', () => {
    const node = NODES.nodes[0];
    expect(linkTag({ ...node, checking: true }).label).toBe('Online'); // the last known state stays
    expect(linkTag({ ...node, link: { ...node.link, state: 'unknown' }, checking: true }).label).toBe('Checking…');
    expect(linkTag({ ...node, link: { ...node.link, state: 'unknown' } }).label).toBe('Unknown');
  });
});

describe('datasetState', () => {
  it('names a stale registration, one still being written, and raw sets', () => {
    expect(datasetState(found({ registered: { datasetId: 'x', name: 'x', stale: true } })).label).toBe('Numbers changed');
    expect(datasetState(found({ settled: false })).label).toBe('Being written');
    expect(datasetState(found({ kind: 'raw', lerobot: undefined })).label).toBe('Raw episodes');
  });
});

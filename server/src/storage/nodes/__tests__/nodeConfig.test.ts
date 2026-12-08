/**
 * @file nodeConfig.test.ts
 * @description Storage-node config and dgx:// URIs: what is accepted, what is refused and why (TASK-514)
 * @feature storage
 */

import { describe, it, expect } from 'vitest';
import { loadStorageNodes, parseStorageNodes, forbiddenRootReason } from '../nodeConfig.js';
import {
  formatNodeUri,
  locateAbsolutePath,
  looksLikeNodeStoragePath,
  parseNodePath,
  parseNodeStoragePath,
} from '../nodeUri.js';

const DGX = {
  id: 'gpu-node-1',
  label: 'DGX Spark',
  ssh: 'gpu-node-1',
  roots: { datasets: '/home/robot/datasets', runs: '/home/robot/runs/' },
  scan: [{ path: 'datasets/lab/lerobot', autoRegister: true, robotType: 'Unitree G1 arms + Dex3-1 hands' }, 'datasets/lab/raw'],
};

describe('parseStorageNodes', () => {
  it('reads a node with roots as a map, scan paths as strings or objects, and defaults', () => {
    const { nodes, errors } = parseStorageNodes({ nodes: [DGX] });
    expect(errors).toEqual([]);
    expect(nodes).toHaveLength(1);
    const [node] = nodes;
    expect(node.ssh).toEqual({ host: 'gpu-node-1' });
    expect(node.python).toBe('python3');
    expect(node.roots).toEqual([
      { name: 'datasets', path: '/home/robot/datasets' },
      { name: 'runs', path: '/home/robot/runs' }, // trailing slash dropped
    ]);
    expect(node.scan).toEqual([
      { path: 'datasets/lab/lerobot', maxDepth: 3, autoRegister: true, robotType: 'Unitree G1 arms + Dex3-1 hands' },
      { path: 'datasets/lab/raw', maxDepth: 3, autoRegister: false },
    ]);
    expect(node.maxControlSessions + node.maxStreamSessions).toBeLessThan(10); // below sshd's MaxSessions
    expect(node.runner).toBeUndefined();
  });

  it('marks a node that runs the DGX runner (TASK-515)', () => {
    const { nodes, errors } = parseStorageNodes({ nodes: [
      { ...DGX, runner: true },
      { ...DGX, id: 'gpu-node-2', runner: { bin: '/opt/rms/bin/rms-dgx' } },
      { ...DGX, id: 'gpu-node-3', runner: {} },
      { ...DGX, id: 'gpu-node-4', runner: false },
    ] });
    expect(errors).toEqual([]);
    expect(nodes.map((n) => n.runner)).toEqual([
      { bin: '~/rms/bin/rms-dgx' },
      { bin: '/opt/rms/bin/rms-dgx' },
      { bin: '~/rms/bin/rms-dgx' },
      undefined,
    ]);
  });

  it('scans every root when no scan list is given', () => {
    const { nodes } = parseStorageNodes([{ id: 'gpu-node-2', ssh: { host: '10.0.0.12', user: 'robot', port: 2222 }, roots: [{ name: 'data', path: '/data/lab' }] }]);
    expect(nodes[0].scan).toEqual([{ path: 'data', maxDepth: 3, autoRegister: false }]);
    expect(nodes[0].ssh).toEqual({ host: '10.0.0.12', user: 'robot', port: 2222 });
  });

  it.each([
    ['/', 'whole disk'],
    ['/home/robot', 'home directory'],
    ['/home/robot/', 'home directory'],
    ['/root', 'home directory'],
    ['/root/datasets', 'home directory'],
    ['/etc', 'system directory'],
    ['/etc/ssl', 'system directory'],
    ['/proc/self', 'system directory'],
    ['/var/lib/docker', 'system directory'],
    ['/usr/share/data', 'system directory'],
    ['/dev/shm', 'system directory'],
    ['/var', 'system directory'],
    ['relative/path', 'absolute'],
  ])('refuses the root %s', (path, why) => {
    const { nodes, errors } = parseStorageNodes({ nodes: [{ ...DGX, roots: { datasets: path }, scan: undefined }] });
    expect(nodes).toEqual([]);
    expect(errors[0]).toMatch(new RegExp(why.split(' ')[0]));
  });

  it('allows a directory inside a home or a data disk', () => {
    expect(forbiddenRootReason('/home/robot/datasets')).toBeNull();
    expect(forbiddenRootReason('/data/lab')).toBeNull();
    expect(forbiddenRootReason('/mnt/nvme/datasets')).toBeNull();
    expect(forbiddenRootReason('/var/datasets')).toBeNull();
    expect(forbiddenRootReason('/etcetera/datasets')).toBeNull(); // a sibling of /etc, not inside it
  });

  it.each([
    [{ ...DGX, id: 'DGX Train' }, /id/],
    [{ ...DGX, ssh: '-oProxyCommand=evil' }, /ssh host/],
    [{ ...DGX, ssh: 'dgx; rm -rf ~' }, /ssh host/],
    [{ ...DGX, ssh: { host: 'dgx', identityFile: 'id_rsa' } }, /identityFile/],
    [{ ...DGX, python: 'python3; id' }, /python/],
    [{ ...DGX, roots: {} }, /no roots/],
    [{ ...DGX, scan: ['elsewhere/x'] }, /does not start with a declared root/],
    [{ ...DGX, scan: ['datasets/../..'] }, /not a plain path/],
    [{ ...DGX, runner: { bin: 'rms-dgx; id' } }, /runner/],
    [{ ...DGX, runner: { bin: '~/../../bin/sh' } }, /runner/],
    [{ ...DGX, runner: 'yes' }, /runner/],
  ])('skips an invalid entry with a reason (%#)', (entry, reason) => {
    const { nodes, errors } = parseStorageNodes({ nodes: [entry] });
    expect(nodes).toEqual([]);
    expect(errors[0]).toMatch(reason);
  });

  it('keeps the valid nodes when one is invalid, and the first of a duplicate id', () => {
    const { nodes, errors } = parseStorageNodes({ nodes: [DGX, { id: 'bad' }, { ...DGX, label: 'second' }] });
    expect(nodes.map((n) => n.label)).toEqual(['DGX Spark']);
    expect(errors).toHaveLength(2);
  });

  it('loads inline JSON from STORAGE_NODES, and nothing when nothing is configured', () => {
    const loaded = loadStorageNodes({ STORAGE_NODES: JSON.stringify({ nodes: [DGX] }) });
    expect(loaded.source).toBe('STORAGE_NODES');
    expect(loaded.nodes.map((n) => n.id)).toEqual(['gpu-node-1']);
    expect(loadStorageNodes({ STORAGE_NODES_FILE: '/nonexistent/storage-nodes.yaml' }).errors[0]).toMatch(/ENOENT/);
  });
});

describe('dgx:// URIs', () => {
  const { nodes } = parseStorageNodes({ nodes: [DGX] });

  it('formats and parses a location', () => {
    const uri = formatNodeUri({ nodeId: 'gpu-node-1', root: 'datasets', rel: 'lab/lerobot/pick_place_sim_v3' });
    expect(uri).toBe('dgx://gpu-node-1/datasets/lab/lerobot/pick_place_sim_v3');
    expect(parseNodeStoragePath(uri, nodes)).toEqual({ nodeId: 'gpu-node-1', root: 'datasets', rel: 'lab/lerobot/pick_place_sim_v3' });
    expect(parseNodeStoragePath('dgx://gpu-node-1/runs', nodes)).toEqual({ nodeId: 'gpu-node-1', root: 'runs', rel: '' });
  });

  it('reads the older node:/absolute spelling when the path is inside a root', () => {
    expect(parseNodeStoragePath('gpu-node-1:/home/robot/datasets/lab/lerobot/pick_place_sim_v1', nodes))
      .toEqual({ nodeId: 'gpu-node-1', root: 'datasets', rel: 'lab/lerobot/pick_place_sim_v1' });
    expect(parseNodeStoragePath('gpu-node-1:/home/robot/.ssh/id_ed25519', nodes)).toMatch(/not inside a root/);
  });

  it('says why a node location cannot be resolved, and returns null for what is not one', () => {
    expect(parseNodeStoragePath('dgx://dgx-other/datasets/x', nodes)).toMatch(/not configured/);
    expect(parseNodeStoragePath('dgx://gpu-node-1/secrets/x', nodes)).toMatch(/no root "secrets"/);
    expect(parseNodeStoragePath('dgx://gpu-node-1/datasets/../../etc', nodes)).toMatch(/segment/);
    expect(parseNodeStoragePath('0b6f3c1e-1111-4222-8333-444455556666/', nodes)).toBeNull(); // a RustFS prefix
    expect(parseNodeStoragePath('/var/lib/neodem/datasets/abc', nodes)).toBeNull(); // local disk
  });

  it('tells a node storagePath from RustFS and local ones', () => {
    expect(looksLikeNodeStoragePath('dgx://gpu-node-1/datasets/x')).toBe(true);
    expect(looksLikeNodeStoragePath('gpu-node-1:/home/robot/datasets/x')).toBe(true);
    expect(looksLikeNodeStoragePath('0b6f3c1e-1111-4222-8333-444455556666/')).toBe(false);
    expect(looksLikeNodeStoragePath('/abs/local')).toBe(false);
    expect(looksLikeNodeStoragePath(null)).toBe(false);
    expect(looksLikeNodeStoragePath('https://huggingface.co/datasets/x')).toBe(false);
    expect(parseNodeStoragePath('https://huggingface.co/datasets/x', nodes)).toBeNull();
  });

  it('checks a <root>/<rel> path as a string', () => {
    expect(parseNodePath('datasets/lab/')).toEqual({ root: 'datasets', rel: 'lab' });
    expect(parseNodePath('datasets')).toEqual({ root: 'datasets', rel: '' });
    expect(parseNodePath('/datasets/x')).toMatch(/root/);
    expect(parseNodePath('datasets/a/../b')).toMatch(/segment/);
    expect(parseNodePath('datasets/a\u0000b')).toMatch(/control/);
    expect(parseNodePath(undefined)).toMatch(/required/);
  });

  it('places an absolute path in its longest matching root', () => {
    const { nodes: nested } = parseStorageNodes({ nodes: [{ ...DGX, roots: { all: '/data', lerobot: '/data/lerobot' }, scan: undefined }] });
    expect(locateAbsolutePath(nested[0], '/data/lerobot/v3')).toEqual({ nodeId: 'gpu-node-1', root: 'lerobot', rel: 'v3' });
    expect(locateAbsolutePath(nested[0], '/data2/x')).toBeNull();
  });
});

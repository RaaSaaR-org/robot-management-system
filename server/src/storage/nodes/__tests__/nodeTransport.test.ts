/**
 * @file nodeTransport.test.ts
 * @description The remote helper and its transport, run for real with a local python3 instead of ssh (TASK-514)
 * @feature storage
 *
 * The helper is the same program a DGX runs; only the launcher differs. So
 * these tests are the node's behaviour: confinement, listing, ranges,
 * checksums, the scanner's dataset detection, and how failures surface.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHash } from 'crypto';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ChildProcess } from 'child_process';
import { parseStorageNodes, type StorageNodeConfig } from '../nodeConfig.js';
import { LocalPythonLauncher, NodeTransport, SshLauncher, sshArgs, StorageNodeError, type HelperLauncher } from '../nodeTransport.js';

let base: string;
let root: string;
let node: StorageNodeConfig;
const transport = new NodeTransport(new LocalPythonLauncher());

function write(rel: string, body: string | Buffer, mtimeSecondsAgo = 3600): void {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, body);
  const t = Date.now() / 1000 - mtimeSecondsAgo;
  utimesSync(full, t, t);
}

const INFO = {
  codebase_version: 'v3.0',
  fps: 30,
  total_episodes: 2,
  total_frames: 60,
  total_tasks: 1,
  robot_type: 'Unitree_G1_Dex3',
  features: { 'observation.images.head': { dtype: 'video' }, action: { dtype: 'float32' } },
};

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'node-helper-')));
  root = join(base, 'datasets');
  write('lab/lerobot/door_v3/meta/info.json', JSON.stringify(INFO));
  write('lab/lerobot/door_v3/data/chunk-000/file-000.parquet', Buffer.from('PAR1-0123456789-PAR1'));
  write('lab/lerobot/door_v3/videos/observation.images.head/chunk-000/file-000.mp4', Buffer.alloc(3000, 7));
  write('lab/lerobot/fresh/meta/info.json', JSON.stringify(INFO), 0); // written just now: not settled
  for (const ep of ['episode_000000', 'episode_000001', 'episode_000002']) {
    write(`lab/raw/door_v3/${ep}/meta.json`, JSON.stringify({ fps: 30, cameras: ['head'], num_frames: 30 }));
    write(`lab/raw/door_v3/${ep}/images/head/000000.jpg`, Buffer.alloc(100, 1));
    if (ep !== 'episode_000002') write(`lab/raw/door_v3/${ep}/DONE`, '');
  }
  write('lab/cache/x/meta.json', '{}'); // not a dataset
  const hourAgo = Date.now() / 1000 - 3600;
  utimesSync(join(root, 'lab/lerobot/door_v3'), hourAgo, hourAgo); // the dataset directory itself last changed an hour ago
  write('.ssh/id_ed25519', 'PRIVATE');
  write('lab/.env.secrets', 'TOKEN=1');
  writeFileSync(join(base, 'outside.txt'), 'outside');
  symlinkSync(join(base, 'outside.txt'), join(root, 'lab', 'escape.txt'));
  symlinkSync(join(root, 'lab/lerobot/door_v3/meta/info.json'), join(root, 'lab', 'info-link.json'));

  node = parseStorageNodes({ nodes: [{ id: 'local-node', ssh: 'localhost', roots: { datasets: root }, scan: [{ path: 'datasets/lab', autoRegister: true }] }] }).nodes[0];
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

async function read(request: Record<string, unknown>): Promise<Buffer> {
  const stream = await transport.stream(node, { op: 'read', root, ...request });
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

describe('sshArgs', () => {
  it('runs a constant remote command around one base64 word, behind --', () => {
    const args = sshArgs(node, 'eyJvcCI6InByb2JlIn0=', { controlDir: '/tmp/neodem-ssh-1000' });
    const dash = args.indexOf('--');
    expect(args.slice(dash)).toEqual(['--', 'localhost', "python3 - 'eyJvcCI6InByb2JlIn0='"]);
    for (const option of ['BatchMode=yes', 'ClearAllForwardings=yes', 'ForwardAgent=no', 'RequestTTY=no', 'ControlMaster=auto', 'ControlPath=/tmp/neodem-ssh-1000/local-node']) {
      expect(args).toContain(option);
    }
  });

  it('does not multiplex when the socket path would be too long for the OS', () => {
    const args = sshArgs(node, 'e30=', { controlDir: `/tmp/${'x'.repeat(100)}` });
    expect(args).toContain('ControlMaster=no');
    expect(args).toContain('ControlPath=none');
  });

  it('passes user, port and identity file from the node config', () => {
    const custom = parseStorageNodes({ nodes: [{ id: 'gpu-node-2', ssh: { host: '10.0.0.12', user: 'robot', port: 2222, identityFile: '/home/robot/.ssh/id_dgx' }, roots: { d: '/data/x' } }] }).nodes[0];
    const args = sshArgs(custom, 'e30=');
    expect(args).toEqual(expect.arrayContaining(['-p', '2222', '-i', '/home/robot/.ssh/id_dgx', 'IdentitiesOnly=yes']));
    expect(args[args.indexOf('--') + 1]).toBe('robot@10.0.0.12');
  });
});

describe('remote helper', () => {
  it('probes the roots: existence and free space', async () => {
    const probe = await transport.call<{ helperVersion: number; roots: Array<{ name: string; exists: boolean; freeBytes: number }> }>(node, { op: 'probe', roots: node.roots });
    expect(probe.helperVersion).toBe(1);
    expect(probe.roots[0]).toMatchObject({ name: 'datasets', exists: true });
    expect(probe.roots[0].freeBytes).toBeGreaterThan(0);
    expect(transport.link(node).state).toBe('online');
  });

  it('lists a directory in byte order, one page at a time, hiding secret stores', async () => {
    const first = await transport.call<{ entries: Array<{ name: string; type: string }>; nextCursor: string | null }>(node, { op: 'list', root, rel: 'lab', limit: 3 });
    expect(first.entries.map((e) => e.name)).toEqual(['cache', 'escape.txt', 'info-link.json']);
    expect(first.entries[1]).toMatchObject({ type: 'symlink', outside: true });
    expect(first.entries[2]).toMatchObject({ type: 'file', link: true });
    const rest = await transport.call<{ entries: Array<{ name: string }>; nextCursor: string | null }>(node, { op: 'list', root, rel: 'lab', after: first.nextCursor });
    expect(rest.entries.map((e) => e.name)).toEqual(['lerobot', 'raw']); // .env.secrets is never listed
    expect(rest.nextCursor).toBeNull();
  });

  it('walks a dataset: every regular file, relative, with sizes', async () => {
    const walk = await transport.call<{ files: Array<{ path: string; size: number }>; truncated: boolean }>(node, { op: 'walk', root, rel: 'lab/lerobot/door_v3' });
    expect(walk.files.map((f) => f.path)).toEqual([
      'data/chunk-000/file-000.parquet',
      'meta/info.json',
      'videos/observation.images.head/chunk-000/file-000.mp4',
    ]);
    expect(walk.files[2].size).toBe(3000);
    expect(walk.truncated).toBe(false);
  });

  it('reads a whole file and an inclusive byte range', async () => {
    expect((await read({ rel: 'lab/lerobot/door_v3/data/chunk-000/file-000.parquet' })).toString()).toBe('PAR1-0123456789-PAR1');
    expect((await read({ rel: 'lab/lerobot/door_v3/data/chunk-000/file-000.parquet', offset: 5, length: 10 })).toString()).toBe('0123456789');
    expect((await read({ rel: 'lab/info-link.json' })).toString()).toBe(JSON.stringify(INFO)); // an in-root link is followed
  });

  it('computes the SHA-256 on the node', async () => {
    const body = Buffer.alloc(3000, 7);
    const result = await transport.call<{ sha256: string; size: number }>(node, { op: 'sha256', root, rel: 'lab/lerobot/door_v3/videos/observation.images.head/chunk-000/file-000.mp4' });
    expect(result).toMatchObject({ sha256: createHash('sha256').update(body).digest('hex'), size: 3000 });
  });

  it.each([
    ['lab/../../outside.txt', 400, 'INVALID_PATH'],
    ['lab/escape.txt', 403, 'PATH_OUTSIDE_ROOT'],
    ['.ssh/id_ed25519', 403, 'PATH_DENIED'],
    ['lab/.env.secrets', 403, 'PATH_DENIED'],
    ['lab/nope.txt', 404, 'NOT_FOUND'],
    ['lab/lerobot', 409, 'NOT_A_FILE'],
  ])('refuses to read %s (%i %s)', async (rel, status, code) => {
    const error = await transport.call(node, { op: 'sha256', root, rel }).catch((e) => e);
    expect(error).toBeInstanceOf(StorageNodeError);
    expect(error).toMatchObject({ statusCode: status, code });
  });

  it('fails a stream of a missing file instead of ending it as an empty one', async () => {
    const error = await read({ rel: 'lab/nope.bin' }).catch((e) => e);
    expect(error).toMatchObject({ statusCode: 404, code: 'NOT_FOUND' });
  });

  it('scans for LeRobot datasets and raw episode sets, with settle state and sizes', async () => {
    const scan = await transport.call<{ items: Array<Record<string, any>>; errors: unknown[] }>(node, {
      op: 'scan', roots: node.roots, targets: [{ root: 'datasets', rel: 'lab', maxDepth: 3 }], settleSeconds: 300,
    });
    const byRel = Object.fromEntries(scan.items.map((i) => [i.rel, i]));
    expect(Object.keys(byRel).sort()).toEqual(['lab/lerobot/door_v3', 'lab/lerobot/fresh', 'lab/raw/door_v3']);
    expect(byRel['lab/lerobot/door_v3']).toMatchObject({
      kind: 'lerobot', fileCount: 3, settled: true, lockHeld: false,
      lerobot: { codebaseVersion: 'v3.0', fps: 30, totalEpisodes: 2, totalFrames: 60, robotType: 'Unitree_G1_Dex3', cameras: ['observation.images.head'] },
      info: INFO,
    });
    expect(byRel['lab/lerobot/fresh'].settled).toBe(false);
    const raw = byRel['lab/raw/door_v3'];
    expect(raw).toMatchObject({ kind: 'raw', episodes: 3, episodesDone: 2, sample: { fps: 30, cameras: ['head'], num_frames: 30 } });
    expect(raw.sizeBytes).toBeGreaterThan(300);
    expect(scan.errors).toEqual([]);

    // A raw set whose stamp is unchanged keeps the size it was given rather than walking again.
    const again = await transport.call<{ items: Array<Record<string, any>> }>(node, {
      op: 'scan', roots: node.roots, targets: [{ root: 'datasets', rel: 'lab/raw', maxDepth: 2 }],
      known: { 'datasets/lab/raw/door_v3': { stamp: raw.stamp, sizeBytes: 42, fileCount: 1 } },
    });
    expect(again.items[0]).toMatchObject({ sizeBytes: 42, fileCount: 1 });
  });
});

/** A launcher whose process exits with `code` and `stderr`, for failures python cannot produce. */
class FakeExit implements HelperLauncher {
  launches = 0;
  constructor(private readonly code: number, private readonly stderr: string) {}
  launch(): ChildProcess {
    this.launches += 1;
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, kill: () => true });
    setImmediate(() => {
      (child.stderr as PassThrough).end(this.stderr);
      (child.stdout as PassThrough).end();
      child.emit('close', this.code, null);
    });
    return child;
  }
}

describe('failures', () => {
  it('treats ssh exit 255 as an unreachable node and stops asking for a while', async () => {
    const launcher = new FakeExit(255, 'ssh: connect to host gpu-node-2 port 22: No route to host\n');
    const t = new NodeTransport(launcher);
    const first = await t.call(node, { op: 'probe' }).catch((e: StorageNodeError) => e);
    expect(first).toMatchObject({ statusCode: 503, code: 'STORAGE_NODE_UNAVAILABLE' });
    expect((first as StorageNodeError).message).toMatch(/No route to host/);
    expect((first as StorageNodeError).context?.retryAfterSeconds).toBeGreaterThan(0);
    expect(t.link(node)).toMatchObject({ state: 'unreachable', lastError: expect.stringMatching(/No route/) });
    const second = await t.call(node, { op: 'stat' }).catch((e: StorageNodeError) => e);
    expect((second as StorageNodeError).code).toBe('STORAGE_NODE_UNAVAILABLE');
    expect(launcher.launches).toBe(1); // answered by the breaker, no second ssh
    await t.call(node, { op: 'probe' }, { force: true }).catch(() => undefined);
    expect(launcher.launches).toBe(2); // the probe still goes through
  });

  it('says so when the node has no python', async () => {
    const error = await new NodeTransport(new FakeExit(127, 'bash: line 1: python3: command not found\n')).call(node, { op: 'probe' }).catch((e) => e);
    expect(error).toMatchObject({ statusCode: 502, code: 'STORAGE_NODE_MISCONFIGURED' });
  });

  it('kills a call that runs past its timeout', async () => {
    const slow = new NodeTransport(new LocalPythonLauncher());
    const started = Date.now();
    const error = await slow.call(node, { op: 'sha256', root, rel: 'lab/lerobot/door_v3/meta/info.json' }, { timeoutMs: 1 }).catch((e) => e);
    expect(error).toMatchObject({ code: 'STORAGE_NODE_TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('the ssh control directory', () => {
  it('connects without multiplexing when the control dir cannot be written', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ro-mux-'));
    chmodSync(dir, 0o500);
    try {
      const launcher = new SshLauncher({ STORAGE_NODE_SSH_CONTROL_DIR: dir } as NodeJS.ProcessEnv);
      const args = (launcher as unknown as { controlDir: string | null }).controlDir;
      expect(args).toBeNull();
    } finally {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

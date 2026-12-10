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
import { LocalPythonLauncher, NodeTransport, Slots, SshLauncher, sshArgs, StorageNodeError, type HelperLauncher } from '../nodeTransport.js';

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
  // Links out of the root that a scan must not follow (a dataset's meta, an episode, an episode's meta.json).
  mkdirSync(join(base, 'elsewhere', 'meta'), { recursive: true });
  writeFileSync(join(base, 'elsewhere', 'meta', 'info.json'), JSON.stringify({ ...INFO, robot_type: 'outside' }));
  mkdirSync(join(base, 'elsewhere', 'episode_000000'), { recursive: true });
  writeFileSync(join(base, 'elsewhere', 'episode_000000', 'meta.json'), JSON.stringify({ fps: 99, teacher: 'outside' }));
  writeFileSync(join(base, 'elsewhere', 'secret.json'), JSON.stringify({ fps: 77, teacher: 'outside' }));
  mkdirSync(join(root, 'trap', 'linked-meta'), { recursive: true });
  symlinkSync(join(base, 'elsewhere', 'meta'), join(root, 'trap', 'linked-meta', 'meta'));
  mkdirSync(join(root, 'trap', 'linked-episode'), { recursive: true });
  symlinkSync(join(base, 'elsewhere', 'episode_000000'), join(root, 'trap', 'linked-episode', 'episode_000000'));
  write('trap/linked-episode-meta/episode_000000/DONE', '');
  symlinkSync(join(base, 'elsewhere', 'secret.json'), join(root, 'trap', 'linked-episode-meta', 'episode_000000', 'meta.json'));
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
  it('runs one constant remote command behind --: program and request travel on stdin', () => {
    const args = sshArgs(node, { controlDir: '/tmp/neodem-ssh-1000' });
    const dash = args.indexOf('--');
    expect(args.slice(dash)).toEqual(['--', 'localhost', 'python3 -']);
    for (const option of ['BatchMode=yes', 'ClearAllForwardings=yes', 'ForwardAgent=no', 'RequestTTY=no', 'ControlMaster=auto', 'ControlPath=/tmp/neodem-ssh-1000/local-node']) {
      expect(args).toContain(option);
    }
  });

  it('runs another constant command (the DGX runner) the same way when asked', () => {
    const args = sshArgs(node, { controlDir: null, remoteCommand: '~/rms/bin/rms-dgx -' });
    expect(args.slice(args.indexOf('--'))).toEqual(['--', 'localhost', '~/rms/bin/rms-dgx -']);
    expect(args).toContain('ControlMaster=no');
  });

  it('does not multiplex when the socket path would be too long for the OS', () => {
    const args = sshArgs(node, { controlDir: `/tmp/${'x'.repeat(100)}` });
    expect(args).toContain('ControlMaster=no');
    expect(args).toContain('ControlPath=none');
  });

  it('passes user, port and identity file from the node config', () => {
    const custom = parseStorageNodes({ nodes: [{ id: 'gpu-node-2', ssh: { host: '10.0.0.12', user: 'robot', port: 2222, identityFile: '/home/robot/.ssh/id_dgx' }, roots: { d: '/data/x' } }] }).nodes[0];
    const args = sshArgs(custom);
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

  it('never reads past the size the file had when it was opened, and refuses a range the file no longer has', async () => {
    const rel = 'lab/lerobot/door_v3/data/chunk-000/file-000.parquet';
    const error = await read({ rel, offset: 15, length: 10 }).catch((e) => e);
    expect(error).toMatchObject({ statusCode: 409, code: 'FILE_CHANGED' });
    expect((await read({ rel, offset: 15 })).toString()).toBe('-PAR1'); // whole-file reads stop at the size seen at open
  });

  it('refuses a short read of a file larger than it may hold, before sending a byte', async () => {
    const rel = 'lab/lerobot/door_v3/videos/observation.images.head/chunk-000/file-000.mp4';
    const error = await transport.read(node, { op: 'read', root, rel, length: -1, maxBytes: 100 }).catch((e) => e);
    expect(error).toMatchObject({ statusCode: 413, code: 'FILE_TOO_LARGE' });
    expect((await transport.read(node, { op: 'read', root, rel, length: -1, maxBytes: 3000 })).length).toBe(3000);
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

  it('takes a request far larger than one argv word may be (the request rides on stdin)', async () => {
    // Linux caps one argument at 128 KiB; this request is ~10x that.
    const known = Object.fromEntries(Array.from({ length: 6000 }, (_, i) => [
      `datasets/lab/raw/set_${String(i).padStart(5, '0')}_${'x'.repeat(160)}`,
      { stamp: `${i}:3:2`, sizeBytes: i, fileCount: 1 },
    ]));
    expect(JSON.stringify(known).length).toBeGreaterThan(1_000_000);
    const scan = await transport.call<{ items: Array<Record<string, any>> }>(node, {
      op: 'scan', roots: node.roots, targets: [{ root: 'datasets', rel: 'lab/raw', maxDepth: 2 }], known,
    });
    expect(scan.items.map((i) => i.rel)).toEqual(['lab/raw/door_v3']);
  });

  it('does not follow a link out of the root while scanning: no dataset, episode or meta.json from outside', async () => {
    const scan = await transport.call<{ items: Array<Record<string, any>>; errors: unknown[] }>(node, {
      op: 'scan', roots: node.roots, targets: [{ root: 'datasets', rel: 'trap', maxDepth: 3 }], settleSeconds: 0,
    });
    const byRel = Object.fromEntries(scan.items.map((i) => [i.rel, i]));
    expect(byRel['trap/linked-meta']).toBeUndefined(); // its meta/ is a link to elsewhere/meta
    expect(byRel['trap/linked-episode']).toBeUndefined(); // its only episode is a link out
    expect(byRel['trap/linked-episode-meta']).toMatchObject({ kind: 'raw', episodes: 1, episodesDone: 1, sample: null });
    expect(JSON.stringify(scan)).not.toMatch(/outside/);
  });
});

describe('a root whose real path is a system or home directory', () => {
  let linkBase: string;
  beforeAll(() => {
    linkBase = realpathSync(mkdtempSync(join(tmpdir(), 'node-sysroot-')));
    symlinkSync('/', join(linkBase, 'disk'));
    symlinkSync('/etc', join(linkBase, 'etc-data'));
  });
  afterAll(() => rmSync(linkBase, { recursive: true, force: true }));

  it.each(['disk', 'etc-data'])('is refused on the node even though its configured spelling passed (%s)', async (name) => {
    const linkRoot = join(linkBase, name);
    const linked = parseStorageNodes({ nodes: [{ id: 'link-node', ssh: 'localhost', roots: { datasets: linkRoot } }] }).nodes[0];
    expect(linked).toBeDefined(); // the server cannot see where the link goes
    const t = new NodeTransport(new LocalPythonLauncher());
    const error = await t.call(linked, { op: 'list', root: linkRoot, rel: '' }).catch((e) => e);
    expect(error).toMatchObject({ statusCode: 403, code: 'ROOT_FORBIDDEN' });
    const probe = await t.call<{ roots: Array<{ exists: boolean; error?: string }> }>(linked, { op: 'probe', roots: linked.roots });
    expect(probe.roots[0]).toMatchObject({ exists: false, error: expect.stringMatching(/system or home/) });
    const scan = await t.call<{ items: unknown[]; errors: Array<{ error: string }> }>(linked, {
      op: 'scan', roots: linked.roots, targets: [{ root: 'datasets', rel: '', maxDepth: 1 }],
    });
    expect(scan.items).toEqual([]);
    expect(scan.errors[0].error).toMatch(/system or home/);
  });
});

describe('the read pool', () => {
  it('keeps its last slot for short reads: a stream may not take it, a short read may', async () => {
    const slots = new Slots(2);
    const firstStream = await slots.acquire(1000, undefined, 1);
    const secondStream = await slots.acquire(50, undefined, 1).catch((e) => e);
    expect(secondStream).toMatchObject({ statusCode: 503, code: 'STORAGE_NODE_BUSY' });
    const shortRead = await slots.acquire(50, undefined, 0);
    expect(slots.inUse).toBe(2);
    shortRead();
    firstStream();
    expect(slots.inUse).toBe(0);
  });

  it('hands a freed slot to the first waiter that may take it, a short read before a stream that may not', async () => {
    const slots = new Slots(2);
    const a = await slots.acquire(1000, undefined, 0);
    const b = await slots.acquire(1000, undefined, 0);
    const order: string[] = [];
    const stream = slots.acquire(1000, undefined, 1).then((release) => { order.push('stream'); return release; });
    const short = slots.acquire(1000, undefined, 0).then((release) => { order.push('short'); return release; });
    a(); // one slot free: the stream would take the last one, the short read may
    const releaseShort = await short;
    expect(order).toEqual(['short']);
    b();
    releaseShort();
    (await stream)();
    expect(order).toEqual(['short', 'stream']);
    expect(slots.inUse).toBe(0);
  });
});

describe('a stream that stops moving', () => {
  let bigRel: string;
  beforeAll(() => {
    bigRel = 'lab/big/blob.bin';
    write(bigRel, Buffer.alloc(8 * 1024 * 1024, 3));
  });

  /** Opens a stream nobody reads, and resolves with how it ended. */
  async function unread(t: NodeTransport, options: Parameters<NodeTransport['stream']>[2]): Promise<Error> {
    const body = await t.stream(node, { op: 'read', root, rel: bigRel }, options);
    return new Promise((resolve) => body.once('error', resolve));
  }

  async function slotsFreed(t: NodeTransport): Promise<void> {
    for (let i = 0; i < 100 && t.readSlots(node).inUse > 0; i += 1) await new Promise((r) => setTimeout(r, 20));
    expect(t.readSlots(node).inUse).toBe(0);
  }

  it('is ended after the idle timeout and gives its session back', async () => {
    const t = new NodeTransport(new LocalPythonLauncher());
    const error = await unread(t, { idleTimeoutMs: 300 });
    expect(error).toMatchObject({ statusCode: 504, code: 'STORAGE_NODE_TIMEOUT' });
    expect(error.message).toMatch(/moved no bytes/);
    await slotsFreed(t);
  });

  it('is ended at its total timeout, whatever its reader does', async () => {
    const t = new NodeTransport(new LocalPythonLauncher());
    const error = await unread(t, { idleTimeoutMs: 0, timeoutMs: 300 });
    expect(error).toMatchObject({ statusCode: 504, code: 'STORAGE_NODE_TIMEOUT' });
    expect(error.message).toMatch(/ran for/);
    await slotsFreed(t);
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

/** A launcher whose process streams until it is killed, then exits 255 like ssh does on SIGTERM. */
class FakeSshStream implements HelperLauncher {
  launches = 0;
  launch(): ChildProcess {
    this.launches += 1;
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    const stdout = new PassThrough();
    Object.assign(child, {
      stdin: new PassThrough(), stdout, stderr: new PassThrough(), exitCode: null, signalCode: null,
      kill: () => {
        setImmediate(() => {
          Object.assign(child, { exitCode: 255 });
          stdout.end();
          child.emit('close', 255, null);
        });
        return true;
      },
    });
    stdout.write(Buffer.alloc(1024, 1));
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

  it('does not take a stream its reader left for an unreachable node (ssh exits 255 on SIGTERM)', async () => {
    const launcher = new FakeSshStream();
    const t = new NodeTransport(launcher);
    const body = await t.stream(node, { op: 'read', root, rel: 'lab/lerobot/door_v3/meta/info.json' });
    body.once('error', () => undefined);
    body.destroy(); // the player seeked away or the tab closed
    for (let i = 0; i < 50 && t.readSlots(node).inUse > 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(t.readSlots(node).inUse).toBe(0);
    expect(t.link(node).state).not.toBe('unreachable');
    const next = await t.stream(node, { op: 'read', root, rel: 'lab/lerobot/door_v3/meta/info.json' });
    next.once('error', () => undefined);
    next.destroy();
    expect(launcher.launches).toBe(2); // the next request went to the node, not to an open breaker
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

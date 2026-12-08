/**
 * @file DgxRunnerClient.test.ts
 * @description The DGX runner client on the storage-node layer: which nodes run
 *   the runner, where a URI lives, the ssh call (storage-node options, constant
 *   remote command, arguments on stdin), the line protocol, and how it follows
 *   a job across lost connections and a server shutdown (with a fake ssh)
 * @feature training
 */

import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import type { ChildProcess, SpawnOptions } from 'child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseStorageNodes } from '../../../storage/nodes/nodeConfig.js';
import {
  DETACHED_STATUS,
  DgxRunnerClient,
  parseRunnerLine,
  runnerInput,
  type DgxRunnerEvent,
  type RunnerNode,
} from '../DgxRunnerClient.js';

const NODES = parseStorageNodes({
  nodes: [
    { id: 'gpu-node-1', ssh: 'gpu-node-1', roots: { datasets: '/home/u/datasets', runs: '/home/u/runs' }, runner: true },
    { id: 'gpu-node-2', ssh: { host: '10.0.0.12', user: 'robot' }, roots: { data: '/data/lab' }, runner: { bin: '/opt/rms/bin/rms-dgx' } },
    { id: 'storage-only', ssh: 'nas', roots: { datasets: '/srv/datasets' } },
  ],
}).nodes;
const NODE = NODES[0] as RunnerNode;

describe('parseRunnerLine', () => {
  it('reads JSON event lines and ignores everything else', () => {
    expect(parseRunnerLine('{"type":"progress","progress":40}')).toEqual({ type: 'progress', progress: 40 });
    expect(parseRunnerLine('Warning: Permanently added host')).toBeNull();
    expect(parseRunnerLine('{"no":"type"}')).toBeNull();
    expect(parseRunnerLine('{broken')).toBeNull();
  });
});

describe('DgxRunnerClient', () => {
  it('is off when no storage node declares a runner', () => {
    const client = new DgxRunnerClient(() => [NODES[2]]);
    expect(client.isConfigured()).toBe(false);
    expect(client.collectNode()).toBeNull();
  });

  it('runs on the storage nodes that declare a runner; collect goes to the first', () => {
    const client = new DgxRunnerClient(() => NODES);
    expect(client.runnerNodes().map((n) => n.id)).toEqual(['gpu-node-1', 'gpu-node-2']);
    expect(client.collectNode()?.id).toBe('gpu-node-1');
  });

  it('places a dgx://<node>/<root>/<rel> URI on its runner node, or says why not', () => {
    const client = new DgxRunnerClient(() => NODES);
    const found = client.locate('dgx://gpu-node-2/data/rms/train/x/final');
    expect(found).toMatchObject({ node: { id: 'gpu-node-2' }, location: { nodeId: 'gpu-node-2', root: 'data', rel: 'rms/train/x/final' } });
    expect(client.locate('dgx://storage-only/datasets/x')).toMatch(/has no DGX runner/);
    expect(client.locate('dgx://elsewhere/datasets/x')).toMatch(/elsewhere/);
    expect(client.locate('dgx://gpu-node-1/nope/x')).toMatch(/nope/);
    expect(client.locate('s3://bucket/x')).toMatch(/not on a storage node/);
  });

  it("calls ssh with the storage node's options and the constant remote command <bin> -", () => {
    const client = new DgxRunnerClient(() => NODES);
    const args = client.sshArgs(NODES[1] as RunnerNode);
    expect(args).toEqual(expect.arrayContaining(['BatchMode=yes', 'ClearAllForwardings=yes', 'ControlMaster=no']));
    expect(args.slice(args.indexOf('--'))).toEqual(['--', 'robot@10.0.0.12', '/opt/rms/bin/rms-dgx -']);
  });

  it('sends the arguments as one JSON line, so nothing reaches a shell', () => {
    expect(runnerInput(['start', 'collect', '--name', "a b'; rm -rf ~"])).toBe(
      '["start","collect","--name","a b\'; rm -rf ~"]\n'
    );
  });
});

// ---------------------------------------------------------------------------
// Following a job: a fake ssh the test drives line by line
// ---------------------------------------------------------------------------

class FakeSsh extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  signals: string[] = [];
  input = '';

  constructor() {
    super();
    this.stdin.on('data', (chunk: Buffer) => (this.input += chunk.toString()));
  }

  kill(signal = 'SIGTERM'): boolean {
    this.signals.push(signal);
    return true;
  }

  say(event: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(event)}\n`);
  }

  /** The connection ends (ssh exits) — with a result line before it or not. */
  hangUp(code: number | null, stderr = '', signal: string | null = null): void {
    if (stderr) this.stderr.write(`${stderr}\n`);
    this.stdout.end();
    this.stderr.end();
    setTimeout(() => this.emit('close', code, signal), 5);
  }
}

function fakeSshFactory(options: { failSpawn?: boolean } = {}) {
  const calls: Array<{ args: string[]; options: SpawnOptions }> = [];
  const children: FakeSsh[] = [];
  const spawn = (_cmd: string, args: string[], spawnOptions: SpawnOptions): ChildProcess => {
    calls.push({ args, options: spawnOptions });
    const child = new FakeSsh();
    children.push(child);
    if (options.failSpawn) setTimeout(() => child.emit('error', new Error('spawn ssh ENOENT')), 1);
    return child as unknown as ChildProcess;
  };
  return { spawn, calls, children };
}

async function nth<T>(list: T[], n: number): Promise<T> {
  await vi.waitFor(() => expect(list.length).toBeGreaterThan(n), { timeout: 2000, interval: 2 });
  return list[n];
}

describe('DgxRunnerClient.startFollow', () => {
  const ENV = () => NODES;
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  afterEach(() => warn.mockClear());

  it('re-attaches with the same job id after a lost connection and ends with the result', async () => {
    const ssh = fakeSshFactory();
    const client = new DgxRunnerClient(ENV, ssh.spawn, [1, 1]);
    const events: DgxRunnerEvent[] = [];
    const handle = client.startFollow(NODE, 'eval', 'job-7', ['--starts', '4'], (e) => events.push(e));

    const first = await nth(ssh.children, 0);
    first.say({ type: 'progress', progress: 10 });
    first.hangUp(255, 'Connection to gpu-node-1 closed by remote host.');
    const second = await nth(ssh.children, 1);
    second.say({ type: 'progress', progress: 40 });
    second.say({ type: 'result', status: 'completed', metrics: { successRate: 0.5 } });
    second.hangUp(0);

    const result = await handle.done;
    expect(result).toMatchObject({ type: 'result', status: 'completed', metrics: { successRate: 0.5 } });
    expect(events.filter((e) => e.type === 'progress').map((e) => e.progress)).toEqual([10, 40]);
    expect(ssh.calls).toHaveLength(2);
    expect(ssh.calls[1].args).toEqual(ssh.calls[0].args);
    expect(ssh.calls[0].args.at(-1)).toBe('~/rms/bin/rms-dgx -');
    expect(ssh.children[0].input).toBe('["start","eval","--job","job-7","--follow","--starts","4"]\n');
    expect(ssh.children[1].input).toBe(ssh.children[0].input);
    // Its own process group: a Ctrl-C to the server's terminal does not cut the connection.
    expect(ssh.calls[0].options.detached).toBe(true);
  });

  it('fails the job only once every re-attach attempt is used up', async () => {
    const ssh = fakeSshFactory();
    const client = new DgxRunnerClient(ENV, ssh.spawn, [1, 1]);
    const handle = client.startFollow(NODE, 'collect', 'job-8', [], () => {});
    for (let i = 0; i < 3; i++) (await nth(ssh.children, i)).hangUp(255, 'ssh: connect to host gpu-node-1 port 22: No route to host');

    const result = await handle.done;
    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/could not re-attach after 2 attempts/);
    expect(result.error).toMatch(/No route to host/);
    expect(ssh.calls).toHaveLength(3);
  });

  it('starts counting again after an attempt that got through', async () => {
    const ssh = fakeSshFactory();
    const client = new DgxRunnerClient(ENV, ssh.spawn, [1]);
    const handle = client.startFollow(NODE, 'eval', 'job-9', [], () => {});
    for (let i = 0; i < 3; i++) {
      const child = await nth(ssh.children, i);
      child.say({ type: 'progress', progress: 10 * (i + 1) });
      child.hangUp(255);
    }
    const last = await nth(ssh.children, 3);
    last.say({ type: 'result', status: 'completed' });
    last.hangUp(0);
    expect((await handle.done).status).toBe('completed');
  });

  it('reports nothing for a connection that ends while the server shuts down', async () => {
    const ssh = fakeSshFactory();
    const client = new DgxRunnerClient(ENV, ssh.spawn, [1, 1]);
    const handle = client.startFollow(NODE, 'eval', 'job-10', [], () => {});
    const child = await nth(ssh.children, 0);

    client.shutdown();
    child.hangUp(255);

    expect(await handle.done).toEqual({ type: 'result', status: DETACHED_STATUS });
    expect(child.signals).toEqual(['SIGTERM']); // no orphaned ssh after the server is gone
    await new Promise((r) => setTimeout(r, 20));
    expect(ssh.calls).toHaveLength(1); // and no re-attach either
  });

  it('also stays quiet when the connection drops first and the shutdown comes during the wait', async () => {
    const ssh = fakeSshFactory();
    const client = new DgxRunnerClient(ENV, ssh.spawn, [50]);
    const handle = client.startFollow(NODE, 'eval', 'job-11', [], () => {});
    (await nth(ssh.children, 0)).hangUp(255);
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    client.shutdown();
    expect((await handle.done).status).toBe(DETACHED_STATUS);
    await new Promise((r) => setTimeout(r, 80));
    expect(ssh.calls).toHaveLength(1);
  });

  it('stops following on stop() without re-attaching', async () => {
    const ssh = fakeSshFactory();
    const client = new DgxRunnerClient(ENV, ssh.spawn, [1, 1]);
    const handle = client.startFollow(NODE, 'eval', 'job-12', [], () => {});
    const child = await nth(ssh.children, 0);
    handle.stop();
    child.hangUp(143);
    expect((await handle.done).status).toBe(DETACHED_STATUS);
    await new Promise((r) => setTimeout(r, 20));
    expect(ssh.calls).toHaveLength(1);
  });

  it.each([
    [127, 'bash: line 1: /home/u/rms/bin/rms-dgx: No such file or directory', /exit 127: is ~\/rms\/bin\/rms-dgx installed there\?.*No such file/],
    [2, 'rms-dgx: error: invalid choice: \'-\'', /exit 2\).*invalid choice/],
    [1, 'Traceback (most recent call last): FileNotFoundError: tmux', /exit 1\).*FileNotFoundError: tmux/],
  ])('fails at once when the runner itself exits %i without a result', async (code, stderr, message) => {
    const ssh = fakeSshFactory();
    const client = new DgxRunnerClient(ENV, ssh.spawn, [1, 1]);
    const handle = client.startFollow(NODE, 'eval', 'job-15', [], () => {});
    (await nth(ssh.children, 0)).hangUp(code, stderr);
    const result = await handle.done;
    expect(result.status).toBe('failed');
    expect(result.error).toMatch(message);
    expect(result.error).not.toMatch(/re-attach/);
    await new Promise((r) => setTimeout(r, 20));
    expect(ssh.calls).toHaveLength(1);
  });

  it('re-attaches when ssh was killed by a signal', async () => {
    const ssh = fakeSshFactory();
    const client = new DgxRunnerClient(ENV, ssh.spawn, [1]);
    const handle = client.startFollow(NODE, 'eval', 'job-16', [], () => {});
    (await nth(ssh.children, 0)).hangUp(null, '', 'SIGKILL');
    const second = await nth(ssh.children, 1);
    second.say({ type: 'result', status: 'completed' });
    second.hangUp(0);
    expect((await handle.done).status).toBe('completed');
  });

  it('does not retry when ssh cannot be started at all', async () => {
    const ssh = fakeSshFactory({ failSpawn: true });
    const client = new DgxRunnerClient(ENV, ssh.spawn, [1, 1]);
    const result = await client.startFollow(NODE, 'eval', 'job-13', [], () => {}).done;
    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/ssh spawn error: spawn ssh ENOENT/);
    expect(ssh.calls).toHaveLength(1);
  });
});

describe('DgxRunnerClient.cancel', () => {
  it('runs cancel on the node the job runs on', async () => {
    const ssh = fakeSshFactory();
    const client = new DgxRunnerClient(() => NODES, ssh.spawn, [1]);
    const done = client.cancel(NODES[1] as RunnerNode, 'collect', 'job-14');
    const child = await nth(ssh.children, 0);
    child.hangUp(0);
    await done;
    expect(ssh.calls[0].args.slice(-2)).toEqual(['robot@10.0.0.12', '/opt/rms/bin/rms-dgx -']);
    expect(child.input).toBe('["cancel","collect","--job","job-14"]\n');
  });
});

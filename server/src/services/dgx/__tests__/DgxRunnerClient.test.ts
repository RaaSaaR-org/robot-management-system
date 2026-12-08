/**
 * @file DgxRunnerClient.test.ts
 * @description The SSH command line, URI parsing and line protocol of the DGX
 *   runner client, and how it follows a job across lost connections and a
 *   server shutdown (with a fake ssh)
 * @feature training
 */

import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import type { ChildProcess, SpawnOptions } from 'child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DETACHED_STATUS,
  DgxRunnerClient,
  parseDgxUri,
  parseRunnerLine,
  shellQuote,
  type DgxRunnerEvent,
} from '../DgxRunnerClient.js';

describe('shellQuote', () => {
  it('leaves plain words alone and single-quotes everything else', () => {
    expect(shellQuote('dgx://gpu-node-1/home/u/runs/rms/x/final')).toBe('dgx://gpu-node-1/home/u/runs/rms/x/final');
    expect(shellQuote('a b')).toBe("'a b'");
    expect(shellQuote("it's; rm -rf /")).toBe(`'it'\\''s; rm -rf /'`);
    expect(shellQuote('$(id)')).toBe("'$(id)'");
  });
});

describe('parseDgxUri', () => {
  it('splits node and absolute path', () => {
    expect(parseDgxUri('dgx://gpu-node-1/home/u/datasets/x')).toEqual({ node: 'gpu-node-1', path: '/home/u/datasets/x' });
  });

  it('rejects other schemes, missing paths and traversal', () => {
    expect(parseDgxUri('s3://bucket/x')).toBeNull();
    expect(parseDgxUri('dgx://gpu-node-1')).toBeNull();
    expect(parseDgxUri('dgx:///abs')).toBeNull();
    expect(parseDgxUri('dgx://n/home/../etc/passwd')).toBeNull();
    expect(parseDgxUri(null)).toBeNull();
  });
});

describe('parseRunnerLine', () => {
  it('reads JSON event lines and ignores everything else', () => {
    expect(parseRunnerLine('{"type":"progress","progress":40}')).toEqual({ type: 'progress', progress: 40 });
    expect(parseRunnerLine('Warning: Permanently added host')).toBeNull();
    expect(parseRunnerLine('{"no":"type"}')).toBeNull();
    expect(parseRunnerLine('{broken')).toBeNull();
  });
});

describe('DgxRunnerClient', () => {
  it('is off without DGX_RUNNER_HOST and refuses to build a command', () => {
    const client = new DgxRunnerClient({});
    expect(client.isConfigured()).toBe(false);
    expect(() => client.sshArgs(['info'])).toThrow(/not configured/);
  });

  it('builds a non-interactive ssh call with quoted runner args', () => {
    const client = new DgxRunnerClient({ DGX_RUNNER_HOST: 'gpu-node-1' });
    const args = client.sshArgs(['start', 'collect', '--job', 'j1', '--name', 'a b']);
    expect(args).toContain('BatchMode=yes');
    expect(args[args.length - 2]).toBe('gpu-node-1');
    expect(args[args.length - 1]).toBe("~/rms/bin/rms-dgx start collect --job j1 --name 'a b'");
  });

  it('owns only URIs of its own node (DGX_RUNNER_NODE, else the host)', () => {
    const client = new DgxRunnerClient({ DGX_RUNNER_HOST: 'dgx-alias', DGX_RUNNER_NODE: 'gpu-node-1' });
    expect(client.ownsUri('dgx://gpu-node-1/home/u/runs/rms/x/final')).toBe(true);
    expect(client.ownsUri('dgx://dgx-alias/home/u/x')).toBe(false);
    expect(client.ownsUri('/local/path')).toBe(false);
    expect(new DgxRunnerClient({ DGX_RUNNER_HOST: 'h' }).ownsUri('dgx://h/x')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Following a job: a fake ssh the test drives line by line
// ---------------------------------------------------------------------------

class FakeSsh extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  signals: string[] = [];

  kill(signal = 'SIGTERM'): boolean {
    this.signals.push(signal);
    return true;
  }

  say(event: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(event)}\n`);
  }

  /** The connection ends (ssh exits) — with a result line before it or not. */
  hangUp(code: number, stderr = ''): void {
    if (stderr) this.stderr.write(`${stderr}\n`);
    this.stdout.end();
    this.stderr.end();
    setTimeout(() => this.emit('close', code), 5);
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
  const ENV = { DGX_RUNNER_HOST: 'gpu-node-1' };
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  afterEach(() => warn.mockClear());

  it('re-attaches with the same job id after a lost connection and ends with the result', async () => {
    const ssh = fakeSshFactory();
    const client = new DgxRunnerClient(ENV, ssh.spawn, [1, 1]);
    const events: DgxRunnerEvent[] = [];
    const handle = client.startFollow('eval', 'job-7', ['--starts', '4'], (e) => events.push(e));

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
    expect(ssh.calls[0].args.at(-1)).toBe('~/rms/bin/rms-dgx start eval --job job-7 --follow --starts 4');
    // Its own process group: a Ctrl-C to the server's terminal does not cut the connection.
    expect(ssh.calls[0].options.detached).toBe(true);
  });

  it('fails the job only once every re-attach attempt is used up', async () => {
    const ssh = fakeSshFactory();
    const client = new DgxRunnerClient(ENV, ssh.spawn, [1, 1]);
    const handle = client.startFollow('collect', 'job-8', [], () => {});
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
    const handle = client.startFollow('eval', 'job-9', [], () => {});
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
    const handle = client.startFollow('eval', 'job-10', [], () => {});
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
    const handle = client.startFollow('eval', 'job-11', [], () => {});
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
    const handle = client.startFollow('eval', 'job-12', [], () => {});
    const child = await nth(ssh.children, 0);
    handle.stop();
    child.hangUp(143);
    expect((await handle.done).status).toBe(DETACHED_STATUS);
    await new Promise((r) => setTimeout(r, 20));
    expect(ssh.calls).toHaveLength(1);
  });

  it('does not retry when ssh cannot be started at all', async () => {
    const ssh = fakeSshFactory({ failSpawn: true });
    const client = new DgxRunnerClient(ENV, ssh.spawn, [1, 1]);
    const result = await client.startFollow('eval', 'job-13', [], () => {}).done;
    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/ssh spawn error: spawn ssh ENOENT/);
    expect(ssh.calls).toHaveLength(1);
  });
});

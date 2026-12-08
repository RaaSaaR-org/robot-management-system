/**
 * @file DgxRunnerClient.test.ts
 * @description The SSH command line, URI parsing and line protocol of the DGX runner client
 * @feature training
 */

import { describe, expect, it } from 'vitest';
import {
  DgxRunnerClient,
  parseDgxUri,
  parseRunnerLine,
  shellQuote,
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

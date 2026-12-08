/**
 * @file DgxRunnerClient.ts
 * @description Drives the NeoDEM runner (`dgx-runner/rms_dgx.py`, installed as
 *   `~/rms/bin/rms-dgx`) on a DGX node over SSH. The node opens no port: the
 *   server runs `ssh <host> rms-dgx start <kind> --follow …` and reads one JSON
 *   object per stdout line (`progress` … `result`). Files on the node are named
 *   `dgx://<node>/<absolute path>`; the runner only serves files under its own
 *   data and runs roots.
 *
 *   Enabled by `DGX_RUNNER_HOST` (an ssh host alias with key auth, e.g.
 *   `gpu-node-1`). `DGX_RUNNER_NODE` is the node name inside URIs (defaults to
 *   the host), `DGX_RUNNER_BIN` the runner path on the node.
 * @feature training
 */

import { spawn, type ChildProcess } from 'child_process';
import { createWriteStream } from 'fs';
import { createInterface } from 'readline';

export type DgxJobKind = 'collect' | 'eval';

/** One line the runner prints while following a job. */
export interface DgxRunnerEvent {
  type: 'progress' | 'result' | 'started' | 'cancelled' | 'status' | 'info';
  status?: string;
  phase?: string;
  progress?: number;
  error?: string | null;
  [key: string]: unknown;
}

export interface DgxRunHandle {
  child: ChildProcess;
  /** Resolves with the final `result` event (or a synthesized failure). */
  done: Promise<DgxRunnerEvent>;
}

/** Quote one argument for the remote POSIX shell ssh hands the command to. */
export function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** Parse `dgx://<node>/<abs path>` → `{ node, path }`, or null. */
export function parseDgxUri(uri: string | null | undefined): { node: string; path: string } | null {
  if (!uri || !uri.startsWith('dgx://')) return null;
  const rest = uri.slice('dgx://'.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return null;
  const node = rest.slice(0, slash);
  const path = rest.slice(slash);
  if (path.includes('/../') || path.endsWith('/..')) return null;
  return { node, path };
}

/** Parse one stdout line of the runner; non-JSON lines are ignored (null). */
export function parseRunnerLine(line: string): DgxRunnerEvent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const obj = JSON.parse(trimmed) as DgxRunnerEvent;
    return obj && typeof obj.type === 'string' ? obj : null;
  } catch {
    return null;
  }
}

export class DgxRunnerClient {
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  get host(): string | undefined {
    return this.env.DGX_RUNNER_HOST || undefined;
  }

  get node(): string | undefined {
    return this.env.DGX_RUNNER_NODE || this.host;
  }

  isConfigured(): boolean {
    return Boolean(this.host);
  }

  /** True when `uri` names a file on this server's DGX node. */
  ownsUri(uri: string | null | undefined): boolean {
    const parsed = parseDgxUri(uri);
    return Boolean(parsed && this.node && parsed.node === this.node);
  }

  private get bin(): string {
    return this.env.DGX_RUNNER_BIN || '~/rms/bin/rms-dgx';
  }

  /** The ssh argv for one runner invocation (exported shape for tests). */
  sshArgs(runnerArgs: string[]): string[] {
    if (!this.host) throw new Error('DGX runner is not configured (DGX_RUNNER_HOST)');
    // The bin path keeps its ~ unquoted so the remote shell expands it.
    const remote = [this.bin, ...runnerArgs.map(shellQuote)].join(' ');
    return [
      '-o', 'BatchMode=yes',
      '-o', 'ServerAliveInterval=30',
      '-o', 'ServerAliveCountMax=6',
      '-o', 'ConnectTimeout=30',
      this.host,
      remote,
    ];
  }

  /**
   * Start (or re-attach to) a job and follow it to the end. `onEvent` sees
   * every progress line; `done` resolves with the result line. A broken SSH
   * connection resolves as a failure; the job itself keeps running on the node
   * (tmux), so a later `start` with the same id re-attaches.
   */
  startFollow(
    kind: DgxJobKind,
    jobId: string,
    args: string[],
    onEvent: (event: DgxRunnerEvent) => void
  ): DgxRunHandle {
    const child = spawn('ssh', this.sshArgs(['start', kind, '--job', jobId, '--follow', ...args]), {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stderrTail: string[] = [];
    let result: DgxRunnerEvent | null = null;
    const done = new Promise<DgxRunnerEvent>((resolve) => {
      if (child.stdout) {
        createInterface({ input: child.stdout }).on('line', (line) => {
          const event = parseRunnerLine(line);
          if (!event) return;
          if (event.type === 'result') result = event;
          try {
            onEvent(event);
          } catch {
            /* a listener must never break the stream */
          }
        });
      }
      if (child.stderr) {
        createInterface({ input: child.stderr }).on('line', (line) => {
          const t = line.trim();
          if (!t) return;
          stderrTail.push(t);
          if (stderrTail.length > 20) stderrTail.shift();
        });
      }
      child.on('error', (err) =>
        resolve({ type: 'result', status: 'failed', error: `ssh spawn error: ${err.message}` })
      );
      child.on('close', (code) => {
        if (result) return resolve(result);
        const detail = stderrTail.slice(-3).join(' | ') || `exit ${code ?? '?'}`;
        resolve({ type: 'result', status: 'failed', error: `DGX runner connection ended: ${detail}` });
      });
    });
    return { child, done };
  }

  /** Stop a job on the node (tmux session + its rms-* containers). */
  cancel(kind: DgxJobKind, jobId: string): Promise<void> {
    return new Promise((resolve) => {
      const child = spawn('ssh', this.sshArgs(['cancel', kind, '--job', jobId]), { stdio: 'ignore' });
      child.on('close', () => resolve());
      child.on('error', () => resolve());
    });
  }

  /** Copy one file from the node (must be under the runner's roots) to `dest`. */
  fetchFile(uri: string, dest: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn('ssh', this.sshArgs(['fetch', uri]), { stdio: ['ignore', 'pipe', 'pipe'] });
      const out = createWriteStream(dest);
      child.stdout?.pipe(out);
      let err = '';
      child.stderr?.on('data', (c: Buffer) => {
        err += c.toString();
      });
      child.on('error', reject);
      child.on('close', (code) => {
        out.close();
        if (code === 0) resolve();
        else reject(new Error(`fetch ${uri} failed (exit ${code}) ${err.slice(-200)}`));
      });
    });
  }

  /** The node's health line (`rms-dgx info`), or null when unreachable. */
  info(timeoutMs = 20_000): Promise<DgxRunnerEvent | null> {
    if (!this.isConfigured()) return Promise.resolve(null);
    return new Promise((resolve) => {
      const child = spawn('ssh', this.sshArgs(['info']), { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
      child.stdout?.on('data', (c: Buffer) => {
        out += c.toString();
      });
      child.on('error', () => resolve(null));
      child.on('close', () => {
        clearTimeout(timer);
        const line = out.split('\n').map(parseRunnerLine).find((e) => e?.type === 'info');
        resolve(line ?? null);
      });
    });
  }
}

export const dgxRunnerClient = new DgxRunnerClient();

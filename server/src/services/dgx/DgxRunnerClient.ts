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
 *
 *   A job runs detached on the node (tmux), so a lost SSH connection is not a
 *   failed job: `startFollow` starts the same job id again with bounded backoff
 *   and the runner re-attaches (or replays the result of a job that ended
 *   meanwhile). ssh runs in its own process group, so a Ctrl-C meant for the
 *   server does not cut it, and `shutdown()` makes the server stop following
 *   without reporting anything — the job is still running on the node.
 * @feature training
 */

import { spawn as spawnProcess, type ChildProcess, type SpawnOptions } from 'child_process';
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
  /** The ssh process of the current attempt (a new one after every re-attach). */
  readonly child: ChildProcess | null;
  /**
   * Resolves with the final `result` event, a synthesized failure once
   * re-attaching gave up, or `DETACHED` after `stop()` / `shutdown()`.
   */
  done: Promise<DgxRunnerEvent>;
  /** Stop following (the job keeps running on the node; cancel it separately). */
  stop(): void;
}

/**
 * `done` of a run the server stopped following — cancelled here, or the server
 * is shutting down. Not a result: the caller records nothing.
 */
export const DETACHED_STATUS = 'detached';

/** Waits between re-attach attempts after a lost connection: ~10 minutes in all. */
export const DEFAULT_REATTACH_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 180_000, 180_000];

export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

/** How one ssh attempt ended. */
interface AttemptOutcome {
  result: DgxRunnerEvent | null;
  /** The runner printed at least one event, i.e. the connection worked. */
  sawEvent: boolean;
  /** ssh could not be started at all — retrying cannot help. */
  spawnError: string | null;
  detail: string;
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
  private shuttingDown = false;
  private readonly live = new Set<DgxRunHandle>();

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly spawn: SpawnFn = spawnProcess as SpawnFn,
    private readonly reattachDelaysMs: readonly number[] = DEFAULT_REATTACH_DELAYS_MS
  ) {}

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
   * every progress line; `done` resolves with the result line.
   *
   * When the connection ends without a result (network drop, sshd restart,
   * node reboot) the same `start --job <id>` is run again after the
   * next delay of `reattachDelaysMs`; the runner re-attaches to the running job
   * or replays the result of one that ended. An attempt that delivered any line
   * resets the count. Only when every delay is used up does `done` resolve as a
   * failure. After `stop()` or `shutdown()` it resolves as `DETACHED_STATUS`.
   */
  startFollow(
    kind: DgxJobKind,
    jobId: string,
    args: string[],
    onEvent: (event: DgxRunnerEvent) => void
  ): DgxRunHandle {
    const runnerArgs = ['start', kind, '--job', jobId, '--follow', ...args];
    let current: ChildProcess | null = null;
    let timer: NodeJS.Timeout | null = null;
    let stopped = false;
    let settled = false;
    let failures = 0;
    let resolveDone!: (event: DgxRunnerEvent) => void;
    const done = new Promise<DgxRunnerEvent>((resolve) => {
      resolveDone = resolve;
    });

    const handle: DgxRunHandle = {
      get child() {
        return current;
      },
      done,
      stop: () => {
        if (stopped) return;
        stopped = true;
        if (timer) clearTimeout(timer);
        current?.kill('SIGTERM');
        finish({ type: 'result', status: DETACHED_STATUS });
      },
    };
    const finish = (event: DgxRunnerEvent) => {
      if (settled) return;
      settled = true;
      this.live.delete(handle);
      resolveDone(event);
    };
    const detachedNow = () => stopped || this.shuttingDown;

    const attempt = () => {
      timer = null;
      if (detachedNow()) return finish({ type: 'result', status: DETACHED_STATUS });
      const run = this.followOnce(runnerArgs, onEvent);
      current = run.child;
      void run.outcome.then((outcome) => {
        if (outcome.result) return finish(outcome.result);
        if (detachedNow()) return finish({ type: 'result', status: DETACHED_STATUS });
        if (outcome.spawnError) {
          return finish({ type: 'result', status: 'failed', error: `ssh spawn error: ${outcome.spawnError}` });
        }
        if (outcome.sawEvent) failures = 0;
        if (failures >= this.reattachDelaysMs.length) {
          return finish({
            type: 'result',
            status: 'failed',
            error:
              `Lost the connection to the DGX node and could not re-attach after ${failures} attempts ` +
              `(${outcome.detail}); the job may still be running there`,
          });
        }
        const delay = this.reattachDelaysMs[failures++];
        console.warn(
          `[DgxRunnerClient] ${kind} job ${jobId}: connection ended (${outcome.detail}); ` +
            `re-attaching in ${Math.round(delay / 1000)} s (attempt ${failures}/${this.reattachDelaysMs.length})`
        );
        timer = setTimeout(attempt, delay);
        timer.unref?.();
      });
    };

    this.live.add(handle);
    attempt();
    return handle;
  }

  /**
   * The server is going down: stop following every job without reporting
   * anything (they keep running on the node and are re-attached on the next
   * start), and end the ssh processes, which run in their own process group
   * and would otherwise outlive the server.
   */
  shutdown(): void {
    this.shuttingDown = true;
    for (const handle of [...this.live]) handle.stop();
  }

  /** One ssh call of `rms-dgx start … --follow`, read to its end. */
  private followOnce(
    runnerArgs: string[],
    onEvent: (event: DgxRunnerEvent) => void
  ): { child: ChildProcess; outcome: Promise<AttemptOutcome> } {
    // detached: its own process group, so a terminal's Ctrl-C (SIGINT to the
    // server's foreground group) does not drop the connection before the
    // server has decided to stop following.
    const child = this.spawn('ssh', this.sshArgs(runnerArgs), {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    const stderrTail: string[] = [];
    let result: DgxRunnerEvent | null = null;
    let sawEvent = false;
    const outcome = new Promise<AttemptOutcome>((resolve) => {
      let ended = false;
      const end = (o: AttemptOutcome) => {
        if (ended) return;
        ended = true;
        resolve(o);
      };
      if (child.stdout) {
        createInterface({ input: child.stdout }).on('line', (line) => {
          const event = parseRunnerLine(line);
          if (!event) return;
          sawEvent = true;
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
        end({ result: null, sawEvent, spawnError: err.message, detail: `ssh spawn error: ${err.message}` })
      );
      child.on('close', (code) =>
        end({
          result,
          sawEvent,
          spawnError: null,
          detail: stderrTail.slice(-3).join(' | ') || `ssh exit ${code ?? '?'}`,
        })
      );
    });
    return { child, outcome };
  }

  /** Stop a job on the node (tmux session + its rms-* containers). */
  cancel(kind: DgxJobKind, jobId: string): Promise<void> {
    return new Promise((resolve) => {
      const child = this.spawn('ssh', this.sshArgs(['cancel', kind, '--job', jobId]), { stdio: 'ignore' });
      child.on('close', () => resolve());
      child.on('error', () => resolve());
    });
  }

  /** Copy one file from the node (must be under the runner's roots) to `dest`. */
  fetchFile(uri: string, dest: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = this.spawn('ssh', this.sshArgs(['fetch', uri]), { stdio: ['ignore', 'pipe', 'pipe'] });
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
      const child = this.spawn('ssh', this.sshArgs(['info']), { stdio: ['ignore', 'pipe', 'ignore'] });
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

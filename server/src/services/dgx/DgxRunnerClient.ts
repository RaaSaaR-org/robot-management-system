/**
 * @file DgxRunnerClient.ts
 * @description Drives the NeoDEM runner (`dgx-runner/rms_dgx.py`) on a storage
 *   node that declares `runner` in the storage-node config (TASK-515). The node
 *   opens no port: the server runs `ssh <node> <runner bin> -` with the
 *   storage nodes' own ssh options (`nodeTransport.sshArgs`), writes the
 *   runner's arguments to its stdin as one JSON line, and reads one JSON object
 *   per stdout line (`progress` … `result`). The runner reports every file as a
 *   `dgx://<node>/<root>/<rel>` location (`nodeUri.ts`), which the storage
 *   node layer reads.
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
import { createInterface } from 'readline';
import type { StorageNodeConfig } from '../../storage/nodes/nodeConfig.js';
import { sshArgs } from '../../storage/nodes/nodeTransport.js';
import { parseNodeStoragePath, type NodeLocation } from '../../storage/nodes/nodeUri.js';
import { storageNodeService } from '../StorageNodeService.js';

export type DgxJobKind = 'collect' | 'eval';

/** A storage node with the runner installed. */
export type RunnerNode = StorageNodeConfig & { runner: NonNullable<StorageNodeConfig['runner']> };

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
  /**
   * The connection itself ended: ssh exits 255 for its own errors (and for a
   * remote side that died of a signal), or ssh was killed. Any other exit is
   * the runner's own answer — not installed (127), an old runner without `-`
   * (2), a crash (1) — and starting it again cannot help.
   */
  connectionLost: boolean;
  exitCode: number | null;
  detail: string;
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
    private readonly nodes: () => readonly StorageNodeConfig[] = () => storageNodeService.nodes,
    private readonly spawn: SpawnFn = spawnProcess as SpawnFn,
    private readonly reattachDelaysMs: readonly number[] = DEFAULT_REATTACH_DELAYS_MS
  ) {}

  /** The storage nodes that run the runner, in config order. */
  runnerNodes(): RunnerNode[] {
    return this.nodes().filter((n): n is RunnerNode => Boolean(n.runner));
  }

  /** True when at least one storage node declares a runner. */
  isConfigured(): boolean {
    return this.runnerNodes().length > 0;
  }

  /** Where a collect job runs: the first node in the storage-node config that has a runner. */
  collectNode(): RunnerNode | null {
    return this.runnerNodes()[0] ?? null;
  }

  /**
   * The runner node and location of a `dgx://<node>/<root>/<rel>` URI (e.g. a
   * model's checkpoint), or why it cannot be used there.
   */
  locate(uri: string | null | undefined): { node: RunnerNode; location: NodeLocation } | string {
    const parsed = parseNodeStoragePath(uri, this.nodes());
    if (parsed === null) return `${uri ?? 'nothing'} is not on a storage node`;
    if (typeof parsed === 'string') return parsed;
    const node = this.runnerNodes().find((n) => n.id === parsed.nodeId);
    if (!node) return `storage node "${parsed.nodeId}" has no DGX runner (runner: in the storage-node config)`;
    return { node, location: parsed };
  }

  /**
   * The ssh argv for one runner call: the storage nodes' options, its own
   * connection (a follow holds its session for hours, and the node's shared
   * connection sizes its session pools for file reads), and the constant
   * remote command `<bin> -` — the arguments go to stdin (`runnerInput`).
   */
  sshArgs(node: RunnerNode): string[] {
    return sshArgs(node, { controlDir: null, connectTimeoutS: 30, remoteCommand: `${node.runner.bin} -` });
  }

  /**
   * Start (or re-attach to) a job and follow it to the end. `onEvent` sees
   * every progress line; `done` resolves with the result line.
   *
   * When the connection ends without a result (ssh exit 255 or a signal:
   * network drop, sshd restart, node reboot) the same `start --job <id>` is
   * run again after the next delay of `reattachDelaysMs`; the runner
   * re-attaches to the running job or replays the result of one that ended. An
   * attempt that delivered any line resets the count. Only when every delay is
   * used up does `done` resolve as a failure. Any other exit without a result
   * is the runner failing, which no retry fixes: `done` fails at once with its
   * stderr. After `stop()` or `shutdown()` it resolves as `DETACHED_STATUS`.
   */
  startFollow(
    node: RunnerNode,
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
      const run = this.followOnce(node, runnerArgs, onEvent);
      current = run.child;
      void run.outcome.then((outcome) => {
        if (outcome.result) return finish(outcome.result);
        if (detachedNow()) return finish({ type: 'result', status: DETACHED_STATUS });
        if (outcome.spawnError) {
          return finish({ type: 'result', status: 'failed', error: `ssh spawn error: ${outcome.spawnError}` });
        }
        if (!outcome.connectionLost) {
          return finish({
            type: 'result',
            status: 'failed',
            error:
              `The DGX runner on ${node.id} ended without a result (exit ${outcome.exitCode ?? '?'}` +
              `${outcome.exitCode === 127 ? `: is ${node.runner.bin} installed there?` : ''}): ${outcome.detail}`,
          });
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
    node: RunnerNode,
    runnerArgs: string[],
    onEvent: (event: DgxRunnerEvent) => void
  ): { child: ChildProcess; outcome: Promise<AttemptOutcome> } {
    // detached: its own process group, so a terminal's Ctrl-C (SIGINT to the
    // server's foreground group) does not drop the connection before the
    // server has decided to stop following.
    const child = this.run(node, runnerArgs, { detached: true });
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
        end({
          result: null,
          sawEvent,
          spawnError: err.message,
          connectionLost: false,
          exitCode: null,
          detail: `ssh spawn error: ${err.message}`,
        })
      );
      child.on('close', (code, signal) =>
        end({
          result,
          sawEvent,
          spawnError: null,
          connectionLost: code === 255 || signal !== null,
          exitCode: code,
          detail: stderrTail.slice(-3).join(' | ') || (signal ? `ssh killed by ${signal}` : `ssh exit ${code ?? '?'}`),
        })
      );
    });
    return { child, outcome };
  }

  /** Stop a job on the node (tmux session + its rms-* containers). */
  cancel(node: RunnerNode, kind: DgxJobKind, jobId: string): Promise<void> {
    return new Promise((resolve) => {
      const child = this.run(node, ['cancel', kind, '--job', jobId]);
      child.stdout?.resume();
      child.stderr?.resume();
      child.on('close', () => resolve());
      child.on('error', () => resolve());
    });
  }

  /** One `ssh <node> <bin> -`, its arguments written to stdin as one JSON line. */
  private run(node: RunnerNode, runnerArgs: string[], options: { detached?: boolean } = {}): ChildProcess {
    const child = this.spawn('ssh', this.sshArgs(node), {
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: options.detached ?? false,
    });
    child.stdin?.on('error', () => {
      /* ssh gone before it read its input: its close/error event reports it */
    });
    child.stdin?.end(runnerInput(runnerArgs));
    return child;
  }
}

/** The runner's stdin for one call: its argv as a JSON array on one line. */
export function runnerInput(runnerArgs: string[]): string {
  return `${JSON.stringify(runnerArgs)}\n`;
}

export const dgxRunnerClient = new DgxRunnerClient();

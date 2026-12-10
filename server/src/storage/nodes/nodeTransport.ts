/**
 * @file nodeTransport.ts
 * @description Running the remote helper on a storage node over the system OpenSSH client
 * @feature storage
 *
 * WHY THE SSH BINARY. The server user's own `ssh` already knows the node: its
 * `~/.ssh/config` alias, key, known_hosts and any ProxyJump. Speaking SSH in
 * JavaScript would mean re-implementing all of that. Every call is one child
 * process, which also bounds failure: a node that stops answering costs a
 * killed process, never a hung filesystem call in the server's libuv pool (the
 * reason this is not an sshfs mount).
 *
 * Calls share one TCP connection per node through OpenSSH multiplexing
 * (`ControlMaster=auto`, socket `<STORAGE_NODE_SSH_CONTROL_DIR>/<node id>`),
 * so after the first a call costs ~50 ms rather than a handshake. sshd allows
 * ten sessions per connection (`MaxSessions`), so each node has two small
 * pools — metadata calls and file reads — that together stay below it. In
 * the read pool, long byte streams (a video, a download) never take the last
 * session: that one is kept for the short reads the episode viewer and
 * register depend on, so four open cameras cannot lock them out. A stream
 * that stops moving gives its session back after a while.
 *
 * A node that refused a connection is not asked again for a while (10 s,
 * doubling to 2 min): while that breaker is open a call answers 503
 * `STORAGE_NODE_UNAVAILABLE` at once instead of waiting out ConnectTimeout.
 */

import { spawn, type ChildProcess } from 'child_process';
import { accessSync, constants as fsConstants, mkdirSync } from 'fs';
import { tmpdir, userInfo } from 'os';
import { join } from 'path';
import { PassThrough, type Readable } from 'stream';
import { AppError } from '../../utils/errors.js';
import { logger } from '../../utils/logger.js';
import type { StorageNodeConfig } from './nodeConfig.js';
import { HELPER_ERROR_MARKER, helperProgram } from './remoteHelper.js';

// ============================================================================
// ERRORS
// ============================================================================

/** A refusal or failure of a storage-node call: HTTP status, stable code, a sentence a person can act on. */
export class StorageNodeError extends AppError {
  constructor(code: string, message: string, status: number, context?: Record<string, unknown>) {
    super(message, status, code, context);
  }
}

/** The node could not be reached (ssh exit 255, or the breaker is open). */
export function nodeUnavailable(nodeId: string, detail: string, retryAfterSeconds: number): StorageNodeError {
  return new StorageNodeError(
    'STORAGE_NODE_UNAVAILABLE',
    `Storage node "${nodeId}" is not reachable right now (${detail}); its files stay on the node — try again shortly.`,
    503,
    { nodeId, retryAfterSeconds },
  );
}

// ============================================================================
// TRANSPORT
// ============================================================================

export interface CallOptions {
  /** Kill the call after this long. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Most stdout bytes accepted (metadata calls). */
  maxBytes?: number;
  /** Ignore an open breaker (the status probe, which is how a node is found to be back). */
  force?: boolean;
}

/** How a helper call becomes a process; the program and its request go to its stdin. Swapped for a local `python3` in tests. */
export interface HelperLauncher {
  launch(node: StorageNodeConfig): ChildProcess;
}

export interface StreamOptions {
  signal?: AbortSignal;
  /** End the stream when no byte has moved for this long (default 60 s) — a stalled node, or a reader that stopped reading. */
  idleTimeoutMs?: number;
  /** End the stream after this long whatever it is doing (none by default). */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_STREAM_IDLE_MS = 60_000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const MAX_STDERR = 64 * 1024;
const SLOT_WAIT_MS = 30_000;
const BREAKER_MIN_MS = 10_000;
const BREAKER_MAX_MS = 120_000;
/** macOS allows 104 bytes for a socket path, Linux 108; ssh adds a 17-character suffix while binding. */
const MAX_CONTROL_PATH = 85;

function envFlag(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  return !/^(0|false|no|off)$/i.test(value.trim());
}

function envInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * The `ssh` argument list for one call on `node`. Exported for tests and for
 * the DGX runner client, which runs `<runner bin> -` instead of the helper's
 * `<python> -` (`remoteCommand`): its input arrives on stdin too.
 */
export function sshArgs(
  node: StorageNodeConfig,
  options: { controlDir?: string | null; connectTimeoutS?: number; persistS?: number; remoteCommand?: string } = {},
): string[] {
  const args = [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', `ConnectTimeout=${options.connectTimeoutS ?? 10}`,
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    // A node is reached for files only: no forwarding a config may declare, no agent, no TTY.
    '-o', 'ClearAllForwardings=yes',
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'RequestTTY=no',
    // known_hosts is read-only under the hardened unit; never try to rewrite it.
    '-o', 'UpdateHostKeys=no',
    '-o', 'LogLevel=ERROR',
  ];
  const controlPath = options.controlDir ? join(options.controlDir, node.id) : null;
  if (controlPath && controlPath.length <= MAX_CONTROL_PATH) {
    args.push('-o', 'ControlMaster=auto', '-o', `ControlPath=${controlPath}`, '-o', `ControlPersist=${options.persistS ?? 300}`);
  } else {
    args.push('-o', 'ControlMaster=no', '-o', 'ControlPath=none');
  }
  if (node.ssh.port) args.push('-p', String(node.ssh.port));
  if (node.ssh.identityFile) args.push('-i', node.ssh.identityFile, '-o', 'IdentitiesOnly=yes');
  const destination = node.ssh.user ? `${node.ssh.user}@${node.ssh.host}` : node.ssh.host;
  // The remote command is constant: program and request arrive on stdin, so nothing a client sent reaches a shell.
  args.push('--', destination, options.remoteCommand ?? `${node.python} -`);
  return args;
}

/** The production launcher: the system `ssh`, multiplexed. */
export class SshLauncher implements HelperLauncher {
  private readonly controlDir: string | null;
  private readonly connectTimeoutS: number;
  private readonly persistS: number;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.connectTimeoutS = envInt(env.STORAGE_NODE_SSH_CONNECT_TIMEOUT_S, 10);
    this.persistS = envInt(env.STORAGE_NODE_SSH_PERSIST_S, 300);
    let dir: string | null = null;
    if (envFlag(env.STORAGE_NODE_SSH_MULTIPLEX, true)) {
      dir = env.STORAGE_NODE_SSH_CONTROL_DIR?.trim() || join(tmpdir(), `neodem-ssh-${userInfo().uid}`);
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        // An existing directory on a read-only mount (ProtectSystem=strict
        // without PrivateTmp) passes mkdir; ssh would then exit 255 on every
        // call, which reads as an unreachable node.
        accessSync(dir, fsConstants.W_OK);
      } catch (error) {
        logger.warn(`[StorageNodes] ssh control dir ${dir} is not writable (${(error as Error).message}); connecting without multiplexing`);
        dir = null; // no multiplexing rather than no storage
      }
    }
    this.controlDir = dir;
  }

  launch(node: StorageNodeConfig): ChildProcess {
    const args = sshArgs(node, {
      controlDir: this.controlDir,
      connectTimeoutS: this.connectTimeoutS,
      persistS: this.persistS,
    });
    return spawn('ssh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
  }
}

/** Runs the helper with a local interpreter — the tests' node, and nothing else. */
export class LocalPythonLauncher implements HelperLauncher {
  constructor(private readonly python = process.env.STORAGE_NODE_TEST_PYTHON || 'python3') {}

  launch(): ChildProcess {
    return spawn(this.python, ['-'], { stdio: ['pipe', 'pipe', 'pipe'] });
  }
}

/**
 * A counting semaphore with a bounded wait. A caller may ask that `reserve`
 * slots stay free after it takes one — the long streams do, so the short
 * reads always find a slot within the same session budget.
 */
export class Slots {
  private active = 0;
  private readonly waiting: Array<{ reserve: number; grant: () => void }> = [];

  constructor(private readonly size: number) {}

  private fits(reserve: number): boolean {
    return this.active < this.size - reserve;
  }

  /** Slots in use, for tests. */
  get inUse(): number {
    return this.active;
  }

  async acquire(waitMs: number, signal?: AbortSignal, reserve = 0): Promise<() => void> {
    if (signal?.aborted) throw abortError();
    // Whoever waits does not fit; a caller that does fit has a smaller reserve and may go first.
    if (this.fits(reserve)) {
      this.active += 1;
      return this.releaser();
    }
    return new Promise((resolve, reject) => {
      const entry = {
        reserve,
        grant: () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          this.active += 1;
          resolve(this.releaser());
        },
      };
      const drop = () => {
        const i = this.waiting.indexOf(entry);
        if (i >= 0) this.waiting.splice(i, 1);
      };
      const onAbort = () => {
        clearTimeout(timer);
        drop();
        reject(abortError());
      };
      const timer = setTimeout(() => {
        drop();
        signal?.removeEventListener('abort', onAbort);
        reject(new StorageNodeError('STORAGE_NODE_BUSY', 'The storage node is busy with other requests; try again shortly', 503, { retryAfterSeconds: 2 }));
      }, waitMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiting.push(entry);
    });
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      // The first waiter that fits now, in arrival order: a short read is not held behind a stream that may not take this slot.
      const i = this.waiting.findIndex((w) => this.fits(w.reserve));
      if (i >= 0) this.waiting.splice(i, 1)[0].grant();
    };
  }
}

function abortError(): Error {
  return Object.assign(new Error('The request was abandoned'), { name: 'AbortError' });
}

/** What the transport knows about a node's reachability from the calls it made. */
export interface NodeLink {
  state: 'unknown' | 'online' | 'unreachable';
  lastOkAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
  /** Set while the breaker is open: calls fail fast until then. */
  retryAt: string | null;
}

interface NodeRuntime {
  control: Slots;
  /** File reads: short ones (`read`) and long streams, which leave one slot to the short ones. */
  streams: Slots;
  link: NodeLink;
  breakerMs: number;
  openUntil: number;
}

/** The interpretation of a finished helper process. */
function classifyExit(nodeId: string, code: number | null, stderr: string): StorageNodeError | null {
  if (code === 0) return null;
  const line = stderr.split('\n').find((l) => l.startsWith(HELPER_ERROR_MARKER));
  if (line) {
    try {
      const parsed = JSON.parse(line.slice(HELPER_ERROR_MARKER.length)) as { status?: number; code?: string; error?: string };
      const status = Number.isInteger(parsed.status) ? Number(parsed.status) : 502;
      return new StorageNodeError(parsed.code ?? 'STORAGE_NODE_ERROR', parsed.error ?? 'The storage node refused the request', status, { nodeId });
    } catch {
      // fall through to the generic answer
    }
  }
  const tail = stderr.trim().split('\n').filter(Boolean).slice(-1)[0]?.slice(0, 300) ?? '';
  if (code === 127 || /python3?: (command )?not found|No such file or directory/.test(tail)) {
    return new StorageNodeError('STORAGE_NODE_MISCONFIGURED', `Storage node "${nodeId}" cannot run its helper: ${tail || 'python not found'}`, 502, { nodeId });
  }
  return new StorageNodeError('STORAGE_NODE_ERROR', `Storage node "${nodeId}" failed the request${tail ? `: ${tail}` : ''}`, 502, { nodeId, exitCode: code });
}

/**
 * Runs helper calls on nodes: metadata calls that return JSON, and byte
 * streams. One instance per server; nodes are looked up by the caller.
 */
export class NodeTransport {
  private readonly runtimes = new Map<string, NodeRuntime>();

  constructor(private readonly launcher: HelperLauncher = new SshLauncher()) {}

  private runtime(node: StorageNodeConfig): NodeRuntime {
    let rt = this.runtimes.get(node.id);
    if (!rt) {
      rt = {
        control: new Slots(node.maxControlSessions),
        streams: new Slots(node.maxStreamSessions),
        link: { state: 'unknown', lastOkAt: null, lastErrorAt: null, lastError: null, retryAt: null },
        breakerMs: BREAKER_MIN_MS,
        openUntil: 0,
      };
      this.runtimes.set(node.id, rt);
    }
    return rt;
  }

  /** What the last calls said about `node`. */
  link(node: StorageNodeConfig): NodeLink {
    const rt = this.runtime(node);
    if (rt.openUntil && Date.now() >= rt.openUntil) rt.link.retryAt = null;
    return { ...rt.link };
  }

  private checkBreaker(node: StorageNodeConfig, rt: NodeRuntime, force: boolean | undefined): void {
    const now = Date.now();
    if (!force && rt.openUntil > now) {
      throw nodeUnavailable(node.id, rt.link.lastError ?? 'connection refused', Math.ceil((rt.openUntil - now) / 1000));
    }
  }

  private recordOk(rt: NodeRuntime): void {
    rt.link = { ...rt.link, state: 'online', lastOkAt: new Date().toISOString(), retryAt: null };
    rt.breakerMs = BREAKER_MIN_MS;
    rt.openUntil = 0;
  }

  private recordUnreachable(rt: NodeRuntime, detail: string): void {
    const now = Date.now();
    rt.openUntil = now + rt.breakerMs;
    rt.link = {
      ...rt.link,
      state: 'unreachable',
      lastErrorAt: new Date(now).toISOString(),
      lastError: detail,
      retryAt: new Date(rt.openUntil).toISOString(),
    };
    rt.breakerMs = Math.min(rt.breakerMs * 2, BREAKER_MAX_MS);
  }

  /** Map a failed exit to an error, updating the node's link state. */
  private failure(node: StorageNodeConfig, rt: NodeRuntime, code: number | null, stderr: string): StorageNodeError {
    if (code === 255) {
      const detail = stderr.trim().split('\n').filter(Boolean).slice(-1)[0]?.slice(0, 200) || 'ssh could not connect';
      this.recordUnreachable(rt, detail);
      return nodeUnavailable(node.id, detail, Math.max(1, Math.ceil((rt.openUntil - Date.now()) / 1000)));
    }
    // The node answered, so it is up even when the request was refused.
    this.recordOk(rt);
    return classifyExit(node.id, code, stderr) as StorageNodeError;
  }

  private start(node: StorageNodeConfig, request: Record<string, unknown>): ChildProcess {
    const child = this.launcher.launch(node);
    child.stdin?.on('error', () => { /* the process died before reading its script; its exit says why */ });
    child.stdin?.end(helperProgram(request));
    return child;
  }

  /** Run a metadata op and parse its one JSON line. */
  async call<T>(node: StorageNodeConfig, request: Record<string, unknown>, options: CallOptions = {}): Promise<T> {
    const rt = this.runtime(node);
    this.checkBreaker(node, rt, options.force);
    const release = await rt.control.acquire(SLOT_WAIT_MS, options.signal);
    let stdout: Buffer;
    try {
      stdout = await this.collect(node, rt, request, options);
    } finally {
      release();
    }
    const text = stdout.toString('utf8').trim();
    const last = text.slice(text.lastIndexOf('\n') + 1);
    try {
      return JSON.parse(last) as T;
    } catch {
      throw new StorageNodeError('STORAGE_NODE_ERROR', `Storage node "${node.id}" answered something that is not the helper's JSON (does a shell profile print to stdout?)`, 502, { nodeId: node.id });
    }
  }

  /**
   * Run a short read and return its bytes: metadata files and the parquet
   * ranges the episode reader asks for. Bounded by `maxBytes` and the
   * timeout, and served from the read pool's slot that streams leave free.
   */
  async read(node: StorageNodeConfig, request: Record<string, unknown>, options: CallOptions = {}): Promise<Buffer> {
    const rt = this.runtime(node);
    this.checkBreaker(node, rt, options.force);
    const release = await rt.streams.acquire(SLOT_WAIT_MS, options.signal, 0);
    try {
      return await this.collect(node, rt, request, options);
    } finally {
      release();
    }
  }

  /** The read pool of `node`, for tests. */
  readSlots(node: StorageNodeConfig): Slots {
    return this.runtime(node).streams;
  }

  private collect(node: StorageNodeConfig, rt: NodeRuntime, request: Record<string, unknown>, options: CallOptions): Promise<Buffer> {
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    return new Promise<Buffer>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = this.start(node, request);
      } catch (error) {
        reject(new StorageNodeError('STORAGE_NODE_MISCONFIGURED', `Could not start ssh: ${(error as Error).message}`, 502, { nodeId: node.id }));
        return;
      }
      const out: Buffer[] = [];
      let outBytes = 0;
      let stderr = '';
      let settled = false;
      let reason: Error | null = null;
      const stop = (error: Error) => {
        if (reason) return;
        reason = error;
        child.kill('SIGTERM');
        setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }, 2000).unref();
      };
      const timer = setTimeout(() => stop(new StorageNodeError(
        'STORAGE_NODE_TIMEOUT', `Storage node "${node.id}" did not answer within ${Math.round(timeoutMs / 1000)} s`, 504,
        { nodeId: node.id, retryAfterSeconds: 5 },
      )), timeoutMs);
      const onAbort = () => stop(abortError());
      options.signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout?.on('data', (chunk: Buffer) => {
        outBytes += chunk.length;
        if (outBytes > maxBytes) {
          stop(new StorageNodeError('STORAGE_NODE_ERROR', `Storage node "${node.id}" answered more than ${maxBytes} bytes`, 502, { nodeId: node.id }));
          return;
        }
        out.push(chunk);
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < MAX_STDERR) stderr += chunk.toString('utf8');
      });
      const finish = (error: Error | null, value?: Buffer) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve(value as Buffer);
      };
      child.on('error', (error) => finish(new StorageNodeError('STORAGE_NODE_MISCONFIGURED', `Could not run ssh: ${error.message}`, 502, { nodeId: node.id })));
      child.on('close', (code) => {
        if (reason) return finish(reason);
        if (code !== 0) return finish(this.failure(node, rt, code, stderr));
        this.recordOk(rt);
        finish(null, Buffer.concat(out));
      });
    });
  }

  /**
   * Run a byte-streaming op. The returned stream ends only when the helper
   * exited cleanly, and is destroyed with the reason when it did not — a file
   * cut short is never handed out as a whole one. Destroying the stream (the
   * client left) kills the call.
   *
   * A stream holds one of the node's few SSH sessions for as long as it runs,
   * so it never takes the read pool's last slot (short reads keep it), and it
   * is ended with a 504 `STORAGE_NODE_TIMEOUT` once no byte has moved for
   * `idleTimeoutMs` — a node that stalled, or a reader that stopped reading —
   * or once it has run for `timeoutMs`. A player that paused asks again with
   * a Range when it wants more.
   */
  async stream(node: StorageNodeConfig, request: Record<string, unknown>, options: StreamOptions = {}): Promise<Readable> {
    const rt = this.runtime(node);
    this.checkBreaker(node, rt, false);
    const release = await rt.streams.acquire(SLOT_WAIT_MS, options.signal, node.maxStreamSessions > 1 ? 1 : 0);
    let child: ChildProcess;
    try {
      child = this.start(node, request);
    } catch (error) {
      release();
      throw new StorageNodeError('STORAGE_NODE_MISCONFIGURED', `Could not start ssh: ${(error as Error).message}`, 502, { nodeId: node.id });
    }
    const body = new PassThrough();
    let stderr = '';
    let done = false;
    let reason: Error | null = null;
    // Set once this side ends the stream. ssh answers SIGTERM with exit 255 —
    // the code it also uses for "could not connect" — so an exit after our own
    // kill says nothing about the node and must not open its breaker.
    let killed = false;
    const kill = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      killed = true;
      child.kill('SIGTERM');
      setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }, 2000).unref();
    };
    const stop = (error: Error) => {
      if (reason || done) return;
      reason = error;
      kill();
      body.destroy(error);
    };
    const timedOut = (what: string) => new StorageNodeError(
      'STORAGE_NODE_TIMEOUT', `Storage node "${node.id}": the stream ${what}; ask again for the rest`, 504,
      { nodeId: node.id, retryAfterSeconds: 1 },
    );
    const idleMs = options.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_MS;
    const idleTimer = idleMs > 0
      ? setTimeout(() => stop(timedOut(`moved no bytes for ${Math.round(idleMs / 1000)} s`)), idleMs)
      : null;
    const totalTimer = options.timeoutMs && options.timeoutMs > 0
      ? setTimeout(() => stop(timedOut(`ran for ${Math.round(options.timeoutMs! / 1000)} s`)), options.timeoutMs)
      : null;
    const onAbort = () => {
      kill();
      body.destroy(abortError());
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.pipe(body, { end: false });
    // Bytes move only while the reader takes them (the pipe pauses the process otherwise), so this is quiet either way.
    child.stdout?.on('data', () => idleTimer?.refresh());
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_STDERR) stderr += chunk.toString('utf8');
    });
    body.on('close', kill);
    const finish = (error: Error | null) => {
      if (done) return;
      done = true;
      if (idleTimer) clearTimeout(idleTimer);
      if (totalTimer) clearTimeout(totalTimer);
      release();
      options.signal?.removeEventListener('abort', onAbort);
      if (body.destroyed) return;
      if (error) body.destroy(error);
      else body.end();
    };
    child.on('error', (error) => finish(new StorageNodeError('STORAGE_NODE_MISCONFIGURED', `Could not run ssh: ${error.message}`, 502, { nodeId: node.id })));
    child.on('close', (code, signal) => {
      if (reason) {
        finish(reason);
      } else if (code === 0) {
        this.recordOk(rt);
        finish(null);
      } else if (signal || killed) {
        // A reader that left (a player seeking, a closed tab): not a failure of the node.
        finish(abortError());
      } else {
        finish(this.failure(node, rt, code, stderr));
      }
    });
    return body;
  }
}

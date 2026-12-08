/**
 * @file StorageNodeService.ts
 * @description Datasets that stay on GPU boxes (DGX) and are found, browsed, registered and streamed from here over SSH
 * @feature storage
 *
 * THE SPLIT. The files are the source of truth and never move: training on a
 * DGX reads its local NVMe at full speed, and nothing about a dataset changes
 * because this server knows about it. This server keeps the index — a Dataset
 * row per registered dataset whose `storagePath` is `dgx://<node>/<root>/<rel>`
 * — and reads bytes on demand, piping them from the node's `ssh` straight to
 * the client. Nothing is copied to the control plane's disk.
 *
 * WHAT IT DOES
 * - status: is each node reachable, how full are its roots;
 * - scan: which LeRobot datasets (a directory with `meta/info.json`) and raw
 *   episode sets (a directory of `episode_*` directories) sit under the
 *   node's scan paths — cached, the slow raw-set sizes kept between scans;
 * - browse / stat / content / checksum: any file under a root, by `path`;
 * - register: a LeRobot dataset on a node becomes a Dataset row (idempotent
 *   by URI; a second call refreshes its numbers from `meta/info.json`);
 * - auto-register: every `STORAGE_NODE_SCAN_INTERVAL_MIN` minutes the settled
 *   datasets under scan paths marked `autoRegister` are registered — so a
 *   dataset a training pipeline writes on the DGX shows up here by itself;
 * - the object store the episode viewer and the files API read a registered
 *   node dataset through.
 *
 * WHAT IT NEVER DOES: write, move or delete anything on a node. Deleting a
 * node dataset's row removes the registration only (see DatasetService.delete).
 */

import type { Readable } from 'stream';
import { posix } from 'path';
import { prisma } from '../database/index.js';
import { robotTypeRepository, skillDefinitionRepository } from '../repositories/index.js';
import { loadStorageNodes, type StorageNodeConfig, type StorageNodesLoad } from '../storage/nodes/nodeConfig.js';
import {
  absolutePathOf,
  formatNodeUri,
  looksLikeNodeStoragePath,
  nodePathOf,
  parseNodePath,
  parseNodeStoragePath,
  type NodeLocation,
} from '../storage/nodes/nodeUri.js';
import { NodeTransport, StorageNodeError, type NodeLink, type StreamOptions } from '../storage/nodes/nodeTransport.js';
import { setStorageNodeCount } from '../config/features.js';
import type { DatasetObjectStore } from './lerobot/RemoteDatasetReader.js';
import { DatasetStoreError, setNodeTreeFactory, type DatasetTree, type TreeEntry } from './lerobot/DatasetTree.js';
import type { RobotType } from '../types/vla.types.js';
import { datasetService } from './DatasetService.js';
import { logger } from '../utils/logger.js';

// ============================================================================
// TYPES
// ============================================================================

export interface NodeRootStatus {
  name: string;
  path: string;
  exists: boolean;
  totalBytes?: number;
  freeBytes?: number;
  error?: string;
}

export interface StorageNodeSummary {
  id: string;
  label: string;
  /** The ssh destination, as configured (an alias or host; never a key). */
  sshHost: string;
  roots: Array<{ name: string; path: string; uri: string }>;
  scan: Array<{ path: string; maxDepth: number; autoRegister: boolean; robotType?: string }>;
  link: NodeLink;
  /**
   * A probe is still running: it did not answer within the short wait a list
   * gives it, so `link` and `probe` are the last known state. Ask again.
   */
  checking: boolean;
  /** From the last successful probe. */
  probe: {
    at: string;
    hostname: string;
    machine: string;
    python: string;
    helperVersion: number;
    roots: NodeRootStatus[];
  } | null;
}

export interface NodeDirEntry {
  name: string;
  type: 'dir' | 'file' | 'symlink' | 'other';
  size?: number;
  mtime: number;
  link?: boolean;
  outside?: boolean;
  broken?: boolean;
}

/** One dataset-shaped directory a scan found. */
export interface DiscoveredDataset {
  uri: string;
  nodeId: string;
  /** `<root>/<rel>`, as the browse endpoints take it. */
  path: string;
  name: string;
  kind: 'lerobot' | 'raw';
  sizeBytes: number | null;
  sizePartial?: boolean;
  fileCount?: number | null;
  modifiedAt: string;
  /** LeRobot only: no write in the last settle window and no lock held on `<dir>.lock`. */
  settled?: boolean;
  lockHeld?: boolean;
  lerobot?: {
    codebaseVersion?: string;
    fps?: number;
    totalEpisodes?: number;
    totalFrames?: number;
    totalTasks?: number;
    robotType?: string;
    cameras?: string[];
  };
  /** Raw sets: episode directories, and how many of them carry `DONE`. */
  episodes?: number;
  episodesDone?: number;
  sample?: Record<string, unknown> | null;
  problem?: string;
  /** Under a scan path marked autoRegister. */
  autoRegister: boolean;
  /** The Dataset row that points here, when there is one. */
  registered: { datasetId: string; name: string; stale: boolean } | null;
}

export interface NodeScan {
  nodeId: string;
  scannedAt: string;
  durationSeconds: number;
  datasets: DiscoveredDataset[];
  errors: Array<{ path: string; error: string }>;
}

export interface RegisterInput {
  name?: string;
  description?: string;
  robotTypeId?: string;
  skillId?: string;
}

export interface RegisterResult {
  dataset: Awaited<ReturnType<typeof datasetService.get>>;
  created: boolean;
  updated: boolean;
}

/** The helper's raw scan item. */
interface HelperScanItem {
  kind: 'lerobot' | 'raw';
  root: string;
  rel: string;
  name: string;
  sizeBytes: number | null;
  sizePartial?: boolean;
  fileCount?: number | null;
  modifiedAt: number;
  settled?: boolean;
  lockHeld?: boolean;
  lerobot?: DiscoveredDataset['lerobot'];
  info?: Record<string, unknown>;
  infoSha256?: string | null;
  episodes?: number;
  episodesDone?: number;
  sample?: Record<string, unknown> | null;
  problem?: string;
  stamp?: string;
}

interface HelperScan {
  items: HelperScanItem[];
  errors: Array<{ path: string; error: string }>;
  scannedAt: number;
  durationSeconds: number;
}

/** What a registered row's numbers are compared against. */
interface LeRobotNumbers {
  lerobotVersion: string;
  fps: number;
  totalFrames: number;
  totalDuration: number;
  demonstrationCount: number;
}

const PROBE_TTL_MS = 30_000;
/** How long a status answer waits for a probe before it answers with the last known state. */
const PROBE_WAIT_MS = 2_000;
const SCAN_TTL_MS = 5 * 60_000;
const SETTLE_SECONDS = 300;
const MAX_WHOLE_READ = 256 * 1024 * 1024;
/** A short read (metadata, a parquet range) that takes longer than this is a stalled node. */
const READ_TIMEOUT_MS = 120_000;

function envNumber(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return value !== undefined && value !== '' && Number.isFinite(n) && n >= 0 ? n : fallback;
}

function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

/** The four numbers a LeRobot `info.json` gives a Dataset row. */
export function numbersFromInfo(info: Record<string, unknown> | null | undefined): LeRobotNumbers {
  const fps = Number(info?.fps) || 0;
  const totalFrames = Number(info?.total_frames) || 0;
  return {
    lerobotVersion: typeof info?.codebase_version === 'string' ? info.codebase_version : 'v3.0',
    fps,
    totalFrames,
    totalDuration: fps > 0 ? totalFrames / fps : 0,
    demonstrationCount: Number(info?.total_episodes) || 0,
  };
}

/**
 * The robot type a node dataset is registered against: the one asked for, else
 * the scan path's `robotType` (an id, name or model), else the one whose model
 * or name is the dataset's own `info.robot_type`. Null when none fits.
 */
export function pickRobotType(
  types: readonly RobotType[],
  options: { requested?: string; configured?: string; infoRobotType?: string | null },
): RobotType | null {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (options.requested) return types.find((t) => t.id === options.requested) ?? null;
  const byAny = (wanted: string) => {
    const w = norm(wanted);
    return types.find((t) => t.id === wanted) ?? types.find((t) => norm(t.name) === w) ?? types.find((t) => norm(t.model) === w) ?? null;
  };
  if (options.configured) return byAny(options.configured);
  if (options.infoRobotType) return byAny(options.infoRobotType);
  return null;
}

// ============================================================================
// SERVICE
// ============================================================================

export class StorageNodeService {
  private config: StorageNodesLoad = { nodes: [], errors: [], source: null };
  private transport: NodeTransport;
  private readonly probes = new Map<string, StorageNodeSummary['probe']>();
  /** When each node was last probed, answered or not: a node that is down is not asked again on every list. */
  private readonly probedAt = new Map<string, number>();
  private readonly probing = new Map<string, Promise<void>>();
  private readonly probeWaitMs: number;
  private readonly scans = new Map<string, { at: number; raw: HelperScan }>();
  private readonly scanning = new Map<string, Promise<HelperScan>>();
  /** Raw-set sizes from earlier scans, keyed `<node>|<root>/<rel>`; reused while the set's stamp is unchanged. */
  private readonly rawSizes = new Map<string, { stamp: string; sizeBytes: number | null; fileCount?: number | null }>();
  private timer: NodeJS.Timeout | null = null;

  constructor(options: { transport?: NodeTransport; config?: StorageNodesLoad; probeWaitMs?: number } = {}) {
    this.transport = options.transport ?? new NodeTransport();
    if (options.config) this.config = options.config;
    this.probeWaitMs = options.probeWaitMs ?? PROBE_WAIT_MS;
  }

  /** Read the node list from the environment (once at start). */
  configure(load: StorageNodesLoad = loadStorageNodes()): StorageNodesLoad {
    this.config = load;
    setStorageNodeCount(load.nodes.length);
    for (const error of load.errors) logger.warn(`[StorageNodes] ${error}`);
    if (load.nodes.length > 0) {
      logger.info(`[StorageNodes] ${load.nodes.length} node(s) from ${load.source}: ${load.nodes.map((n) => n.id).join(', ')}`);
    }
    return load;
  }

  /** For tests. */
  useTransport(transport: NodeTransport): void {
    this.transport = transport;
  }

  get nodes(): readonly StorageNodeConfig[] {
    return this.config.nodes;
  }

  get configErrors(): readonly string[] {
    return this.config.errors;
  }

  node(id: string): StorageNodeConfig {
    const node = this.config.nodes.find((n) => n.id === id);
    if (!node) throw new StorageNodeError('STORAGE_NODE_NOT_FOUND', `No storage node "${id}" is configured on this server`, 404, { nodeId: id });
    return node;
  }

  /** A `path` (`<root>/<rel>`) on `node`, checked as a string and against the node's roots. */
  location(node: StorageNodeConfig, path: unknown): NodeLocation {
    const parsed = parseNodePath(path);
    if (typeof parsed === 'string') throw new StorageNodeError('INVALID_PATH', `Invalid path: ${parsed}`, 400);
    if (!node.roots.some((r) => r.name === parsed.root)) {
      throw new StorageNodeError('UNKNOWN_ROOT', `Storage node "${node.id}" has no root "${parsed.root}"; its roots are ${node.roots.map((r) => r.name).join(', ')}`, 404);
    }
    return { nodeId: node.id, ...parsed };
  }

  private rootPath(node: StorageNodeConfig, root: string): string {
    return absolutePathOf(node, { root, rel: '' });
  }

  // ── status ────────────────────────────────────────────────────────────────

  private summary(node: StorageNodeConfig): StorageNodeSummary {
    return {
      id: node.id,
      label: node.label,
      sshHost: node.ssh.host,
      roots: node.roots.map((r) => ({ name: r.name, path: r.path, uri: formatNodeUri({ nodeId: node.id, root: r.name, rel: '' }) })),
      scan: node.scan.map((s) => ({ path: s.path, maxDepth: s.maxDepth, autoRegister: s.autoRegister, ...(s.robotType ? { robotType: s.robotType } : {}) })),
      link: this.transport.link(node),
      checking: this.probing.has(node.id),
      probe: this.probes.get(node.id) ?? null,
    };
  }

  /**
   * Ask one node how it is. Never throws: an unreachable node is a status, not
   * an error. While the node's breaker is open the probe is answered by it at
   * once, unless `force` (an explicit refresh) asks the node anyway.
   */
  async probe(node: StorageNodeConfig, options: { force?: boolean } = {}): Promise<void> {
    const running = this.probing.get(node.id);
    if (running) return running;
    this.probedAt.set(node.id, Date.now());
    const work = (async () => {
      try {
        const result = await this.transport.call<{
          helperVersion: number; hostname: string; machine: string; python: string; roots: NodeRootStatus[];
        }>(node, { op: 'probe', roots: node.roots }, { force: options.force, timeoutMs: 15_000 });
        this.probes.set(node.id, { at: new Date().toISOString(), ...result });
      } catch (error) {
        logger.warn(`[StorageNodes] ${node.id}: probe failed: ${(error as Error).message}`);
      } finally {
        this.probedAt.set(node.id, Date.now());
        this.probing.delete(node.id);
      }
    })();
    this.probing.set(node.id, work);
    return work;
  }

  private probeDue(node: StorageNodeConfig, refresh: boolean | undefined): boolean {
    if (refresh) return true;
    const at = this.probedAt.get(node.id);
    return at === undefined || Date.now() - at > PROBE_TTL_MS;
  }

  /**
   * Probe the nodes that are due (not asked in the last 30 s, failed asks
   * included), in the background, and wait for them at most `probeWaitMs`: a
   * node that does not answer in time is reported as `checking` with its last
   * known state, so one unreachable node never holds up the answer.
   */
  private async probeDueNodes(nodes: readonly StorageNodeConfig[], refresh: boolean | undefined): Promise<void> {
    const due = nodes.filter((node) => this.probeDue(node, refresh));
    if (due.length === 0) return;
    const all = Promise.all(due.map((node) => this.probe(node, { force: refresh })));
    let timer: NodeJS.Timeout | undefined;
    const budget = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.probeWaitMs);
      timer.unref();
    });
    try {
      await Promise.race([all, budget]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Every node with its reachability, answered within a couple of seconds whatever the nodes do. */
  async listNodes(options: { refresh?: boolean } = {}): Promise<StorageNodeSummary[]> {
    await this.probeDueNodes(this.config.nodes, options.refresh);
    return this.config.nodes.map((node) => this.summary(node));
  }

  async getNode(id: string, options: { refresh?: boolean } = {}): Promise<StorageNodeSummary> {
    const node = this.node(id);
    await this.probeDueNodes([node], options.refresh);
    return this.summary(node);
  }

  // ── scan ──────────────────────────────────────────────────────────────────

  private async runScan(node: StorageNodeConfig): Promise<HelperScan> {
    const running = this.scanning.get(node.id);
    if (running) return running;
    const known: Record<string, { stamp: string; sizeBytes: number | null; fileCount?: number | null }> = {};
    for (const [key, value] of this.rawSizes) {
      if (key.startsWith(`${node.id}|`)) known[key.slice(node.id.length + 1)] = value;
    }
    const work = this.transport
      .call<HelperScan>(node, {
        op: 'scan',
        roots: node.roots,
        targets: node.scan.map((s) => {
          const [root, ...rest] = s.path.split('/');
          return { root, rel: rest.join('/'), maxDepth: s.maxDepth };
        }),
        known,
        settleSeconds: envNumber(process.env.STORAGE_NODE_SETTLE_SECONDS, SETTLE_SECONDS),
        sizeBudgetSeconds: envNumber(process.env.STORAGE_NODE_SCAN_SIZE_BUDGET_S, 60),
      }, { timeoutMs: 240_000 })
      .then((raw) => {
        // Only the raw sets this scan saw are remembered: one that was deleted
        // or moved is not sent to the node with every scan from now on.
        const seen = new Set(raw.items.filter((item) => item.kind === 'raw').map((item) => `${node.id}|${nodePathOf(item)}`));
        for (const key of [...this.rawSizes.keys()]) {
          if (key.startsWith(`${node.id}|`) && !seen.has(key)) this.rawSizes.delete(key);
        }
        for (const item of raw.items) {
          if (item.kind === 'raw' && item.stamp && item.sizeBytes !== null) {
            this.rawSizes.set(`${node.id}|${nodePathOf(item)}`, { stamp: item.stamp, sizeBytes: item.sizeBytes, fileCount: item.fileCount });
          }
        }
        this.scans.set(node.id, { at: Date.now(), raw });
        return raw;
      })
      .finally(() => this.scanning.delete(node.id));
    this.scanning.set(node.id, work);
    return work;
  }

  /** Every registered Dataset row on `node`, by `<root>/<rel>`. */
  private async registeredOn(node: StorageNodeConfig): Promise<Map<string, { id: string; name: string; totalFrames: number; demonstrationCount: number; fps: number }>> {
    const prefixes = [`dgx://${node.id}/`, `${node.id}:/`];
    if (node.ssh.host !== node.id) prefixes.push(`${node.ssh.host}:/`);
    const rows = await prisma.dataset.findMany({
      where: { OR: prefixes.map((p) => ({ storagePath: { startsWith: p } })) },
      select: { id: true, name: true, storagePath: true, totalFrames: true, demonstrationCount: true, fps: true },
    });
    const out = new Map<string, { id: string; name: string; totalFrames: number; demonstrationCount: number; fps: number }>();
    for (const row of rows) {
      const location = parseNodeStoragePath(row.storagePath, [node]);
      if (location && typeof location !== 'string') {
        const key = nodePathOf(location);
        if (!out.has(key)) out.set(key, row);
      }
    }
    return out;
  }

  private autoRegisterFor(node: StorageNodeConfig, path: string): { autoRegister: boolean; robotType?: string } {
    // The most specific scan path that contains this one decides.
    const target = node.scan
      .filter((s) => path === s.path || path.startsWith(`${s.path}/`))
      .sort((a, b) => b.path.length - a.path.length)[0];
    return { autoRegister: target?.autoRegister ?? false, robotType: target?.robotType };
  }

  /** The node's datasets: from the last scan when it is recent, else a fresh one. */
  async scan(nodeId: string, options: { refresh?: boolean } = {}): Promise<NodeScan> {
    const node = this.node(nodeId);
    const cached = this.scans.get(node.id);
    const raw = !options.refresh && cached && Date.now() - cached.at < SCAN_TTL_MS ? cached.raw : await this.runScan(node);
    const registered = await this.registeredOn(node);
    const datasets: DiscoveredDataset[] = raw.items.map((item) => {
      const path = nodePathOf(item);
      const row = registered.get(path);
      const numbers = item.info ? numbersFromInfo(item.info) : null;
      const stale = !!row && !!numbers
        && (row.totalFrames !== numbers.totalFrames || row.demonstrationCount !== numbers.demonstrationCount || row.fps !== numbers.fps);
      return {
        uri: formatNodeUri({ nodeId: node.id, root: item.root, rel: item.rel }),
        nodeId: node.id,
        path,
        name: item.name,
        kind: item.kind,
        sizeBytes: item.sizeBytes ?? null,
        ...(item.sizePartial ? { sizePartial: true } : {}),
        ...(item.fileCount !== undefined ? { fileCount: item.fileCount } : {}),
        modifiedAt: iso(item.modifiedAt),
        ...(item.settled !== undefined ? { settled: item.settled, lockHeld: !!item.lockHeld } : {}),
        ...(item.lerobot ? { lerobot: item.lerobot } : {}),
        ...(item.episodes !== undefined ? { episodes: item.episodes, episodesDone: item.episodesDone ?? 0, sample: item.sample ?? null } : {}),
        ...(item.problem ? { problem: item.problem } : {}),
        autoRegister: item.kind === 'lerobot' && this.autoRegisterFor(node, path).autoRegister,
        registered: row ? { datasetId: row.id, name: row.name, stale } : null,
      };
    });
    datasets.sort((a, b) => a.path.localeCompare(b.path));
    return {
      nodeId: node.id,
      scannedAt: iso(raw.scannedAt),
      durationSeconds: Math.round(raw.durationSeconds * 10) / 10,
      datasets,
      errors: raw.errors,
    };
  }

  // ── files ─────────────────────────────────────────────────────────────────

  /** The raw sets whose sizes the next scan of `nodeId` is given, for tests. */
  knownRawSets(nodeId: string): string[] {
    return [...this.rawSizes.keys()].filter((key) => key.startsWith(`${nodeId}|`)).map((key) => key.slice(nodeId.length + 1));
  }

  async browse(nodeId: string, path: unknown, options: { after?: string; limit?: number; signal?: AbortSignal } = {}): Promise<{ path: string; uri: string; entries: NodeDirEntry[]; nextCursor: string | null }> {
    const node = this.node(nodeId);
    const location = this.location(node, path);
    if (options.after !== undefined && (options.after.includes('/') || options.after.includes('\0'))) {
      throw new StorageNodeError('INVALID_CURSOR', 'after must be the nextCursor of the previous page', 400);
    }
    const page = await this.transport.call<{ entries: NodeDirEntry[]; nextCursor: string | null }>(node, {
      op: 'list', root: this.rootPath(node, location.root), rel: location.rel, after: options.after ?? '', limit: options.limit ?? 500,
    }, { signal: options.signal });
    return { path: nodePathOf(location), uri: formatNodeUri(location), ...page };
  }

  async stat(nodeId: string, path: unknown, options: { signal?: AbortSignal } = {}): Promise<NodeDirEntry & { path: string; uri: string }> {
    const node = this.node(nodeId);
    const location = this.location(node, path);
    const info = await this.transport.call<NodeDirEntry>(node, { op: 'stat', root: this.rootPath(node, location.root), rel: location.rel }, { signal: options.signal });
    return { ...info, path: nodePathOf(location), uri: formatNodeUri(location) };
  }

  /**
   * The inclusive `window` of a file's bytes, streamed from the node. Always a
   * window — a whole file is `{ start: 0, end: size - 1 }` with the size the
   * caller announced — so a file still growing cannot send more than the
   * response promised. `options` bound the stream's idle and total time.
   */
  openFile(
    node: StorageNodeConfig,
    location: NodeLocation,
    window: { start: number; end: number },
    signal?: AbortSignal,
    options: Omit<StreamOptions, 'signal'> = {},
  ): Promise<Readable> {
    return this.transport.stream(node, {
      op: 'read',
      root: this.rootPath(node, location.root),
      rel: location.rel,
      offset: window.start,
      length: Math.max(0, window.end - window.start + 1),
    }, { ...options, signal });
  }

  /** The SHA-256 of a file, computed on the node: nothing crosses the network but the digest. */
  async checksum(nodeId: string, path: unknown, options: { signal?: AbortSignal } = {}): Promise<{ path: string; uri: string; sha256: string; size: number }> {
    const node = this.node(nodeId);
    const location = this.location(node, path);
    const result = await this.transport.call<{ sha256: string; size: number }>(node, {
      op: 'sha256', root: this.rootPath(node, location.root), rel: location.rel,
    }, { timeoutMs: 15 * 60_000, signal: options.signal });
    return { path: nodePathOf(location), uri: formatNodeUri(location), sha256: result.sha256, size: result.size };
  }

  /**
   * A whole file into memory — only for files known to be small (metadata,
   * parquet the reader asks for). A short read: it never waits behind the
   * node's video streams and downloads.
   */
  async readWhole(node: StorageNodeConfig, location: NodeLocation, maxBytes = MAX_WHOLE_READ): Promise<Buffer> {
    return this.transport.read(node, {
      op: 'read', root: this.rootPath(node, location.root), rel: location.rel, offset: 0, length: -1, maxBytes,
    }, { maxBytes, timeoutMs: READ_TIMEOUT_MS });
  }

  /** `length` bytes of a file from `offset` — a short read, like {@link readWhole}. */
  async readRange(node: StorageNodeConfig, location: NodeLocation, offset: number, length: number): Promise<Buffer> {
    if (length <= 0) return Buffer.alloc(0);
    return this.transport.read(node, {
      op: 'read', root: this.rootPath(node, location.root), rel: location.rel, offset, length,
    }, { maxBytes: length, timeoutMs: READ_TIMEOUT_MS });
  }

  /** Every regular file under a directory, relative to it. */
  async walk(node: StorageNodeConfig, location: NodeLocation): Promise<{ files: Array<{ path: string; size: number; mtime: number }>; truncated: boolean }> {
    return this.transport.call(node, { op: 'walk', root: this.rootPath(node, location.root), rel: location.rel }, { timeoutMs: 120_000 });
  }

  // ── datasets on nodes ─────────────────────────────────────────────────────

  /** True when a Dataset `storagePath` names a node location (configured or not). */
  isNodeStoragePath(storagePath: string | null | undefined): boolean {
    return looksLikeNodeStoragePath(storagePath);
  }

  /**
   * The node and location of a node dataset, or a refusal saying why it
   * cannot be read. A dataset is a directory inside a root: a row naming the
   * root itself would hand out the whole of it, so it is never read.
   */
  resolveDataset(storagePath: string | null | undefined): { node: StorageNodeConfig; location: NodeLocation } {
    const parsed = parseNodeStoragePath(storagePath, this.config.nodes);
    if (parsed === null) throw new StorageNodeError('NOT_A_NODE_DATASET', 'The dataset is not stored on a storage node', 409);
    if (typeof parsed === 'string') throw new StorageNodeError('STORAGE_NODE_NOT_CONFIGURED', `The dataset's files cannot be reached: ${parsed}`, 409);
    if (!parsed.rel) {
      throw new StorageNodeError('NODE_ROOT_NOT_A_DATASET', `${formatNodeUri(parsed)} is a whole root of the storage node, not a dataset inside it, so it is not read`, 409);
    }
    return { node: this.node(parsed.nodeId), location: parsed };
  }

  /**
   * Where a node dataset lives in the node's own filesystem, for a training
   * worker running on that node: `{ nodeId, path }`, or null when `storagePath`
   * is not a node location or names a node or root this server does not know.
   * The worker trains in place; nothing is copied off the node.
   */
  nodeLocalPath(storagePath: string | null | undefined): { nodeId: string; path: string } | null {
    const parsed = parseNodeStoragePath(storagePath, this.config.nodes);
    if (parsed === null || typeof parsed === 'string') return null;
    const node = this.config.nodes.find((n) => n.id === parsed.nodeId);
    return node ? { nodeId: node.id, path: absolutePathOf(node, parsed) } : null;
  }

  /** Object access to a registered node dataset, for the episode and frame readers. */
  datasetStore(storagePath: string): DatasetObjectStore {
    const { node, location } = this.resolveDataset(storagePath);
    const at = (path: string): NodeLocation => ({ ...location, rel: location.rel ? `${location.rel}/${path}` : path });
    const missing = (error: unknown) => error instanceof StorageNodeError && (error.statusCode === 404 || error.code === 'NOT_A_FILE');
    return {
      read: async (path) => {
        try {
          return await this.readWhole(node, at(path));
        } catch (error) {
          if (missing(error)) return null;
          throw error;
        }
      },
      list: async (prefix) => {
        const clean = prefix.replace(/\/+$/, '');
        try {
          const { files } = await this.walk(node, clean ? at(clean) : location);
          return files.map((f) => (clean ? `${clean}/${f.path}` : f.path));
        } catch (error) {
          if (missing(error) || (error as StorageNodeError).code === 'NOT_A_DIRECTORY') return [];
          throw error;
        }
      },
      stat: async (path) => {
        try {
          const info = await this.transport.call<NodeDirEntry>(node, { op: 'stat', root: this.rootPath(node, location.root), rel: at(path).rel });
          return info.type === 'file' ? { size: info.size ?? 0 } : null;
        } catch (error) {
          if (missing(error)) return null;
          throw error;
        }
      },
      readRange: (path, offset, length) => this.readRange(node, at(path), offset, length),
    };
  }

  /**
   * Register the LeRobot dataset at `path` on a node as a Dataset row, or
   * refresh the row that already points there. Reads `meta/info.json` on the
   * node; the files themselves are not touched.
   */
  async register(nodeId: string, path: unknown, input: RegisterInput = {}): Promise<RegisterResult> {
    const node = this.node(nodeId);
    const location = this.location(node, path);
    if (!location.rel) throw new StorageNodeError('INVALID_PATH', 'A dataset is a directory inside a root, not the root itself', 400);
    const uri = formatNodeUri(location);

    let info: Record<string, unknown>;
    try {
      const raw = await this.readWhole(node, { ...location, rel: `${location.rel}/meta/info.json` }, 4 * 1024 * 1024);
      info = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    } catch (error) {
      if (error instanceof StorageNodeError && error.statusCode >= 500) throw error;
      if (error instanceof StorageNodeError && error.code === 'STORAGE_NODE_UNAVAILABLE') throw error;
      throw new StorageNodeError('NOT_A_LEROBOT_DATASET', `${uri} is not a LeRobot dataset: meta/info.json is missing or not JSON`, 422, { uri });
    }
    const numbers = numbersFromInfo(info);

    const existing = (await this.registeredOn(node)).get(nodePathOf(location));
    if (existing) {
      const changed = existing.totalFrames !== numbers.totalFrames || existing.demonstrationCount !== numbers.demonstrationCount || existing.fps !== numbers.fps;
      if (changed) await datasetService.refreshRegisteredMetadata(existing.id, { ...numbers, infoJson: info });
      return { dataset: await datasetService.get(existing.id), created: false, updated: changed };
    }

    // Checked here, not left to the dataset service, whose plain Error would be a 500.
    if (input.skillId && !(await skillDefinitionRepository.findById(input.skillId))) {
      throw new StorageNodeError('SKILL_NOT_FOUND', `Skill ${input.skillId} does not exist`, 404, { uri });
    }

    const types = await robotTypeRepository.findAll();
    const configured = this.autoRegisterFor(node, nodePathOf(location)).robotType;
    const robotType = pickRobotType(types, {
      requested: input.robotTypeId,
      configured,
      infoRobotType: typeof info.robot_type === 'string' ? info.robot_type : null,
    });
    if (!robotType) {
      throw new StorageNodeError(
        input.robotTypeId ? 'ROBOT_TYPE_NOT_FOUND' : 'ROBOT_TYPE_REQUIRED',
        input.robotTypeId
          ? `Robot type ${input.robotTypeId} does not exist`
          : `No robot type matches "${String(info.robot_type ?? 'unknown')}"; pass robotTypeId, or set robotType on the node's scan path`,
        input.robotTypeId ? 404 : 422,
        { uri, robotTypes: types.map((t) => ({ id: t.id, name: t.name, model: t.model })) },
      );
    }

    const dataset = await datasetService.createOnStorageNode({
      name: input.name?.trim() || posix.basename(location.rel),
      description: input.description?.trim() || `Stored on ${node.label} (${uri}); registered from the storage node, files stay on the node.`,
      robotTypeId: robotType.id,
      ...(input.skillId ? { skillId: input.skillId } : {}),
      storagePath: uri,
      ...numbers,
      infoJson: info,
    });
    logger.info(`[StorageNodes] registered ${uri} as dataset ${dataset.id}`);
    return { dataset, created: true, updated: false };
  }

  /** One auto-register pass over every node: register (or refresh) the settled datasets under autoRegister scan paths. */
  async autoRegisterPass(): Promise<{ registered: string[]; refreshed: string[]; skipped: Array<{ uri: string; reason: string }> }> {
    const out = { registered: [] as string[], refreshed: [] as string[], skipped: [] as Array<{ uri: string; reason: string }> };
    for (const node of this.config.nodes) {
      if (!node.scan.some((s) => s.autoRegister)) continue;
      let result: NodeScan;
      try {
        result = await this.scan(node.id, { refresh: true });
      } catch (error) {
        logger.warn(`[StorageNodes] ${node.id}: scan failed: ${(error as Error).message}`);
        continue;
      }
      for (const found of result.datasets) {
        if (found.kind !== 'lerobot' || !found.autoRegister) continue;
        if (found.registered && !found.registered.stale) continue;
        if (!found.settled) {
          out.skipped.push({ uri: found.uri, reason: found.lockHeld ? 'a writer holds its lock' : 'written to in the last few minutes' });
          continue;
        }
        if (found.problem) {
          out.skipped.push({ uri: found.uri, reason: found.problem });
          continue;
        }
        try {
          const r = await this.register(node.id, found.path);
          if (r.created) out.registered.push(found.uri);
          else if (r.updated) out.refreshed.push(found.uri);
        } catch (error) {
          out.skipped.push({ uri: found.uri, reason: (error as Error).message });
        }
      }
    }
    if (out.registered.length || out.refreshed.length) {
      logger.info(`[StorageNodes] auto-register: ${out.registered.length} new, ${out.refreshed.length} refreshed`);
    }
    return out;
  }

  /** Start the periodic scan + auto-register (STORAGE_NODE_SCAN_INTERVAL_MIN, default 10; 0 = off). */
  start(): void {
    if (this.timer || this.config.nodes.length === 0) return;
    const minutes = envNumber(process.env.STORAGE_NODE_SCAN_INTERVAL_MIN, 10);
    if (minutes <= 0) return;
    const tick = () => {
      void this.autoRegisterPass().catch((error) => logger.warn(`[StorageNodes] auto-register failed: ${(error as Error).message}`));
    };
    setTimeout(tick, 30_000).unref();
    this.timer = setInterval(tick, minutes * 60_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

/** A node that could not be reached is "nowhere to look", never "the dataset is broken". */
function asStoreError(path: string, error: unknown): unknown {
  return error instanceof StorageNodeError && error.statusCode >= 503 ? new DatasetStoreError(path, error) : error;
}

/**
 * A registered node dataset as a {@link DatasetTree}, so validation, stats and
 * modality read it over SSH like any other store.
 */
export class NodeDatasetTree implements DatasetTree {
  readonly kind = 'node' as const;
  readonly root: string;
  private readonly store: DatasetObjectStore;

  constructor(private readonly service: StorageNodeService, storagePath: string) {
    const { location } = service.resolveDataset(storagePath);
    this.root = formatNodeUri(location);
    this.store = service.datasetStore(storagePath);
  }

  async stat(path: string): Promise<TreeEntry | null> {
    try {
      const info = await this.store.stat!(path);
      return info ? { path, size: info.size } : null;
    } catch (error) {
      throw asStoreError(path, error);
    }
  }

  async read(path: string): Promise<Buffer> {
    let body: Buffer | null;
    try {
      body = await this.store.read(path);
    } catch (error) {
      throw asStoreError(path, error);
    }
    if (!body) throw new Error(`No such file in ${this.root}: ${path}`);
    return body;
  }

  async readRange(path: string, offset: number, length: number): Promise<Buffer> {
    try {
      return await this.store.readRange!(path, offset, length);
    } catch (error) {
      throw asStoreError(path, error);
    }
  }

  async list(prefix: string): Promise<TreeEntry[]> {
    const { node, location } = this.service.resolveDataset(this.root);
    const clean = prefix.replace(/\/+$/, '');
    try {
      const { files } = await this.service.walk(node, clean ? { ...location, rel: location.rel ? `${location.rel}/${clean}` : clean } : location);
      return files
        .map((f) => ({ path: clean ? `${clean}/${f.path}` : f.path, size: f.size }))
        .sort((a, b) => a.path.localeCompare(b.path));
    } catch (error) {
      if (error instanceof StorageNodeError && (error.statusCode === 404 || error.code === 'NOT_A_DIRECTORY')) return [];
      throw asStoreError(prefix, error);
    }
  }
}

export const storageNodeService = new StorageNodeService();

setNodeTreeFactory((storagePath) => {
  try {
    return new NodeDatasetTree(storageNodeService, storagePath);
  } catch {
    return null; // a node this server does not know: nothing to open
  }
});

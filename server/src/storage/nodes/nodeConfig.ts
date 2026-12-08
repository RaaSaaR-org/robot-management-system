/**
 * @file nodeConfig.ts
 * @description Storage nodes (GPU boxes that keep datasets on their own disk), as the operator declares them
 * @feature storage
 *
 * A storage node is a machine this server reaches over SSH only — a DGX that
 * trains on datasets in its local filesystem. Nothing is installed or listened
 * on there: every read is one `ssh <host> python3 -` with a fixed helper on
 * stdin (see `remoteHelper.ts`), so the node exposes no port and needs no root.
 *
 * Nodes come from the operator, never from the API: an endpoint that let a
 * member add "a node" would let them point this server's SSH key at any host.
 * The list is read once at start from `STORAGE_NODES_FILE` (YAML or JSON) or
 * the inline `STORAGE_NODES` JSON; an invalid entry is skipped with a reason
 * rather than taking the server down.
 *
 * Each node names its readable directories as `roots` (`datasets →
 * /home/robot/datasets`). A location on a node is `dgx://<node>/<root>/<rel>`;
 * nothing outside a root is ever read, and a root may not be a home directory
 * or a system directory.
 */

import { existsSync, readFileSync } from 'fs';
import { isAbsolute, posix, resolve } from 'path';
import { parse as parseYaml } from 'yaml';

/** A directory on the node that may be read. `path` is absolute on the node. */
export interface StorageRoot {
  name: string;
  path: string;
}

/** Where the scanner looks for datasets, and what it does with what it finds. */
export interface ScanTarget {
  /** `<root>/<rel>` — the same shape as a node URI's path. */
  path: string;
  /** How many directory levels below `path` a dataset may sit. */
  maxDepth: number;
  /** Register every settled LeRobot dataset found here as a Dataset row. */
  autoRegister: boolean;
  /** The robot type auto-registered datasets get: an id, a name, or a model; else matched from info.json. */
  robotType?: string;
}

export interface StorageNodeSsh {
  /** Host alias from the server user's `~/.ssh/config`, or a hostname. */
  host: string;
  user?: string;
  port?: number;
  identityFile?: string;
}

/**
 * The NeoDEM runner installed on a node (`dgx-runner/`, TASK-515): Isaac Sim
 * collect and eval jobs and the training worker run there. The server starts
 * jobs with `ssh <node> <bin> -` and the runner's arguments on stdin.
 */
export interface StorageNodeRunner {
  /** Runner path on the node; a leading `~/` is the node user's home. */
  bin: string;
}

export const DEFAULT_RUNNER_BIN = '~/rms/bin/rms-dgx';

export interface StorageNodeConfig {
  id: string;
  label: string;
  ssh: StorageNodeSsh;
  /** Interpreter on the node; stdlib only, 3.8 or newer. */
  python: string;
  /** Set when the node runs the DGX runner (`runner: true` or `{ bin }`). */
  runner?: StorageNodeRunner;
  roots: StorageRoot[];
  scan: ScanTarget[];
  /** Concurrent SSH sessions for metadata calls and for byte streams; together below sshd's MaxSessions (10). */
  maxControlSessions: number;
  maxStreamSessions: number;
}

export interface StorageNodesLoad {
  nodes: StorageNodeConfig[];
  /** Why an entry (or the whole source) was not used, for the log and `GET /api/storage-nodes`. */
  errors: string[];
  /** Where the list came from: a file path, `STORAGE_NODES`, or null when none is configured. */
  source: string | null;
}

export const NODE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ROOT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
/** An ssh destination: no spaces, no leading dash (which ssh would read as an option), no shell syntax. */
const SSH_HOST_PATTERN = /^[A-Za-z0-9_.][A-Za-z0-9_.:%-]{0,252}$/;
const SSH_USER_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const PYTHON_PATTERN = /^[A-Za-z0-9_./-]{1,128}$/;
/** A path the node's shell runs as is: `~/…` or a plain path, nothing a shell would interpret. */
const RUNNER_BIN_PATTERN = /^(~\/)?[A-Za-z0-9_./-]{1,200}$/;

/**
 * Directories that must never be a root themselves, though a directory inside
 * one may be (`/mnt/nvme/datasets`, `/opt/lab/data`): the whole disk and the
 * parents datasets are usually kept under.
 */
export const FORBIDDEN_ROOTS: readonly string[] = ['/', '/home', '/Users', '/var', '/run', '/opt', '/srv', '/tmp',
  '/mnt', '/media', '/private', '/private/var', '/private/tmp'];

/**
 * System trees no root may be in or under: configuration, kernel interfaces,
 * devices, programs and libraries, the superuser's home, and service state
 * (`/var/lib` holds databases and container images, never a dataset).
 */
export const FORBIDDEN_ROOT_TREES: readonly string[] = ['/etc', '/proc', '/sys', '/dev', '/boot', '/usr', '/bin',
  '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/root', '/var/lib', '/var/run', '/private/etc', '/System', '/Library'];

export const DEFAULT_SCAN_DEPTH = 3;
export const MAX_SCAN_DEPTH = 6;

/**
 * Why a root path is refused, or null. The node's helper applies the same
 * rule to the root's real path, so a root that is a symlink to `/` or into
 * `/etc` is refused there even though its configured spelling passes here.
 */
export function forbiddenRootReason(path: string): string | null {
  const normalized = posix.normalize(path).replace(/\/+$/, '') || '/';
  if (!normalized.startsWith('/')) return 'must be an absolute path on the node';
  if (FORBIDDEN_ROOTS.includes(normalized)) return 'is a system directory or the whole disk';
  if (normalized === '/root' || normalized.startsWith('/root/')) return "is the superuser's home directory or inside it";
  if (FORBIDDEN_ROOT_TREES.some((tree) => normalized === tree || normalized.startsWith(`${tree}/`))) {
    return 'is a system directory or inside one';
  }
  // A user's home holds their keys and secrets; a root is a directory inside it.
  if (/^\/(home|Users)\/[^/]+$/.test(normalized)) return 'is a home directory';
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function positiveInt(value: unknown, fallback: number, max: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
}

/** One node entry, or the reason it cannot be used. */
export function parseNodeEntry(raw: unknown, index: number): StorageNodeConfig | string {
  const entry = asRecord(raw);
  const where = `storage node #${index + 1}`;
  if (!entry) return `${where}: not an object`;

  const id = typeof entry.id === 'string' ? entry.id.trim() : '';
  if (!NODE_ID_PATTERN.test(id)) {
    return `${where}: id "${id}" must be lower-case letters, digits and dashes (at most 40)`;
  }
  const label = typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : id;

  let ssh: StorageNodeSsh;
  if (typeof entry.ssh === 'string') {
    ssh = { host: entry.ssh.trim() };
  } else {
    const s = asRecord(entry.ssh);
    if (!s) return `${id}: ssh must be a host alias or { host, user?, port?, identityFile? }`;
    ssh = { host: typeof s.host === 'string' ? s.host.trim() : '' };
    if (s.user !== undefined) {
      if (typeof s.user !== 'string' || !SSH_USER_PATTERN.test(s.user)) return `${id}: ssh.user is not a valid user name`;
      ssh.user = s.user;
    }
    if (s.port !== undefined) {
      const port = Number(s.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return `${id}: ssh.port must be 1-65535`;
      ssh.port = port;
    }
    if (s.identityFile !== undefined) {
      if (typeof s.identityFile !== 'string' || !isAbsolute(s.identityFile)) {
        return `${id}: ssh.identityFile must be an absolute path on this server`;
      }
      ssh.identityFile = s.identityFile;
    }
  }
  if (!SSH_HOST_PATTERN.test(ssh.host)) return `${id}: ssh host "${ssh.host}" is not a host name or alias`;

  const python = typeof entry.python === 'string' ? entry.python.trim() : 'python3';
  if (!PYTHON_PATTERN.test(python)) return `${id}: python must be a command name or path`;

  let runner: StorageNodeRunner | undefined;
  if (entry.runner === true) {
    runner = { bin: DEFAULT_RUNNER_BIN };
  } else if (entry.runner !== undefined && entry.runner !== false && entry.runner !== null) {
    const r = asRecord(entry.runner);
    const bin = r && r.bin !== undefined ? (typeof r.bin === 'string' ? r.bin.trim() : '') : DEFAULT_RUNNER_BIN;
    if (!r || !RUNNER_BIN_PATTERN.test(bin) || bin.split('/').includes('..')) {
      return `${id}: runner must be true or { bin: <path on the node> }`;
    }
    runner = { bin };
  }

  // roots: { name: path } or [{ name, path }]
  const roots: StorageRoot[] = [];
  const rawRoots = entry.roots;
  const rootPairs: Array<[unknown, unknown]> = Array.isArray(rawRoots)
    ? rawRoots.map((r) => [asRecord(r)?.name, asRecord(r)?.path])
    : Object.entries(asRecord(rawRoots) ?? {});
  for (const [name, path] of rootPairs) {
    if (typeof name !== 'string' || !ROOT_NAME_PATTERN.test(name)) {
      return `${id}: root name "${String(name)}" must be lower-case letters, digits, '-' or '_'`;
    }
    if (typeof path !== 'string' || !path.trim()) return `${id}: root "${name}" has no path`;
    const normalized = posix.normalize(path.trim()).replace(/(.)\/+$/, '$1');
    const reason = forbiddenRootReason(normalized);
    if (reason) return `${id}: root "${name}" (${normalized}) ${reason}`;
    if (roots.some((r) => r.name === name)) return `${id}: root "${name}" is declared twice`;
    roots.push({ name, path: normalized });
  }
  if (roots.length === 0) return `${id}: declares no roots, so nothing on it could be read`;

  const scan: ScanTarget[] = [];
  const rawScan = entry.scan === undefined ? roots.map((r) => ({ path: r.name })) : entry.scan;
  if (!Array.isArray(rawScan)) return `${id}: scan must be a list`;
  for (const item of rawScan) {
    const s = typeof item === 'string' ? { path: item } : asRecord(item);
    const path = typeof s?.path === 'string' ? s.path.trim().replace(/^\/+|\/+$/g, '') : '';
    const [rootName, ...rest] = path.split('/');
    if (!roots.some((r) => r.name === rootName)) return `${id}: scan path "${path}" does not start with a declared root`;
    if (rest.some((seg) => !seg || seg === '.' || seg === '..')) return `${id}: scan path "${path}" is not a plain path`;
    scan.push({
      path,
      maxDepth: positiveInt(s?.maxDepth, DEFAULT_SCAN_DEPTH, MAX_SCAN_DEPTH),
      autoRegister: s?.autoRegister === true,
      ...(typeof s?.robotType === 'string' && s.robotType.trim() ? { robotType: s.robotType.trim() } : {}),
    });
  }

  return {
    id,
    label,
    ssh,
    python,
    roots,
    scan,
    maxControlSessions: positiveInt(entry.maxControlSessions, 4, 8),
    maxStreamSessions: positiveInt(entry.maxStreamSessions, 4, 8),
    ...(runner ? { runner } : {}),
  };
}

/** Every valid node of a parsed document (`{ nodes: [...] }` or a bare list), plus why the rest were skipped. */
export function parseStorageNodes(document: unknown): { nodes: StorageNodeConfig[]; errors: string[] } {
  const list = Array.isArray(document) ? document : asRecord(document)?.nodes;
  if (!Array.isArray(list)) return { nodes: [], errors: ['storage nodes: expected a list under "nodes"'] };
  const nodes: StorageNodeConfig[] = [];
  const errors: string[] = [];
  list.forEach((raw, index) => {
    const parsed = parseNodeEntry(raw, index);
    if (typeof parsed === 'string') errors.push(parsed);
    else if (nodes.some((n) => n.id === parsed.id)) errors.push(`${parsed.id}: declared twice; the first is used`);
    else nodes.push(parsed);
  });
  return { nodes, errors };
}

/**
 * The configured nodes: `STORAGE_NODES_FILE` (YAML or JSON) if set, else the
 * inline JSON in `STORAGE_NODES`, else `./storage-nodes.yaml` when it exists.
 */
export function loadStorageNodes(env: NodeJS.ProcessEnv = process.env): StorageNodesLoad {
  const file = env.STORAGE_NODES_FILE?.trim();
  const inline = env.STORAGE_NODES?.trim();
  let source: string | null = null;
  let text: string | null = null;
  if (file) {
    source = resolve(file);
    try {
      text = readFileSync(source, 'utf8');
    } catch (error) {
      return { nodes: [], errors: [`STORAGE_NODES_FILE ${source}: ${(error as Error).message}`], source };
    }
  } else if (inline) {
    source = 'STORAGE_NODES';
    text = inline;
  } else if (existsSync(resolve('storage-nodes.yaml'))) {
    source = resolve('storage-nodes.yaml');
    text = readFileSync(source, 'utf8');
  }
  if (text === null) return { nodes: [], errors: [], source: null };

  let document: unknown;
  try {
    document = parseYaml(text); // YAML is a superset of JSON
  } catch (error) {
    return { nodes: [], errors: [`${source}: ${(error as Error).message}`], source };
  }
  return { ...parseStorageNodes(document), source };
}

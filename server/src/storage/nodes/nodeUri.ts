/**
 * @file nodeUri.ts
 * @description `dgx://<node>/<root>/<rel>` — where a file or dataset lives on a storage node
 * @feature storage
 *
 * The one spelling of a location on a node, used as a Dataset's `storagePath`,
 * in scan results and in evidence: `dgx://gpu-node-1/datasets/lab/lerobot/pick_place_sim_v3`
 * is the directory `lab/lerobot/pick_place_sim_v3` under the root named
 * `datasets` on node `gpu-node-1`. The node's config says which absolute
 * directory that root is, so a URI stays valid when a disk is remounted and
 * never carries a path outside a root.
 *
 * One older spelling is read too: `gpu-node-1:/home/robot/datasets/...` (scp
 * style), which earlier ops scripts registered before nodes existed. It
 * resolves only when the absolute path lies inside one of that node's roots.
 */

import { posix } from 'path';
import { unsafePathReason } from '../../services/datasetUpload/uploadManifest.js';
import { NODE_ID_PATTERN, type StorageNodeConfig, type StorageRoot } from './nodeConfig.js';

export const NODE_URI_SCHEME = 'dgx://';

/** A location on a node, split into its parts. */
export interface NodeLocation {
  nodeId: string;
  /** The root's name (first segment of the path). */
  root: string;
  /** Relative to the root, forward slashes; '' is the root itself. */
  rel: string;
}

/** `dgx://node/root/rel` for a location. */
export function formatNodeUri(location: NodeLocation): string {
  return `${NODE_URI_SCHEME}${location.nodeId}/${location.root}${location.rel ? `/${location.rel}` : ''}`;
}

/** The `<root>/<rel>` part of a location — what the browse and content endpoints take as `path`. */
export function nodePathOf(location: Pick<NodeLocation, 'root' | 'rel'>): string {
  return location.rel ? `${location.root}/${location.rel}` : location.root;
}

/** Why `rel` is not a plain relative path, or null. '' (the root itself) is allowed. */
export function unsafeRelReason(rel: string): string | null {
  if (rel === '') return null;
  return unsafePathReason(rel);
}

/**
 * Split `<root>/<rel>` (the `path` the endpoints take) into root and rel, or
 * the reason it is not one. Trailing slashes are dropped.
 */
export function parseNodePath(path: unknown): { root: string; rel: string } | string {
  if (typeof path !== 'string' || !path.trim()) return 'path is required';
  const trimmed = path.trim().replace(/\/+$/, '');
  const slash = trimmed.indexOf('/');
  const root = slash < 0 ? trimmed : trimmed.slice(0, slash);
  const rel = slash < 0 ? '' : trimmed.slice(slash + 1);
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(root)) return 'path must start with the name of a root';
  const reason = unsafeRelReason(rel);
  return reason ? `path ${reason}` : { root, rel };
}

/** True when `storagePath` names a location on a node in either spelling (it may still not resolve). */
export function looksLikeNodeStoragePath(storagePath: string | null | undefined): boolean {
  const value = (storagePath ?? '').trim();
  // `node:/abs` but not `scheme://…` (an https URL is not a node path).
  return value.startsWith(NODE_URI_SCHEME) || /^[a-z0-9][a-z0-9-]{0,39}:\/(?!\/)/.test(value);
}

/**
 * The location `storagePath` names on one of `nodes`, or null when it is not
 * a node location at all. A node URI whose node or root is not configured is
 * a string reason — a dataset that points at a box this server no longer knows.
 */
export function parseNodeStoragePath(
  storagePath: string | null | undefined,
  nodes: readonly StorageNodeConfig[],
): NodeLocation | string | null {
  const value = (storagePath ?? '').trim();
  if (value.startsWith(NODE_URI_SCHEME)) {
    const rest = value.slice(NODE_URI_SCHEME.length);
    const slash = rest.indexOf('/');
    const nodeId = slash < 0 ? rest : rest.slice(0, slash);
    if (!NODE_ID_PATTERN.test(nodeId)) return `"${value}" does not name a storage node`;
    const node = nodes.find((n) => n.id === nodeId);
    if (!node) return `storage node "${nodeId}" is not configured on this server`;
    const parsed = parseNodePath(slash < 0 ? '' : rest.slice(slash + 1));
    if (typeof parsed === 'string') return `"${value}": ${parsed}`;
    if (!node.roots.some((r) => r.name === parsed.root)) {
      return `storage node "${nodeId}" has no root "${parsed.root}"`;
    }
    return { nodeId, ...parsed };
  }

  // Legacy scp spelling: `<node>:/absolute/path`.
  const legacy = /^([a-z0-9][a-z0-9-]{0,39}):(\/(?!\/).*)$/.exec(value);
  if (!legacy) return null;
  const node = nodes.find((n) => n.id === legacy[1] || n.ssh.host === legacy[1]);
  if (!node) return `storage node "${legacy[1]}" is not configured on this server`;
  const location = locateAbsolutePath(node, legacy[2]);
  return location ?? `${legacy[2]} is not inside a root of storage node "${node.id}"`;
}

/** The root and rel an absolute path on `node` falls in (the longest matching root), or null. */
export function locateAbsolutePath(node: StorageNodeConfig, absolute: string): NodeLocation | null {
  const normalized = posix.normalize(absolute).replace(/(.)\/+$/, '$1');
  let best: StorageRoot | null = null;
  for (const root of node.roots) {
    if (normalized === root.path || normalized.startsWith(`${root.path}/`)) {
      if (!best || root.path.length > best.path.length) best = root;
    }
  }
  if (!best) return null;
  const rel = normalized === best.path ? '' : normalized.slice(best.path.length + 1);
  if (unsafeRelReason(rel)) return null;
  return { nodeId: node.id, root: best.name, rel };
}

/** The absolute path on the node for a location. The node's helper re-checks it against the root's realpath. */
export function absolutePathOf(node: StorageNodeConfig, location: Pick<NodeLocation, 'root' | 'rel'>): string {
  const root = node.roots.find((r) => r.name === location.root);
  if (!root) throw new Error(`storage node "${node.id}" has no root "${location.root}"`);
  return location.rel ? `${root.path}/${location.rel}` : root.path;
}

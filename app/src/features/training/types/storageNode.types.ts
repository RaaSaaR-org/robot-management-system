/**
 * @file storageNode.types.ts
 * @description Storage nodes: GPU boxes (DGX) whose datasets stay on their own disk and are read over SSH (TASK-514)
 * @feature training
 */

/** What the server's last calls said about reaching a node. */
export interface StorageNodeLink {
  state: 'unknown' | 'online' | 'unreachable';
  lastOkAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
  retryAt: string | null;
}

export interface StorageNodeRootStatus {
  name: string;
  path: string;
  exists: boolean;
  totalBytes?: number;
  freeBytes?: number;
  error?: string;
}

export interface StorageNode {
  id: string;
  label: string;
  sshHost: string;
  roots: Array<{ name: string; path: string; uri: string }>;
  scan: Array<{ path: string; maxDepth: number; autoRegister: boolean; robotType?: string }>;
  link: StorageNodeLink;
  /** A probe is still running: `link` and `probe` are the last known state, so ask again shortly. */
  checking?: boolean;
  probe: {
    at: string;
    hostname: string;
    machine: string;
    python: string;
    helperVersion: number;
    roots: StorageNodeRootStatus[];
  } | null;
}

export interface StorageNodesResponse {
  nodes: StorageNode[];
  configErrors: string[];
}

/** A dataset-shaped directory a scan found on a node. */
export interface DiscoveredDataset {
  uri: string;
  nodeId: string;
  /** `<root>/<rel>` — what browse and content take as `path`. */
  path: string;
  name: string;
  kind: 'lerobot' | 'raw';
  sizeBytes: number | null;
  sizePartial?: boolean;
  fileCount?: number | null;
  modifiedAt: string;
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
  episodes?: number;
  episodesDone?: number;
  sample?: Record<string, unknown> | null;
  problem?: string;
  autoRegister: boolean;
  registered: { datasetId: string; name: string; stale: boolean } | null;
}

export interface NodeScan {
  nodeId: string;
  scannedAt: string;
  durationSeconds: number;
  datasets: DiscoveredDataset[];
  errors: Array<{ path: string; error: string }>;
}

export interface NodeDirEntry {
  name: string;
  type: 'dir' | 'file' | 'symlink' | 'other';
  size?: number;
  /** Seconds since the epoch. */
  mtime: number;
  link?: boolean;
  outside?: boolean;
  broken?: boolean;
}

export interface NodeDirPage {
  nodeId: string;
  path: string;
  uri: string;
  entries: NodeDirEntry[];
  nextCursor: string | null;
}

export interface RegisterNodeDatasetInput {
  path: string;
  name?: string;
  robotTypeId?: string;
  description?: string;
}

export interface RegisterNodeDatasetResult {
  dataset: { id: string; name: string } | null;
  created: boolean;
  updated: boolean;
}

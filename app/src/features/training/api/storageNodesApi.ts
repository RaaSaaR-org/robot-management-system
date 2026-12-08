/**
 * @file storageNodesApi.ts
 * @description API calls for storage nodes — datasets that stay on GPU boxes, read over SSH (TASK-514)
 * @feature training
 */

import { apiClient } from '@/api/client';
import type {
  NodeDirPage,
  NodeScan,
  RegisterNodeDatasetInput,
  RegisterNodeDatasetResult,
  StorageNode,
  StorageNodesResponse,
} from '../types/storageNode.types';

const node = (id: string) => `/storage-nodes/${encodeURIComponent(id)}`;

export const storageNodesApi = {
  /** Every configured node and whether it is reachable (probed when the last probe is older than 30 s). */
  async listNodes(refresh = false): Promise<StorageNodesResponse> {
    const response = await apiClient.get<StorageNodesResponse>('/storage-nodes', { params: refresh ? { refresh: '1' } : undefined });
    return response.data;
  },

  async getNode(id: string): Promise<StorageNode> {
    const response = await apiClient.get<{ node: StorageNode }>(node(id));
    return response.data.node;
  },

  /** What the last scan found (cached on the server for 5 min); `refresh` scans now. */
  async listDatasets(id: string, refresh = false): Promise<NodeScan> {
    const response = await apiClient.get<NodeScan>(`${node(id)}/datasets`, { params: refresh ? { refresh: '1' } : undefined });
    return response.data;
  },

  async scan(id: string): Promise<NodeScan> {
    const response = await apiClient.post<NodeScan>(`${node(id)}/scan`);
    return response.data;
  },

  /** One page of a directory on the node. */
  async browse(id: string, path: string, after?: string): Promise<NodeDirPage> {
    const response = await apiClient.get<NodeDirPage>(`${node(id)}/browse`, { params: { path, ...(after ? { after } : {}) } });
    return response.data;
  },

  /** Register a LeRobot dataset on the node as a dataset here (idempotent; refreshes its numbers). */
  async register(id: string, input: RegisterNodeDatasetInput): Promise<RegisterNodeDatasetResult> {
    const response = await apiClient.post<RegisterNodeDatasetResult>(`${node(id)}/register`, input);
    return response.data;
  },

  /** SHA-256 of a file, computed on the node. */
  async checksum(id: string, path: string): Promise<{ sha256: string; size: number }> {
    const response = await apiClient.get<{ sha256: string; size: number }>(`${node(id)}/checksum`, { params: { path } });
    return response.data;
  },

  /**
   * A file's bytes with the bearer token (the route is behind auth, so a bare
   * link only works with auth disabled). For files a browser can hold; large
   * files are better fetched with `curl` against the same endpoint.
   */
  async fetchFile(id: string, path: string): Promise<Blob> {
    const response = await apiClient.get<Blob>(`${node(id)}/content`, { params: { path }, responseType: 'blob' });
    return response.data;
  },

  /** The API path of a file, relative to the API base — for a `curl` line. */
  contentPath(id: string, path: string): string {
    return `${node(id)}/content?path=${encodeURIComponent(path)}&download=1`;
  },
};

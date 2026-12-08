/**
 * @file nodeAccess.ts
 * @description Who may read files on a storage node — the one rule the storage-node routes and every dataset read of a node apply
 * @feature storage
 *
 * A node is platform hardware with no tenant of its own. With multi-tenancy
 * on, one tenant's member must not read a disk that holds another tenant's
 * data, so only a platform `super-admin` reads node files: through
 * `/api/storage-nodes`, and through the dataset endpoints that read a
 * registered node dataset (its files, episodes, frames and video). Without
 * multi-tenancy everyone signed in may, as with any other dataset.
 *
 * The dataset endpoints check this themselves rather than trusting that only
 * a super-admin could have created the row: a row is visible to its whole
 * tenant, and its `storagePath` decides what is read.
 */

import { MULTI_TENANCY_ENABLED } from '../../config/features.js';
import { StorageNodeError } from './nodeTransport.js';
import { looksLikeNodeStoragePath } from './nodeUri.js';

/** The part of a signed-in user this rule looks at. */
export interface NodeReader {
  role?: string;
}

/** True when `reader` may read files on storage nodes. */
export function mayReadStorageNodes(reader: NodeReader | null | undefined): boolean {
  return !MULTI_TENANCY_ENABLED || reader?.role === 'super-admin';
}

/** Throws a 403 `STORAGE_NODE_FORBIDDEN` when `reader` may not read files on storage nodes. */
export function assertMayReadStorageNodes(reader: NodeReader | null | undefined): void {
  if (mayReadStorageNodes(reader)) return;
  throw new StorageNodeError(
    'STORAGE_NODE_FORBIDDEN',
    'Files on storage nodes are read by platform super-admins only while multi-tenancy is on',
    403,
  );
}

/** The same refusal for a dataset whose `storagePath` is on a node; any other dataset passes. */
export function assertMayReadDatasetFiles(reader: NodeReader | null | undefined, storagePath: string | null | undefined): void {
  if (looksLikeNodeStoragePath(storagePath)) assertMayReadStorageNodes(reader);
}

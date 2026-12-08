/**
 * @file storage-nodes.routes.ts
 * @description REST endpoints for storage nodes — GPU boxes whose datasets stay on their own disk (TASK-514).
 *              The contract is docs/dgx-dataset-storage.md.
 * @feature storage
 *
 * Mounted on `/api/storage-nodes` behind `protect`: reading needs a signed-in
 * user, scanning and registering need `member` (the write guard). A `path` is
 * always `<root>/<rel>` on the node — the part of `dgx://<node>/<root>/<rel>`
 * after the node — and nothing outside a configured root can be named.
 *
 * Bytes are never buffered here: `content` pipes the node's `ssh` straight to
 * the response through `sendStoredFile`, with Range, and the SSH call ends when
 * the client leaves.
 */

import { Router, type Request, type Response } from 'express';
import { posix } from 'path';
import { storageNodeService } from '../services/StorageNodeService.js';
import { StorageNodeError } from '../storage/nodes/nodeTransport.js';
import { NODE_URI_SCHEME, nodePathOf, parseNodeStoragePath } from '../storage/nodes/nodeUri.js';
import { sendFailure } from '../utils/routeErrors.js';
import { answeredFileFailure, sendStoredFile } from '../utils/fileResponse.js';
import { MULTI_TENANCY_ENABLED } from '../config/features.js';
import { roleMiddleware } from '../middleware/auth.middleware.js';

export const storageNodeRoutes = Router();

// A node is platform hardware with no tenant of its own: with multi-tenancy on,
// one tenant's member must not browse a disk that holds another's data.
if (MULTI_TENANCY_ENABLED) storageNodeRoutes.use(roleMiddleware('super-admin'));

function isAbort(error: unknown): boolean {
  return (error as { name?: string } | null)?.name === 'AbortError';
}

/** Answer a refusal with its status, sentence and stable `code`; anything unexpected is logged, never echoed. */
function sendNodeError(res: Response, error: unknown, fallback: string): void {
  if (res.destroyed || res.socket?.destroyed || isAbort(error)) return;
  if (error instanceof StorageNodeError) {
    if (res.headersSent) {
      res.destroy(error);
      return;
    }
    const retryAfter = error.context?.retryAfterSeconds;
    if (typeof retryAfter === 'number') res.setHeader('Retry-After', String(retryAfter));
    res.status(error.statusCode).json({ ...error.context, error: error.message, code: error.code });
    return;
  }
  sendFailure(res, error, fallback, 500, { code: 'STORAGE_NODE_ERROR' });
}

function flag(value: unknown): boolean {
  return value === '1' || value === 'true';
}

function limitOf(value: unknown, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new StorageNodeError('INVALID_LIMIT', `limit must be a whole number from 1 to ${max}`, 400);
  }
  return n;
}

// ============================================================================
// GET /api/storage-nodes - Configured nodes and whether each is reachable
// ============================================================================

storageNodeRoutes.get('/', async (req: Request, res: Response) => {
  try {
    const nodes = await storageNodeService.listNodes({ refresh: flag(req.query.refresh) });
    res.json({ nodes, configErrors: storageNodeService.configErrors });
  } catch (error) {
    sendNodeError(res, error, 'Failed to list storage nodes');
  }
});

// ============================================================================
// GET /api/storage-nodes/resolve?uri= - Where a dgx:// URI points, and what is there
// ============================================================================

storageNodeRoutes.get('/resolve', async (req: Request, res: Response) => {
  try {
    const uri = typeof req.query.uri === 'string' ? req.query.uri.trim() : '';
    const parsed = parseNodeStoragePath(uri, storageNodeService.nodes);
    if (parsed === null) throw new StorageNodeError('INVALID_URI', `uri must be ${NODE_URI_SCHEME}<node>/<root>/<path>`, 400);
    if (typeof parsed === 'string') throw new StorageNodeError('UNKNOWN_LOCATION', parsed, 404);
    const stat = await storageNodeService.stat(parsed.nodeId, nodePathOf(parsed));
    res.json({ nodeId: parsed.nodeId, ...stat });
  } catch (error) {
    sendNodeError(res, error, 'Failed to resolve the location');
  }
});

// ============================================================================
// POST /api/storage-nodes/auto-register - Run one auto-register pass now
// ============================================================================

storageNodeRoutes.post('/auto-register', async (_req: Request, res: Response) => {
  try {
    res.json(await storageNodeService.autoRegisterPass());
  } catch (error) {
    sendNodeError(res, error, 'Auto-register failed');
  }
});

// ============================================================================
// GET /api/storage-nodes/:nodeId - One node
// ============================================================================

storageNodeRoutes.get('/:nodeId', async (req: Request, res: Response) => {
  try {
    res.json({ node: await storageNodeService.getNode(req.params.nodeId, { refresh: flag(req.query.refresh) }) });
  } catch (error) {
    sendNodeError(res, error, 'Failed to read the storage node');
  }
});

// ============================================================================
// GET /api/storage-nodes/:nodeId/datasets - What a scan found (cached 5 min)
// POST /api/storage-nodes/:nodeId/scan     - Scan now
// ============================================================================

storageNodeRoutes.get('/:nodeId/datasets', async (req: Request, res: Response) => {
  try {
    res.json(await storageNodeService.scan(req.params.nodeId, { refresh: flag(req.query.refresh) }));
  } catch (error) {
    sendNodeError(res, error, 'Failed to scan the storage node');
  }
});

storageNodeRoutes.post('/:nodeId/scan', async (req: Request, res: Response) => {
  try {
    res.json(await storageNodeService.scan(req.params.nodeId, { refresh: true }));
  } catch (error) {
    sendNodeError(res, error, 'Failed to scan the storage node');
  }
});

// ============================================================================
// GET /api/storage-nodes/:nodeId/browse?path=&after=&limit= - One directory, one page
// ============================================================================

storageNodeRoutes.get('/:nodeId/browse', async (req: Request, res: Response) => {
  try {
    const after = req.query.after;
    if (after !== undefined && typeof after !== 'string') {
      throw new StorageNodeError('INVALID_CURSOR', 'after must be the nextCursor of the previous page', 400);
    }
    const page = await storageNodeService.browse(req.params.nodeId, req.query.path, {
      after: after || undefined,
      limit: limitOf(req.query.limit, 5000, 500),
    });
    res.json({ nodeId: req.params.nodeId, ...page });
  } catch (error) {
    sendNodeError(res, error, 'Failed to list the directory');
  }
});

// ============================================================================
// GET /api/storage-nodes/:nodeId/stat?path= - One entry
// ============================================================================

storageNodeRoutes.get('/:nodeId/stat', async (req: Request, res: Response) => {
  try {
    res.json({ nodeId: req.params.nodeId, ...(await storageNodeService.stat(req.params.nodeId, req.query.path)) });
  } catch (error) {
    sendNodeError(res, error, 'Failed to read the entry');
  }
});

// ============================================================================
// GET|HEAD /api/storage-nodes/:nodeId/content?path=[&download=1] - One file, raw bytes, Range
// ============================================================================

storageNodeRoutes.get('/:nodeId/content', async (req: Request, res: Response) => {
  try {
    const node = storageNodeService.node(req.params.nodeId);
    const location = storageNodeService.location(node, req.query.path);
    const info = await storageNodeService.stat(node.id, nodePathOf(location));
    if (info.type !== 'file') {
      throw new StorageNodeError('NOT_A_FILE', `${info.path} is not a regular file`, 409);
    }
    if (flag(req.query.download)) {
      const name = posix.basename(location.rel || location.root).replace(/["\\\r\n]/g, '_');
      res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    }
    // `sendStream` hands `open` a signal that fires when the client leaves; the SSH call ends with it.
    await sendStoredFile(req, res, {
      size: info.size ?? 0,
      open: (range, signal) => storageNodeService.openFile(node, location, range, signal),
    }, {
      onStreamError: (error) => console.error(`[StorageNodes] ${node.id} ${nodePathOf(location)}: stream failed:`, error.message),
    });
  } catch (error) {
    if (answeredFileFailure(res, error)) return;
    res.removeHeader('Content-Disposition');
    sendNodeError(res, error, 'Failed to read the file');
  }
});

// ============================================================================
// GET /api/storage-nodes/:nodeId/checksum?path= - SHA-256 computed on the node
// ============================================================================

storageNodeRoutes.get('/:nodeId/checksum', async (req: Request, res: Response) => {
  try {
    res.json({ nodeId: req.params.nodeId, ...(await storageNodeService.checksum(req.params.nodeId, req.query.path)) });
  } catch (error) {
    sendNodeError(res, error, 'Failed to compute the checksum');
  }
});

// ============================================================================
// POST /api/storage-nodes/:nodeId/register - A LeRobot dataset on the node becomes a Dataset
// ============================================================================
//
// Body `{ path, name?, description?, robotTypeId?, skillId? }` (or `uri`
// instead of `path`). 201 with the new dataset, 200 with the existing one
// (its numbers refreshed from meta/info.json when they changed). 422
// `NOT_A_LEROBOT_DATASET`, 422 `ROBOT_TYPE_REQUIRED` with the robot types to
// choose from.

storageNodeRoutes.post('/:nodeId/register', async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    let path: unknown = body.path;
    if (path === undefined && typeof body.uri === 'string') {
      const parsed = parseNodeStoragePath(body.uri, storageNodeService.nodes);
      if (!parsed || typeof parsed === 'string' || parsed.nodeId !== req.params.nodeId) {
        throw new StorageNodeError('INVALID_URI', `uri must be ${NODE_URI_SCHEME}${req.params.nodeId}/<root>/<path>`, 400);
      }
      path = nodePathOf(parsed);
    }
    const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
    const result = await storageNodeService.register(req.params.nodeId, path, {
      name: text(body.name),
      description: text(body.description),
      robotTypeId: text(body.robotTypeId),
      skillId: text(body.skillId),
    });
    res.status(result.created ? 201 : 200).json(result);
  } catch (error) {
    sendNodeError(res, error, 'Failed to register the dataset');
  }
});

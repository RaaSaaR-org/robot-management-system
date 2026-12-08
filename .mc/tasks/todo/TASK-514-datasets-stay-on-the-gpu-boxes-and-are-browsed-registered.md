---
id: "TASK-514"
aliases: []
title: "Datasets stay on the GPU boxes and are browsed, registered and fetched over SSH"
slug: "datasets-stay-on-the-gpu-boxes-and-are-browsed-registered"
status: "review"              # backlog | todo | in-progress | review | done | cancelled
priority: 2                   # 1=critical, 2=high, 3=medium, 4=low
owner: "claude"
projects: []
customers: []
tags: ["datasets", "storage", "training", "core"]
sprint: ""
parent: ""
depends_on: []
spe: 8
effort: "high"
due_date: ""
created: "2026-12-08"
updated: "2026-12-08"
---

# Datasets stay on the GPU boxes and are browsed, registered and fetched over SSH

## Description

Datasets are recorded and trained on a GPU box (e.g. a DGX Spark with
terabytes of local NVMe). The control plane can be a small host such as a
Raspberry Pi with tens of GB of disk. The datasets must stay
on the DGX, where training reads them in place, yet be listable, registrable,
viewable and downloadable from NeoDEM on the Pi. This must work across several
DGXs, and no service may listen on a DGX port: the Pi reaches a DGX only over
SSH.

Design, research and deploy notes: `docs/dgx-dataset-storage.md`.

## Details

### Current state (before)

A Dataset's `storagePath` was either a local directory on the server or a
RustFS prefix. An ops script wrote rows with
`storagePath "gpu-node-1:/home/robot/datasets/…"`, which nothing could read:
there were no episodes, no files and no download.

### Server

New code:

- `server/src/storage/nodes/nodeConfig.ts`: the operator's node list
  (`STORAGE_NODES_FILE` YAML/JSON, `STORAGE_NODES`, or `./storage-nodes.yaml`),
  with roots, scan paths and validation.
- `server/src/storage/nodes/nodeUri.ts`: `dgx://<node>/<root>/<rel>` URIs,
  plus the legacy `<node>:/abs` form.
- `server/src/storage/nodes/remoteHelper.ts`: a stdlib Python helper, piped
  to `ssh <host> python3 -` on every call together with its request (both on
  stdin, so no argv limit). It is read-only, with the ops probe, list, walk,
  stat, read, sha256 and scan, and re-checks each root's real path.
- `server/src/storage/nodes/nodeTransport.ts`: the system `ssh` with
  ControlMaster, per-node session pools (4 control + 4 read, where long
  streams leave one read slot to short reads), a circuit breaker, call and
  stream (idle/total) timeouts and the exit-code → HTTP mapping.
- `server/src/storage/nodes/nodeAccess.ts`: who may read a node — with
  multi-tenancy on, `super-admin` only — applied by the storage-node routes
  and by every dataset endpoint that reads a node dataset.
- `server/src/services/StorageNodeService.ts`: probe, scan with
  settle/lock detection and a size cache, browse, open, checksum, register,
  and the periodic auto-register. It also provides the `DatasetTree` and
  `DatasetObjectStore` adapters.
- `server/src/routes/storage-nodes.routes.ts`, mounted at
  `/api/storage-nodes`. With multi-tenancy on, it needs `super-admin`.
  Scanning (`POST /scan`, `?refresh=1`) needs `member`.

Existing code that now handles node paths:

- `DatasetService` (delete removes the row only; `create` refuses node paths,
  which only `createOnStorageNode` — register — writes; plus
  `refreshRegisteredMetadata`)
- `lerobot/DatasetTree.ts`
- `DatasetFilesService`
- `dataset-files.routes.ts`
- `datasets.routes.ts` (episodes, frames and video via the v3.0 reader)
- `app.ts` and `index.ts` (start/stop)
- `config/features.ts` (`storageNodesConfigured` in `/api/config/features`)

### Frontend

- `app/src/features/training/types/storageNode.types.ts`
- `app/src/features/training/api/storageNodesApi.ts`
- `app/src/features/training/components/storage/NodeFileBrowser.tsx`
- `app/src/features/training/pages/StorageNodesPage.tsx` at
  `/datasets/storage`, linked from the Datasets page header when the server
  has a node and the user may open it (with multi-tenancy on, super-admins)
- `routes/lazyPages.ts`, `App.tsx`, `e2e/app-routes.spec.ts`, and
  `components/docs/docsRegistry.ts`

### Docs

- `docs/dgx-dataset-storage.md` (new)
- `docs/api.md`, `docs/README.md`, `server/AGENTS.md`, `server/.env.example`,
  `server/storage-nodes.example.yaml` and `CLAUDE.md`

## Acceptance Criteria

- [x] A node is declared only in operator config. Invalid entries, and roots
  that are `/`, a home dir, or in or under a system dir, are refused with a
  reason shown in `GET /api/storage-nodes`; the node's helper refuses a root
  whose real path is one of those (a symlink to `/`).
- [x] `GET /api/storage-nodes` shows each node online or unreachable, with
  free and total bytes per root. An unreachable node answers 503 with
  `Retry-After` and never blocks the other nodes or the list itself: the list
  answers within about 2 s, a node still being probed marked `checking`.
- [x] A scan finds LeRobot datasets (`meta/info.json`) and raw episode sets
  (`episode_*` with `DONE`). It marks datasets still being written, and shows
  which are already registered, including rows using the legacy
  `node:/abs/path` form.
- [x] Browse, stat, content (with Range) and a node-side SHA-256 are confined
  to the configured roots. They refuse `..`, symlinks out of the root, and
  secret-shaped names. The scan does not follow symlinks out of the root.
- [x] With multi-tenancy on, only a `super-admin` reads a node: the
  storage-node routes and the dataset endpoints that read a node dataset
  (files, episodes, frames, video) answer anyone else 403. A node dataset row
  is created by register only (`POST /api/datasets` refuses node paths), and a
  row naming a whole root is never read.
- [x] Register creates a Dataset row with `storagePath dgx://…` from
  `meta/info.json`, or refreshes the row that already points there.
  Auto-register does the same for settled datasets under `autoRegister` scan
  paths.
- [x] The episode viewer (episodes, frames, video) and
  `/api/datasets/:id/files` work on a node dataset. Video comes in windows of
  at most 8 MiB, and open cameras never lock out the short reads.
- [x] Deleting a node dataset removes only the row.
- [x] A node dataset is never published to the Hugging Face Hub
  (`DATASET_NOT_LOCAL`).
- [x] `/datasets/storage` shows the nodes, what was found, Register, and a
  file browser with download. The Datasets page links to it only when the
  server has a node and the user may open it.
- [x] Nothing is installed or listening on the DGX.
- [x] Read-only check against a real DGX node succeeds.

## Test Strategy

- `server/src/storage/nodes/__tests__/`: config, URIs, and ssh arguments. The
  real helper runs against a temp tree via `LocalPythonLauncher` (paging,
  secret hiding, ranges, sha256, refusals, scan settle/lock/known stamps).
  Failure mapping is covered with a fake launcher (exit 255 + breaker, 127,
  timeout, non-writable control dir). Also: a >1 MB request over stdin,
  symlinks out of the root during a scan, a root that links to `/` or `/etc`,
  the read pool's reserved slot, and stream idle/total timeouts.
- `server/src/services/__tests__/StorageNodeService.test.ts`: a hung or
  failed node does not hold up the node list; a scan sends only the raw sets
  the last scan saw.
- `server/src/routes/__tests__/storage-nodes-routes.test.ts`: every route on
  a temp node, plus who may read it with multi-tenancy off and on, the
  member-only refresh, a non-Latin-1 download name, an unknown skill and a
  row naming a whole root.
- `server/src/routes/__tests__/datasets-node-episodes-routes.test.ts`: the
  v3.0 episode viewer on a node dataset, the 8 MiB video window, and the
  super-admin rule with multi-tenancy on.
- `DatasetService.test.ts`: delete is row-only; create refuses node paths.
- `HuggingFacePublishService.test.ts`: publish is refused.
- `write-route-authorization.test.ts`: inventory 400.
- `app/src/features/training/pages/__tests__/StorageNodesPage.test.tsx`
  (incl. a node still `checking`), and
  `app/src/features/training/components/__tests__/DatasetsPage.test.tsx`
  (when the Storage nodes link shows).
- Manual, read-only against a real DGX Spark node:
  - Pi → DGX throughput is ~95 MB/s, ~50 ms per multiplexed call.
  - A scan finds the node's LeRobot datasets and raw sets in ~24 s cold; a rescan takes 0.16 s.

## Notes

Open follow-ups:

- Scan snapshots are not persisted across restarts.
- No DGX-to-DGX replication.
- Training workers do not resolve `dgx://` to a local path yet.
- The optional loopback S3 gateway (doc section 9) is untested.

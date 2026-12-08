---
id: "TASK-517"
aliases: []
title: "Collect jobs on a DGX node re-attach after a server restart"
slug: "collect-jobs-on-a-dgx-node-re-attach-after-a-server-restart"
status: "todo"
priority: 3
owner: "claude"
projects: []
customers: []
tags: ["core"]
sprint: ""
parent: ""
depends_on: ["[[TASK-515]]"]
spe: 5
effort: "medium"
due_date: ""
created: "2026-12-08"
updated: "2026-12-08"
---

# Collect jobs on a DGX node re-attach after a server restart

## Description
An Isaac-teacher collect job (Datasets → Generate synthetic → Isaac Sim teacher) keeps
running on the DGX node when the NeoDEM server restarts, but the server forgets it: the job
disappears from the UI and its dataset is never registered by the job. Make collect jobs
survive a restart the way DGX sim runs already do. Moved here from TASK-515's acceptance
criteria.

## Details

**Current state**
- `server/src/services/CosmosSyntheticService.ts` keeps synthetic jobs in an in-memory
  `jobs` Map only ("one at a time across all modes"). `runOnDgx()` follows the node job
  through `dgxRunnerClient.startFollow('collect', job.id, ['--episodes', N, '--name', name], …)`
  and, on a `completed` result, registers a `ready` Dataset with `storagePath` = the
  runner's `datasetUri` (`dgx://<node>/<root>/<rel>`, LeRobot v3.0) via
  `registerDatasetFromMeta()`.
- `server/src/services/dgx/DgxRunnerClient.ts` already re-attaches after a lost SSH
  connection (same job id, bounded backoff) and stops following without reporting on
  server shutdown (`shutdown()`, `DETACHED_STATUS`). A restart, however, loses the job.
- The runner (`dgx-runner/rms_dgx.py`, `cmd_start`) re-attaches to a live job with the same
  id and replays the result of a job that ended meanwhile (completed, failed or cancelled);
  it never runs an ended job again. Job state on the node:
  `~/runs/rms/jobs/collect-<id>/{params,status,result}.json`.
- The node refuses a second collect while an `rms-collect-*` tmux session is alive, so a
  lost job can no longer cause two Isaac runs side by side, but the user sees no job and a
  new request fails with "another collect job is running".
- Reference pattern: `SimulationService.loadFromDatabase()` re-attaches running DGX eval
  jobs on boot (`startDgxJobProgression`), using the persisted SimulationJob rows.
- A finished dataset may still be registered by the storage-node scan
  (`STORAGE_NODE_SCAN_INTERVAL_MIN`, `StorageNodeService` auto-register) once it has
  settled; registration must not create a second row for the same `storagePath`.

### Server
- Persist isaac-teacher jobs (id, mode, episodes, dataset name, the runner node's id,
  createdAt, status, progress, phase, datasetId) so they outlive the process: a small Prisma model, or a JSON
  state file under the server's data directory if a migration is not wanted. Only the
  `remote: 'dgx'` mode needs it; local generator modes die with the server and stay
  in-memory.
- On boot, load non-terminal isaac-teacher jobs back into `jobs` and call the same follow
  path as `runOnDgx()` with the same job id, name and node; the runner re-attaches or replays.
  The one-at-a-time check (`busy`) must count a re-attached job.
- On a `completed` result, register the dataset unless a Dataset with that `storagePath`
  already exists (the storage-node scan got there first); then link `datasetId` to it.
- When that node is no longer a storage node with `runner` on boot, mark its persisted jobs
  failed with a clear reason.

**Key files**
- `server/src/services/CosmosSyntheticService.ts`
- `server/prisma/schema.prisma` (if a table is added) and its migration
- `server/src/services/dgx/DgxRunnerClient.ts` (reuse as is)
- `server/src/services/SimulationService.ts` (reference: `loadFromDatabase`)
- `server/src/services/__tests__/CosmosSyntheticService.modes.test.ts` or a new
  `CosmosSyntheticService.dgx.test.ts`

## Acceptance Criteria
- [ ] A server restart during an Isaac-teacher collect shows the job again after boot, with progress continuing, and registers its dataset once when it completes
- [ ] A collect that finished while the server was down registers its dataset on the next boot (replayed result), and one that failed or was cancelled shows that status
- [ ] No second Dataset row is created when the storage-node scan registered the same `storagePath` first
- [ ] While a re-attached collect runs, a new collect request is refused as busy by the server, not only by the node

## Test Strategy
- Unit: a fake `dgxRunnerClient` (as in `SimulationService.dgx.test.ts`) and a persisted
  job; construct the service, assert it calls `startFollow('collect', <same id>, …)`,
  feeds progress, and registers exactly one dataset on a replayed `completed` result
  (also when `datasetRepository` already has that `storagePath`).
- Manual: start a 4-episode collect, restart the server mid-way, watch the job come back
  and the dataset appear once.

## Notes
Split out of TASK-515 (PR #522 review): its AC "Collect jobs re-attach after a server
restart too" was unmet when the PR went to review.

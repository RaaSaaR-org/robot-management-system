---
id: "TASK-515"
aliases: []
title: "Collect, train and evaluate on a DGX node from the UI"
slug: "collect-train-and-evaluate-on-a-dgx-node-from-the-ui"
status: "review"
priority: 2
owner: "claude"
projects: []
customers: []
tags: ["core"]
sprint: ""
parent: ""
depends_on: ["[[TASK-514]]"]
spe: 8
effort: "high"
due_date: ""
created: "2026-12-08"
updated: "2026-12-08"
---

# Collect, train and evaluate on a DGX node from the UI

## Description
Make the lifecycle Collect → Train → Evaluate run for real on a DGX node (Isaac Sim + a
Diffusion Policy trainer) from the existing UI, without copying datasets or checkpoints off
the node. Maps onto existing features instead of adding parallel ones.

## Details
- **Collect:** a third synthetic generator mode `isaac-teacher` in
  `server/src/services/CosmosSyntheticService.ts` runs the scripted Isaac teacher on the node
  through `dgx-runner` and registers a `ready` Dataset whose `storagePath` is
  `dgx://<node>/<path>` (LeRobot v3.0).
- **Train:** `diffusion` base model; the DGX runner's worker (`rms-dgx worker`) uses the
  existing `/api/training/workers/*` protocol and claims with `baseModels: ['diffusion']`
  (new optional claim filter in `TrainingOrchestrator.claimNextPendingJob`). Completion
  registers a ModelVersion whose `artifactUri` is the node path of `final/`.
- **Evaluate:** built-in scene `isaac_g1_door_dgx` (`SimulationService`) runs closed-loop
  rollouts on the node, copies one contact sheet per rollout into the run's frames and writes
  one sim `EvaluationEpisode` per rollout. The launch modal picks a registered DGX model.
- `server/src/services/dgx/DgxRunnerClient.ts`: SSH client (`DGX_RUNNER_HOST`,
  `DGX_RUNNER_NODE`, `DGX_RUNNER_BIN`). Node side: `dgx-runner/` (stdlib Python, README).
- Storage nodes (TASK-514, merged in): node URIs are `dgx://<node>/<root>/<rel>`; the worker
  claim carries `dataset.nodeLocation` `{nodeId, path}` resolved by `StorageNodeService.nodeLocalPath`.
- A server restart re-attaches to running DGX sim runs instead of failing them.
- Sim frames load through the API client (an `<img src>` got 401 with auth on).
- `HOST` env limits the server's listen interface (local testing binds 127.0.0.1).

## Acceptance Criteria
- [x] Generating 4-8 Isaac episodes from the Datasets page yields a ready dataset stored on the node
- [x] A Diffusion Policy job on that dataset is claimed by the DGX worker, shows progress, and registers a model
- [x] A sim run of that model on the DGX scene reports success rate, per-rollout episodes and frames
- [x] Without `DGX_RUNNER_HOST` the generator mode and the scene are unavailable/hidden
- [x] Dataset browse/episode viewer for `dgx://` datasets (TASK-514 merged into this branch)
- [x] A server restart during a DGX sim run does not fail it
- [ ] Collect jobs re-attach after a server restart too (synthetic jobs are in memory only)

## Notes
Deploy: see `dgx-runner/README.md`. Verified end to end against a real DGX Spark node:
Isaac collection → Diffusion Policy training via the worker → closed-loop Isaac eval.

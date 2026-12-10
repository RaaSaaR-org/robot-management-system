---
id: "TASK-520"
aliases: []
title: "A twin can carry an Isaac Sim scene"
slug: "a-twin-can-carry-an-isaac-sim-scene"
status: "in-progress"         # backlog | todo | in-progress | review | done | cancelled
priority: 3                   # 1=critical, 2=high, 3=medium, 4=low
owner: "claude"
projects: []
customers: []
tags: ["simulation", "digitaltwin", "server"]
sprint: ""
parent: ""
depends_on: []
spe: 2
effort: "medium"
due_date: ""
created: "2026-12-10"
updated: "2026-12-10"
---

# A twin can carry an Isaac Sim scene

## Description

`DigitalTwin.simSceneBackend` and `SimScene.backend/usdKey` already know `isaac`, but nothing can set them: a
completed build job and `POST /api/simulation/scenes/generate` both register a MuJoCo scene only. A twin whose
room exists as a USD stage on a GPU node (where Isaac Sim runs) therefore shows no simulation scene, and the
training wizard cannot offer it.

`POST /api/simulation/scenes/isaac {twinId, usdUri, name?, description?, embodimentTag?}` registers such a stage.
Nothing is uploaded or built: the URI (`dgx://`, `s3://` or `file://`, ending in `.usd`/`.usda`/`.usdc`/`.usdz`)
says where the stage lives. The twin gets `simSceneKey = usdUri`, `simSceneBackend = 'isaac'`, and the SimScene
registry an `isaac` scene with the twin's bounds (source `twin`). A twin holds one scene, so this replaces a
MuJoCo scene it had. No schema change.

## Acceptance Criteria

- [x] The route validates twinId, the URI scheme and extension, and the optional strings; 404 for an unknown twin.
- [x] The service records the stage on the twin and upserts an `isaac` SimScene without spawning or uploading.
- [x] Route and service unit tests.

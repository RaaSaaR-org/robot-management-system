---
id: "TASK-521"
aliases: []
title: "A simulated evaluation episode can be recorded as sim"
slug: "a-simulated-evaluation-episode-can-be-recorded-as-sim"
status: "in-progress"         # backlog | todo | in-progress | review | done | cancelled
priority: 2                   # 1=critical, 2=high, 3=medium, 4=low
owner: "claude"
projects: []
customers: []
tags: ["evaluation", "simulation", "server"]
sprint: ""
parent: ""
depends_on: []
spe: 2
effort: "medium"
due_date: ""
created: "2026-12-10"
updated: "2026-12-10"
---

# A simulated evaluation episode can be recorded as sim

## Description

`POST /api/evaluation/episodes` is the way an external evaluation (closed-loop rollouts in Isaac Sim on a GPU node)
reaches the evaluation dashboard. Two defects:

1. Every row is stored with `source = 'real'` (the column default) and needs a `robotId`. A simulated rollout
   recorded this way counts as hardware evidence: sim-to-real derivations read `source = 'real'` only (TASK-242).
2. `startedAt`, `endedAt` and `durationMs` are non-null columns but are not checked: a request without them ends in
   Prisma's "does not match what the database expects" instead of a 400 that names the field.

Change: the route takes `source: 'real' | 'sim'` (default `real`, unchanged behaviour). A `sim` episode needs no
`robotId` and is stored on no robot. Dates and duration are validated up front. No schema change.

## Acceptance Criteria

- [x] `source: 'sim'` is stored as `sim` with `robotId = null`; without `source` the row stays `real`.
- [x] `real` still requires `robotId`; an unknown `source` is a 400.
- [x] Missing or invalid `startedAt`/`endedAt`/`durationMs` is a 400 naming them.
- [x] Route and service tests.

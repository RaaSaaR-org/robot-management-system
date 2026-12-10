---
id: "TASK-519"
aliases: []
title: "A cancelled video stream no longer marks its storage node down"
slug: "a-cancelled-video-stream-no-longer-marks-its-storage-node-down"
status: "in-progress"         # backlog | todo | in-progress | review | done | cancelled
priority: 2                   # 1=critical, 2=high, 3=medium, 4=low
owner: "claude"
projects: []
customers: []
tags: ["storage", "datasets", "server"]
sprint: ""
parent: ""
depends_on: []
spe: 2
effort: "medium"
due_date: ""
created: "2026-12-10"
updated: "2026-12-10"
---

# A cancelled video stream no longer marks its storage node down

## Description

Episode videos of a dataset on a storage node (TASK-514) do not play: the first video request answers 206, every
request after it answers 503 `STORAGE_NODE_UNAVAILABLE` ("ssh could not connect") for seconds to minutes, although
the node is reachable.

Cause: a `<video>` cancels its requests all the time (seek, a second camera, Range refill, a closed tab). The
transport then ends the stream's ssh with SIGTERM, and ssh answers SIGTERM with exit 255 — the same code it uses
for "could not connect". `NodeTransport.stream()` mapped that exit to `failure()`, which opens the node's breaker,
so every following request on that node (other cameras, the parquet reads, the next episode) fails fast with 503.
`collect()` was not affected: its kill always sets a reason first.

## Acceptance Criteria

- [x] A stream that this side killed (reader left, aborted) ends as an abort and leaves the node's link state and
      breaker as they were, whatever exit code ssh reports.
- [x] A stream whose ssh exits 255 on its own still marks the node unreachable (existing behaviour).
- [x] Regression test in `nodeTransport.test.ts` with a launcher that exits 255 on kill; it fails without the fix.

## Notes

Reproduced against a live node: three sequential Range requests for the three cameras of one episode gave
206, 503, 503; `ssh host sleep 5` killed with SIGTERM exits 255.

# Datasets on GPU boxes (storage nodes)

Datasets stay on the DGX that records and trains on them. NeoDEM keeps a
registry of them and reads their bytes over SSH only when someone opens them.
Nothing is copied to the control plane. Several DGXs work side by side: each
keeps its own data, and the RMS lists all of them in one place (TASK-514).

The reference setup below is a small control-plane host (a Raspberry Pi 5,
"the Pi") and one or more DGX Spark GPU nodes; any Linux host with `ssh` and
`python3` works as a node.

```
            Pi (control plane)                         gpu-node-1 (and gpu-node-2, …)
 ┌───────────────────────────────────┐         ┌──────────────────────────────────┐
 │ NeoDEM server                     │  ssh    │ ~/datasets/…  (local NVMe)       │
 │  registry: Dataset rows with      │ ──────► │   the source of truth            │
 │    storagePath dgx://node/root/…  │ python3 │ python3 - (stdlib helper, piped  │
 │  StorageNodeService ─ NodeTransport│ ◄────── │   in per call, nothing installed)│
 │  /api/storage-nodes/*             │  bytes  │ Isaac Sim / training write here, │
 │  episode viewer, file download    │         │   read in place                  │
 └───────────────────────────────────┘         └──────────────────────────────────┘
          ▲ browser / rmsctl / Researcher              no listening port, ever
```

## 1. Why this design

### The constraints

- **The Pi is small.** It has 8 GB RAM and 46 GB of free disk, on 1 GbE. It
  cannot hold a dataset, and it should never sit in the data path of training.
- **Training reads in place.** Diffusion Policy training and closed-loop eval
  read the dataset from the DGX's NVMe. Anything that moves the data, or
  changes the on-disk layout, makes training slower or adds a copy step.
- **No ports on the DGX.** The Pi talks to a DGX only over SSH. Anything
  network-like on the DGX binds 127.0.0.1.
- **Private data.** Datasets never leave the operator's own machines: no
  cloud, no external S3, no Hub.
- **Writers are plain processes.** Isaac Sim demos, the LeRobot converter and
  the Researcher's jobs write ordinary files: episodes with a `DONE` marker,
  and LeRobot v3.0 directories. They should keep doing that.
- **Several DGXs.** The data stays on each box. One registry lists all of them.

### Options compared

| Option | In-place training | Pi load | Multi-DGX | Browse/download in UI | Fits "no DGX ports" | Verdict |
|---|---|---|---|---|---|---|
| **(a) S3 server per DGX** (RustFS, MinIO, SeaweedFS, Garage) on 127.0.0.1 + SSH tunnel | Mostly no: RustFS and MinIO keep objects in their own format (`xl.meta`), and SeaweedFS and Garage in volumes or blocks, not as files a trainer can open. Data would be written twice, or training would go through S3 | low | one tunnel per box | yes (S3 API) | yes, with a tunnel unit per box | Too heavy for the job. An extra daemon on every box, a second copy or a format change, and the young or narrowing projects below |
| **(b) Plain files + RMS registry, bytes over ssh exec** | **yes**: files stay where Isaac and the trainer write them | **one `ssh` process per open read** | add a config entry | yes (RMS API) | **yes**: no daemon at all | **Chosen** |
| (c) sshfs / rclone mount on the Pi | yes | a FUSE mount per box | one mount per box | yes | yes | A hung mount blocks the reader, and Node's file I/O runs on a 4-thread pool, so one dead DGX can stall the whole server. sshfs upstream has been largely unmaintained since 2022 |
| (d) JuiceFS | **no**: data becomes chunks in object storage plus a metadata engine | medium | yes | via mount | needs an S3 store and a metadata DB | Wrong shape: it is a distributed file system, not a way to reach files that already exist |

What the comparison rests on:

- **RustFS** stores objects in a MinIO-style layout (`xl.meta` per object), not
  as plain files, and it is pre-1.0. It stays optional in NeoDEM
  (`RUSTFS_ENDPOINT`), and a node-only setup does not need it.
- **MinIO** removed its filesystem/gateway mode in 2022. In 2025 it stripped
  the management console from the community edition, stopped publishing
  binaries and images, and put the repo in maintenance mode.
- **versitygw** and **`rclone serve s3`** are the exception: both serve a
  plain directory as S3, objects as files. That makes them a good *optional*
  extra on top of (b) (section 9), not the base.
- **sshfs** upstream marked itself unmaintained after 3.7.3 (2022). There
  were sporadic later releases, but it is not something to build a server on.
- **Node's libuv threadpool** has 4 threads by default, and every `fs` call on
  a FUSE mount takes one. That is why (b) never mounts anything.

Sources:

- RustFS: <https://github.com/rustfs/rustfs>
- RustFS `xl.meta` format: <https://docs.rs/crate/rustfs-filemeta/0.0.3>
- MinIO gateway migration: <https://blog.min.io/minio-gateway-migration>
- MinIO repo, maintenance-mode notice: <https://github.com/minio/minio>
- MinIO console removal: <https://blocksandfiles.com/2025/06/19/minio-removes-management-features-from-basic-community-edition-object-storage-code/>
- versitygw POSIX backend: <https://github.com/versity/versitygw/wiki/POSIX-Transparent-Namespace>
- `rclone serve s3`: <https://rclone.org/commands/rclone_serve_s3/>
- sshfs releases: <https://github.com/libfuse/sshfs/releases>
- Is sshfs still active: <https://linuxiac.com/is-the-sshfs-project-still-active/>
- JuiceFS architecture: <https://juicefs.com/docs/community/architecture>
- libuv threadpool: <https://docs.libuv.org/en/v1.x/threadpool.html>
- `ssh_config(5)`, ControlMaster: <https://man.openbsd.org/ssh_config>
- `sshd_config(5)`, MaxSessions: <https://man.openbsd.org/sshd_config>
- LeRobot dataset v3: <https://huggingface.co/docs/lerobot/lerobot-dataset-v3>

### Measured on a Pi 5 → DGX Spark link

These were read-only tests.

| What | Result |
|---|---|
| Throughput | ~95 MB/s, which is 1 GbE wire speed. SSH is not the bottleneck |
| One helper call, multiplexed | ~50 ms (the first call also pays the SSH handshake) |
| First full scan of the dataset tree, sizes included | 22.9 s |
| Rescan with cached sizes | 0.16 s |

## 2. Components

All of this is in `server/src/`.

| File | Role |
|---|---|
| `storage/nodes/nodeConfig.ts` | Loads and validates the operator's node list |
| `storage/nodes/nodeUri.ts` | The `dgx://` URIs and path confinement |
| `storage/nodes/remoteHelper.ts` | The read-only Python helper run on the node |
| `storage/nodes/nodeTransport.ts` | Runs `ssh`, multiplexes, applies session limits, the circuit breaker and timeouts, and maps errors |
| `services/StorageNodeService.ts` | Probe, scan, browse, read, checksum, register, auto-register. Also the `DatasetTree` and `DatasetObjectStore` adapters, so the existing readers work on node datasets |
| `routes/storage-nodes.routes.ts` | `/api/storage-nodes/*` |

The Dataset model needs no schema change: a node dataset is a Dataset row
whose `storagePath` is a `dgx://` URI. The existing dataset code learned that
kind of path:

- **Episode viewer.** `datasets.routes.ts` reads episodes, frames and video
  through the same v3.0 reader it uses for RustFS. Parquet footers and row
  groups come over ranged reads, and the mp4 window over a ranged stream.
- **File listing and download.** `GET /api/datasets/:id/files` and
  `/files/content` (`DatasetFilesService`), and so `rmsctl datasets download`,
  work unchanged.
- **Delete.** Deleting a node dataset removes the **registration only**. Files
  on a DGX are never deleted by the RMS (`DatasetService.delete`).

In the app, `/datasets/storage` (the "Storage nodes" button on the Datasets
page) shows each node's status and free space. It lists what the scan found,
lets you register a dataset with one click, and has a file browser with
download, a node-side SHA-256 and "copy `dgx://` URI".

## 3. Addressing

```
dgx://<node>/<root>/<path inside the root>
dgx://gpu-node-1/datasets/lab/lerobot/pick_place_sim_v3
```

- **`node`** is the id from the node list: `[a-z0-9-]`, at most 40 characters.
- **`root`** is a named directory on that node, defined only in the config.
  `rel` is confined to it: the helper resolves the real path, so `..` and
  symlinks pointing out of the root are refused.
- **Legacy form.** The older `<node>:/absolute/path`, as written by
  an earlier ops script, is still read. It is mapped onto a root when it lies
  inside one, so existing rows keep working and are recognised as registered.
- **`GET /api/storage-nodes/resolve?uri=`** turns any of these into a stat of
  the target.

## 4. Configuration

The node list is **operator config only**. Nodes are never added through the
API.

| Source | Format |
|---|---|
| `STORAGE_NODES_FILE` | Path to a YAML or JSON file |
| `STORAGE_NODES` | Inline JSON |
| `./storage-nodes.yaml` | Used when present in the server's working directory |

See `server/storage-nodes.example.yaml`:

```yaml
nodes:
  - id: gpu-node-1
    label: DGX Spark (train)
    ssh: gpu-node-1                # an alias from ~/.ssh/config of the server's user
    roots:
      datasets: /home/robot/datasets
      runs: /home/robot/runs
    scan:
      - path: datasets/lab/lerobot
        autoRegister: true
        robotType: "Unitree G1 arms + Dex3-1 hands"
      - path: datasets/lab/raw
        maxDepth: 1
```

Each entry takes:

- `ssh`: a host alias or `{host, user?, port?, identityFile?}`.
- `python`: default `python3`.
- `roots`: a map, or a list of `{name, path}`.
- `scan`: a list of `{path, maxDepth (≤6, default 3), autoRegister, robotType?}`.
  The default is one entry per root, without auto-register.
- `maxControlSessions` and `maxStreamSessions`: default 4 each.

A root may not be `/`, a system directory or a home directory itself. Use a
directory inside it.

Environment variables (all optional):

| Variable | Default | Meaning |
|---|---|---|
| `STORAGE_NODES_FILE` / `STORAGE_NODES` | — | The node list (see above) |
| `STORAGE_NODE_SCAN_INTERVAL_MIN` | `10` | Scan and auto-register period. `0` turns it off |
| `STORAGE_NODE_SETTLE_SECONDS` | `300` | A LeRobot dataset with a write newer than this, or a held lock, is "being written" and is not auto-registered |
| `STORAGE_NODE_SCAN_SIZE_BUDGET_S` | `60` | Time per scan spent sizing raw sets. Unchanged sets reuse their cached size |
| `STORAGE_NODE_SSH_CONNECT_TIMEOUT_S` | `10` | `ssh -o ConnectTimeout` |
| `STORAGE_NODE_SSH_MULTIPLEX` | `true` | Use one shared SSH connection per node (ControlMaster) |
| `STORAGE_NODE_SSH_PERSIST_S` | `300` | How long the shared connection outlives the last call |
| `STORAGE_NODE_SSH_CONTROL_DIR` | `$TMPDIR/neodem-ssh-<uid>` | Where the control sockets live. Must be writable; if it is not, the server connects without multiplexing |

## 5. API

These routes are behind the server's auth. With multi-tenancy on, they need
`super-admin`, because a node is a platform resource, not a tenant's.

| Method | Path | What |
|---|---|---|
| GET | `/api/storage-nodes` | `{nodes, configErrors}`. Each node has `link` (online / unreachable / unknown, last error) and `probe` (hostname, python, free and total bytes per root). `?refresh=1` probes now; otherwise probes are reused for 30 s |
| GET | `/api/storage-nodes/:node` | One node |
| GET | `/api/storage-nodes/:node/datasets` | The last scan, cached 5 min; `?refresh=1` scans now. Each item has `uri`, `path`, `kind` (`lerobot` or `raw`), size, `settled`, `lerobot{…}` or `episodes`/`episodesDone`, and `registered{datasetId, name, stale}` |
| POST | `/api/storage-nodes/:node/scan` | Scan now |
| GET | `/api/storage-nodes/:node/browse?path=<root>/<rel>&after=&limit=` | One page of a directory (byte-sorted, `nextCursor`) |
| GET | `/api/storage-nodes/:node/stat?path=` | One entry |
| GET, HEAD | `/api/storage-nodes/:node/content?path=[&download=1]` | The file's bytes, streamed from the node. Supports `Range` (206/416) |
| GET | `/api/storage-nodes/:node/checksum?path=` | `{sha256, size}`, computed **on the node** |
| POST | `/api/storage-nodes/:node/register` | Body `{path` or `uri, name?, description?, robotTypeId?, skillId?}`. Creates a Dataset row (201) from `meta/info.json`, or refreshes the numbers of the row that already points there (200). Returns 422 `NOT_A_LEROBOT_DATASET`, or 422 `ROBOT_TYPE_REQUIRED` with the list to pick from |
| POST | `/api/storage-nodes/auto-register` | Run one auto-register pass now |
| GET | `/api/storage-nodes/resolve?uri=` | Stat of a `dgx://` or legacy path |

Errors are `{error, code, …}`:

| Code | Status | Notes |
|---|---|---|
| `STORAGE_NODE_UNAVAILABLE` | 503 | With `Retry-After` |
| `STORAGE_NODE_TIMEOUT` | 504 | |
| `STORAGE_NODE_BUSY` | 503 | |
| `STORAGE_NODE_MISCONFIGURED` | 502 | E.g. python missing |
| `STORAGE_NODE_NOT_FOUND`, `NOT_FOUND`, `UNKNOWN_ROOT` | 404 | |
| `INVALID_PATH` | 400 | |
| `STORAGE_NODE_NOT_CONFIGURED` | 409 | A dataset points at a node this server does not know |

## 6. How it works

### Transport

Every call is

```
ssh <options> <host> "python3 - '<base64 JSON request>'"
```

with the helper script piped to stdin. The helper is stdlib-only (Python
3.8+), so nothing is installed on the DGX, and a new helper version needs no
deploy.

The SSH options are:

- `BatchMode=yes`, `ClearAllForwardings=yes`, `ForwardAgent=no`,
  `UpdateHostKeys=no`
- `ConnectTimeout`, plus server-alive checks
- `ControlMaster=auto` with `ControlPersist`, so all calls to a node share
  one TCP connection

**Sessions.** Each node has two queues, 4 control calls and 4 streams. That
keeps under sshd's default `MaxSessions 10`, and a long download cannot
starve a listing.

**Exit codes** map to HTTP errors:

| Exit | Error |
|---|---|
| 255 | The node is unreachable (503), and the circuit breaker opens |
| 2 with a `NEODEM-ERR {json}` line | The helper's own error (404, 400, …) |
| 127 | Python is missing (502) |

**Circuit breaker.** After an unreachable answer, calls to that node fail fast
for 10 s, then 20 s, and so on up to 120 s. The status probe still goes
through, so the page shows when the node comes back. Other nodes are
unaffected.

**Streams.** The response stream only ends cleanly when ssh exits 0;
otherwise it is destroyed with the error. A client that goes away kills its
ssh process.

### Helper

The helper is read-only by construction: it has no write operations. Its
operations are `probe`, `list`, `walk`, `stat`, `read` (offset and length),
`sha256` and `scan`.

Inside a root it hides and refuses:

- `.ssh`, `.gnupg`, `.aws`, `.docker`, `.kube`, `.password-store`
- `.env*` and `*.secrets`

It reports, rather than follows, symlinks that leave the root.

### Scan

The scanner walks the scan paths up to `maxDepth` and recognises two shapes:

- **LeRobot.** A directory with `meta/info.json`. It reports the codebase
  version, fps, episodes, frames, cameras and robot type.

  It also judges whether the dataset is **settled**: the newest mtime in the
  tree is older than the settle window, and no process holds a lock on
  `<dir>.lock` or `<dir>/.lock`. The lock check is read-only, via
  `/proc/locks`.
- **Raw episode set.** A directory of `episode_*` directories. It reports how
  many there are and how many carry `DONE`, plus a sample of the first
  episode's `meta.json`.

  A full size walk of a big raw set takes seconds, so each set's size is
  cached under a stamp (directory mtime, episode count, `DONE` count). It is
  recomputed only when the stamp changes and the time budget allows.

### Auto-register

Every `STORAGE_NODE_SCAN_INTERVAL_MIN` minutes, each **settled** LeRobot
dataset under a scan path with `autoRegister: true` is registered, or its row
is refreshed when frames, episodes or fps changed.

The robot type comes from:

1. the scan path's `robotType`, matched against RobotType names and models;
2. otherwise `info.json`'s `robot_type`;
3. otherwise the dataset is skipped. You register it by hand, and the
   register call asks for a type.

## 7. Workflows

### Isaac Sim / sim demos

These keep writing to `~/datasets/lab/raw/<set>/episode_*/` and touch
`DONE` last (the sim-to-policy contract). The storage page shows each set with
done/total episodes while it grows. Nothing in the sim code changes.

### LeRobot conversion and training

The converter writes `~/datasets/lab/lerobot/<name>/`, and the trainer reads
it in place. Once the directory has been quiet for 5 minutes, auto-register
gives it a Dataset row with `storagePath dgx://gpu-node-1/datasets/lab/lerobot/<name>`.

To keep a half-written dataset from being registered, have the converter
either:

- write to `<name>.tmp/` and rename it when done, or
- hold a `flock` on `<name>.lock` while writing.

A training job in NeoDEM can name the dataset row as usual. A worker on the
same DGX could resolve the URI to its local path, `<root path>/<rel>`, but
that is not wired yet (section 12).

### Researcher

The Researcher should cite datasets and runs by URI, e.g.
`dgx://gpu-node-1/runs/policy/<stamp>`. It can confirm one exists with
`GET /api/storage-nodes/resolve?uri=`, and get a checksum for its evidence
with `GET …/checksum`, without pulling the bytes to the Pi.

Scripts that created dataset rows themselves can stop: auto-register does
it, and the legacy rows they already made are recognised.

### People

On the Datasets page, use **Storage nodes**. Register, open the episodes and
watch them in the episode viewer, or browse and download single files.

For whole datasets, use `rmsctl datasets download <id>`, or `curl` against
`/api/datasets/:id/files/content`. Either way the bytes come straight from
the DGX through the Pi's stream, with no temp copy.

## 8. Security

- **The DGX listens on nothing.** The Pi reaches it with the server user's
  existing SSH key and `known_hosts` (`BatchMode`, so an unknown host key
  fails instead of prompting). Forwardings are cleared on every call.
- **Read-only.** The helper has no write path, and deleting a node dataset in
  the RMS deletes only the row.
- **Fenced.** Every path is confined to a configured root by real path. Root
  candidates like `/`, `/etc` or a bare home directory are refused at config
  load. Secret-shaped names are hidden and refused.
- **Validated input.** Requests to the helper are a base64 JSON argument, and
  no request data ever reaches a shell. Host, user and python strings are
  validated against strict patterns.
- **Operator-only config.** Nodes come only from config, and the API cannot
  add one. With multi-tenancy on, only `super-admin` reaches the routes.
- **Private data stays put.** Bytes go DGX → Pi → the authenticated client
  in the same network or VPN. Nothing goes to a cloud service.

## 9. Optional: an S3 view per DGX

Some tools want an S3 endpoint, e.g. a LeRobot loader with `s3://`, or a
desktop S3 browser. For those, run a **read-only** S3 gateway over the same
directory on the DGX, bound to loopback, and reach it through an SSH tunnel
from the Pi:

- the gateway is `versitygw posix` or `rclone serve s3`;
- objects are the files themselves, so there is no second copy.

This is not part of this change and has not been tested. The RMS does not
need it.

## 10. Several DGXs

Add one entry per box with its own `id`, `ssh` alias and roots. Then restart
the server. Each node has its own queues, breaker and scan, so an offline
node shows as **Unreachable** and never slows the others. Its registered
datasets stay listed, and they answer 503 with `Retry-After` until it is
back.

Moving data between DGXs, e.g. training on gpu-node-2 with data from gpu-node-1, is
a separate step: `rsync` DGX to DGX over SSH, then register the copy on the
other node. The RMS does not replicate data.

## 11. Failure modes

| What breaks | What you see |
|---|---|
| DGX off or network down | The node shows Unreachable with the ssh error, and its calls answer 503 with `Retry-After` after one failed attempt. The Pi stays responsive |
| sshd at its session limit | Calls queue on the Pi, at most 4+4 per node. After 30 s they answer 503 `STORAGE_NODE_BUSY` |
| Slow or huge directory | Listings are paginated (≤5000 per page), walks are capped (100k entries by default), and scans have a time budget |
| Dataset being written | Shows "Being written" and is not auto-registered |
| Dataset deleted on the DGX | Its row stays. Reads answer 404, and the scan no longer lists it |
| Server restart | Scans are in memory and redone within one interval. Rows are in the DB |
| Control dir not writable | A warning in the log; calls work without multiplexing, each paying a full SSH handshake |

## 12. Not in this slice

- **Scan snapshots** are in memory. A restart rescans: sizes are recomputed
  once, about 20 s per big tree.
- **Replication** or caching between nodes.
- **Writes** through the RMS, such as uploads to a node. Writers on the DGX
  write locally; the RMS only reads.
- **The S3 gateway** in section 9 is a suggestion, not tested.
- **Training workers** do not resolve `dgx://` storage paths to local paths
  yet. Today a job on the DGX is pointed at the directory directly.

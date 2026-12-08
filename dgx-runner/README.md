# DGX runner (`rms-dgx`)

Runs NeoDEM's GPU stages on a DGX node that the server reaches over SSH. The node opens
no port; the server starts jobs with `ssh <node> ~/rms/bin/rms-dgx …` and reads one JSON
object per line. Everything stays on the node: datasets, checkpoints and renders are
registered in NeoDEM by their `dgx://<node>/<root>/<rel>` URI (the storage-node spelling,
see `docs/dgx-dataset-storage.md`) and never uploaded.

| Lifecycle stage | In NeoDEM | On the node |
|---|---|---|
| Collect | Datasets → New dataset → Generate synthetic → **Isaac Sim teacher** | `rms-dgx start collect`: scripted teacher in Isaac Sim (container `rms-collect-<id>`), LeRobot v3.0 conversion |
| Train | Train → New training job → base model **Diffusion Policy** | `rms-dgx worker` (tmux `rms-worker`) claims the job, runs `train_dp.py`, reports progress/checkpoints, registers the model |
| Evaluate | Train → Simulation → New sim run → scene **G1 Door Opening (Isaac Sim, DGX)** | `rms-dgx start eval`: closed-loop rollouts in Isaac Sim (container `rms-eval-<id>-w0`), one contact sheet per rollout |

Every container and tmux session is named `rms-*`. At most one Isaac container per job,
and one collect job per node: `start collect` refuses while another `rms-collect-*` session
is alive, whatever the server believes. A present `RMS_GPU_BLOCK` file (default
`~/rms/gpu-block`) stops new jobs and makes the worker stop training.

The Evaluate scene is a reference: its name (*G1 Door Opening*), the task string the
episodes record (`RMS_TASK_NAME`, default "Open the door") and the success rule the server
shows (door open at least 75 degrees at the end) describe the door task this runner was
built against. The rule that actually decides success is in your `eval_run.py`; the server
records the task string the runner reports with every rollout.

## Install / update (no sudo)

```bash
rsync -a dgx-runner/ gpu-node-1:rms/src/
ssh gpu-node-1 'SIM_SRC=~/work/sim POLICY_SRC=~/work/policy bash ~/rms/src/install.sh'
ssh gpu-node-1 'bash ~/rms/src/install.sh'       # later: update rms-dgx only
```

The Isaac task scripts and the trainer are not part of this repository: they are your own
task code, and the runner expects their interface (`run_isaac.sh <container> <run dir> <teacher>
--out-ds …`, `eval_run.py`, `train_dp.py`). `install.sh` copies the Isaac task scripts (`SIM_SRC`: `run_isaac.sh`, `eval_run.py`, the
teacher) to `~/rms/sim` and the Diffusion Policy trainer (`POLICY_SRC`: `train_dp.py`,
`cached_data.py`) to `~/rms/policy`, then `patch_sim.py` renames containers to `rms-*`, mounts only
`RMS_DATA` read-write and moves the trainer's frame cache under `RMS_CACHE`. It fails
if the upstream scripts no longer match. The trainer runs in an existing venv
(`RMS_POLICY_PY`, lerobot 0.7 + torch cu130). Settings: `~/rms/config.env`
(see `config.env.example`); `RMS_ROOTS` must name the same roots as the node's entry in the
server's storage-node config, so `dgx://` URIs mean the same directory on both sides.

## Training worker

```bash
ssh gpu-node-1 'umask 077; cat > ~/rms/worker.token' < token-file      # = the server's WORKER_API_TOKEN
ssh gpu-node-1 'tmux new -d -s rms-worker "~/rms/bin/rms-dgx worker 2>&1 | tee -a ~/runs/rms/worker.log"'
ssh gpu-node-1 'tmux kill-session -t rms-worker'                       # stop
```

The worker polls `RMS_SERVER_URL` (default `http://127.0.0.1:13001/api`). From a laptop
server that is a reverse tunnel bound to the node's loopback only:
`ssh -N -R 127.0.0.1:13001:127.0.0.1:3001 gpu-node-1`.

It claims with `baseModels: ['diffusion']` and `nodeId: <RMS_NODE>`, and the server routes
by where the dataset lives: this worker gets only `diffusion` jobs whose dataset (every
member, for a mixture) is stored on this node, and an ordinary worker, which sends no
`nodeId`, never gets a job whose dataset is on a node. The worker does not download
datasets, so jobs on object-store datasets stay with the ordinary workers. `RMS_NODE` must
therefore be this node's id in the server's storage-node config. The claim carries
`dataset.nodeLocation` (`{nodeId, path}`), which the server resolves from the dataset's
`dgx://` URI; the worker trains that directory in place and falls back to parsing the URI
with `RMS_ROOTS` when the server sends none.

`tmux kill-session` (SIGHUP), SIGTERM and SIGINT stop the worker cleanly: it kills the
trainer's process group and reports the job failed before it exits, and so does any error
while it watches a training run, so a trainer never keeps running unattended next to the
next job. The final `/complete` (and every `/failed`) is retried with backoff for about four
minutes; if the server is still unreachable the report is kept in
`~/runs/rms/worker/undelivered/` and resent before every later claim, so a dropped tunnel
does not lose a trained model.

## Server side

Set on the NeoDEM server: `DGX_RUNNER_HOST=<ssh alias with key auth>`,
`DGX_RUNNER_NODE=<RMS_NODE>` (if different from the alias), `WORKER_API_TOKEN=…`.
Configure the same machine as a storage node (`STORAGE_NODES_FILE`, roots `datasets` and
`runs`) so its datasets can be browsed and trained in place. Without `DGX_RUNNER_HOST` the
Isaac generator and the DGX scene are hidden. Collect and eval jobs run detached on the node.
When the server's SSH connection drops it starts the same job id again with bounded backoff
(about ten minutes) and the runner re-attaches; a job is failed only when that does not
work. A job that ended in the meantime (completed, failed or cancelled) replays its result
and is never run again. When the server restarts it re-attaches to running DGX sim runs;
collect jobs are not re-attached yet (TASK-517) - the node refuses a second collect while
the first still runs.

## Manual use

```bash
rms-dgx info                                            # health line
rms-dgx start collect --job j1 --episodes 4 --name my-set --follow
rms-dgx start eval --job e1 --checkpoint dgx://gpu-node-1/…/final --starts 4 --follow
rms-dgx status eval --job e1 ; rms-dgx cancel eval --job e1
```

Job state: `~/runs/rms/jobs/<kind>-<id>/{params,status,result}.json`. Datasets:
`$RMS_DATA/{raw,lerobot}/<name>`. Training runs: `~/runs/rms/train/`.

Tests: `python3 -m unittest discover -s dgx-runner/tests`.

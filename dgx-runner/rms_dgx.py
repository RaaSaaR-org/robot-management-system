#!/usr/bin/env python3
"""rms-dgx: the NeoDEM runner on a DGX node (stdlib only, Python >= 3.9).

The server reaches the node over SSH and the node never opens a port. Three jobs:

* ``collect``  - record simulated demonstrations with a scripted Isaac Sim teacher and
                 convert them to a LeRobot v3.0 dataset on the node (Collect stage).
* ``eval``     - closed-loop evaluation of a checkpoint in Isaac Sim (Evaluate stage).
* ``worker``   - a training worker that polls the server's training queue, trains a
                 Diffusion Policy on the node and reports progress, checkpoints and the
                 final model back (Train stage). It talks to the server over HTTP; from a
                 laptop that is an ``ssh -R 127.0.0.1:<port>:localhost:3001`` tunnel.

Long jobs run detached in tmux (session ``rms-<kind>-<id8>``) so a dropped SSH
connection does not kill them. ``start --follow`` / ``follow`` print one JSON object per
line on stdout (``{"type": "progress", ...}`` ... ``{"type": "result", ...}``), which is
what the server parses. Containers and sessions all carry the ``rms-`` prefix.

The server runs ``rms-dgx -`` and writes the arguments to stdin as one JSON array, so
nothing it sends passes through the node's shell. Every file it reports is a
``dgx://<node>/<root>/<rel>`` URI in one of RMS_ROOTS (the storage-node spelling).

Configuration: ``~/rms/config.env`` (KEY=VALUE, see README). Nothing here writes outside
RMS_DATA and RMS_RUNS.
"""
from __future__ import annotations

import argparse
import csv
import http.client
import io
import json
import math
import os
import re
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

HOME = Path.home()
RMS_HOME = Path(os.environ.get("RMS_HOME", HOME / "rms"))
# Matched with fullmatch: `$` alone would let a trailing newline through.
JOB_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,79}")
KINDS = ("collect", "eval")
TERMINAL = ("completed", "failed", "cancelled")


# ---------------------------------------------------------------------------
# config
# ---------------------------------------------------------------------------

DEFAULTS = {
    "RMS_NODE": socket.gethostname(),
    "RMS_SIM": str(RMS_HOME / "sim"),
    "RMS_POLICY_SRC": str(RMS_HOME / "policy"),
    "RMS_POLICY_PY": str(RMS_HOME / "venv/bin/python"),
    "RMS_DATA": str(HOME / "datasets/rms"),
    "RMS_RUNS": str(HOME / "runs/rms"),
    "RMS_GPU_BLOCK": str(RMS_HOME / "gpu-block"),
    "RMS_TEACHER": "teacher.py",
    "RMS_TASK_NAME": "Open the door",
    "RMS_EVAL_MAX_STEPS": "450",
    # Pre-warmed Isaac Sim image the task scripts use; only reported by `info`
    "RMS_WARM_IMAGE": "",
    "RMS_EVAL_PORT": "47900",
    "RMS_SERVER_URL": "http://127.0.0.1:13001/api",
    "RMS_TOKEN_FILE": str(RMS_HOME / "worker.token"),
    "RMS_MAX_EPISODES": "50",
    "RMS_MAX_STARTS": "50",
    "RMS_MAX_TRAIN_STEPS": "20000",
    # Named roots, as in NeoDEM's storage-node config: dgx://<node>/<root>/<rel>
    "RMS_ROOTS": f"datasets={HOME / 'datasets'},runs={HOME / 'runs'}",
}


def load_config(path: Path | None = None) -> dict:
    cfg = dict(DEFAULTS)
    path = path or RMS_HOME / "config.env"
    if path.exists():
        for raw in path.read_text().splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            cfg[k.strip()] = os.path.expanduser(v.strip().strip('"').strip("'"))
    for k in list(cfg):
        if k in os.environ:
            cfg[k] = os.environ[k]
    return cfg


CFG = load_config()


def data_root() -> Path:
    return Path(CFG["RMS_DATA"]).expanduser()


def runs_root() -> Path:
    return Path(CFG["RMS_RUNS"]).expanduser()


def gpu_blocked() -> bool:
    return Path(CFG["RMS_GPU_BLOCK"]).expanduser().exists()


# ---------------------------------------------------------------------------
# helpers (pure, unit-tested)
# ---------------------------------------------------------------------------

def emit(obj: dict) -> None:
    print(json.dumps(obj, separators=(",", ":")), flush=True)


def safe_name(value: str, limit: int = 60) -> str:
    """A dataset/run name that is safe as one path component."""
    s = re.sub(r"[^A-Za-z0-9_.-]+", "-", value.strip()).strip("-.")
    return (s or "dataset")[:limit]


def short_id(job_id: str) -> str:
    return re.sub(r"[^a-z0-9]", "", job_id.lower())[:8] or "job"


def roots() -> dict[str, Path]:
    """Named roots (``datasets`` -> /home/u/datasets), same names as the server's node config."""
    out = {}
    for item in CFG["RMS_ROOTS"].split(","):
        name, sep, path = item.strip().partition("=")
        if sep and name and path:
            out[name.strip()] = Path(os.path.expanduser(path.strip()))
    return out


def node_uri(path: Path | str) -> str:
    """``dgx://<node>/<root>/<rel>`` - how the server names a file on this node (the
    storage-node spelling, longest matching root). A path outside every root has no such
    name and raises ValueError: the server could not read it."""
    p = Path(path)
    best = None
    for name, root in roots().items():
        try:
            rel = p.relative_to(root)
        except ValueError:
            continue
        if best is None or len(str(root)) > len(str(best[1])):
            best = (name, root, rel)
    if best is None:
        raise ValueError(f"{p} is outside every root in RMS_ROOTS ({CFG['RMS_ROOTS']})")
    rel = str(best[2])
    return f"dgx://{CFG['RMS_NODE']}/{best[0]}" + ("" if rel == "." else f"/{rel}")


def parse_node_uri(uri: str) -> Path | None:
    """Local path of a ``dgx://<node>/<root>/<rel>`` URI; None if it names another node or
    a root this node does not have, has an empty, ``.`` or ``..`` segment, or leads out of
    its root (also through a symlink)."""
    if not uri or not uri.startswith("dgx://"):
        return None
    host, sep, p = uri[len("dgx://"):].partition("/")
    if not sep or host != CFG["RMS_NODE"]:
        return None
    first, _, rel = p.partition("/")
    named = roots()
    if first not in named:
        return None
    root = named[first]
    if not rel:
        return root
    # An empty segment would make `rel` absolute (`runs//etc` -> /etc), and Path's join
    # would drop the root.
    if any(part in ("", ".", "..") for part in rel.split("/")):
        return None
    path = root / rel
    try:
        path.resolve().relative_to(root.resolve())
    except (OSError, ValueError):
        return None
    return path


def roots_problem() -> str | None:
    """Why this node's config cannot name its own files, or None. RMS_DATA and RMS_RUNS
    must lie inside a root, or a dataset, checkpoint or render could not be reported."""
    for key in ("RMS_DATA", "RMS_RUNS"):
        try:
            node_uri(Path(CFG[key]))
        except ValueError:
            return (f"{key}={CFG[key]} is outside every root in RMS_ROOTS ({CFG['RMS_ROOTS']}); "
                    "use the roots of this node's entry in the server's storage-node config")
    return None


def eval_metrics(summary: dict, rows: list[dict], max_steps: int) -> dict:
    """Map eval_summary.py's summary.json + episode rows onto the server's SimMetrics."""
    n = int(summary.get("n") or len(rows) or 0)
    ok = int(summary.get("success") or sum(1 for r in rows if r.get("success")))
    walls = [float(r["wall_s"]) for r in rows if isinstance(r.get("wall_s"), (int, float))]
    steps = [int(r["steps"]) for r in rows if isinstance(r.get("steps"), int)]
    final = summary.get("final_deg") or {}
    return {
        "successRate": (ok / n) if n else 0.0,
        "successfulEpisodes": ok,
        "totalEpisodes": n,
        "avgStepsToCompletion": (sum(steps) / len(steps)) if steps else float(max_steps),
        "maxSteps": max_steps,
        "collisionCount": 0,
        "avgEpisodeDuration": (sum(walls) / len(walls)) if walls else 0.0,
        "meanFinalDoorAngleDeg": final.get("mean"),
        "ci95": summary.get("ci95_wilson"),
        "simErrors": int(summary.get("n_sim_error") or 0),
        "successDefinition": summary.get("success_def"),
        "failureModes": {k: v.get("count", 0) for k, v in (summary.get("failure_modes") or {}).items()},
    }


def failure_modes_by_unit(summary: dict) -> dict[int, str]:
    """summary.json lists the rollouts (units) of each failure mode; invert it per rollout."""
    out = {}
    for mode, v in (summary.get("failure_modes") or {}).items():
        for unit in (v or {}).get("units") or []:
            out[int(unit)] = mode
    return out


def train_args(hp: dict, dataset: Path, out: Path, tag: str, max_steps_cap: int) -> list[str]:
    """train_dp.py argv from the server job's hyperparameters."""
    steps = int(hp.get("max_steps") or 0)
    if steps <= 0:
        steps = 1000
    steps = max(10, min(steps, max_steps_cap))
    batch = int(hp.get("batch_size") or 32)
    lr = float(hp.get("learning_rate") or 1e-4)
    val_every = max(10, min(500, steps // 4))
    ckpt_every = max(10, steps // 2)
    return [
        "--dataset", str(dataset), "--out", str(out), "--tag", tag,
        "--steps", str(steps), "--batch-size", str(batch), "--lr", f"{lr:g}",
        "--cameras", str(hp.get("cameras") or "head"), "--resize", "120", "160",
        "--horizon", "16", "--n-obs-steps", "2",
        "--val-every", str(val_every), "--val-batches", "5", "--ckpt-every", str(ckpt_every),
        "--log-every", "10", "--deadline", "", "--no-eval", "--workers", "4",
    ]


# ---------------------------------------------------------------------------
# job bookkeeping (collect / eval)
# ---------------------------------------------------------------------------

def job_dir(kind: str, job_id: str) -> Path:
    return runs_root() / "jobs" / f"{kind}-{job_id}"


def session_name(kind: str, job_id: str) -> str:
    return f"rms-{kind}-{short_id(job_id)}"


def read_json(p: Path, default=None):
    try:
        return json.loads(p.read_text())
    except (OSError, ValueError):
        return default


def write_json(p: Path, obj) -> None:
    tmp = p.with_suffix(p.suffix + ".tmp")
    tmp.write_text(json.dumps(obj, indent=1))
    os.replace(tmp, p)


def set_status(jd: Path, **patch) -> dict:
    st = read_json(jd / "status.json", {}) or {}
    st.update(patch)
    st["updatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    write_json(jd / "status.json", st)
    return st


def tmux_alive(name: str) -> bool:
    try:
        return subprocess.run(["tmux", "has-session", "-t", f"={name}"], capture_output=True).returncode == 0
    except OSError:  # no tmux on this box: nothing of ours can be running
        return False


def tmux_sessions(prefix: str) -> list[str]:
    """Names of the live tmux sessions that start with ``prefix``."""
    try:
        out = subprocess.run(["tmux", "list-sessions", "-F", "#{session_name}"], capture_output=True, text=True)
    except OSError:
        return []
    return [n for n in out.stdout.split() if n.startswith(prefix)] if out.returncode == 0 else []


def log_line(jd: Path, msg: str) -> None:
    with open(jd / "job.log", "a") as fh:
        fh.write(f"{time.strftime('%H:%M:%S')} {msg}\n")


# ---------------------------------------------------------------------------
# collect
# ---------------------------------------------------------------------------

def run_collect(jd: Path) -> int:
    p = read_json(jd / "params.json")
    name = p["name"]
    n = int(p["episodes"])
    ep_start = int(p["epStart"])
    raw = data_root() / "raw" / name
    out = data_root() / "lerobot" / name
    run = jd / "isaac"
    sim = Path(CFG["RMS_SIM"])
    for d in (data_root(), data_root() / "raw", data_root() / "lerobot", raw, run):
        d.mkdir(parents=True, exist_ok=True)
        os.chmod(d, 0o777)  # Isaac runs as uid 1234 inside the container
    set_status(jd, status="generating", phase=f"Recording {n} episodes in Isaac Sim", progress=2,
               rawPath=str(raw), datasetPath=str(out))
    ctr = f"collect-{short_id(jd.name.split('-', 1)[1])}"
    teacher = CFG["RMS_TEACHER"]
    rc = None
    for attempt in range(1, 4):  # Kit occasionally segfaults at start; finished episodes are skipped
        if gpu_blocked():
            set_status(jd, status="failed", error="GPU block is set on the node (gpu-block file present)")
            return 2
        log_line(jd, f"isaac attempt {attempt}")
        cmd = [str(sim / "run_isaac.sh"), ctr, str(run), teacher, "--out-ds", str(raw), "--log", str(run),
               "--ep-start", str(ep_start), "--ep-count", str(n), "--cams", "head"]
        proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        while proc.poll() is None:
            time.sleep(5)
            done = count_done(raw, ep_start, n)
            set_status(jd, progress=min(80, 2 + int(78 * done[0] / n)), generated=done[0], succeeded=done[1],
                       phase=f"Recording episodes in Isaac Sim ({done[0]}/{n} done)")
        rc = proc.returncode
        log_line(jd, f"isaac exit {rc}")
        if count_done(raw, ep_start, n)[0] >= n:
            break
        time.sleep(5)
    generated, succeeded = count_done(raw, ep_start, n)
    if generated == 0:
        set_status(jd, status="failed", error=f"Isaac produced no episodes (exit {rc}); see {run}/run.log")
        return 1
    if succeeded == 0:
        set_status(jd, status="failed", error=f"none of the {generated} episodes succeeded; nothing to train on")
        return 1

    set_status(jd, status="converting", phase="Converting to LeRobot v3.0", progress=85,
               generated=generated, succeeded=succeeded)
    tmp = out.with_name(out.name + ".tmp")
    shutil.rmtree(tmp, ignore_errors=True)
    conv = [CFG["RMS_POLICY_PY"], str(Path(CFG["RMS_POLICY_SRC"]) / "convert_raw_to_lerobot.py"),
            "--raw", str(raw), "--out", str(tmp), "--cameras", "head", "--rebuild"]
    with open(jd / "convert.log", "w") as fh:
        crc = subprocess.run(conv, stdout=fh, stderr=subprocess.STDOUT,
                             env=dict(os.environ, HF_HUB_OFFLINE="1", WANDB_MODE="disabled")).returncode
    if crc != 0 or not (tmp / "meta" / "info.json").exists():
        set_status(jd, status="failed", error=f"LeRobot conversion failed (exit {crc}); see {jd}/convert.log")
        return 1
    shutil.rmtree(out, ignore_errors=True)
    os.replace(tmp, out)
    info = read_json(out / "meta" / "info.json", {})
    stats = read_json(out / "meta" / "stats.json", {}) or {}
    splits = (read_json(out / "meta" / "splits.json", {}) or {}).get("counts")
    result = {
        "datasetUri": node_uri(out), "datasetPath": str(out), "rawPath": str(raw), "node": CFG["RMS_NODE"],
        "name": name, "generated": generated, "succeeded": succeeded, "splits": splits,
        "task": CFG["RMS_TASK_NAME"], "teacher": teacher, "info": info,
        "stats": {k: stats[k] for k in ("observation.state", "action") if k in stats},
    }
    write_json(jd / "result.json", result)
    set_status(jd, status="completed", phase="Completed", progress=100)
    return 0


def count_done(raw: Path, ep_start: int, n: int) -> tuple[int, int]:
    """(finished episodes, successful episodes) in [ep_start, ep_start+n)."""
    done = ok = 0
    for i in range(ep_start, ep_start + n):
        d = raw / f"episode_{i:06d}"
        if (d / "DONE").exists():
            done += 1
            meta = read_json(d / "meta.json", {}) or {}
            if meta.get("success") is True:
                ok += 1
    return done, ok


# ---------------------------------------------------------------------------
# eval
# ---------------------------------------------------------------------------

def run_eval(jd: Path) -> int:
    p = read_json(jd / "params.json")
    ckpt = parse_node_uri(p["checkpoint"])
    starts = int(p["starts"])
    max_steps = int(p.get("maxSteps") or CFG["RMS_EVAL_MAX_STEPS"])
    if ckpt is None or not (ckpt / "config.json").exists():
        set_status(jd, status="failed", error=f"checkpoint not found on {CFG['RMS_NODE']}: {p['checkpoint']}")
        return 1
    if gpu_blocked():
        set_status(jd, status="failed", error="GPU block is set on the node (gpu-block file present)")
        return 2
    run = jd / "isaac"
    run.mkdir(parents=True, exist_ok=True)
    os.chmod(run, 0o777)
    sim = Path(CFG["RMS_SIM"])
    cmd = [sys.executable, str(sim / "eval_run.py"), "--checkpoint", str(ckpt), "--run-dir", str(run),
           "--n-starts", str(starts), "--seed", str(int(p.get("seed", 0))), "--workers", "1",
           "--physics", "v3", "--max-steps", str(max_steps), "--port", CFG["RMS_EVAL_PORT"],
           "--tag", f"eval-{short_id(jd.name.split('-', 1)[1])}", "--retries", "1"]
    set_status(jd, status="running", phase=f"Closed-loop rollouts in Isaac Sim (0/{starts})", progress=3)
    env = dict(os.environ, POLICY_PY=CFG["RMS_POLICY_PY"])
    with open(jd / "eval.log", "a") as fh:
        proc = subprocess.Popen(cmd, stdout=fh, stderr=subprocess.STDOUT, env=env, start_new_session=True)

        def forward(sig, frm):  # tmux kill-session -> let the orchestrator clean up its containers
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
        signal.signal(signal.SIGTERM, forward)
        signal.signal(signal.SIGHUP, forward)
        while proc.poll() is None:
            time.sleep(5)
            rows = eval_rows(run)
            ok = sum(1 for r in rows if r.get("success"))
            set_status(jd, progress=min(95, 3 + int(92 * len(rows) / starts)), done=len(rows), succeeded=ok,
                       phase=f"Closed-loop rollouts in Isaac Sim ({len(rows)}/{starts}, {ok} opened the door)")
    rows = eval_rows(run)
    summary = read_json(run / "eval" / "summary.json", {}) or {}
    if not rows:
        set_status(jd, status="failed", error=f"evaluation produced no rollouts (exit {proc.returncode}); see {jd}/eval.log")
        return 1
    sheets = sorted((run / "eval" / "sheets").glob("u*.jpg"))
    frames = []
    for s in sheets:
        m = re.fullmatch(r"u(\d+)\.jpg", s.name)
        if m:
            frames.append({"episode": int(m.group(1)), "step": 0, "file": s.name, "uri": node_uri(s)})
    modes = failure_modes_by_unit(summary)
    result = {
        "metrics": eval_metrics(summary, rows, max_steps),
        "episodes": [{**{k: r.get(k) for k in ("unit", "success", "door_angle_deg", "max_door_angle_deg", "seed",
                                               "wall_s", "steps", "error")},
                      "failure_mode": modes.get(int(r.get("unit") or 0))} for r in rows],
        "frames": frames, "checkpoint": p["checkpoint"], "task": CFG["RMS_TASK_NAME"],
        "runDir": str(run), "complete": len(rows) >= starts,
    }
    write_json(jd / "result.json", result)
    set_status(jd, status="completed", phase="Completed", progress=100)
    return 0


def eval_rows(run: Path) -> list[dict]:
    rows = {}
    ev = run / "eval"
    for f in sorted(ev.glob("w*/episodes.jsonl")) + [ev / "errors.jsonl"]:
        if not f.exists():
            continue
        for line in f.read_text().splitlines():
            try:
                r = json.loads(line)
            except ValueError:
                continue
            u = r.get("unit")
            if isinstance(u, int) and (u not in rows or ("error" in rows[u] and "error" not in r)):
                rows[u] = r
    return [rows[u] for u in sorted(rows)]


# ---------------------------------------------------------------------------
# CLI: start / follow / status / cancel
# ---------------------------------------------------------------------------

def cmd_start(a) -> int:
    if a.kind not in KINDS:
        return die(f"unknown kind {a.kind}")
    if not JOB_ID_RE.fullmatch(a.job):
        return die("invalid job id")
    problem = roots_problem()
    if problem:
        return die(problem)
    jd = job_dir(a.kind, a.job)
    sess = session_name(a.kind, a.job)
    st = read_json(jd / "status.json")
    # Re-attach (the server restarted or its SSH connection dropped and it starts the same
    # job again): a live job is followed, and one that ended - completed, failed or
    # cancelled - replays its result instead of running again over its own logs. Job ids
    # are unique per job, so this never hides a new request.
    resumable = bool(st) and (st.get("status") in TERMINAL or tmux_alive(sess))
    if resumable:
        return cmd_follow(a) if a.follow else (emit({"type": "started", "job": a.job, "resumed": True}) or 0)
    if gpu_blocked():
        emit({"type": "result", "status": "failed", "error": "GPU block is set on the node"})
        return 2
    if a.kind == "collect":
        # One Isaac collection per node at a time, whatever the server believes: a server
        # that lost track of a running one (restart, lost connection) must not start a
        # second Isaac Sim next to it.
        busy = [n for n in tmux_sessions("rms-collect-") if n != sess]
        if busy:
            return die(f"another collect job is running on {CFG['RMS_NODE']} (tmux session {busy[0]}); "
                       "wait for it to finish or cancel it")
        n = int(a.episodes)
        if not 1 <= n <= int(CFG["RMS_MAX_EPISODES"]):
            return die(f"episodes must be 1..{CFG['RMS_MAX_EPISODES']}")
        params = {"name": safe_name(a.name or f"sim-{short_id(a.job)}"), "episodes": n,
                  "epStart": int(a.ep_start)}
        if (data_root() / "lerobot" / params["name"]).exists():
            return die(f"dataset {params['name']} already exists on {CFG['RMS_NODE']}")
    else:
        n = int(a.starts)
        if not 1 <= n <= int(CFG["RMS_MAX_STARTS"]):
            return die(f"starts must be 1..{CFG['RMS_MAX_STARTS']}")
        if parse_node_uri(a.checkpoint) is None:
            return die(f"checkpoint is not on this node ({CFG['RMS_NODE']}): {a.checkpoint}")
        params = {"checkpoint": a.checkpoint, "starts": n, "seed": int(a.seed),
                  "maxSteps": int(a.max_steps or CFG["RMS_EVAL_MAX_STEPS"])}
    if jd.exists():
        shutil.rmtree(jd)
    jd.mkdir(parents=True)
    write_json(jd / "params.json", params)
    set_status(jd, status="queued", phase="Queued", progress=0, kind=a.kind, job=a.job, session=sess)
    me = str(Path(__file__).resolve())
    inner = f"{shlex.quote(sys.executable)} {shlex.quote(me)} _run {a.kind} {shlex.quote(str(jd))}"
    subprocess.run(["tmux", "new-session", "-d", "-s", sess, inner], check=True)
    if a.follow:
        return cmd_follow(a)
    emit({"type": "started", "job": a.job, "session": sess})
    return 0


def cmd_run(a) -> int:
    jd = Path(a.jobdir)
    try:
        return run_collect(jd) if a.kind == "collect" else run_eval(jd)
    except Exception as e:  # noqa: BLE001 - every failure must end up in status.json
        set_status(jd, status="failed", error=f"{type(e).__name__}: {e}")
        raise


def cmd_follow(a) -> int:
    jd = job_dir(a.kind, a.job)
    sess = session_name(a.kind, a.job)
    last = None
    gone_since = None
    while True:
        st = read_json(jd / "status.json")
        if st is None:
            emit({"type": "result", "status": "failed", "error": "unknown job"})
            return 1
        key = (st.get("status"), st.get("progress"), st.get("phase"))
        if key != last:
            emit({"type": "progress", **{k: st.get(k) for k in ("status", "phase", "progress", "generated",
                                                               "succeeded", "done")}})
            last = key
        if st.get("status") in TERMINAL:
            res = read_json(jd / "result.json", {}) if st["status"] == "completed" else {}
            emit({"type": "result", "status": st["status"], "error": st.get("error"), **(res or {})})
            return 0 if st["status"] == "completed" else 1
        if not tmux_alive(sess):
            gone_since = gone_since or time.time()
            if time.time() - gone_since > 15:
                set_status(jd, status="failed", error="runner session ended unexpectedly")
                continue
        time.sleep(3)


def cmd_status(a) -> int:
    jd = job_dir(a.kind, a.job)
    st = read_json(jd / "status.json")
    emit({"type": "status", **(st or {"status": "unknown"}), "alive": tmux_alive(session_name(a.kind, a.job))})
    return 0


def cmd_cancel(a) -> int:
    jd = job_dir(a.kind, a.job)
    sess = session_name(a.kind, a.job)
    if tmux_alive(sess):
        subprocess.run(["tmux", "kill-session", "-t", f"={sess}"], capture_output=True)
    time.sleep(2)
    tag = short_id(a.job)
    names = subprocess.run(["docker", "ps", "-a", "--format", "{{.Names}}"], capture_output=True, text=True).stdout
    for n in names.split():
        if n.startswith(f"rms-{a.kind}-{tag}") or n.startswith(f"rms-eval-{tag}"):
            subprocess.run(["docker", "rm", "-f", n], capture_output=True)
    if jd.exists():
        st = read_json(jd / "status.json", {}) or {}
        if st.get("status") not in TERMINAL:
            set_status(jd, status="cancelled", phase="Cancelled")
    emit({"type": "cancelled", "job": a.job})
    return 0


def cmd_info(a) -> int:
    """Health/capabilities of the node as one JSON line."""
    sim = Path(CFG["RMS_SIM"])
    image = bool(CFG["RMS_WARM_IMAGE"]) and subprocess.run(
        ["docker", "image", "inspect", CFG["RMS_WARM_IMAGE"]], capture_output=True).returncode == 0
    util = subprocess.run(["nvidia-smi", "--query-gpu=utilization.gpu", "--format=csv,noheader,nounits"],
                          capture_output=True, text=True).stdout.strip().splitlines()
    emit({"type": "info", "node": CFG["RMS_NODE"], "gpuBlocked": gpu_blocked(),
          "simReady": (sim / "run_isaac.sh").exists() and (sim / CFG["RMS_TEACHER"]).exists(),
          "warmImage": image, "policyPython": Path(CFG["RMS_POLICY_PY"]).exists(),
          "gpuUtil": int(util[0]) if util and util[0].isdigit() else None,
          "task": CFG["RMS_TASK_NAME"], "dataRoot": str(data_root()), "runsRoot": str(runs_root()),
          "worker": tmux_alive("rms-worker")})
    return 0


def die(msg: str) -> int:
    emit({"type": "result", "status": "failed", "error": msg})
    return 2


# ---------------------------------------------------------------------------
# training worker
# ---------------------------------------------------------------------------

class Api:
    def __init__(self, base: str, token: str | None):
        self.base = base.rstrip("/")
        self.token = token

    def post(self, path: str, body: dict, timeout: float = 30):
        data = json.dumps(body).encode()
        req = urllib.request.Request(self.base + path, data=data, method="POST",
                                     headers={"Content-Type": "application/json"})
        if self.token:
            req.add_header("Authorization", f"Bearer {self.token}")
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else None)


# How often the worker looks at a running trainer (tests shorten it).
POLL_S = 5.0
# Backoff between attempts at a job's terminal report (/complete, /failed): a reverse tunnel
# that drops for a few minutes must not lose a trained model. After the last attempt the
# report is kept on disk (spool_dir) and resent before every later claim.
TERMINAL_RETRY_S = (2, 5, 10, 30, 60, 120)
# A kept report the server still has not taken after this long is dropped (and logged).
SPOOL_MAX_AGE_S = 7 * 24 * 3600


def log(msg: str) -> None:
    """Worker log line. Its stdout is a pipe into `tee` inside tmux; once `tmux kill-session`
    has closed that, a print raises, and a log line must never be what kills the cleanup."""
    try:
        print(f"[worker] {msg}", flush=True)
    except (OSError, ValueError):
        pass


def gpu_util() -> tuple[int, int]:
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=utilization.gpu,memory.used,memory.total",
                              "--format=csv,noheader,nounits"], capture_output=True, text=True).stdout
    except OSError:
        return 0, 0
    try:
        parts = [x.strip() for x in out.splitlines()[0].split(",")]
        util = int(parts[0])
        mem = int(100 * float(parts[1]) / float(parts[2])) if parts[1].isdigit() and parts[2].isdigit() else 0
        return util, mem
    except (IndexError, ValueError, ZeroDivisionError):
        return 0, 0


def read_csv_rows(p: Path) -> list[dict]:
    """The complete rows of a CSV the trainer is appending to. A last line without its
    newline is still being written (``20,0.`` would read as loss 0.0) and is left out."""
    try:
        with open(p, newline="") as fh:
            text = fh.read()
    except OSError:
        return []
    if not text.endswith("\n"):
        text = text[:text.rfind("\n") + 1]
    try:
        return list(csv.DictReader(io.StringIO(text)))
    except csv.Error:
        return []


def finite(value) -> float | None:
    """``value`` as a finite float, else None (empty, half-written, NaN or inf)."""
    try:
        f = float(value)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def parse_train_row(row: dict) -> tuple[int, float, float | None] | None:
    """(step, loss, lr) of one train_log.csv row; None for a row the trainer is still
    writing (missing or empty fields) or a non-finite loss, which JSON cannot carry."""
    try:
        step = int(row.get("step"))
    except (TypeError, ValueError):
        return None
    loss = finite(row.get("loss"))
    return None if loss is None else (step, loss, finite(row.get("lr")))


def parse_val_row(row: dict) -> float | None:
    return finite(row.get("val_loss"))


def last_parsed(rows: list[dict], parse):
    """The newest row that parses; a half-written last line falls back to the one before."""
    for row in reversed(rows):
        value = parse(row)
        if value is not None:
            return value
    return None


def checkpoint_epoch(name: str) -> int | None:
    """The step of a checkpoint directory (``000500``); None for ``last`` and other links."""
    return int(name) if name.isdigit() else None


def kill_group(proc, grace: float = 60.0) -> None:
    """Stop a trainer started with ``start_new_session=True``: its whole process group (the
    trainer and its data-loader workers), SIGTERM first, SIGKILL after ``grace`` seconds."""
    if proc is None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        proc.poll()
        return
    try:
        proc.wait(grace)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.wait()


def _die_with_parent() -> None:
    """preexec_fn (Linux): the trainer gets SIGTERM when the worker dies, even by SIGKILL."""
    try:
        import ctypes
        ctypes.CDLL("libc.so.6", use_errno=True).prctl(1, signal.SIGTERM)  # PR_SET_PDEATHSIG
    except Exception:  # noqa: BLE001 - best effort; the worker's own cleanup is the main path
        pass


def spool_dir() -> Path:
    return runs_root() / "worker" / "undelivered"


def post_terminal(api: Api, path: str, body: dict, delays=None, sleep=time.sleep) -> str:
    """POST a terminal report, retrying network failures with backoff. Returns ``delivered``,
    ``refused`` (the server answered 4xx; sending it again cannot help) or ``undelivered``."""
    delays = TERMINAL_RETRY_S if delays is None else delays
    for attempt in range(len(delays) + 1):
        try:
            api.post(path, body)
            return "delivered"
        except urllib.error.HTTPError as e:
            if e.code < 500 and e.code not in (408, 429):
                log(f"{path} for job {body.get('jobId')} refused: HTTP {e.code}")
                return "refused"
            err = f"HTTP {e.code}"
        except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError) as e:
            err = f"{type(e).__name__}: {e}"  # tunnel down, server restarting, a cut-off answer
        if attempt < len(delays):
            log(f"{path} for job {body.get('jobId')} failed ({err}); retrying in {delays[attempt]} s")
            sleep(delays[attempt])
    return "undelivered"


def keep_terminal(path: str, body: dict) -> Path | None:
    """Put a terminal report in the spool before it is sent, so a worker that dies while
    retrying (or is killed) still resends it later. None if the disk refused it."""
    d = spool_dir()
    f = d / f"{safe_name(str(body.get('jobId')), 80)}.json"
    try:
        d.mkdir(parents=True, exist_ok=True)
        write_json(f, {"path": path, "body": body})
    except OSError as e:
        log(f"could not keep {path} for job {body.get('jobId')} on disk ({e}); sending it anyway")
        return None
    return f


def deliver_terminal(api: Api, path: str, body: dict, delays=None, sleep=time.sleep, on_kept=None) -> str:
    """Keep a terminal report on disk, send it with post_terminal and drop the kept copy
    once the server answered. An undelivered one stays for flush_spool before the next claim.
    ``on_kept`` runs once the report is on disk (or could not be put there)."""
    kept = keep_terminal(path, body)
    if on_kept:
        on_kept()
    outcome = post_terminal(api, path, body, delays, sleep)
    if outcome != "undelivered":
        if kept:
            kept.unlink(missing_ok=True)
    elif kept:
        log(f"could not send {path} for job {body.get('jobId')}; kept in {kept.parent} and resent before the next claim")
    return outcome


def flush_spool(api: Api) -> None:
    """Resend terminal reports an earlier outage kept (one attempt each, oldest first)."""
    d = spool_dir()
    if not d.is_dir():
        return
    for f in sorted(d.glob("*.json"), key=lambda p: p.stat().st_mtime):
        if time.time() - f.stat().st_mtime > SPOOL_MAX_AGE_S:
            log(f"dropping {f}: the server has not taken it for {SPOOL_MAX_AGE_S // 86400} days")
            f.unlink()
            continue
        item = read_json(f)
        if not isinstance(item, dict) or not isinstance(item.get("body"), dict) or not item.get("path"):
            f.unlink()
            continue
        if post_terminal(api, item["path"], item["body"], delays=()) != "undelivered":
            log(f"sent the kept {item['path']} for job {item['body'].get('jobId')}")
            f.unlink()
        else:
            return  # still unreachable; try again next poll


def report(api: Api, current: dict, path: str, body: dict) -> str:
    """The job's one terminal report. Once it is on disk the worker owes the server nothing
    more for the job: a stop while it is being sent must not add a second, "failed" one."""
    return deliver_terminal(api, path, body, on_kept=lambda: current.update(reported=True))


def install_stop_handlers(stop: dict) -> None:
    """SIGTERM, SIGINT and SIGHUP (``tmux kill-session`` closes the pane) stop the worker
    cleanly: the trainer is killed and the job reported failed before it exits."""
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, lambda s, f: stop.update(flag=True))


def cmd_worker(a) -> int:
    token = os.environ.get("RMS_WORKER_TOKEN")
    tf = Path(CFG["RMS_TOKEN_FILE"]).expanduser()
    if not token and tf.exists():
        token = tf.read_text().strip()
    problem = roots_problem()
    if problem:
        log(problem)
        return 2
    api = Api(a.server or CFG["RMS_SERVER_URL"], token)
    worker_id = a.worker_id or f"{CFG['RMS_NODE']}-dp"
    device = "cuda (DGX GB10)"
    log(f"{worker_id} on node {CFG['RMS_NODE']} -> {api.base} (token {'set' if token else 'none'})")
    stop = {"flag": False}
    install_stop_handlers(stop)
    current: dict = {}
    try:
        while not stop["flag"]:
            flush_spool(api)
            if gpu_blocked():
                time.sleep(30)
                continue
            try:
                # nodeId: only jobs whose dataset is stored on this node, and no others - the
                # server routes a node dataset to the worker on that node only.
                code, body = api.post("/training/workers/claim", {
                    "workerId": worker_id, "device": device, "kinds": ["supervised"],
                    "baseModels": ["diffusion"], "nodeId": CFG["RMS_NODE"]})
            except (urllib.error.URLError, OSError, ValueError) as e:
                log(f"claim failed: {e}")
                time.sleep(15)
                continue
            if code == 204 or not body or not body.get("job"):
                time.sleep(a.poll)
                continue
            current = {"jid": body["job"]["id"], "proc": None, "reported": False}
            try:
                train_job(api, body, worker_id, device, stop, current)
            except Exception as e:  # noqa: BLE001 - the job fails, the worker lives on
                log(f"job {current['jid']} crashed: {type(e).__name__}: {e}")
                if not current["reported"]:
                    report(api, current, "/training/workers/failed",
                           {"jobId": current["jid"], "error": f"worker: {type(e).__name__}: {e}"})
            finally:
                kill_group(current.get("proc"))
            if a.once:
                break
    finally:
        # Whatever ends the worker, no trainer keeps running unattended and the job does not
        # stay `running` on the server.
        kill_group(current.get("proc"))
        if current.get("jid") and not current.get("reported"):
            report(api, current, "/training/workers/failed",
                   {"jobId": current["jid"], "error": "the node's training worker stopped"})
    return 0


def dataset_local_path(ds: dict) -> Path | None:
    """The claimed dataset's directory here. The server resolves a storage-node URI with
    its node config and sends ``nodeLocation`` {nodeId, path}; that wins when it names
    this node. Without it, ``storagePath`` is parsed with RMS_ROOTS."""
    loc = ds.get("nodeLocation") or {}
    if isinstance(loc, dict) and loc.get("path"):
        if loc.get("nodeId") != CFG["RMS_NODE"]:
            return None
        return Path(loc["path"])
    return parse_node_uri(ds.get("storagePath") or "")


def train_job(api: Api, claim: dict, worker_id: str, device: str, stop: dict, current: dict) -> None:
    """Train one claimed job. ``current`` carries the trainer process and whether the job's
    terminal report went out, so the caller can clean up whatever happens in here."""
    job = claim["job"]
    jid = job["id"]
    ds = claim.get("dataset") or {}
    dpath = dataset_local_path(ds)
    if dpath is None or not (dpath / "meta" / "info.json").exists():
        report(api, current, "/training/workers/failed", {"jobId": jid, "error":
               f"dataset is not stored on {CFG['RMS_NODE']} (storagePath {ds.get('storagePath')!r})"})
        return
    splits = read_json(dpath / "meta" / "splits.json", {}) or {}
    if splits and not splits.get("train"):
        report(api, current, "/training/workers/failed",
               {"jobId": jid, "error": "dataset has no episodes in the train split"})
        return
    hp = job.get("hyperparameters") or {}
    out = runs_root() / "train"
    out.mkdir(parents=True, exist_ok=True)
    tag = f"rms-{short_id(jid)}"
    argv = train_args(hp, dpath, out, tag, int(CFG["RMS_MAX_TRAIN_STEPS"]))
    total = int(argv[argv.index("--steps") + 1])
    lr = float(argv[argv.index("--lr") + 1])
    log_path = out / f"{tag}.log"
    log(f"job {jid}: {total} steps on {dpath}")
    env = dict(os.environ, WANDB_MODE="disabled", HF_HUB_OFFLINE="1", PYTHONUNBUFFERED="1",
               RMS_CACHE=str(data_root() / "cache"))
    t0 = time.time()
    with open(log_path, "w") as fh:
        proc = subprocess.Popen([CFG["RMS_POLICY_PY"], str(Path(CFG["RMS_POLICY_SRC"]) / "train_dp.py"), *argv],
                                stdout=fh, stderr=subprocess.STDOUT, env=env, start_new_session=True,
                                cwd=CFG["RMS_POLICY_SRC"],
                                preexec_fn=_die_with_parent if sys.platform.startswith("linux") else None)
    current["proc"] = proc
    try:
        _watch_and_finish(api, jid, proc, log_path, total, lr, t0, worker_id, device, stop, current)
    finally:
        kill_group(proc)  # also when anything above raised: never two trainings on one GPU


def _watch_and_finish(api, jid, proc, log_path, total, lr, t0, worker_id, device, stop, current) -> None:
    run_dir = None
    seen_ckpt: set[str] = set()
    last_step = -1
    last_hb = 0.0
    cancelled = False
    while proc.poll() is None:
        time.sleep(POLL_S)
        if run_dir is None:
            m = re.search(r"\[run\] (\S+)", log_path.read_text(errors="replace"))
            run_dir = Path(m.group(1)) if m else None
        if run_dir is not None:
            row = last_parsed(read_csv_rows(run_dir / "train_log.csv"), parse_train_row)
            if row and row[0] != last_step:
                last_step, loss, row_lr = row
                body = {"jobId": jid, "epoch": 0, "step": last_step, "totalSteps": total,
                        "trainLoss": loss, "learningRate": row_lr if row_lr is not None else lr}
                val = last_parsed(read_csv_rows(run_dir / "val_log.csv"), parse_val_row)
                if val is not None:
                    body["valLoss"] = val
                try:
                    _, resp = api.post("/training/workers/progress", body)
                    if resp and resp.get("status") == "cancel":
                        cancelled = True
                except Exception as e:  # noqa: BLE001
                    log(f"progress failed: {e}")
            ckpts = run_dir / "checkpoints"
            for c in sorted(ckpts.glob("*")) if ckpts.is_dir() else []:
                epoch = checkpoint_epoch(c.name)
                if epoch is None or c.name in seen_ckpt or not any(c.glob("*train_state.json")):
                    continue
                seen_ckpt.add(c.name)
                try:
                    api.post("/training/workers/checkpoint", {"jobId": jid, "epoch": epoch,
                                                              "checkpointUri": node_uri(c)})
                except Exception as e:  # noqa: BLE001
                    log(f"checkpoint report failed: {e}")
        if time.time() - last_hb > 30:
            last_hb = time.time()
            g, m = gpu_util()
            try:
                _, resp = api.post("/training/workers/heartbeat", {"jobId": jid, "gpuUtil": g, "memoryUtil": m,
                                                                    "workerId": worker_id, "device": device})
                if resp and resp.get("status") == "stop":
                    cancelled = True
            except Exception as e:  # noqa: BLE001
                log(f"heartbeat failed: {e}")
        if cancelled or stop["flag"] or gpu_blocked():
            kill_group(proc)
            if cancelled:
                current["reported"] = True  # the server cancelled it; nothing to report back
            else:
                report(api, current, "/training/workers/failed", {"jobId": jid, "error":
                       "stopped on the node (gpu-block or worker shutdown)"})
            log(f"job {jid} stopped (cancelled={cancelled})")
            return
    final = run_dir / "final" if run_dir else None
    if proc.returncode != 0 or final is None or not (final / "config.json").exists():
        tail = log_path.read_text(errors="replace").strip().splitlines()[-5:]
        report(api, current, "/training/workers/failed", {"jobId": jid, "error":
               f"train_dp.py exit {proc.returncode}: {' | '.join(tail)[-400:]}"})
        return
    row = last_parsed(read_csv_rows(run_dir / "train_log.csv"), parse_train_row)
    val = last_parsed(read_csv_rows(run_dir / "val_log.csv"), parse_val_row)
    summary = read_json(run_dir / "summary.json", {}) or {}
    steps = int(summary.get("steps") or (row[0] if row else 0) or total)
    metrics = {"trainingTimeSeconds": round(time.time() - t0, 1), "bestEpoch": steps,
               "trainer": "diffusion-policy (lerobot)"}
    if row:
        metrics["finalLoss"] = row[1]
    if val is not None:
        metrics["validationLoss"] = val
    if row:
        try:
            api.post("/training/workers/progress", {"jobId": jid, "epoch": 0, "step": steps, "totalSteps": total,
                                                    "trainLoss": row[1], "learningRate": lr})
        except Exception as e:  # noqa: BLE001 - the completion below is what matters
            log(f"final progress failed: {e}")
    outcome = report(api, current, "/training/workers/complete",
                     {"jobId": jid, "artifactUri": node_uri(final), "finalMetrics": metrics})
    log(f"job {jid} completed -> {final} (report {outcome})")


# ---------------------------------------------------------------------------

# Commands the server may send on stdin (``rms-dgx -``); ``_run`` and ``worker`` are local.
STDIN_COMMANDS = ("start", "follow", "status", "cancel", "info")


def argv_from_stdin(stream=None) -> list[str] | str:
    """The arguments of ``rms-dgx -``: one JSON array of strings on the first stdin line.
    Returns the list, or why it was refused."""
    line = (stream or sys.stdin).readline(65536)
    try:
        argv = json.loads(line)
    except ValueError:
        return "stdin is not a JSON array of arguments"
    if (not isinstance(argv, list) or not argv or len(argv) > 64
            or not all(isinstance(x, str) and len(x) <= 4096 for x in argv)):
        return "stdin is not a JSON array of arguments"
    if argv[0] not in STDIN_COMMANDS:
        return f"command {argv[0]!r} cannot be sent on stdin"
    return argv


def main(argv=None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if argv == ["-"]:
        argv = argv_from_stdin()
        if isinstance(argv, str):
            return die(argv)
    ap = argparse.ArgumentParser(prog="rms-dgx")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("start")
    s.add_argument("kind", choices=KINDS)
    s.add_argument("--job", required=True)
    s.add_argument("--follow", action="store_true")
    s.add_argument("--episodes", type=int, default=4)
    s.add_argument("--name", default="")
    s.add_argument("--ep-start", type=int, default=300000)
    s.add_argument("--checkpoint", default="")
    s.add_argument("--starts", type=int, default=4)
    s.add_argument("--seed", type=int, default=0)
    s.add_argument("--max-steps", type=int, default=0)
    for name in ("follow", "status", "cancel"):
        p = sub.add_parser(name)
        p.add_argument("kind", choices=KINDS)
        p.add_argument("--job", required=True)
    r = sub.add_parser("_run")
    r.add_argument("kind", choices=KINDS)
    r.add_argument("jobdir")
    sub.add_parser("info")
    w = sub.add_parser("worker")
    w.add_argument("--server", default="")
    w.add_argument("--worker-id", default="")
    w.add_argument("--poll", type=float, default=10)
    w.add_argument("--once", action="store_true")
    a = ap.parse_args(argv)
    if getattr(a, "job", None) and not JOB_ID_RE.fullmatch(a.job):
        return die("invalid job id")
    return {"start": cmd_start, "follow": cmd_follow, "status": cmd_status, "cancel": cmd_cancel,
            "_run": cmd_run, "info": cmd_info, "worker": cmd_worker}[a.cmd](a)


if __name__ == "__main__":
    sys.exit(main())

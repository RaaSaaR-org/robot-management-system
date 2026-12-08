"""Unit tests for the DGX runner's pure parts (stdlib unittest; also runs under pytest).

    python3 -m unittest discover -s dgx-runner/tests
"""
import contextlib
import importlib.machinery
import importlib.util
import io
import json
import os
import signal
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest
import urllib.error
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent


def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


os.environ["RMS_NODE"] = "dgx-test"
os.environ["RMS_ROOTS"] = "datasets=/home/u/datasets,runs=/home/u/runs"
rms = load("rms_dgx", ROOT / "rms_dgx.py")
patch_sim = load("patch_sim", ROOT / "patch_sim.py")


class UriTests(unittest.TestCase):
    def test_round_trip_on_own_node_uses_named_roots(self):
        uri = rms.node_uri("/home/u/runs/rms/train/x/final")
        self.assertEqual(uri, "dgx://dgx-test/runs/rms/train/x/final")
        self.assertEqual(rms.parse_node_uri(uri), Path("/home/u/runs/rms/train/x/final"))
        self.assertEqual(rms.node_uri("/home/u/datasets"), "dgx://dgx-test/datasets")

    def test_only_the_root_relative_spelling_is_accepted(self):
        with self.assertRaises(ValueError):
            rms.node_uri("/opt/elsewhere/x")  # outside every root: the server could not read it
        self.assertIsNone(rms.parse_node_uri("dgx://dgx-test/opt/elsewhere/x"))  # no root "opt"
        self.assertIsNone(rms.parse_node_uri("dgx-test:/home/u/datasets/a"))
        self.assertIsNone(rms.parse_node_uri("/home/u/datasets/a"))
        self.assertIsNone(rms.parse_node_uri("dgx://dgx-test/datasets/../../etc"))
        self.assertIsNone(rms.parse_node_uri("dgx://dgx-test/datasets/a/./b"))

    def test_a_uri_cannot_lead_out_of_its_root(self):
        for uri in ("dgx://dgx-test/runs//etc/passwd", "dgx://dgx-test/runs/x//y", "dgx://dgx-test/runs/x/..",
                    "dgx://dgx-test/runs/x/", "dgx://dgx-test/runs/./x"):
            with self.subTest(uri=uri):
                self.assertIsNone(rms.parse_node_uri(uri))
        self.assertEqual(rms.parse_node_uri("dgx://dgx-test/runs/"), Path("/home/u/runs"))

    def test_a_symlink_out_of_the_root_is_refused(self):
        saved = dict(rms.CFG)
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / "runs"
            (root / "ok").mkdir(parents=True)
            os.symlink("/etc", root / "out")
            try:
                rms.CFG["RMS_ROOTS"] = f"runs={root}"
                self.assertEqual(rms.parse_node_uri("dgx://dgx-test/runs/ok"), root / "ok")
                self.assertIsNone(rms.parse_node_uri("dgx://dgx-test/runs/out/passwd"))
            finally:
                rms.CFG.clear()
                rms.CFG.update(saved)

    def test_the_worker_fallback_refuses_an_escaping_storage_path(self):
        self.assertIsNone(rms.dataset_local_path({"storagePath": "dgx://dgx-test/datasets//etc", "nodeLocation": None}))

    def test_other_node_and_garbage_are_rejected(self):
        self.assertIsNone(rms.parse_node_uri("dgx://other/datasets/x"))
        self.assertIsNone(rms.parse_node_uri("s3://bucket/x"))
        self.assertIsNone(rms.parse_node_uri("relative/path"))
        self.assertIsNone(rms.parse_node_uri(""))

    def test_data_and_runs_must_lie_inside_a_root(self):
        saved = dict(rms.CFG)
        try:
            rms.CFG.update({"RMS_DATA": "/home/u/datasets/rms", "RMS_RUNS": "/home/u/runs/rms"})
            self.assertIsNone(rms.roots_problem())
            rms.CFG["RMS_RUNS"] = "/scratch/runs"
            self.assertIn("RMS_RUNS", rms.roots_problem())
        finally:
            rms.CFG.clear()
            rms.CFG.update(saved)


class StdinArgsTests(unittest.TestCase):
    def test_reads_one_json_array_of_arguments(self):
        self.assertEqual(rms.argv_from_stdin(io.StringIO('["cancel", "eval", "--job", "e1"]\n')),
                         ["cancel", "eval", "--job", "e1"])

    def test_refuses_anything_else(self):
        for line in ("cancel eval --job e1\n", '{"cmd": "info"}\n', "[]\n", '["info", 3]\n', ""):
            with self.subTest(line=line):
                self.assertIn("JSON array", rms.argv_from_stdin(io.StringIO(line)))
        self.assertIn("cannot be sent", rms.argv_from_stdin(io.StringIO('["worker"]\n')))
        self.assertIn("cannot be sent", rms.argv_from_stdin(io.StringIO('["_run", "eval", "/tmp"]\n')))


class NameTests(unittest.TestCase):
    def test_safe_name_is_one_path_component(self):
        self.assertEqual(rms.safe_name("../../etc/passwd"), "etc-passwd")
        self.assertEqual(rms.safe_name("isaac-g1-sim-20261208-0105-6ep"), "isaac-g1-sim-20261208-0105-6ep")
        self.assertEqual(rms.safe_name("   "), "dataset")

    def test_short_id_and_session(self):
        self.assertEqual(rms.short_id("A1F4EABF-5cbc-42fb"), "a1f4eabf")
        self.assertEqual(rms.session_name("eval", "a1f4eabf-5cbc"), "rms-eval-a1f4eabf")

    def test_job_id_pattern(self):
        self.assertTrue(rms.JOB_ID_RE.fullmatch("a1f4eabf-5cbc-42fb-9464-59aa328c59b5"))
        self.assertFalse(rms.JOB_ID_RE.fullmatch("x; rm -rf /"))
        self.assertFalse(rms.JOB_ID_RE.fullmatch("../up"))
        self.assertFalse(rms.JOB_ID_RE.fullmatch("e1\n"))  # `$` would have let this through


class TrainArgsTests(unittest.TestCase):
    def arg(self, argv, flag):
        return argv[argv.index(flag) + 1]

    def test_max_steps_and_caps(self):
        argv = rms.train_args({"max_steps": 1500, "batch_size": 32, "learning_rate": 1e-4},
                              Path("/d"), Path("/o"), "t", 20000)
        self.assertEqual(self.arg(argv, "--steps"), "1500")
        self.assertEqual(self.arg(argv, "--batch-size"), "32")
        self.assertEqual(self.arg(argv, "--deadline"), "")  # never inherit the trainer's 07:45 default
        self.assertIn("--no-eval", argv)
        capped = rms.train_args({"max_steps": 10 ** 6}, Path("/d"), Path("/o"), "t", 20000)
        self.assertEqual(self.arg(capped, "--steps"), "20000")

    def test_default_steps_when_job_sends_epochs_only(self):
        argv = rms.train_args({"epochs": 5}, Path("/d"), Path("/o"), "t", 20000)
        self.assertEqual(self.arg(argv, "--steps"), "1000")


class EvalMetricsTests(unittest.TestCase):
    def test_maps_summary_to_sim_metrics(self):
        rows = [{"unit": 0, "success": 1, "wall_s": 100.0}, {"unit": 1, "success": 0, "wall_s": 300.0},
                {"unit": 2, "success": 0, "wall_s": 200.0, "error": "stall"}]
        summary = {"n": 3, "success": 1, "final_deg": {"mean": 40.0}, "n_sim_error": 1,
                   "failure_modes": {"grasp_missed": {"count": 1}, "success": {"count": 1}}}
        m = rms.eval_metrics(summary, rows, 450)
        self.assertAlmostEqual(m["successRate"], 1 / 3)
        self.assertEqual(m["totalEpisodes"], 3)
        self.assertEqual(m["successfulEpisodes"], 1)
        self.assertEqual(m["avgEpisodeDuration"], 200.0)
        self.assertEqual(m["maxSteps"], 450)
        self.assertEqual(m["meanFinalDoorAngleDeg"], 40.0)
        self.assertEqual(m["simErrors"], 1)
        self.assertEqual(m["failureModes"], {"grasp_missed": 1, "success": 1})

    def test_empty_summary_falls_back_to_rows(self):
        m = rms.eval_metrics({}, [{"success": 1, "wall_s": 10}], 300)
        self.assertEqual(m["successRate"], 1.0)


class CountDoneTests(unittest.TestCase):
    def test_counts_only_finished_episodes_in_range(self):
        with tempfile.TemporaryDirectory() as d:
            raw = Path(d)
            for i, (done, ok) in enumerate([(True, True), (True, False), (False, True)]):
                e = raw / f"episode_{300000 + i:06d}"
                e.mkdir()
                (e / "meta.json").write_text('{"success": %s}' % ("true" if ok else "false"))
                if done:
                    (e / "DONE").write_text("")
            (raw / "episode_000001").mkdir()  # outside the range
            (raw / "episode_000001" / "DONE").write_text("")
            self.assertEqual(rms.count_done(raw, 300000, 3), (2, 1))


class PatchSimTests(unittest.TestCase):
    RUN_ISAAC = (
        'SIM=$HOME/work/task/sim\nDS=$HOME/datasets/task\n'
        'docker run --name "sim-$NAME" img\n[ x ] || docker rm -f "sim-$NAME" >/dev/null 2>&1\n'
    )
    EVAL_RUN = 'docker_rm("sim-" + self.cname)\n    docker_rm(f"sim-eval-{TAG}-w{k}")\n'

    def test_patches_names_and_mounts_and_is_idempotent(self):
        with tempfile.TemporaryDirectory() as d:
            sim = Path(d)
            (sim / "run_isaac.sh").write_text(self.RUN_ISAAC)
            (sim / "eval_run.py").write_text(self.EVAL_RUN)
            patch_sim.patch(sim, "/data/rms")
            patch_sim.patch(sim, "/data/rms")  # second run is a no-op
            s = (sim / "run_isaac.sh").read_text()
            self.assertIn('--name "rms-$NAME"', s)
            self.assertIn("DS=${RMS_DATA:-/data/rms}", s)
            self.assertNotIn('"sim-', s)
            self.assertNotIn('"sim-', (sim / "eval_run.py").read_text())

    def test_fails_loudly_when_upstream_changed(self):
        with tempfile.TemporaryDirectory() as d:
            sim = Path(d)
            (sim / "run_isaac.sh").write_text("something else entirely\n")
            (sim / "eval_run.py").write_text(self.EVAL_RUN)
            with self.assertRaises(SystemExit):
                patch_sim.patch(sim, "/data/rms")



class FailureModesTest(unittest.TestCase):
    def test_inverts_units_per_mode(self):
        summary = {"failure_modes": {"success": {"count": 2, "units": [1, 3]}, "hand_never_at_handle": {"count": 1, "units": [2]}}}
        self.assertEqual(rms.failure_modes_by_unit(summary), {1: "success", 3: "success", 2: "hand_never_at_handle"})
        self.assertEqual(rms.failure_modes_by_unit({}), {})


class DatasetLocalPathTest(unittest.TestCase):
    def test_server_resolved_location_wins_on_this_node(self):
        ds = {"storagePath": "dgx://dgx-test/datasets/a", "nodeLocation": {"nodeId": "dgx-test", "path": "/data/elsewhere/a"}}
        self.assertEqual(rms.dataset_local_path(ds), Path("/data/elsewhere/a"))

    def test_location_on_another_node_is_refused(self):
        ds = {"storagePath": "dgx://dgx-b/datasets/a", "nodeLocation": {"nodeId": "dgx-b", "path": "/x"}}
        self.assertIsNone(rms.dataset_local_path(ds))

    def test_falls_back_to_parsing_the_uri(self):
        self.assertEqual(rms.dataset_local_path({"storagePath": "dgx://dgx-test/datasets/a", "nodeLocation": None}),
                         Path("/home/u/datasets/a"))


# ---------------------------------------------------------------------------
# job bookkeeping and the training worker (temp dirs, fake server, fake trainer)
# ---------------------------------------------------------------------------

class TempNode(unittest.TestCase):
    """A node whose data and runs roots, gpu-block file and trainer live in a temp dir."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.saved = dict(rms.CFG)
        self.saved_poll, self.saved_retry = rms.POLL_S, rms.TERMINAL_RETRY_S
        rms.CFG.update({
            "RMS_DATA": str(self.root / "datasets" / "rms"), "RMS_RUNS": str(self.root / "runs" / "rms"),
            "RMS_ROOTS": f"datasets={self.root / 'datasets'},runs={self.root / 'runs'}",
            "RMS_GPU_BLOCK": str(self.root / "gpu-block"), "RMS_NODE": "dgx-test",
            "RMS_POLICY_PY": sys.executable, "RMS_POLICY_SRC": str(self.root / "policy"),
        })
        rms.POLL_S, rms.TERMINAL_RETRY_S = 0.05, (0, 0)
        self.saved_signals = {s: signal.getsignal(s) for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)}

    def tearDown(self):
        for s, h in self.saved_signals.items():
            signal.signal(s, h)
        rms.CFG.clear()
        rms.CFG.update(self.saved)
        rms.POLL_S, rms.TERMINAL_RETRY_S = self.saved_poll, self.saved_retry
        self.tmp.cleanup()

    def run_main(self, argv):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = rms.main(argv)
        return rc, [json.loads(line) for line in out.getvalue().splitlines() if line.startswith("{")]


class ReattachTests(TempNode):
    def ended_job(self, status, result=None):
        jd = rms.job_dir("eval", "e1")
        jd.mkdir(parents=True)
        rms.write_json(jd / "params.json", {"checkpoint": "dgx://dgx-test/runs/x", "starts": 2})
        rms.set_status(jd, status=status, error=None if status == "completed" else f"it {status}")
        (jd / "job.log").write_text("the run's own log\n")
        if result is not None:
            rms.write_json(jd / "result.json", result)
        return jd

    def test_every_ended_job_replays_its_result_and_keeps_its_logs(self):
        for status in ("failed", "cancelled", "completed"):
            with self.subTest(status=status):
                jd = self.ended_job(status, {"metrics": {"successRate": 0.5}} if status == "completed" else None)
                rc, lines = self.run_main(["start", "eval", "--job", "e1", "--follow", "--checkpoint",
                                           "dgx://dgx-test/runs/x", "--starts", "2"])
                result = lines[-1]
                self.assertEqual(result["type"], "result")
                self.assertEqual(result["status"], status)
                self.assertEqual((jd / "job.log").read_text(), "the run's own log\n")  # not rmtree'd, not re-run
                self.assertEqual(rms.read_json(jd / "params.json")["starts"], 2)
                if status == "completed":
                    self.assertEqual(result["metrics"], {"successRate": 0.5})
                    self.assertEqual(rc, 0)
                else:
                    self.assertEqual(result["error"], f"it {status}")
                    self.assertEqual(rc, 1)
                import shutil
                shutil.rmtree(jd)

    def test_the_server_sends_its_arguments_on_stdin(self):
        self.ended_job("completed", {"metrics": {"successRate": 1.0}})
        saved = sys.stdin
        sys.stdin = io.StringIO(json.dumps(["start", "eval", "--job", "e1", "--follow", "--checkpoint",
                                            "dgx://dgx-test/runs/x", "--starts", "2"]) + "\n")
        try:
            rc, lines = self.run_main(["-"])
        finally:
            sys.stdin = saved
        self.assertEqual(rc, 0)
        self.assertEqual(lines[-1]["metrics"], {"successRate": 1.0})

    def test_start_refuses_a_checkpoint_that_leads_out_of_its_root(self):
        saved = sys.stdin
        sys.stdin = io.StringIO(json.dumps(["start", "eval", "--job", "e2", "--checkpoint",
                                            "dgx://dgx-test/runs//tmp/evil", "--starts", "2"]) + "\n")
        try:
            rc, lines = self.run_main(["-"])
        finally:
            sys.stdin = saved
        self.assertEqual(rc, 2)
        self.assertIn("checkpoint is not on this node", lines[-1]["error"])
        self.assertFalse(rms.job_dir("eval", "e2").exists())

    def test_a_job_id_with_a_trailing_newline_is_refused(self):
        rc, lines = self.run_main(["status", "eval", "--job", "e1\n"])
        self.assertEqual(rc, 2)
        self.assertIn("invalid job id", lines[-1]["error"])

    def test_start_refuses_a_config_whose_runs_are_outside_every_root(self):
        rms.CFG["RMS_RUNS"] = str(self.root / "elsewhere")
        rc, lines = self.run_main(["start", "collect", "--job", "c3", "--episodes", "2", "--name", "x"])
        self.assertEqual(rc, 2)
        self.assertIn("RMS_RUNS", lines[-1]["error"])

    def test_a_second_collect_is_refused_while_one_runs_on_the_node(self):
        orig = rms.tmux_sessions
        rms.tmux_sessions = lambda prefix: ["rms-collect-other123"] if prefix == "rms-collect-" else []
        try:
            rc, lines = self.run_main(["start", "collect", "--job", "c2", "--episodes", "2", "--name", "x"])
        finally:
            rms.tmux_sessions = orig
        self.assertEqual(rc, 2)
        self.assertEqual(lines[-1]["status"], "failed")
        self.assertIn("another collect job is running", lines[-1]["error"])
        self.assertFalse(rms.job_dir("collect", "c2").exists())


class CsvRowTests(unittest.TestCase):
    def test_a_half_written_last_row_falls_back_to_the_one_before(self):
        rows = [{"step": "10", "loss": "0.5", "lr": "0.0001"}, {"step": "20", "loss": "", "lr": None},
                {"step": "3", "loss": None}]
        self.assertEqual(rms.last_parsed(rows, rms.parse_train_row), (10, 0.5, 0.0001))
        self.assertIsNone(rms.last_parsed([{"step": None, "loss": "1"}], rms.parse_train_row))
        self.assertIsNone(rms.last_parsed([], rms.parse_train_row))

    def test_non_finite_numbers_are_dropped_because_json_cannot_carry_them(self):
        self.assertIsNone(rms.parse_train_row({"step": "5", "loss": "nan"}))
        self.assertEqual(rms.parse_train_row({"step": "5", "loss": "1.5", "lr": "inf"}), (5, 1.5, None))
        self.assertIsNone(rms.parse_val_row({"val_loss": "inf"}))
        self.assertEqual(rms.parse_val_row({"val_loss": "0.25"}), 0.25)

    def test_reads_a_csv_whose_last_line_is_cut_off(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "train_log.csv"
            # Without its newline the last line is still being written: `20,0.` is not loss 0.0.
            p.write_text("step,loss,lr\n10,0.5,0.0001\n20,0.")
            self.assertEqual(rms.last_parsed(rms.read_csv_rows(p), rms.parse_train_row), (10, 0.5, 0.0001))
            p.write_text("step,loss,lr\n10,0.5,0.0001\n20,0.25,0.0001\n")
            self.assertEqual(rms.last_parsed(rms.read_csv_rows(p), rms.parse_train_row), (20, 0.25, 0.0001))
            p.write_text("step,lo")
            self.assertEqual(rms.read_csv_rows(p), [])
            self.assertEqual(rms.read_csv_rows(Path(d) / "missing.csv"), [])

    def test_checkpoint_links_are_not_epochs(self):
        self.assertEqual(rms.checkpoint_epoch("000500"), 500)
        self.assertIsNone(rms.checkpoint_epoch("last"))


class FakeApi:
    """Records posts; ``fail`` maps a path to a list of exceptions to raise first, in order."""

    def __init__(self, claim=None, fail=None, on_post=None):
        self.posts = []
        self.claim = claim
        self.fail = {k: list(v) for k, v in (fail or {}).items()}
        self.on_post = on_post
        self.base = "fake://server"

    def post(self, path, body, timeout=30):
        self.posts.append((path, body))
        if self.on_post:
            self.on_post(path, body)
        if self.fail.get(path):
            raise self.fail[path].pop(0)
        if path == "/training/workers/claim":
            claim, self.claim = self.claim, None
            return (200, claim) if claim else (204, None)
        return 200, {"status": "ok"}

    def paths(self):
        return [p for p, _ in self.posts]


def http_error(code):
    return urllib.error.HTTPError("fake://x", code, "err", {}, None)


class TerminalReportTests(TempNode):
    def setUp(self):
        super().setUp()
        self.quiet = contextlib.redirect_stdout(io.StringIO())
        self.quiet.__enter__()

    def tearDown(self):
        self.quiet.__exit__(None, None, None)
        super().tearDown()

    def test_retries_a_dropped_tunnel_with_backoff(self):
        api = FakeApi(fail={"/c": [urllib.error.URLError("refused"), ConnectionResetError("reset"), http_error(502)]})
        sleeps = []
        self.assertEqual(rms.post_terminal(api, "/c", {"jobId": "j"}, delays=(1, 2, 3, 4), sleep=sleeps.append),
                         "delivered")
        self.assertEqual(sleeps, [1, 2, 3])
        self.assertEqual(len(api.posts), 4)

    def test_a_cut_off_answer_is_retried_too(self):
        import http.client
        api = FakeApi(fail={"/c": [http.client.IncompleteRead(b"{"), http.client.RemoteDisconnected("gone")]})
        self.assertEqual(rms.post_terminal(api, "/c", {"jobId": "j"}, delays=(0, 0), sleep=lambda s: None), "delivered")
        self.assertEqual(len(api.posts), 3)

    def test_the_report_is_on_disk_while_it_is_sent_and_gone_once_delivered(self):
        seen = []
        api = FakeApi(on_post=lambda path, body: seen.append(len(list(rms.spool_dir().glob("*.json")))))
        current = {"jid": "j2", "reported": False}
        self.assertEqual(rms.report(api, current, "/training/workers/complete", {"jobId": "j2"}), "delivered")
        self.assertEqual(seen, [1])  # a worker killed mid-send would still resend it
        self.assertTrue(current["reported"])
        self.assertEqual(list(rms.spool_dir().glob("*.json")), [])

    def test_a_refusal_is_not_retried(self):
        api = FakeApi(fail={"/c": [http_error(404)]})
        sleeps = []
        self.assertEqual(rms.post_terminal(api, "/c", {"jobId": "j"}, delays=(1, 2), sleep=sleeps.append), "refused")
        self.assertEqual(sleeps, [])

    def test_an_undeliverable_report_is_kept_and_resent_before_the_next_claim(self):
        down = FakeApi(fail={"/training/workers/complete": [OSError("down")] * 3})
        outcome = rms.deliver_terminal(down, "/training/workers/complete", {"jobId": "j1", "artifactUri": "dgx://x"},
                                       delays=(0, 0), sleep=lambda s: None)
        self.assertEqual(outcome, "undelivered")
        self.assertEqual(len(list(rms.spool_dir().glob("*.json"))), 1)
        still_down = FakeApi(fail={"/training/workers/complete": [OSError("down")]})
        rms.flush_spool(still_down)
        self.assertEqual(len(list(rms.spool_dir().glob("*.json"))), 1)
        up = FakeApi()
        rms.flush_spool(up)
        self.assertEqual(up.posts, [("/training/workers/complete", {"jobId": "j1", "artifactUri": "dgx://x"})])
        self.assertEqual(list(rms.spool_dir().glob("*.json")), [])


FAKE_TRAINER = textwrap.dedent("""
    import os, sys, time, pathlib
    a = sys.argv[1:]
    run = pathlib.Path(a[a.index("--out") + 1]) / a[a.index("--tag") + 1]
    run.mkdir(parents=True, exist_ok=True)
    pathlib.Path(os.environ["FAKE_PID_FILE"]).write_text(str(os.getpid()))
    print("[run] %s" % run, flush=True)
    # the trainer is mid-write: the last row has a step and nothing else yet
    (run / "train_log.csv").write_text("step,loss,lr\\n10,0.5,0.0001\\n20,")
    if os.environ.get("FAKE_MODE") == "hang":
        time.sleep(120)
    (run / "final").mkdir()
    (run / "final" / "config.json").write_text("{}")
""")


class WorkerTests(TempNode):
    def setUp(self):
        super().setUp()
        policy = self.root / "policy"
        policy.mkdir()
        (policy / "train_dp.py").write_text(FAKE_TRAINER)
        ds = self.root / "datasets" / "lab" / "door"
        (ds / "meta").mkdir(parents=True)
        (ds / "meta" / "info.json").write_text("{}")
        self.claim = {"job": {"id": "job-1", "hyperparameters": {"max_steps": 20}},
                      "dataset": {"storagePath": "dgx://dgx-test/datasets/lab/door",
                                  "nodeLocation": {"nodeId": "dgx-test", "path": str(ds)}}}
        self.pid_file = self.root / "trainer.pid"
        os.environ["FAKE_PID_FILE"] = str(self.pid_file)
        os.environ.pop("FAKE_MODE", None)
        self.saved_api = rms.Api

    def tearDown(self):
        rms.Api = self.saved_api
        os.environ.pop("FAKE_MODE", None)
        os.environ.pop("FAKE_PID_FILE", None)
        super().tearDown()

    def trainer_gone(self):
        pid = int(self.pid_file.read_text())
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        return False

    def run_worker(self, api):
        rms.Api = lambda base, token: api
        args = rms.argparse.Namespace(server="", worker_id="", poll=0.01, once=True)
        with contextlib.redirect_stdout(io.StringIO()):
            return rms.cmd_worker(args)

    def test_claims_with_its_node_and_completes_through_a_half_written_csv_and_a_dropped_report(self):
        api = FakeApi(claim=self.claim, fail={"/training/workers/complete": [urllib.error.URLError("tunnel down")]})
        self.run_worker(api)
        claim = dict(api.posts)["/training/workers/claim"]
        self.assertEqual(claim["nodeId"], "dgx-test")
        self.assertEqual(claim["baseModels"], ["diffusion"])
        completes = [b for p, b in api.posts if p == "/training/workers/complete"]
        self.assertEqual(len(completes), 2)  # the first attempt hit the dropped tunnel
        self.assertEqual(completes[-1]["finalMetrics"]["finalLoss"], 0.5)
        self.assertTrue(completes[-1]["artifactUri"].startswith("dgx://dgx-test/runs/rms/train/rms-job1/final"))
        self.assertNotIn("/training/workers/failed", api.paths())

    def test_a_crash_while_watching_kills_the_trainer_and_fails_the_job(self):
        os.environ["FAKE_MODE"] = "hang"
        api = FakeApi(claim=self.claim)
        orig = rms.read_csv_rows
        rms.read_csv_rows = lambda p: (_ for _ in ()).throw(RuntimeError("disk on fire"))
        try:
            self.run_worker(api)
        finally:
            rms.read_csv_rows = orig
        self.assertTrue(self.trainer_gone())  # no second training can start next to it
        failed = [b for p, b in api.posts if p == "/training/workers/failed"]
        self.assertEqual(len(failed), 1)
        self.assertIn("disk on fire", failed[0]["error"])

    def test_tmux_kill_session_sighup_stops_the_trainer_and_fails_the_job(self):
        os.environ["FAKE_MODE"] = "hang"
        api = FakeApi(claim=self.claim)
        # SIGHUP is what `tmux kill-session` delivers; send it once training is under way.
        timer = threading.Timer(0.5, lambda: os.kill(os.getpid(), signal.SIGHUP))
        timer.start()
        t0 = time.time()
        try:
            self.run_worker(api)
        finally:
            timer.cancel()  # never deliver it after the worker's handler is gone
        self.assertLess(time.time() - t0, 30)
        self.assertTrue(self.trainer_gone())
        failed = [b for p, b in api.posts if p == "/training/workers/failed"]
        self.assertEqual(len(failed), 1)
        self.assertIn("worker shutdown", failed[0]["error"])


class KillGroupTests(unittest.TestCase):
    def test_escalates_to_sigkill_when_the_trainer_ignores_sigterm(self):
        proc = subprocess.Popen([sys.executable, "-c", "import signal, time; signal.signal(signal.SIGTERM, "
                                 "signal.SIG_IGN); print('ready', flush=True); time.sleep(60)"],
                                stdout=subprocess.PIPE, start_new_session=True)
        proc.stdout.readline()
        rms.kill_group(proc, grace=0.3)
        self.assertEqual(proc.returncode, -signal.SIGKILL)
        proc.stdout.close()
        rms.kill_group(proc)  # already gone: a no-op


if __name__ == "__main__":
    sys.exit(unittest.main())

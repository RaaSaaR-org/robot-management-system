"""Unit tests for the DGX runner's pure parts (stdlib unittest; also runs under pytest).

    python3 -m unittest discover -s dgx-runner/tests
"""
import importlib.machinery
import importlib.util
import os
import sys
import tempfile
import unittest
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

    def test_other_spellings_still_resolve(self):
        self.assertEqual(rms.node_uri("/opt/elsewhere/x"), "dgx://dgx-test/opt/elsewhere/x")
        self.assertEqual(rms.parse_node_uri("dgx://dgx-test/opt/elsewhere/x"), Path("/opt/elsewhere/x"))
        self.assertEqual(rms.parse_node_uri("dgx-test:/home/u/datasets/a"), Path("/home/u/datasets/a"))
        self.assertIsNone(rms.parse_node_uri("other:/home/u/datasets/a"))
        self.assertIsNone(rms.parse_node_uri("dgx://dgx-test/datasets/../../etc"))

    def test_other_node_and_garbage_are_rejected(self):
        self.assertIsNone(rms.parse_node_uri("dgx://other/home/u/x"))
        self.assertIsNone(rms.parse_node_uri("s3://bucket/x"))
        self.assertIsNone(rms.parse_node_uri("relative/path"))
        self.assertIsNone(rms.parse_node_uri(""))

    def test_within_blocks_escape(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / "data"
            (root / "a").mkdir(parents=True)
            (root / "a" / "f.jpg").write_bytes(b"x")
            self.assertTrue(rms.within(root / "a" / "f.jpg", [root]))
            self.assertFalse(rms.within(root / ".." / "etc", [root]))
            os.symlink("/etc/hosts", root / "a" / "link")
            self.assertFalse(rms.within(root / "a" / "link", [root]))


class NameTests(unittest.TestCase):
    def test_safe_name_is_one_path_component(self):
        self.assertEqual(rms.safe_name("../../etc/passwd"), "etc-passwd")
        self.assertEqual(rms.safe_name("isaac-g1-sim-20261208-0105-6ep"), "isaac-g1-sim-20261208-0105-6ep")
        self.assertEqual(rms.safe_name("   "), "dataset")

    def test_short_id_and_session(self):
        self.assertEqual(rms.short_id("A1F4EABF-5cbc-42fb"), "a1f4eabf")
        self.assertEqual(rms.session_name("eval", "a1f4eabf-5cbc"), "rms-eval-a1f4eabf")

    def test_job_id_pattern(self):
        self.assertTrue(rms.JOB_ID_RE.match("a1f4eabf-5cbc-42fb-9464-59aa328c59b5"))
        self.assertFalse(rms.JOB_ID_RE.match("x; rm -rf /"))
        self.assertFalse(rms.JOB_ID_RE.match("../up"))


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

if __name__ == "__main__":
    sys.exit(unittest.main())

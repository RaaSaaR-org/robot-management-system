#!/usr/bin/env python3
"""Patch a copy of the Isaac task scripts so the runner's jobs never collide with other work
on the node: containers are named ``rms-*`` (not ``sim-*``, which other tooling stops or
counts), the scripts mount their own copy, and only the runner's dataset root is mounted
read-write. Every replacement must apply exactly as expected - if the upstream scripts
changed shape the install fails instead of running unpatched.

    patch_sim.py <sim_dir> <data_root>
"""
import re
import sys
from pathlib import Path

# (pattern, replacement, marker). A pattern is a regex (multiline); a file that already
# contains the marker counts as patched. @DATA@ is the runner's dataset root.
PATCHES = {
    "run_isaac.sh": [
        (r'--name "sim-\$NAME"', '--name "rms-$NAME"', '--name "rms-$NAME"'),
        (r'docker rm -f "sim-\$NAME"', 'docker rm -f "rms-$NAME"', 'docker rm -f "rms-$NAME"'),
        # the scripts run from wherever this copy lives, not from the upstream checkout
        (r'^SIM=\$HOME/\S+$', 'SIM=$(cd "$(dirname "$0")" && pwd)', 'SIM=$(cd "$(dirname "$0")" && pwd)'),
        # only the runner's dataset root is mounted read-write
        (r'^DS=\$HOME/\S+$', 'DS=${RMS_DATA:-@DATA@}', 'DS=${RMS_DATA:-'),
    ],
    "eval_run.py": [
        (r'docker_rm\("sim-" \+ self\.cname\)', 'docker_rm("rms-" + self.cname)', 'docker_rm("rms-" + self.cname)'),
        (r'docker_rm\(f"sim-eval-\{TAG\}-w\{k\}"\)', 'docker_rm(f"rms-eval-{TAG}-w{k}")', 'docker_rm(f"rms-eval-{TAG}-w{k}")'),
    ],
}

# The trainer copy: its frame cache goes under RMS_CACHE (the runner's data root), not the shared one.
POLICY_PATCHES = {
    "cached_data.py": [
        (r'^import hashlib$', 'import hashlib\nimport os', 'import os'),
        (r'cdir = Path\.home\(\) / "([^"]+)" / ',
         r'cdir = Path(os.environ.get("RMS_CACHE", str(Path.home() / "\1"))) / ',
         'os.environ.get("RMS_CACHE"'),
    ],
}


def patch(sim: Path, data: str, patches=None) -> None:
    patches = PATCHES if patches is None else patches
    for name, reps in patches.items():
        p = sim / name
        s = p.read_text()
        for pattern, new, marker in reps:
            if marker in s:
                continue  # already patched
            new = new.replace("@DATA@", data)
            # only the cache rule uses a group; every other replacement is literal text
            repl = new if "\\1" in new else (lambda _m, text=new: text)
            s, n = re.subn(pattern, repl, s, flags=re.M)
            if n == 0:
                raise SystemExit(f"{name}: expected text not found: {pattern!r} - upstream changed, patch_sim.py needs an update")
        p.write_text(s)
    if patches is not PATCHES:
        return
    # nothing may still name a sim-* container
    for name in PATCHES:
        if '"sim-' in (sim / name).read_text():
            raise SystemExit(f"{name}: still references a sim-* container after patching")


if __name__ == "__main__":
    # patch_sim.py <sim_dir> <data_root> [<policy_dir>]
    patch(Path(sys.argv[1]), sys.argv[2])
    if len(sys.argv) > 3:
        patch(Path(sys.argv[3]), sys.argv[2], POLICY_PATCHES)
    print("patched", *sys.argv[1:])

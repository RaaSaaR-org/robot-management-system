#!/usr/bin/env bash
# Install (or update) the NeoDEM DGX runner for the current user. No sudo, nothing outside ~/rms,
# $RMS_DATA and $RMS_RUNS is written. Run on the DGX node from a copy of this folder:
#   rsync -a dgx-runner/ gpu-node-1:rms/src/ && ssh gpu-node-1 'bash ~/rms/src/install.sh'
#   ssh gpu-node-1 'SIM_SRC=~/work/sim POLICY_SRC=~/work/policy bash ~/rms/src/install.sh'
# Env: POLICY_SRC - the Diffusion Policy trainer (train_dp.py, cached_data.py), copied to ~/rms/policy
#                 with its frame cache moved under $RMS_CACHE.
#      SIM_SRC  - the Isaac task scripts (run_isaac.sh, eval_run.py, the teacher); they are COPIED to
#                 ~/rms/sim and patched so every container/session is named rms-* and only the runner's
#                 own dataset root is mounted read-write.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
RMS=${RMS_HOME:-$HOME/rms}
SIM_SRC=${SIM_SRC:-}
POLICY_SRC=${POLICY_SRC:-}
mkdir -p "$RMS/bin" "$RMS/sim" "$RMS/policy"
install -m 755 "$HERE/rms_dgx.py" "$RMS/bin/rms-dgx"
[ -f "$RMS/config.env" ] || install -m 644 "$HERE/config.env.example" "$RMS/config.env"
# shellcheck disable=SC1091
set -a; . "$RMS/config.env"; set +a
DATA=${RMS_DATA:-$HOME/datasets/rms}; RUNS=${RMS_RUNS:-$HOME/runs/rms}
DATA=${DATA/#\~/$HOME}; RUNS=${RUNS/#\~/$HOME}
mkdir -p "$DATA" "$RUNS"; chmod 777 "$DATA" "$RUNS"
if [ -z "$SIM_SRC" ] || [ -z "$POLICY_SRC" ]; then
  echo "runner updated; set SIM_SRC and POLICY_SRC to (re)install the task scripts and the trainer"
  "$RMS/bin/rms-dgx" info
  exit 0
fi

rsync -a --delete --exclude '__pycache__' --exclude '*.bak*' "$SIM_SRC/" "$RMS/sim/"
rsync -a --delete --exclude '__pycache__' --exclude '*.bak*' "$POLICY_SRC/" "$RMS/policy/"
python3 "$HERE/patch_sim.py" "$RMS/sim" "$DATA" "$RMS/policy"
echo "installed: $RMS/bin/rms-dgx; sim scripts $SIM_SRC -> $RMS/sim; trainer $POLICY_SRC -> $RMS/policy"
"$RMS/bin/rms-dgx" info

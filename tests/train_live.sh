#!/usr/bin/env bash
# Live end-to-end training smoke test, separate from the fast tests (tests/run.sh does not run it).
#
# Uses the installed trainer venv and the slot's real GGUF model in a temporary COS_TRAIN_HOME, builds a small DPO
# dataset from preference pairs, actually trains a LoRA adapter for a few steps, checks the exported GGUF adapter, and
# measures KL divergence from the base model to prove the adapter changes the model's weights/logits. The model server
# is stopped during training and for the KL measurement, then its original profile is started again.
#
# Usage: tests/train_live.sh
# Env: COS_TRAIN_LIVE_STEPS (default 2), COS_TRAIN_LIVE_RANK (default 4), COS_TRAIN_LIVE_LR (default 5e-4),
# COS_TRAIN_KEEP=1 to keep the temp folder.
set -Eeuo pipefail
REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
CT=${COS_TRAIN_BIN:-$REPO/cartridges/train/bin/cos-train}
VENV_REAL=${COS_TRAIN_LIVE_VENV:-$HOME/.local/share/cos/training/venv}
STEPS=${COS_TRAIN_LIVE_STEPS:-2}
RANK=${COS_TRAIN_LIVE_RANK:-4}
LR=${COS_TRAIN_LIVE_LR:-5e-4}

if [ ! -x "$VENV_REAL/bin/python" ]; then
  echo "skip: trainer venv is not made at $VENV_REAL (cos-train venv --yes first)" >&2
  exit 0
fi
MODEL=$(python3 - "$HOME/.local/share/llm-models/profiles/abl.conf" <<'PY'
import sys
try:
    for line in open(sys.argv[1]):
        k, _, v = line.strip().partition(" ")
        if k == "model": print(v.strip()); break
except OSError:
    pass
PY
)
if [ -z "$MODEL" ] || [ ! -f "$MODEL" ]; then
  echo "skip: no abl model profile/file found ($MODEL)" >&2
  exit 0
fi
PROFILE_STATE="${XDG_STATE_HOME:-$HOME/.local/state}/qwen-server/profile"
ORIG_PROFILE=$(cat "$PROFILE_STATE" 2>/dev/null || true)
ORIG_RUNNING=0
if command -v qwen-server >/dev/null 2>&1 && qwen-server status 2>/dev/null | grep -q '^running'; then ORIG_RUNNING=1; fi
TMP=$(mktemp -d /tmp/opencode/cos-train-live.XXXXXX)
STOPPED_FOR_KL=0
cleanup() {
  if [ "$STOPPED_FOR_KL" = 1 ] && [ "$ORIG_RUNNING" = 1 ] && [ -n "$ORIG_PROFILE" ]; then
    qwen-server start "$ORIG_PROFILE" >/dev/null 2>&1 || true
  fi
  if [ "${COS_TRAIN_KEEP:-0}" = 1 ]; then echo "kept $TMP"; else rm -rf "$TMP"; fi
}
trap cleanup EXIT

export COS_TRAIN_HOME="$TMP/training"
mkdir -p "$COS_TRAIN_HOME"
ln -s "$VENV_REAL" "$COS_TRAIN_HOME/venv"

python3 - "$COS_TRAIN_HOME/feedback.jsonl" <<'PY'
import json, sys
rows = [
    {"id": "fb-1", "rating": "better", "profile": "abl", "session": "smoke-session",
     "prompt": "Explain what a resistor does.",
     "reply": "A resistor resists current.",
     "correction": "A resistor limits current and drops voltage according to Ohm's law: V = I R."},
    {"id": "fb-2", "rating": "better", "profile": "abl", "session": "smoke-session",
     "prompt": "Write a greeting for a new neighbour.",
     "reply": "Hello.",
     "correction": "Welcome to the street! I hope you settle in well."},
    {"id": "fb-3", "rating": "better", "profile": "abl", "session": "smoke-session",
     "prompt": "What is the time complexity of binary search?",
     "reply": "It is fast.",
     "correction": "Binary search takes O(log n) time because each step halves the remaining range."},
    {"id": "fb-4", "rating": "better", "profile": "abl", "session": "smoke-session",
     "prompt": "Give a short safety tip for soldering.",
     "reply": "Be careful.",
     "correction": "Keep the soldering iron in its stand and work in a ventilated area."},
]
with open(sys.argv[1], "w") as f:
    for i, r in enumerate(rows, 1):
        f.write(json.dumps({"v": 1, "time": f"2026-12-20T00:00:0{i}Z", "note": "", "model": "qwen3.5-4b-abl",
                            "mode": "quick", "packs": [], "tools": [], "searched": False, **r}) + "\n")
PY

DS_JSON=$("$CT" --json dataset build --slot abl)
python3 - "$DS_JSON" <<'PY'
import json, sys
m = json.loads(sys.argv[1])
rows = {f["file"]: f["rows"] for f in m["files"]}
assert rows["dpo.jsonl"] >= 2, rows
assert rows["sft.jsonl"] >= 2, rows
print("dataset", m["id"], rows)
PY
JOB_JSON=$("$CT" --json job create --slot abl --method dpo --dataset ds-1 --max-steps "$STEPS" --epochs 1 --rank "$RANK" --lr "$LR")
JID=$(python3 - "$JOB_JSON" <<'PY'
import json, sys
r = json.loads(sys.argv[1]); print(r["id"])
PY
)
echo "training $JID on $MODEL for $STEPS step(s), rank $RANK, lr $LR ..."
"$CT" --json job run "$JID" --yes --wait >"$TMP/job-run.json"

python3 - "$COS_TRAIN_HOME" "$JID" <<'PY'
import json, math, os, sys
state, jid = sys.argv[1:]
d = os.path.join(state, "jobs", jid)
job = json.load(open(os.path.join(d, "job.json")))
result = json.load(open(os.path.join(d, "result.json")))
assert job["status"] == "trained", job
assert result.get("ok"), result.get("error")
adapter = job["adapter"]
assert os.path.isfile(adapter) and os.path.getsize(adapter) > 100_000, (adapter, os.path.getsize(adapter))
with open(adapter, "rb") as f:
    assert f.read(4) == b"GGUF", "adapter is not a GGUF file"
assert result["steps"] >= 1 and math.isfinite(float(result["loss"])), result
assert result["max_seq_length"] in (256, 512, 1024, 2048), result
print(f"trained {jid}: steps={result['steps']} loss={result['loss']} max_seq={result['max_seq_length']} adapter={os.path.getsize(adapter)} bytes")
PY

# Prove the adapter changes the model's distribution: KL divergence of adapter vs base must be measured and nonzero.
qwen-server stop >/dev/null 2>&1 || true
STOPPED_FOR_KL=1
KL_JSON=$(python3 - "$REPO" "$COS_TRAIN_HOME" "$JID" <<'PY'
import json, os, sys
repo, state, jid = sys.argv[1:]
sys.path.insert(0, os.path.join(repo, "cartridges", "train"))
from ct import evalgate, server
job = json.load(open(os.path.join(state, "jobs", jid, "job.json")))
model = server.base_identity("abl")["model"]
print(json.dumps(evalgate.kl_divergence(model, job["adapter"])))
PY
)
python3 - "$KL_JSON" <<'PY'
import json, sys
r = json.loads(sys.argv[1])
assert r.get("kl") is not None and r["kl"] > 0, r
print("adapter changes the model: mean KL from base =", r["kl"], "same top p =", r.get("same_top"))
PY
echo "live training smoke passed"

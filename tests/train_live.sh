#!/usr/bin/env bash
# Live end-to-end training smoke test, separate from the fast tests (tests/run.sh does not run it).
#
# Uses the installed trainer venv and the slot's real GGUF model in a temporary COS_TRAIN_HOME, builds a small DPO
# dataset from preference pairs, actually trains a LoRA adapter for a few steps, checks the exported GGUF adapter,
# measures KL divergence from the base model to prove the adapter changes the model's weights/logits, deploys it in a
# temporary picker, and checks a multi-turn conversation on the tuned profile answers related, unrelated and tool-result
# follow-ups instead of repeating the first answer. The model server is stopped during training and for the KL
# measurement, then its original profile is started again.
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
QS=${COS_LIVE_QWEN_SERVER:-$REPO/bin/qwen-server}
PROFILE_STATE="${XDG_STATE_HOME:-$HOME/.local/state}/qwen-server/profile"
ORIG_PROFILE=$(cat "$PROFILE_STATE" 2>/dev/null || true)
ORIG_RUNNING=0
if [ -x "$QS" ] && "$QS" status 2>/dev/null | grep -q '^running'; then ORIG_RUNNING=1; fi
TMP=$(mktemp -d /tmp/opencode/cos-train-live.XXXXXX)
STOPPED_FOR_KL=0
SMOKE_PROFILE=""
cleanup() {
  if [ "$STOPPED_FOR_KL" = 1 ]; then
    if [ "$ORIG_RUNNING" = 1 ] && [ -n "$ORIG_PROFILE" ]; then
      "$QS" start "$ORIG_PROFILE" >/dev/null 2>&1 || true
    else
      "$QS" stop >/dev/null 2>&1 || true
      [ -z "$ORIG_PROFILE" ] || printf '%s\n' "$ORIG_PROFILE" >"$PROFILE_STATE" 2>/dev/null || true
    fi
  fi
  [ -z "$SMOKE_PROFILE" ] || rm -f "$HOME/.local/share/llm-models/profiles/$SMOKE_PROFILE.conf"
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
"$QS" stop >/dev/null 2>&1 || true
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

# Deploy the adapter with a temporary picker (the installed models/settings stay untouched), start the tuned profile
# with qwen-server, and check a multi-turn conversation: a related follow-up, an unrelated question and a tool result
# must each get their own answer, not repeat the first answer.
SMOKE_NAME="live-smoke-$$"
SMOKE_PROFILE="tuned-$SMOKE_NAME"
DEPLOY_JSON=$(python3 - "$REPO" "$COS_TRAIN_HOME" "$JID" "$SMOKE_NAME" <<'PY'
import json, os, shutil, sys
repo, state, jid, name = sys.argv[1:]
sys.path.insert(0, os.path.join(repo, "cartridges", "train"))
from ct import deploy, paths
agent = os.path.join(state, "live-agent")
os.makedirs(agent, exist_ok=True)
shutil.copy(os.path.join(repo, "pi-agent", "models.json"), os.path.join(agent, "models.json"))
with open(os.path.join(agent, "settings.json"), "w") as f:
    json.dump({"defaultProvider": "local", "defaultModel": "qwen3.5-4b-abl"}, f)
paths.AGENT_DIR = agent
print(json.dumps(deploy.deploy(jid, name, switch=False, force=True)))   # the mechanics only: no half-hour evaluation
PY
)
python3 - "$DEPLOY_JSON" "$SMOKE_PROFILE" <<'PY'
import json, sys
entry, profile = json.loads(sys.argv[1]), sys.argv[2]
assert entry["profile"] == profile, entry
print("deployed tuned profile", profile)
PY
"$QS" start "$SMOKE_PROFILE" >/dev/null
python3 - "$REPO" "$SMOKE_PROFILE" <<'PY'
import os, re, sys
repo, profile = sys.argv[1:]
sys.path.insert(0, os.path.join(repo, "cartridges", "train"))
from ct import server
assert server.healthy(), "the tuned model server is not healthy"
assert server.running_profile() == profile, (server.running_profile(), profile)
msgs = [{"role": "system", "content": "Answer each question briefly and accurately."}]
def ask(prompt):
    req = [*msgs, {"role": "user", "content": prompt}]
    reply = server.chat(req, max_tokens=64, temperature=0).strip()
    assert reply, f"empty reply to {prompt!r}"
    msgs[:] = req + [{"role": "assistant", "content": reply}]
    return reply
r1 = ask("What is the capital of France? Reply with one word.")
r2 = ask("What is the capital of Italy? Reply with one word.")
r3 = ask("What is 7 plus 8? Reply with just the number.")
assert re.search(r"\bparis\b", r1, re.I), r1
assert re.search(r"\brome\b", r2, re.I) and r2.lower() != r1.lower(), (r1, r2)
assert "15" in r3 and r3.lower() != r2.lower(), (r2, r3)
msgs.extend([
    {"role": "user", "content": "Use the calculator tool to compute 6 times 7."},
    {"role": "assistant", "content": "", "tool_calls": [{"id": "call_live_1", "type": "function",
     "function": {"name": "calculator", "arguments": "{\"expression\": \"6 * 7\"}"}}]},
    {"role": "tool", "tool_call_id": "call_live_1", "name": "calculator", "content": "42"},
])
r4 = server.chat(msgs, max_tokens=64, temperature=0).strip()
assert "42" in r4 and r4.lower() != r3.lower(), (r3, r4)
assert len({r1.lower(), r2.lower(), r3.lower(), r4.lower()}) == 4, (r1, r2, r3, r4)
print(f"tuned conversation ok ({profile}): {r1!r} -> {r2!r} -> {r3!r} -> tool {r4!r}")
PY
echo "live training smoke passed"

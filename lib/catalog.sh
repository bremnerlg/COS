# shellcheck shell=bash
# catalog: model catalogue (manifests/models.tsv), hardware fit marks, profile rendering.
# models.tsv columns: id slot label size_mib min_vram_mib layers file url sha256 template active_mib mtp

cat_rows() { grep -v '^#' "$ENCY_REPO/manifests/models.tsv" | awk -F'\t' 'NF >= 10'; }

# cat_field ID COLUMN(1-based)
cat_field() { awk -F'\t' -v id="$1" -v c="$2" '!/^#/ && NF >= 10 && $1 == id { print $c; exit }' "$ENCY_REPO/manifests/models.tsv"; }

# fit SIZE_MIB MIN_VRAM_MIB VRAM_MIB RAM_MIB -> gpu | partial | cpu | no
fit() {
  awk -v s="$1" -v need="$2" -v v="$3" -v r="$4" 'BEGIN {
    if (v >= need) print "gpu"; else if (v > 0 && v + r - 4096 >= s) print "partial";
    else if (r - 4096 >= s) print "cpu"; else print "no" }'
}

fit_label() { case "$1" in gpu) echo "fits GPU" ;; partial) echo "partial offload, slower" ;; cpu) echo "CPU only, slow" ;; *) echo "won't run" ;; esac; }

# ngl_ctx SIZE MIN_VRAM LAYERS VRAM -> "NGL CTX": full offload at 24K, partial layers or CPU at 16K (Pi's fixed prompt
# alone is ~8K tokens; Qwen3.5 attends in a quarter of its layers, so 16K of context costs a few hundred MiB of RAM)
ngl_ctx() {
  awk -v s="$1" -v need="$2" -v L="$3" -v v="$4" 'BEGIN {
    if (v >= need) { print 999, 24576; exit }
    if (v <= 1024) { print 0, 16384; exit }
    n = int(L * (v - 1024) / s); if (n > L) n = L; if (n < 0) n = 0; print n, 16384 }'
}

# The speed probe and the estimate made from it. Everything here is measured on the machine being installed on, or a
# modelling rule with no machine's figures in it:
#  - the probe: llama-bench generates PROBE_TOKENS tokens with PROBE_MODEL (a catalogue row), once on the GPU and once
#    on the CPU (step_probe), giving this machine's tokens a second on each;
#  - a token costs the bytes read for it divided by the device's bandwidth, plus (on a GPU) a fixed cost for launching
#    its work. One probe cannot tell the two apart, so PROBE_FIXED_PCT percent of the probe's GPU time per token is
#    taken as fixed; the CPU's fixed cost is left out;
#  - a dense model reads all of its file for each token, a mixture-of-experts model its active_mib; a model split
#    between the devices (ngl_ctx) reads each part at its device's speed;
#  - an MTP layer fully on the GPU drafts tokens ahead: MTP_GAIN_PCT percent, a cautious share of what drafting gives.
PROBE_MODEL=qwen35-0.8b
PROBE_TOKENS=64
PROBE_FIXED_PCT=50
MTP_GAIN_PCT=140
SPEED_TARGET_DEFAULT=20

# speed_target: the generation speed a default should reach, in tokens a second (the SPEED_TARGET answer, else 20)
speed_target() { local t=""; [ -z "${ENCY_CONFIG:-}" ] || t=$(cfg SPEED_TARGET); case "$t" in ''|auto|*[!0-9]*|0) t=$SPEED_TARGET_DEFAULT ;; esac; echo "$t"; }

# probe_result: "GPU_TPS CPU_TPS" that step_probe measured on this machine (GPU 0 without a GPU); "" before it ran
probe_result() {
  local g c; g=$(kv_get "$ENCY_STATE" probe_gpu_tps); c=$(kv_get "$ENCY_STATE" probe_cpu_tps)
  [ -n "$c" ] && echo "${g:-0} $c"; return 0
}

# est_tps ID VRAM GPU_TPS CPU_TPS -> the estimated tokens a second of catalogue model ID on this machine (an integer);
# fails when part of the model runs on a CPU the probe measured at 0 (under 1 tok/s), which gives nothing to scale
est_tps() {
  local size need layers active mtp nc psize
  size=$(cat_field "$1" 4); need=$(cat_field "$1" 5); layers=$(cat_field "$1" 6); active=$(cat_field "$1" 11); mtp=$(cat_field "$1" 12)
  psize=$(cat_field "$PROBE_MODEL" 4); [ -n "$size" ] && [ -n "$psize" ] || return 1
  nc=$(ngl_ctx "$size" "$need" "$layers" "$2")
  awk -v s="$size" -v a="${active:--}" -v L="$layers" -v n="${nc% *}" -v ps="$psize" -v g="$3" -v c="$4"       -v mtp="${mtp:-no}" -v fp="$PROBE_FIXED_PCT" -v gain="$MTP_GAIN_PCT" 'BEGIN {
    rd = (a ~ /^[0-9]+$/) ? a : s                               # MiB read for each token
    if (n > L) n = L; if (g <= 0) n = 0                         # no GPU measured: all on the CPU
    on_gpu = rd * n / L; on_cpu = rd - on_gpu
    if (on_cpu > 0 && c <= 0) exit 1                            # a CPU share, but the CPU measured under 1 tok/s
    t = on_cpu > 0 ? on_cpu * (1000 / c) / ps : 0               # ms: the CPU reads the probe in 1000/c ms
    if (n > 0) { tg = 1000 / g; fixed = tg * fp / 100; t += fixed + on_gpu * (tg - fixed) / ps }
    v = 1000 / t; if (mtp == "yes" && n == L) v = v * gain / 100
    printf "%d\n", v }'
}

# tuned_ctx CTX VRAM -> the context of a tuned profile on this GPU: the profile's own CTX (made for a TUNED_CARD_MIB
# card) plus TUNED_CTX_STEP tokens for each TUNED_CTX_MIB of graphics memory beyond that card, at most TUNED_CTX_MAX.
# A step costs well under its MiB: Qwen3.5 keeps a KV cache in a quarter of its layers.
TUNED_CARD_MIB=4096
TUNED_CTX_STEP=8192
TUNED_CTX_MIB=256
TUNED_CTX_MAX=65536
tuned_ctx() {
  awk -v c="$1" -v v="$2" -v card="$TUNED_CARD_MIB" -v st="$TUNED_CTX_STEP" -v mib="$TUNED_CTX_MIB" -v mx="$TUNED_CTX_MAX" 'BEGIN {
    x = c; if (v > card) x = c + int((v - card) / mib) * st; if (x > mx) x = mx; if (x < c) x = c; print x }'
}

# ckpt_count RAM_MIB: context checkpoints per conversation. Each is ~50 MiB of host memory for Qwen3.5-4B and is saved
# with the conversation when a lookup parks it in /run/user, a tmpfs of a tenth of the RAM by default
ckpt_count() { awk -v r="$1" 'BEGIN { print (r >= 14336 ? 12 : 6) }'; }

# render_profile ID SLOT VRAM MODELS_DIR -> profile text on stdout: the model's tuned profile when the VRAM fits it (its
# context grown with the VRAM, tuned_ctx), else the generic one sized for the VRAM, or the CPU one when no layer fits
# on the GPU
render_profile() {
  local id=$1 slot=$2 vram=$3 mdir=$4 tpl file size need layers nc ckpt
  ckpt=$(ckpt_count "$(ram_mib)")
  tpl=$(cat_field "$id" 10); file=$(cat_field "$id" 7); size=$(cat_field "$id" 4); need=$(cat_field "$id" 5); layers=$(cat_field "$id" 6)
  [ -n "$file" ] || return 1
  if [ "${tpl#profiles/}" != "$tpl" ] && [ -f "$ENCY_REPO/templates/$tpl.conf.in" ] && [ "$vram" -ge "$need" ]; then
    local tctx; tctx=$(awk '$1 == "ctx-size" { print $2; exit }' "$ENCY_REPO/templates/$tpl.conf.in")
    sed -e "s|@MODELS@|$mdir|g" -e "s|@MODEL@|$mdir/$file|g" -e "s|@LABEL@|$(cat_field "$id" 3)|g" \
        -e "s|@CHAT@|$mdir/profiles/qwen3.5.jinja|g" -e "s|@CKPT@|$ckpt|g" \
        -e "s|^ctx-size ${tctx:-0}\$|ctx-size $(tuned_ctx "${tctx:-0}" "$vram")|" "$ENCY_REPO/templates/$tpl.conf.in"
  else
    nc=$(ngl_ctx "$size" "$need" "$layers" "$vram")
    case "$tpl" in generic*) [ -f "$ENCY_REPO/templates/$tpl.conf.in" ] || tpl=generic ;; *) tpl=generic ;; esac
    [ "${nc% *}" = 0 ] && tpl=generic-cpu                   # no layer on a GPU: the CPU profile (threads, n-gram drafts)
    sed -e "s|@MODEL@|$mdir/$file|g" -e "s|@SLOT@|$slot|g" -e "s|@LABEL@|$(cat_field "$id" 3)|g" \
        -e "s|@NGL@|${nc% *}|g" -e "s|@CTX@|${nc#* }|g" -e "s|@CHAT@|$mdir/profiles/qwen3.5.jinja|g" -e "s|@CKPT@|$ckpt|g" \
        -e "s|@THREADS@|$(physical_cores)|g" "$ENCY_REPO/templates/$tpl.conf.in"
  fi
}

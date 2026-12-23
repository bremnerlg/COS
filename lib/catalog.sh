# shellcheck shell=bash
# catalog: model catalogue (manifests/models.tsv), hardware fit marks, profile rendering.
# models.tsv columns: id slot label size_mib min_vram_mib layers file url sha256 template
# model-parts.tsv columns: id size_mib file url sha256 (a model's further files, beside its first one)

cat_rows() { grep -v '^#' "$ENCY_REPO/manifests/models.tsv" | awk -F'\t' 'NF >= 10'; }

# cat_field ID COLUMN(1-based)
cat_field() { awk -F'\t' -v id="$1" -v c="$2" '!/^#/ && NF >= 10 && $1 == id { print $c; exit }' "$ENCY_REPO/manifests/models.tsv"; }

# part_rows ID: the model's further files (manifests/model-parts.tsv) as "file url sha256" rows
part_rows() { awk -F'\t' -v OFS='\t' -v id="$1" '!/^#/ && $1 == id { print $3, $4, $5 }' "$ENCY_REPO/manifests/model-parts.tsv"; }

# chat_template FILE: the COS chat template for a model file (templates/chat)
chat_template() { case "${1##*/}" in Qwen4*) echo qwen4.jinja ;; *) echo qwen3.5.jinja ;; esac; }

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

# ckpt_count RAM_MIB: context checkpoints per conversation. Each is ~50 MiB of host memory for Qwen3.5-4B and is saved
# with the conversation when a lookup parks it in /run/user, a tmpfs of a tenth of the RAM by default
ckpt_count() { awk -v r="$1" 'BEGIN { print (r >= 14336 ? 12 : 6) }'; }

# render_profile ID SLOT VRAM MODELS_DIR -> profile text on stdout: the model's tuned profile when the VRAM fits it, else
# the generic one sized for the VRAM, or the CPU one when no layer fits on the GPU
render_profile() {
  local id=$1 slot=$2 vram=$3 mdir=$4 tpl file size need layers nc ckpt chat
  ckpt=$(ckpt_count "$(ram_mib)")
  tpl=$(cat_field "$id" 10); file=$(cat_field "$id" 7); size=$(cat_field "$id" 4); need=$(cat_field "$id" 5); layers=$(cat_field "$id" 6)
  [ -n "$file" ] || return 1
  chat=$mdir/profiles/$(chat_template "$file")
  if [ "${tpl#profiles/}" != "$tpl" ] && [ -f "$ENCY_REPO/templates/$tpl.conf.in" ] && [ "$vram" -ge "$need" ]; then
    sed -e "s|@MODELS@|$mdir|g" -e "s|@MODEL@|$mdir/$file|g" -e "s|@LABEL@|$(cat_field "$id" 3)|g" \
        -e "s|@CHAT@|$chat|g" -e "s|@CKPT@|$ckpt|g" "$ENCY_REPO/templates/$tpl.conf.in"
  else
    nc=$(ngl_ctx "$size" "$need" "$layers" "$vram")
    case "$tpl" in generic*) [ -f "$ENCY_REPO/templates/$tpl.conf.in" ] || tpl=generic ;; *) tpl=generic ;; esac
    [ "${nc% *}" = 0 ] && tpl=generic-cpu                   # no layer on a GPU: the CPU profile (threads, n-gram drafts)
    sed -e "s|@MODEL@|$mdir/$file|g" -e "s|@SLOT@|$slot|g" -e "s|@LABEL@|$(cat_field "$id" 3)|g" \
        -e "s|@NGL@|${nc% *}|g" -e "s|@CTX@|${nc#* }|g" -e "s|@CHAT@|$chat|g" -e "s|@CKPT@|$ckpt|g" \
        -e "s|@THREADS@|$(physical_cores)|g" "$ENCY_REPO/templates/$tpl.conf.in"
  fi
}

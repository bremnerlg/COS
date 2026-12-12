# shellcheck shell=bash
# catalog: model catalogue (manifests/models.tsv), hardware fit marks, profile rendering.
# models.tsv columns: id slot label size_mib min_vram_mib layers file url sha256 template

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

# render_profile ID SLOT VRAM MODELS_DIR -> profile text on stdout
render_profile() {
  local id=$1 slot=$2 vram=$3 mdir=$4 tpl file size need layers nc
  tpl=$(cat_field "$id" 10); file=$(cat_field "$id" 7); size=$(cat_field "$id" 4); need=$(cat_field "$id" 5); layers=$(cat_field "$id" 6)
  [ -n "$file" ] || return 1
  if [ "${tpl#profiles/}" != "$tpl" ] && [ -f "$ENCY_REPO/templates/$tpl.conf.in" ] && [ "$vram" -ge "$need" ]; then
    sed -e "s|@MODELS@|$mdir|g" -e "s|@MODEL@|$mdir/$file|g" -e "s|@LABEL@|$(cat_field "$id" 3)|g" "$ENCY_REPO/templates/$tpl.conf.in"
  else
    nc=$(ngl_ctx "$size" "$need" "$layers" "$vram")
    sed -e "s|@MODEL@|$mdir/$file|g" -e "s|@SLOT@|$slot|g" -e "s|@LABEL@|$(cat_field "$id" 3)|g" \
        -e "s|@NGL@|${nc% *}|g" -e "s|@CTX@|${nc#* }|g" "$ENCY_REPO/templates/$(case "$tpl" in generic*) [ -f "$ENCY_REPO/templates/$tpl.conf.in" ] && echo "$tpl" || echo generic ;; *) echo generic ;; esac).conf.in"
  fi
}

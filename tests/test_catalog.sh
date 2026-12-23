t_cat_rows_and_field() { [ "$(cat_rows | wc -l)" -ge 8 ]; eq "$(cat_field qwen35-4b 7)" Qwen3.5-4B-UD-Q4_K_XL.gguf; eq "$(cat_field nope 7)" ""
  cat_rows | awk -F'\t' '{ if ($4 !~ /^[0-9]+$/ || $5 !~ /^[0-9]+$/ || $6 !~ /^[0-9]+$/) { print "bad row " $1; exit 1 } }'; }
t_fit_and_label() { eq "$(fit 2777 3700 4096 16000)" gpu; eq "$(fit 5900 7600 4096 16000)" partial; eq "$(fit 5900 7600 0 16000)" cpu
  eq "$(fit 21000 24000 4096 16000)" no; for m in gpu partial cpu no; do [ -n "$(fit_label $m)" ]; done; eq "$(fit_label no)" "won't run"; }
t_ngl_ctx() { eq "$(ngl_ctx 2777 3700 32 4096)" "999 24576"; eq "$(ngl_ctx 5900 7600 32 4096)" "16 16384"; eq "$(ngl_ctx 5900 7600 32 0)" "0 16384"; eq "$(ngl_ctx 100 7600 32 6000)" "32 16384"; }
t_render_profile_tuned_reproduces_original() {   # golden: the 4 GB templates give back this machine's profiles
  for s in core fast abl uabl; do id=$(awk -F'\t' -v s="profiles/$s" '$10 == s { print $1; exit }' <(cat_rows))
    out=$(render_profile "$id" "$s" 4096 /home/u/.local/share/llm-models); has "$out" "model /home/u/.local/share/llm-models/"
    [ -z "$(grep -o '@[A-Z]*@' <<<"$out")" ]; done
  eq "$(render_profile qwen35-4b core 4096 /M | grep '^model')" "model /M/Qwen3.5-4B-UD-Q4_K_XL.gguf"; }
t_render_profile_generic_and_low_vram() { out=$(render_profile qwen35-9b core 4096 /M); has "$out" "n-gpu-layers 17"; has "$out" "model /M/Qwen3.5-9B-UD-Q4_K_XL.gguf"
  out2=$(render_profile qwen35-27b-mtp fast 24576 /M); has "$out2" "spec-type draft-mtp,ngram-mod"; has "$out2" "n-gpu-layers 999"
  [ -z "$(grep -o '@[A-Z]*@' <<<"$out2")" ] || { echo "placeholders left"; return 1; }
  case "$out" in *draft-mtp*) echo "MTP flags on a model without MTP"; return 1 ;; esac
  has "$(render_profile qwen35-4b core 2048 /M)" "n-gpu-layers"; fails render_profile nope core 4096 /M; }
t_rendered_model_paths_match_manifest() {  # profiles must point where step_models downloads (subdirs included)
  for s in core fast abl uabl; do local id path
    id=$(awk -F'\t' -v s="profiles/$s" '$10 == s { print $1; exit }' <(cat_rows))
    path=$(render_profile "$id" "$s" 4096 /M | awk '$1 == "model" { print $2 }')
    eq "$path" "/M/$(cat_field "$id" 7)"; done; }
t_ckpt_count() { eq "$(ckpt_count 15800)" 12; eq "$(ckpt_count 7800)" 6; }
t_profiles_use_the_cos_chat_template() {   # every profile keeps reasoning and spaces its checkpoints, generic ones too
  for id in qwen35-4b-heretic-zuzett qwen35-9b qwen35-2b-heretic-uabl qwen35-27b-mtp; do out=$(render_profile "$id" uabl 4096 /M)
    has "$out" "chat-template-file /M/profiles/qwen3.5.jinja"; has "$out" 'chat-template-kwargs {"preserve_thinking":true}'
    has "$out" "checkpoint-min-step 1024"; grep -qE '^ctx-checkpoints (6|12)$' <<<"$out"; done
  [ -f "$ENCY_REPO/templates/chat/qwen3.5.jinja" ]; grep -q "preserve_thinking is defined and preserve_thinking" "$ENCY_REPO/templates/chat/qwen3.5.jinja"; }
t_render_profile_cpu_uses_physical_cores() { fake_root debian
  printf 'processor\t: %s\nphysical id\t: 0\ncore id\t: %s\n\n' 0 0 1 1 2 0 3 1 >"$ENCY_ROOT/proc/cpuinfo"
  eq "$(physical_cores)" 2; local out; out=$(render_profile qwen35-4b core 0 /M)
  has "$out" "n-gpu-layers 0"; has "$out" "threads 2"; has "$out" "spec-type ngram-mod"; has "$out" "chat-template-file /M/profiles/qwen3.5.jinja"
  [ -z "$(grep -o '@[A-Z]*@' <<<"$out")" ]
  printf 'processor\t: 0\nprocessor\t: 1\n' >"$ENCY_ROOT/proc/cpuinfo"; eq "$(physical_cores)" 2; }
t_part_rows() { local id; eq "$(part_rows nope)" ""       # every part names a model of the catalogue, and is pinned
  for id in $(grep -v '^#' "$ENCY_REPO/manifests/model-parts.tsv" | cut -f1 | sort -u); do [ -n "$(cat_field "$id" 7)" ]
    part_rows "$id" | awk -F'\t' '$2 !~ /^https:/ || length($3) != 64 { print "bad part " $1; exit 1 }'; done; }
t_chat_template() { eq "$(chat_template a/Qwen4-35B-x.gguf)" qwen4.jinja; eq "$(chat_template Qwen3.5-4B-x.gguf)" qwen3.5.jinja
  for id in $(cat_rows | cut -f1); do [ -f "$ENCY_REPO/templates/chat/$(chat_template "$(cat_field "$id" 7)")" ]; done; }

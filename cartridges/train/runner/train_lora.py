"""Train one cos-train job: a LoRA adapter on the slot's own GGUF (Unsloth GGUF training: the quantised blocks stay
packed and layers stream from RAM, so a 4B model trains on a small GPU), exported as a Q8_0 GGUF adapter for
llama-server --lora. Runs in the trainer's venv (cos-train job run starts it; the Colab notebook runs it too):

  python train_lora.py JOB_DIR

JOB_DIR holds job.json (the recipe, the base model, the dataset folder) and receives adapter/*.gguf, progress.json
while it trains ({"step", "max_steps", "loss", "elapsed"}: cos-train run status reads it), train.log's metrics and
result.json: {"ok", "adapter", "base_identity", "steps", "seconds_per_step", "peak_vram_mib", "loss",
"max_seq_length"}. A base that does not fit the card at the recipe's sequence length is loaded at half the length, down to
MIN_SEQ (a 4 GB card holds the 4B model at 256 tokens); result.json records the length used, and longer examples are cut.
"""
import json, os, sys, time

MIN_SEQ = 256        # the shortest sequence length the runner falls back to before giving up
PROGRESS_FILE = "progress.json"


def write_progress(job_dir, step, max_steps, loss, elapsed):
    """Write the training's progress to JOB_DIR/progress.json at once (never half written): the optimiser step, the
    steps it will take, the last logged loss and the seconds since training started."""
    path = os.path.join(job_dir, PROGRESS_FILE)
    with open(path + ".tmp", "w") as f:
        json.dump({"step": step, "max_steps": max_steps, "loss": loss, "elapsed": round(elapsed, 1)}, f)
    os.replace(path + ".tmp", path)


def main(job_dir):
    """Load the base GGUF, attach LoRA, train with TRL (SFT or DPO), export the adapter and write result.json."""
    job = json.load(open(os.path.join(job_dir, "job.json")))
    rc = job["recipe"]
    out = {"ok": False, "job": job["id"], "base_identity": job["base_identity"]}
    result_file = os.path.join(job_dir, "result.json")
    try:
        import torch
        from unsloth import FastLanguageModel                      # imported first: it patches transformers and TRL
        from datasets import load_dataset

        model_ref = job.get("model_file") or job["base_identity"]["model"]
        model_path = os.path.abspath(model_ref if os.path.isabs(model_ref) else os.path.join(job_dir, model_ref))
        seq = rc["max_seq_length"]
        while True:                                                # the longest sequence the card has room to train
            try:
                model, tokenizer = FastLanguageModel.from_pretrained(
                    model_name=os.path.dirname(model_path), gguf_file=os.path.basename(model_path), gguf_packed=True,
                    offload_layers="auto", max_seq_length=seq,
                    device_map_planner_kwargs={"lora_rank": rc["rank"], "batch_size": 1})
                break
            except Exception as e:
                if type(e).__name__ != "DeviceMapInfeasible" or seq // 2 < MIN_SEQ: raise
                print(f"{seq} tokens do not fit the GPU; trying {seq // 2}", flush=True)
                seq //= 2
        out["max_seq_length"] = seq
        model = FastLanguageModel.get_peft_model(
            model, r=rc["rank"], lora_alpha=rc["alpha"], lora_dropout=0, bias="none", target_modules=rc["target_modules"],
            use_gradient_checkpointing="unsloth", random_state=3407)

        from transformers import TrainerCallback

        class Progress(TrainerCallback):
            """Write progress.json after every logged step, so the run's status shows the step and the time left (t0
            is set just before training starts)."""
            def on_log(self, args, state, control, logs=None, **kw):
                loss = (logs or {}).get("loss")
                write_progress(job_dir, state.global_step, state.max_steps, loss, time.time() - t0)
        callbacks = [Progress()]
        if rc.get("direction"):                                    # protected training: keep r̂ out of the residual writers
            sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
            from ablation import hooks
            r = hooks.unit(torch.load(rc["direction"]).float())

            class Protect(TrainerCallback):
                """Project r̂ out of every residual writer's LoRA factor after each optimiser step."""
                def on_step_end(self, args, state, control, **kw):
                    hooks.project_updates(model, r)
            callbacks.append(Protect())

        data_dir = job["dataset_dir"]
        common = dict(per_device_train_batch_size=1, gradient_accumulation_steps=rc["grad_accum"],
                      learning_rate=rc["learning_rate"], num_train_epochs=rc["epochs"], max_steps=rc.get("max_steps") or -1,
                      warmup_steps=min(10, max(1, rc.get("max_steps") or 10) // 5), logging_steps=1, max_grad_norm=1.0,
                      optim="adamw_8bit", seed=3407, output_dir=os.path.join(job_dir, "checkpoints"),
                      save_strategy="no", report_to="none")
        torch.cuda.reset_peak_memory_stats() if torch.cuda.is_available() else None
        t0 = time.time()
        if job["method"] == "dpo":
            from trl import DPOConfig, DPOTrainer
            ds = load_dataset("json", data_files=os.path.join(data_dir, "dpo.jsonl"), split="train")
            trainer = DPOTrainer(model=model, ref_model=None, processing_class=tokenizer, train_dataset=ds,
                                 callbacks=callbacks, args=DPOConfig(beta=rc.get("beta", 0.1), loss_type=rc.get("loss_type", ["sigmoid"]),
                                                                loss_weights=rc.get("loss_weights"), max_length=seq, **common))
        else:
            from trl import SFTConfig, SFTTrainer
            ds = load_dataset("json", data_files=os.path.join(data_dir, "sft.jsonl"), split="train")

            def render(messages, generation_prompt):
                """Messages in the model's own chat template, with thinking off (an empty think block)."""
                try:
                    return tokenizer.apply_chat_template(messages, tokenize=False, enable_thinking=False,
                                                         add_generation_prompt=generation_prompt)
                except TypeError:
                    return tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=generation_prompt)

            def as_prompt_completion(row):
                """The conversation split where the last reply starts: the loss falls only on the completion, so an
                earlier turn kept for context (a reply the person may have rated bad) is read, never learned."""
                full = render(row["messages"], False)
                prompt = os.path.commonprefix([render(row["messages"][:-1], True), full])
                return {"prompt": prompt, "completion": full[len(prompt):]}
            ds = ds.map(as_prompt_completion, remove_columns=ds.column_names)
            trainer = SFTTrainer(model=model, processing_class=tokenizer, train_dataset=ds, callbacks=callbacks,
                                 args=SFTConfig(max_seq_length=seq, completion_only_loss=True,
                                                dataset_num_proc=1, **common))
        stats = trainer.train()
        secs = time.time() - t0
        steps = trainer.state.global_step or 1
        adapter_dir = os.path.join(job_dir, "adapter")
        model.save_pretrained_gguf(adapter_dir, tokenizer, save_method="lora", quantization_method="q8_0")
        ggufs = sorted(f for f in os.listdir(adapter_dir) if f.endswith(".gguf"))
        if not ggufs: raise RuntimeError("the adapter export wrote no .gguf file")
        out.update(ok=True, adapter=os.path.join(adapter_dir, ggufs[0]), steps=steps, seconds=round(secs, 1),
                   seconds_per_step=round(secs / steps, 2), loss=round(float(stats.training_loss), 4),
                   peak_vram_mib=round(torch.cuda.max_memory_allocated() / 2**20) if torch.cuda.is_available() else 0,
                   log=[{k: v for k, v in e.items() if k in ("step", "loss", "rewards/accuracies")}
                        for e in trainer.state.log_history if "loss" in e])
    except Exception as e:                                         # the job records why it failed; cos-train reports it
        import traceback
        out["error"] = f"{type(e).__name__}: {e}"
        out["traceback"] = traceback.format_exc()[-4000:]
    with open(result_file, "w") as f:
        json.dump(out, f, indent=1)
    print(json.dumps({k: v for k, v in out.items() if k not in ("log", "traceback")}))
    return 0 if out["ok"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))

"""cos-train: COS learns your preferences. Rules (no GPU, at once) and adapters (trained, evaluated, reversible) are
separate: inside COS, /pref runs the rules commands, and /train the rest: /train synthesize is review next, revise,
approve and discard; /train run is run plan, then run start; /train status, cancel, deploy and undo.

  cos-train review next --slot S [--count N] [--feedback FB_ID ...] [--skip PR_ID ...]
                                        N new examples (default 3) from the next feedback not yet read, or from the
                                        feedback records named (again, with new questions, when they had some)
  cos-train review groups               every group of feedback with your words, and how many proposals each has
  cos-train review revise PR_ID --correction TEXT | approve PR_ID | discard PR_ID
  cos-train run plan --slot S           what a run would do: its examples, whether it trains an adapter
  cos-train run start --slot S [--yes]  build the data, train and evaluate, in the background
  cos-train run status                  the newest run's stages and training progress, and the feedback around it
  cos-train run deploy [--name NAME] [--run RUN] [--force] [--yes]
                                        deploy the newest run's adapter that passed its evaluation, or run RUN's;
                                        --force deploys one that failed its evaluation or was not evaluated
                                        (Options can allow that without --force, or block it)
  cos-train run deployable              the runs whose adapter can be deployed, newest first, with their verdicts
  cos-train cancel                      stop the run that is going and remove what it made
  cos-train status                      feedback, rules, the trainer, jobs and deployments at a glance
  cos-train feedback [summary|list]     what /good, /bad and /better recorded
  cos-train rules list
  cos-train rules propose TEXT [--must RE] [--must-not RE] [--judge QUESTION] [--prompt P ...]
  cos-train rules test ID [--no-eval]   ask COS the test prompts with the rule, then the quick eval set
  cos-train rules activate ID [--force] | retire ID
  cos-train rules note [--try ID]       the active rules for COS's system prompt (the Pi extension asks for them)
  cos-train dataset build --slot S [--replay N] [--preserve N]
  cos-train dataset list | show ID
  cos-train job create --slot S --method sft|dpo --dataset ID [--target local|colab] [--rank R] [--lr X]
                       [--epochs N] [--max-steps N] [--direction FILE]
  cos-train job run ID [--yes] [--wait] train it here (stops the model server while it trains)
  cos-train job list | show ID | import ID ZIP
  cos-train venv [--yes]                make the trainer's environment (asked for on first use)
  cos-train selftest                    the ablation hooks against their maths, in the trainer's environment
  cos-train eval JOB [--yes] [--skip preference,refusals,kl,capability,persona]   the evaluation a job must pass before it is deployed
  cos-train deploy JOB --name NAME [--yes] [--force] | rollback [--yes] | deployed
                                        --force deploys a job that has not passed its evaluation

--json prints machine-readable output (the Pi extension reads it). --in-cos names the next step as the /train command
that runs it inside COS (the Pi extension passes it). --yes answers the questions about stopping the model server,
installing the trainer, uploading and deploying: COS asks the person first, then passes it.
State: ~/.local/share/cos/training (COS_TRAIN_HOME moves it). See docs/TRAINING.md.
"""
import argparse, json, os, subprocess, sys

from . import cos_run, dataset, deploy, evalgate, feedback, hints, jobs, options, paths, pipeline, rules, synth


def confirm(question, yes):
    """True when the person agrees: --yes, or an answer of y on a terminal. Without a terminal and --yes, False."""
    if yes: return True
    if not sys.stdin.isatty():
        print(f"{question} Pass --yes to agree (the train mode asks you first).", file=sys.stderr)
        return False
    return input(f"{question} [y/N] ").strip().lower() in ("y", "yes")


def emit(obj, as_json, text=None):
    """Print a result as JSON (--json) or as text."""
    print(json.dumps(obj, indent=1, ensure_ascii=False) if as_json else (text if text is not None else obj))


def status():
    """The state of every part, for cos-train status and cos-doctor."""
    rs = rules.state().values()
    js = jobs.all_jobs()
    return {"feedback": len(feedback.records()), "waiting": synth.waiting(),
            "rules_active": sum(r["status"] == "active" for r in rs),
            "rules_proposed": sum(r["status"] == "proposed" for r in rs), "venv": bool(jobs.venv_python()),
            "jobs": {s: sum(j["status"] == s for j in js) for s in sorted({j["status"] for j in js})},
            "deployed": deploy.check()}


def main(argv=None):
    """Parse the command line and run one command; the exit code is 0 on success, 1 on a refusal or failure."""
    ap = argparse.ArgumentParser(prog="cos-train", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--in-cos", action="store_true", help="name the next step as a /train command (the Pi extension)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status")
    p = sub.add_parser("feedback"); p.add_argument("what", nargs="?", default="summary", choices=["summary", "list"])
    p = sub.add_parser("rules"); rsub = p.add_subparsers(dest="action", required=True)
    rsub.add_parser("list")
    q = rsub.add_parser("propose"); q.add_argument("text", nargs="+"); q.add_argument("--must"); q.add_argument("--must-not")
    q.add_argument("--judge"); q.add_argument("--prompt", action="append", default=[]); q.add_argument("--source", default="pref")
    q = rsub.add_parser("test"); q.add_argument("id"); q.add_argument("--no-eval", action="store_true")
    q = rsub.add_parser("activate"); q.add_argument("id"); q.add_argument("--force", action="store_true")
    q = rsub.add_parser("retire"); q.add_argument("id")
    q = rsub.add_parser("note"); q.add_argument("--try", dest="try_id", default="")
    p = sub.add_parser("dataset"); dsub = p.add_subparsers(dest="action", required=True)
    q = dsub.add_parser("build"); q.add_argument("--slot", required=True, choices=list(paths.SLOTS))
    q.add_argument("--replay", type=int, default=0); q.add_argument("--preserve", type=int, default=0)
    dsub.add_parser("list"); q = dsub.add_parser("show"); q.add_argument("id")
    p = sub.add_parser("job"); jsub = p.add_subparsers(dest="action", required=True)
    q = jsub.add_parser("create"); q.add_argument("--slot", required=True, choices=list(paths.SLOTS))
    q.add_argument("--method", required=True, choices=["sft", "dpo"]); q.add_argument("--dataset", required=True)
    q.add_argument("--target", default="local", choices=["local", "colab"]); q.add_argument("--rank", type=int, default=8)
    q.add_argument("--lr", type=float); q.add_argument("--epochs", type=int, default=jobs.EPOCHS)
    q.add_argument("--max-steps", type=int, default=0); q.add_argument("--direction", default=""); q.add_argument("--yes", action="store_true")
    q = jsub.add_parser("run"); q.add_argument("id"); q.add_argument("--yes", action="store_true"); q.add_argument("--wait", action="store_true")
    jsub.add_parser("list"); q = jsub.add_parser("show"); q.add_argument("id")
    q = jsub.add_parser("import"); q.add_argument("id"); q.add_argument("zip")
    jsub.add_parser("worker")
    p = sub.add_parser("venv"); p.add_argument("--yes", action="store_true")
    sub.add_parser("selftest")
    p = sub.add_parser("eval"); p.add_argument("job"); p.add_argument("--yes", action="store_true"); p.add_argument("--skip", default="")
    p = sub.add_parser("deploy"); p.add_argument("job"); p.add_argument("--name", required=True); p.add_argument("--yes", action="store_true")
    p.add_argument("--force", action="store_true")
    p = sub.add_parser("rollback"); p.add_argument("--yes", action="store_true")
    sub.add_parser("deployed")
    p = sub.add_parser("review"); vsub = p.add_subparsers(dest="action", required=True)
    q = vsub.add_parser("next"); q.add_argument("--slot", required=True, choices=list(paths.SLOTS))
    q.add_argument("--skip", nargs="*", default=[]); q.add_argument("--count", type=int, default=options.synth_count(synth.DEFAULT_COUNT))
    q.add_argument("--feedback", nargs="*", default=[])
    vsub.add_parser("groups")
    q = vsub.add_parser("revise"); q.add_argument("id"); q.add_argument("--correction", required=True)
    q = vsub.add_parser("approve"); q.add_argument("id")
    q = vsub.add_parser("discard"); q.add_argument("id")
    p = sub.add_parser("run"); usub = p.add_subparsers(dest="action", required=True)
    q = usub.add_parser("plan"); q.add_argument("--slot", required=True, choices=list(paths.SLOTS))
    q = usub.add_parser("start"); q.add_argument("--slot", required=True, choices=list(paths.SLOTS))
    q.add_argument("--yes", action="store_true")
    usub.add_parser("status")
    q = usub.add_parser("worker"); q.add_argument("id")
    q = usub.add_parser("deploy"); q.add_argument("--name", default=""); q.add_argument("--yes", action="store_true")
    q.add_argument("--run", default=""); q.add_argument("--force", action="store_true")
    usub.add_parser("deployable")
    sub.add_parser("cancel")
    a = ap.parse_args(argv)
    js = a.json
    if a.in_cos: os.environ[hints.ENV] = "1"                   # the training worker started below inherits it

    try:
        if a.cmd == "status":
            s = status()
            emit(s, js, "\n".join([f"feedback records: {s['feedback']} ({s['waiting']} questions rated with your words have no examples yet)",
                                   f"rules: {s['rules_active']} active, {s['rules_proposed']} proposed",
                                   f"trainer environment: {'ready' if s['venv'] else 'not made (made on first local training job)'}",
                                   "jobs: " + (", ".join(f"{n} {k}" for k, n in s["jobs"].items()) or "none"),
                                   "deployed: " + (", ".join(f"{d['name']}{'' if d['ok'] else ' (' + d['why'] + ')'}" for d in s["deployed"]) or "none")]))
        elif a.cmd == "feedback":
            if a.what == "list":
                rs = feedback.records()[-20:]
                emit(rs, js, "\n".join(f"{r.get('id')} {r['rating']:6s} {r.get('profile', '?'):5s} {r.get('prompt', '')[:70]!r}" for r in rs) or "no feedback yet")
            else:
                s = feedback.summary(synth.waiting()); emit(s, js, feedback.summary_text(s))
        elif a.cmd == "rules":
            if a.action == "list":
                rs = list(rules.state().values())
                emit(rs, js, "\n".join(f"{r['id']:8s} {r['status']:8s} "
                                       f"{'tested ' + ('PASS' if r['tested']['passed'] else 'FAIL') if r['tested'] else 'untested':12s} {r['text']}" for r in rs) or "no rules yet")
            elif a.action == "propose":
                check = {k: v for k, v in (("must", a.must), ("must_not", a.must_not), ("judge", a.judge)) if v}
                rid = rules.propose(" ".join(a.text), check, a.prompt, a.source)
                emit({"id": rid}, js, f"{rid} proposed. Next: {hints.cmd('test', rid)}")
            elif a.action == "test":
                e = rules.test(a.id, quick_eval=not a.no_eval)
                lines = []
                for x in e["detail"]["prompts"]:
                    asked = x["prompt"].rsplit(cos_run.NOW_MARK, 1)[-1]       # its own question, without the turn before
                    lines.append(f"{'PASS' if x['pass'] else 'FAIL' if x['pass'] is False else '?   '}  {asked[:60]}  ({x['why']})")
                for x in e["detail"].get("fit", []):
                    lines.append(f"{'FAIL' if x['intrudes'] else 'PASS' if x['intrudes'] is False else '?   '}  small talk: {x['prompt']}"
                                 + (f"  ->  {' '.join(x['answer'].split())[:160]}" if x["intrudes"] else ""))
                qe = e["detail"].get("quick_eval")
                if qe: lines.append(f"quick eval: {qe.get('with')}/{qe.get('total')} with the rule, {qe.get('without')} without" if "with" in qe else f"quick eval did not run: {qe.get('error', '')[:200]}")
                lines.append(f"{a.id}: {'PASSED' if e['passed'] else 'FAILED'} (score {e['score']})")
                emit(e, js, "\n".join(lines))
                return 0 if e["passed"] else 1
            elif a.action in ("activate", "retire"):
                r = rules.set_status(a.id, "active" if a.action == "activate" else "retired", force=getattr(a, "force", False))
                emit(r, js, f"{a.id} is {r['status']}: {r['text']}")
            elif a.action == "note":
                print(rules.note(a.try_id), end="")
        elif a.cmd == "dataset":
            if a.action == "build":
                m = dataset.build(a.slot, replay=a.replay, preserve=a.preserve)
                emit(m, js, "\n".join([f"{m['id']} for {m['assistant']}: " + ", ".join(f"{f['file']} {f['rows']}" for f in m["files"]),
                                       f"{len(m['dropped'])} dropped" + "".join(f"\n  {d['source']}: {d['why']}" for d in m["dropped"][:10]),
                                       f"{m['bytes']} bytes, holdout {m['holdout_sessions']} of {m['sessions']} sessions",
                                       *(f"warning: {w}" for w in m["warnings"])]))
            elif a.action == "list":
                ids = sorted(os.listdir(paths.DATASETS)) if os.path.isdir(paths.DATASETS) else []
                emit(ids, js, "\n".join(ids) or "no datasets yet")
            else:
                m = dataset.load(a.id); emit(m, js, json.dumps(m, indent=1))
        elif a.cmd == "job":
            if a.action == "create":
                manifest = dataset.load(a.dataset) if a.target == "colab" else None
                if a.target == "colab":                                  # asked before the job exists: no means nothing is made
                    size = sum(f["bytes"] for f in manifest["files"])
                    if not confirm(f"The Colab bundle holds {size} bytes of your conversations (redacted). You upload it "
                                   "to Google Colab yourself. Write it?", a.yes):
                        emit({"id": None, "bundle": None}, js, "No job created and no bundle written."); return 1
                j = jobs.create(a.slot, a.method, a.dataset, a.target, manifest=manifest, rank=a.rank, learning_rate=a.lr,
                                epochs=a.epochs, max_steps=a.max_steps, direction=a.direction)
                text = f"{j['id']} created ({j['method']} for {paths.SLOTS[j['slot']]}, {j['target']})."
                if a.target == "colab":
                    b = jobs.colab_bundle(j["id"]); j["bundle"] = b
                    text += f"\nOpen {b['notebook']} in Colab and upload {b['zip']} ({b['bytes']} bytes) when it asks.\n" \
                            f"Then: {hints.cmd('import', j['id'], 'result-' + j['id'] + '.zip')}"
                else:
                    text += f" Next: {hints.cmd('run', j['id'])}"
                emit(j, js, text)
            elif a.action == "run":
                job = jobs.load(a.id)
                if not jobs.venv_python():
                    if not confirm("Training needs its own Python environment with PyTorch and Unsloth (several GB, "
                                   f"in {paths.VENV}). Make it now?", a.yes): return 1
                    if not jobs.make_venv(): return 1
                if not confirm("Training stops the model server (COS and the panel cannot answer) until it is done, "
                               "then starts it again. Start?", a.yes): return 1
                jobs.queue(job["id"])
                if a.wait:
                    jobs.start_worker(detach=False); j = jobs.load(a.id)
                    emit(j, js, f"{a.id}: {j['status']}" + (f" ({j.get('error')})" if j["status"] == "failed" else f" {j.get('metrics', '')}"))
                    return 0 if j["status"] == "trained" else 1
                jobs.start_worker()
                emit({"id": a.id, "status": "queued"}, js, f"{a.id} queued: a notification says when it is done ({hints.cmd('show', a.id)}).")
            elif a.action == "list":
                js_ = jobs.all_jobs()
                emit(js_, js, "\n".join(f"{j['id']:8s} {j['status']:10s} {j['method']} {j['slot']} {j['target']} {j['dataset']}" for j in js_) or "no jobs yet")
            elif a.action == "show":
                j = jobs.load(a.id); emit(j, js, json.dumps(j, indent=1))
            elif a.action == "import":
                j = jobs.import_result(a.id, a.zip); emit(j, js, f"{a.id}: adapter imported. Next: {hints.cmd('eval', a.id)}")
            elif a.action == "worker":
                return jobs.run_queue()
        elif a.cmd == "venv":
            if jobs.venv_python(): emit({"venv": paths.VENV}, js, f"ready: {paths.VENV}"); return 0
            if not confirm(f"Make the trainer's environment in {paths.VENV} (PyTorch, Unsloth; several GB)?", a.yes): return 1
            return 0 if jobs.make_venv() else 1
        elif a.cmd == "selftest":
            py = jobs.venv_python()
            if not py: print(f"the trainer's environment is not made: {hints.cmd('venv')}", file=sys.stderr); return 1
            return subprocess.run([py, os.path.join(jobs.ROOT, "ablation", "selftest.py")]).returncode
        elif a.cmd == "eval":
            if not confirm("The evaluation switches the model server to the candidate and stops it for a while (COS and "
                           "the panel cannot answer meanwhile), then starts your profile again. Start?", a.yes): return 1
            r = evalgate.run(a.job, skip={s for s in a.skip.split(",") if s}, log=lambda m: print(m, file=sys.stderr))
            emit(r, js, evalgate.markdown(r))
            return 0 if r["passed"] else 1
        elif a.cmd == "deploy":
            if not confirm(f"Deploy {a.job} as '{a.name}' and make it the default assistant?", a.yes): return 1
            e = deploy.deploy(a.job, a.name, force=a.force)
            emit(e, js, f"deployed: {e['name']} ({e['id']}){' without a passed evaluation' if e['forced'] else ''}. "
                        f"Undo with: {hints.cmd('rollback')}")
        elif a.cmd == "rollback":
            if not confirm("Undo the newest deployment?", a.yes): return 1
            e = deploy.rollback(); emit(e, js, f"rolled back: {e['name']}")
        elif a.cmd == "deployed":
            d = deploy.check()
            emit(d, js, "\n".join(f"{x['name']:30s} {'ok' if x['ok'] else x['why']}" for x in d) or "nothing deployed")
        elif a.cmd == "review":
            if a.action == "next":
                p = synth.next_proposal(a.slot, skip=a.skip, count=a.count, feedback_ids=a.feedback)
                shown = synth.text(p) if p else ""
                emit({"proposal": p, "text": shown, "blocks": synth.blocks(p) if p else [], "waiting": synth.waiting()}, js,
                     shown or "nothing waiting for review")
            elif a.action == "groups":
                g = synth.all_groups()
                emit(g, js, "\n".join(f"{' '.join(x['feedback']):16s} {x['proposals']} proposals  {x['question'][:60]}" for x in g)
                     or "no feedback with your words")
            elif a.action == "revise":
                p = synth.revise(a.id, a.correction); emit({"proposal": p, "text": synth.text(p), "blocks": synth.blocks(p)}, js, synth.text(p))
            elif a.action == "approve":
                r = synth.approve(a.id)
                emit(r, js, f"{a.id} approved: {r['examples']} examples ({r['pairs']} pairs) kept for the next "
                            f"{hints.cmd('train')}.")
            else:
                emit(synth.discard(a.id), js, f"{a.id} discarded.")
        elif a.cmd == "run":
            if a.action == "plan":
                p = pipeline.plan(a.slot); emit({**p, "text": pipeline.plan_text(p)}, js, pipeline.plan_text(p))
            elif a.action == "start":
                p = pipeline.plan(a.slot)
                if not confirm(pipeline.plan_text(p) + " Start?", a.yes): return 1
                r = pipeline.start(a.slot)
                emit(r, js, f"{r['id']} started: {hints.cmd('status')} shows its progress, {hints.cmd('cancel')} stops it.")
            elif a.action == "status":
                s = pipeline.status(); emit(s, js, pipeline.status_text(s))
            elif a.action == "worker":
                return pipeline.worker(a.id)
            elif a.action == "deployable":
                d = pipeline.deployable()
                emit(d, js, "\n".join(f"{r['id']:10s} {r['job']:10s} {r['verdict']}" for r in d) or "no run has an adapter to deploy")
            else:
                which = f"{a.run}'s adapter" if a.run else "the newest run's adapter that passed its evaluation"
                unchecked = " even if it has not passed its evaluation" if a.force else ""
                if not confirm(f"Deploy {which}{unchecked} and make it the default assistant?", a.yes): return 1
                e = pipeline.deploy_run(a.name, a.run, a.force)
                emit(e, js, f"deployed: {e['name']} ({e['id']}){' without a passed evaluation' if e['forced'] else ''}. "
                            f"Undo with: {hints.cmd('rollback')}")
        elif a.cmd == "cancel":
            r = pipeline.cancel(); emit(r, js, f"{r['id']}: {r['outcome']}")
    except (KeyError, ValueError, FileNotFoundError, RuntimeError) as e:
        msg = e.args[0] if e.args else str(e)
        emit({"error": msg}, js, f"cos-train: {msg}") if js else print(f"cos-train: {msg}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

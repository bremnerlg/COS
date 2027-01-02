"""Deploying a tuned assistant, and rolling it back.

A deployment is a new profile, tuned-NAME (the slot's profile plus 'lora ADAPTER'), and a picker entry such as
"COS (tuned: NAME)" with the id qwen3.5-4b-abl-tuned-NAME. deployed.json is the record every reader shares:
  {"entries": [{"id", "name", "profile", "slot", "adapter", "base_identity", "job", "gate", "forced", "time"}],
   "history": [{"action": "deploy"|"rollback", "id", "previous_default", "previous_profile", "forced", "time"}]}
Only a job whose evaluation passed (cos-train eval: gate "passed") is deployed; --force deploys an untested or failed
one when the person asks for it outright, and the entry and history record that it was forced. Options' policy for
such a job (Training & evaluation › Deploying an adapter that did not pass) can allow it without --force, or block it
even with --force.
The cartridges extension maps each entry's id to its profile (so /model switches the server to it), and install.sh
keeps the entries in models.json. Rollback undoes the newest deployment: its entry and profile go, the default model and
the server's profile return to what they were before it.
"""
import json, os, re

from . import evalgate, hints, jobs, options, paths, server, store


def slot_of(profile):
    """The assistant a server profile runs: the slot itself, a deployed tuned profile's slot, or "" for any other (a
    candidate an evaluation loads, or a profile no longer deployed)."""
    if profile in paths.SLOTS: return profile
    return next((e["slot"] for e in read()["entries"] if e["profile"] == profile), "")


def read():
    """deployed.json ({"entries": [], "history": []} when there is none)."""
    try:
        with open(paths.DEPLOYED, encoding="utf8") as f:
            doc = json.load(f)
    except (OSError, ValueError):
        doc = {}
    return {"entries": doc.get("entries") or [], "history": doc.get("history") or []}


def write(doc):
    """Write deployed.json at once."""
    os.makedirs(paths.STATE, mode=0o700, exist_ok=True)
    with open(paths.DEPLOYED + ".tmp", "w", encoding="utf8") as f:
        json.dump(doc, f, indent=1)
    os.replace(paths.DEPLOYED + ".tmp", paths.DEPLOYED)


def agent_file(name):
    """A file in COS's Pi folder (models.json, settings.json)."""
    return os.path.join(paths.AGENT_DIR, name)


def load_json(path, default):
    """A JSON file, or the default when it is missing or broken."""
    try:
        with open(path, encoding="utf8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def save_json(path, doc):
    """Write a JSON file (indented, with a final newline) at once."""
    with open(path + ".tmp", "w", encoding="utf8") as f:
        json.dump(doc, f, indent=2, ensure_ascii=False); f.write("\n")
    os.replace(path + ".tmp", path)


def refusal(gate, force):
    """Whether Options' policy refuses an adapter whose evaluation gate ("passed", "failed" or "" for none) is not a
    pass (options.deploy_policy): "block" (refused even with force), "ask" (refused without force) or "" (it may be
    deployed: it passed, the policy allows it, or force)."""
    if gate == "passed": return ""
    policy = options.deploy_policy()
    return "block" if policy == "block" else "ask" if policy == "ask" and not force else ""


def deploy(jid, name, switch=True, force=False):
    """Deploy a job's trained adapter as a tuned assistant. Refuses when the job has no trained adapter, its evaluation
    has not passed (unless force), the slot's model is no longer the one the adapter was trained on, or the name is
    deployed already (for any slot: the profile is named after it). Returns the new entry."""
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,30}", name or ""): raise ValueError("the name is 1-31 lower-case letters, digits or dashes")
    job = jobs.load(jid)
    adapter = job.get("adapter", "")
    if not adapter or not os.path.exists(adapter):
        raise ValueError(f"{jid} has not been trained yet: {hints.cmd('run', jid)}")
    gate = job.get("gate", "")
    refused = refusal(gate, force)
    if refused:
        why = "failed its evaluation (see its report in evals/)" if gate == "failed" else "has not been evaluated"
        if refused == "block":
            raise ValueError(f"{jid} {why}, and Options blocks deploying an adapter that did not pass "
                             "(Training & evaluation › Deploying an adapter that did not pass)")
        raise ValueError(f"{jid} {why}: {hints.cmd('eval', jid)} (about half an hour), or deploy --force to use it anyway")
    slot = job["slot"]
    identity = server.base_identity(slot)
    if identity["sha256"] != job["base_identity"]["sha256"]:
        raise ValueError(f"{jid} was trained on {os.path.basename(job['base_identity']['model'])}, but {slot} now serves "
                         f"{os.path.basename(identity['model'])}: the adapter only fits the model it was trained on")
    doc = read()
    base_id = evalgate.model_id(slot)
    entry_id = f"{base_id}-tuned-{name}"
    profile = f"tuned-{name}"                                     # one profile per name, whatever the slot
    if any(e["id"] == entry_id or e["profile"] == profile for e in doc["entries"]):
        raise ValueError(f"{name} is already deployed")
    models = load_json(agent_file("models.json"), None)
    if models is None: raise FileNotFoundError(f"no {agent_file('models.json')}")
    local = models["providers"]["local"]["models"]
    base = next((m for m in local if m["id"] == base_id), None)
    if base is None: raise ValueError(f"{paths.SLOTS[slot]} ({base_id}) is not in the model picker")
    assistant = base["name"].split(" (")[0]
    entry = {"id": entry_id, "name": f"{assistant} (tuned: {name})", "profile": profile, "slot": slot,
             "adapter": job["adapter"], "base_identity": identity, "job": jid, "gate": gate, "forced": gate != "passed",
             "time": store.now()}
    server.write_profile(profile, slot, job["adapter"])
    picker = {**base, "id": entry_id, "name": entry["name"]}
    if isinstance(picker.get("contextWindow"), (int, float)):
        picker["contextWindow"] = min(int(picker["contextWindow"]), server.TUNED_CTX)
    local.append(picker)
    save_json(agent_file("models.json"), models)

    settings = load_json(agent_file("settings.json"), {})
    previous_default = settings.get("defaultModel", "")
    if settings.get("defaultProvider") == "local":
        settings["defaultModel"] = entry_id
        over = settings.setdefault("compaction", {}).setdefault("modelOverrides", {})
        if f"local/{base_id}" in over: over[f"local/{entry_id}"] = over[f"local/{base_id}"]
        save_json(agent_file("settings.json"), settings)
    previous_profile = server.running_profile()
    doc["entries"].append(entry)
    doc["history"].append({"action": "deploy", "id": entry_id, "previous_default": previous_default,
                           "previous_profile": previous_profile, "forced": entry["forced"], "time": store.now()})
    write(doc)
    if switch and server.healthy() and previous_profile in (slot, *(e["profile"] for e in doc["entries"])):
        server.qwen("switch", profile)
    job.update(status="deployed", deployed_as=entry_id)
    jobs.save(job)
    return entry


def rollback(switch=True):
    """Undo the newest deployment. Returns the entry that was removed (ValueError when nothing is deployed)."""
    doc = read()
    if not doc["entries"]: raise ValueError("nothing is deployed")
    entry = doc["entries"].pop()
    last = next((h for h in reversed(doc["history"]) if h["action"] == "deploy" and h["id"] == entry["id"]), {})
    models = load_json(agent_file("models.json"), None)
    if models is not None:
        models["providers"]["local"]["models"] = [m for m in models["providers"]["local"]["models"] if m["id"] != entry["id"]]
        save_json(agent_file("models.json"), models)
    settings = load_json(agent_file("settings.json"), None)
    if settings is not None:
        if settings.get("defaultModel") == entry["id"]:
            settings["defaultModel"] = last.get("previous_default") or evalgate.model_id(entry["slot"])
        settings.get("compaction", {}).get("modelOverrides", {}).pop(f"local/{entry['id']}", None)
        save_json(agent_file("settings.json"), settings)
    if switch and server.healthy() and server.running_profile() == entry["profile"]:
        server.qwen("switch", last.get("previous_profile") or entry["slot"])
    try:
        os.unlink(server.profile_path(entry["profile"]))
    except OSError:
        pass
    if not any(e.get("job") == entry.get("job") for e in doc["entries"]):
        try:
            job = jobs.load(entry.get("job"))
            if job.get("status") == "deployed":
                job.update(status="trained", deployed_as="")
                jobs.save(job)
        except KeyError:
            pass
    doc["history"].append({"action": "rollback", "id": entry["id"], "time": store.now()})
    write(doc)
    return entry


def check():
    """Each deployed entry with whether its slot still serves the model its adapter was trained on and its adapter and
    profile exist: [{"id", "name", "ok", "why"}]."""
    out = []
    for e in read()["entries"]:
        why = ""
        try:
            if server.base_identity(e["slot"])["sha256"] != e["base_identity"]["sha256"]: why = "the slot's model changed"
        except (OSError, FileNotFoundError) as ex:
            why = str(ex)
        if not why and not os.path.exists(e["adapter"]): why = "its adapter file is missing"
        if not why and not os.path.exists(server.profile_path(e["profile"])): why = "its profile is missing"
        out.append({"id": e["id"], "name": e["name"], "ok": not why, "why": why})
    return out

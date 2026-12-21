"""Calls to the 4B model: grammar-constrained JSON, and yes/no judgements read from token probabilities."""
import json, math, subprocess, time

from . import conf, net, svc, timing


def _stuck():
    """True if every slot of the model server is busy (or it cannot be asked)."""
    try:
        slots = net.get(conf.LLM, "/slots")
        return all(x.get("is_processing") for x in slots)
    except Exception:
        return True


def _chat(messages, **kw):
    """One request; if the server wedges (seen once: a task that never finished), restart it and retry once."""
    # with the conversation parked in a file, calls that share a beginning (the jurors' system prompt and evidence)
    # reuse it from the cache; otherwise these one-off prompts must not fill the server's RAM cache, which then holds
    # the Pi conversation (it would be pushed out and processed again afterwards). With a LoRA profile the cache stays
    # off entirely: llama.cpp cache reuse with an adapter can repeat an earlier answer.
    body = {"messages": messages, "temperature": 0, "cache_prompt": svc.cache_prompt(),
            "chat_template_kwargs": {"enable_thinking": False}, **kw}
    limit = 75 if kw.get("max_tokens", 0) <= 8 else 180
    for attempt in (0, 1):
        t = time.time()
        try:
            d = net.post(conf.LLM, "/v1/chat/completions", body, timeout=limit)
            use = d.get("usage") or {}
            timing.add(llm_calls=1, llm_s=time.time() - t, prompt_tokens=use.get("prompt_tokens", 0), gen_tokens=use.get("completion_tokens", 0))
            return d
        except (TimeoutError, OSError) as e:
            if attempt or not _stuck(): raise RuntimeError(f"model server did not answer within {limit} s") from e
            subprocess.run([f"{conf.HOME}/.local/bin/qwen-server", "restart"], capture_output=True, timeout=400)
            timing.add(restarts=1)


def obj(props, **extra):
    return {"type": "object", "properties": props, "required": list(props), "additionalProperties": False, **extra}


def ask(system, user, schema, max_tokens=400):
    """JSON that satisfies schema (the server compiles it to a grammar). None if generation was cut off."""
    d = _chat([{"role": "system", "content": system}, {"role": "user", "content": user}], max_tokens=max_tokens,
              response_format={"type": "json_schema", "json_schema": {"name": "out", "schema": schema}})
    try:
        return json.loads(d["choices"][0]["message"]["content"])
    except (ValueError, KeyError, TypeError):
        return None


def yes(system, user):
    """Probability that the model's one-word reply is Yes rather than No."""
    d = _chat([{"role": "system", "content": system}, {"role": "user", "content": user}] if system else [{"role": "user", "content": user}],
              max_tokens=1, logprobs=True, top_logprobs=12)
    y = n = 0.0
    for x in d["choices"][0]["logprobs"]["content"][0]["top_logprobs"]:
        w = x["token"].strip().lower()
        if w == "yes": y += math.exp(x["logprob"])
        elif w == "no": n += math.exp(x["logprob"])
    return y / (y + n) if y + n > 1e-9 else 0.0

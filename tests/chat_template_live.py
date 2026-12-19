#!/usr/bin/env python3
"""Live check of the COS chat template (templates/chat/qwen3.5.jinja) on a running llama-server. Not part of
tests/run.sh: it needs a model. Start a server with the template first, for example on the CPU:
  llama-server -m MODEL.gguf -c 8192 --jinja --chat-template-file templates/chat/qwen3.5.jinja \
    --chat-template-kwargs '{"preserve_thinking":true}' --ctx-checkpoints 8 --checkpoint-min-step 0 --port 9941
Checks:
  1. render stability (/apply-template): the rendering of a conversation is a prefix of the rendering of the same
     conversation with a new question, a hidden note (sent as a user message) or a tool result appended; the model's
     own template fails this, because it drops the reasoning of earlier turns
  2. cache reuse: after a real reply (thinking on, a tool call), the next request reads only the new tokens: the
     re-read beyond the appended tool result stays under --slack tokens (the re-rendered reply may differ from the
     generated text in whitespace)
Usage: tests/chat_template_live.py [--url http://127.0.0.1:9941] [--slack 64]"""
import json, sys, urllib.request

URL = sys.argv[sys.argv.index("--url") + 1] if "--url" in sys.argv else "http://127.0.0.1:9941"
SLACK = int(sys.argv[sys.argv.index("--slack") + 1]) if "--slack" in sys.argv else 64
TOOLS = [{"type": "function", "function": {"name": "lookup", "description": "Look up a fact in the library.",
          "parameters": {"type": "object", "properties": {"question": {"type": "string"}}, "required": ["question"]}}}]
KW = {"enable_thinking": True, "preserve_thinking": True}
failures = []


def post(path, body):
    req = urllib.request.Request(URL + path, json.dumps(body).encode(), {"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=900) as r:
        return json.loads(r.read())


def render(messages, gen=False):
    return post("/apply-template", {"messages": messages, "tools": TOOLS, "chat_template_kwargs": KW,
                                    "add_generation_prompt": gen})["prompt"]


def check(name, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + name + (f": {detail}" if detail and not ok else ""))
    if not ok:
        failures.append(name)


base = [
    {"role": "system", "content": "You are a helpful assistant."},
    {"role": "user", "content": "Who wrote Hamlet?"},
    {"role": "assistant", "reasoning_content": "I should look this up.", "content": "",
     "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "lookup", "arguments": "{\"question\": \"author of Hamlet\"}"}}]},
    {"role": "tool", "tool_call_id": "c1", "content": "Hamlet was written by William Shakespeare [1]."},
    {"role": "assistant", "reasoning_content": "The source says Shakespeare.", "content": "William Shakespeare [1]."},
]
before = render(base)
for label, extra in [("new question", {"role": "user", "content": "When was it written?"}),
                     ("hidden note", {"role": "user", "content": "[Mode: research]"})]:
    after = render(base + [extra])
    check(f"render stays a prefix after a {label}", after.startswith(before), f"diverges at char "
          f"{next((i for i, (a, b) in enumerate(zip(before, after)) if a != b), len(before))}")
check("earlier reasoning is kept", "I should look this up." in render(base + [{"role": "user", "content": "Thanks"}]))

# 2. a real reply, then the tool result: how much of the second request is read again
msgs = [{"role": "system", "content": "You are a helpful assistant. Use the lookup tool for facts."},
        {"role": "user", "content": "Who painted the Mona Lisa? Use the lookup tool."}]
r1 = post("/v1/chat/completions", {"messages": msgs, "tools": TOOLS, "chat_template_kwargs": KW, "max_tokens": 400,
                                    "temperature": 0, "thinking_budget_tokens": 200})
m = r1["choices"][0]["message"]
t1 = r1.get("timings", {})
calls = m.get("tool_calls") or []
reply = {"role": "assistant", "content": m.get("content") or ""}
if m.get("reasoning_content"):
    reply["reasoning_content"] = m["reasoning_content"]
if calls:
    reply["tool_calls"] = calls
msgs2 = msgs + [reply]
if calls:
    msgs2.append({"role": "tool", "tool_call_id": calls[0]["id"], "content": "The Mona Lisa was painted by Leonardo da Vinci [1]."})
else:
    msgs2.append({"role": "user", "content": "Thanks. And who painted The Last Supper?"})
r2 = post("/v1/chat/completions", {"messages": msgs2, "tools": TOOLS, "chat_template_kwargs": KW, "max_tokens": 1,
                                    "temperature": 0})
t2 = r2.get("timings", {})
held = t1.get("prompt_n", 0) + t1.get("cache_n", 0) + t1.get("predicted_n", 0)
new = len(post("/tokenize", {"content": render(msgs2, gen=True)})["tokens"]) - held
reread = t2.get("prompt_n", 0) - max(new, 0)
print(f"reply: {t1.get('predicted_n')} tokens, tool call: {bool(calls)}; next request read {t2.get('prompt_n')} "
      f"tokens, reused {t2.get('cache_n')}, appended {new}")
check(f"the next request re-reads at most {SLACK} tokens beyond what was appended", reread <= SLACK, f"re-read {reread}")
print(f"{'all passed' if not failures else 'FAILED: ' + ', '.join(failures)}")
sys.exit(1 if failures else 0)

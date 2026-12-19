import concurrent.futures as cf, json, os, sys, time, urllib.request
# qwen-server's key (it makes the file on its first start)
KEY = open(os.path.expanduser("~/.config/cos/server.key")).read().strip()
def one(i, n_tok):
    body = {"model": "qwen3.5-4b", "messages": [{"role": "user", "content": f"Write a detailed essay number {i} about the history of mathematics."}],
            "max_tokens": n_tok, "ignore_eos": True, "temperature": 0.7, "chat_template_kwargs": {"enable_thinking": False}}
    t = time.time()
    r = json.load(urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:9931/v1/chat/completions",
            data=json.dumps(body).encode(), headers={"Content-Type": "application/json", "Authorization": f"Bearer {KEY}"}), timeout=900))
    return r["usage"]["completion_tokens"], time.time() - t, r.get("timings", {}).get("predicted_per_second", 0)
for n in (1, 2, 4):
    t0 = time.time()
    with cf.ThreadPoolExecutor(n) as ex:
        res = list(ex.map(lambda i: one(i, 400), range(n)))
    wall = time.time() - t0; total = sum(r[0] for r in res)
    print(f"{n} concurrent: {total} tokens in {wall:.1f} s -> aggregate {total / wall:.1f} tok/s, per-stream {[round(r[2], 1) for r in res]}")

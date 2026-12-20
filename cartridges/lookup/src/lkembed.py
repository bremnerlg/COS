#!/usr/bin/env python3
"""lkembed: turn text.tsv (from lkbuild) into 1-bit vectors, resumably.

  lkembed.py se|wp|bk BUILD_DIR [--port 9951]

Writes into BUILD_DIR: mean.f32, vec1.bin (48 bytes per row), ids.u32 and, for Stack Exchange sites, bonus.u8
(20*log10(1+votes)). Interrupt and rerun at any time: it continues after the last complete row. Needs a running
llama-server with the embedding model; see bin/lookup-build. Run with a Python that has NumPy.
"""
import base64, json, os, sys, time, urllib.error, urllib.request
from concurrent.futures import ThreadPoolExecutor

import numpy as np

DIM, BATCH, SAMPLE = 384, 64, 120_000
META = np.dtype([("qid", "<u4"), ("score", "<i2"), ("top", "<i2"), ("views", "u1"), ("answers", "u1"), ("year", "u1"),
                 ("flags", "u1"), ("tags", "<u2", (5,)), ("pad", "<u2")])


def se_text(f):      # qid, tags, title -> "title (tags)"
    return f"{f[2]} ({f[1]})" if f[1] else f[2]


def wp_text(f):      # idx, A|D, title, lead
    return f"{f[2]}. {f[3]}" if f[3] else f[2]


def rows(path, kind):
    with open(path, encoding="utf8", errors="replace") as fh:
        for line in fh:
            f = line.rstrip("\n").split("\t")
            if kind == "se":
                if len(f) == 3: yield int(f[0]), se_text(f)[:280]
            elif len(f) == 4 and f[1] == "A":
                yield int(f[0]), wp_text(f)[:900 if kind == "bk" else 480]


def embed(port, texts):
    """Unit vectors for texts. A text longer than one server slot's context (HTTP 400) is found by halving the batch,
    then shortened by half until the server takes it; other errors are retried, then raised."""
    body = json.dumps({"input": [t or " " for t in texts], "encoding_format": "base64"}).encode()
    for attempt in range(5):
        try:
            r = urllib.request.Request(f"http://127.0.0.1:{port}/v1/embeddings", data=body, headers={"Content-Type": "application/json"})
            d = json.load(urllib.request.urlopen(r, timeout=300))["data"]
            v = np.vstack([np.frombuffer(base64.b64decode(x["embedding"]), dtype="<f4") for x in sorted(d, key=lambda x: x["index"])])
            if v.shape != (len(texts), DIM): raise ValueError(f"unexpected shape {v.shape}")
            return v / (np.linalg.norm(v, axis=1, keepdims=True) + 1e-9)
        except Exception as e:                       # noqa: BLE001 - retried, then reported
            if isinstance(e, urllib.error.HTTPError) and e.code == 400:
                if len(texts) > 1:
                    mid = len(texts) // 2
                    return np.vstack([embed(port, texts[:mid]), embed(port, texts[mid:])])
                if len(texts[0]) < 16: raise
                return embed(port, [texts[0][:len(texts[0]) // 2]])
            if attempt == 4: raise
            print(f"retry after {e!r}", flush=True)
            time.sleep(3 * (attempt + 1))


def main():
    kind, d = sys.argv[1], sys.argv[2]
    port = int(sys.argv[sys.argv.index("--port") + 1]) if "--port" in sys.argv else 9951
    src, vec, mean_f = f"{d}/text.tsv", f"{d}/vec1.bin", f"{d}/mean.f32"
    ids_f = f"{d}/ids.u32"
    if not os.path.exists(ids_f):
        ids = np.fromiter((i for i, _ in rows(src, kind)), dtype="<u4")
        ids.tofile(ids_f + ".tmp"); os.replace(ids_f + ".tmp", ids_f)
    n = os.path.getsize(ids_f) // 4
    with ThreadPoolExecutor(6) as ex:
        if not os.path.exists(mean_f):               # fixed mean from a spread-out sample, so every row uses the same one
            step = max(1, n // SAMPLE)
            pick = [t for k, (_, t) in enumerate(rows(src, kind)) if k % step == 0][:SAMPLE]
            parts = list(ex.map(lambda b: embed(port, b), [pick[i:i + BATCH] for i in range(0, len(pick), BATCH)]))
            np.vstack(parts).mean(0).astype("<f4").tofile(mean_f)
        mean = np.fromfile(mean_f, dtype="<f4")
        done = os.path.getsize(vec) // (DIM // 8) if os.path.exists(vec) else 0
        with open(vec, "ab") as out:
            out.truncate(done * (DIM // 8))
            t0, start, buf, pend = time.time(), done, [], []
            it = rows(src, kind)
            for _ in range(done): next(it)

            def drain(block):
                nonlocal done
                parts = list(ex.map(lambda b: embed(port, b), [block[i:i + BATCH] for i in range(0, len(block), BATCH)]))
                bits = np.packbits(np.vstack(parts) - mean > 0, axis=1, bitorder="little")
                out.write(bits.tobytes()); out.flush()
                done += len(block)
                rate = (done - start) / (time.time() - t0)
                print(f"{done}/{n} rows, {rate:.0f}/s, {(n - done) / max(rate, 1) / 60:.0f} min left", flush=True)

            for _, t in it:
                buf.append(t)
                if len(buf) == 96 * BATCH * 4: drain(buf); buf = []
            if buf: drain(buf)
    if kind == "se":
        m = np.fromfile(f"{d}/meta.bin", dtype=META)
        ids = np.fromfile(ids_f, dtype="<u4")
        if len(m) != len(ids) or not (m["qid"] == ids).all(): sys.exit("meta.bin and text.tsv disagree")
        np.clip(np.rint(20 * np.log10(1 + np.maximum(m["score"], 0).astype(float))), 0, 255).astype("u1").tofile(f"{d}/bonus.u8")
    print(f"complete: {os.path.getsize(vec) // (DIM // 8)} vectors", flush=True)
    if os.path.getsize(vec) // (DIM // 8) != n: sys.exit("row count mismatch")


if __name__ == "__main__":
    main()

// Tests for pi-agent/extensions/models: reading a GGUF file's metadata, finding models in Hugging Face's hub cache,
// Ollama's store and COS's models folder (small GGUF files written in a temporary home folder, in each tool's own
// layout), the found-NAME profiles, the /model provider and /models, and cartridges.ts switching to a found profile.
// Run: node --test tests/models_extension.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "models-ext-"));
process.env.HOME = home;
const logic = await import("../pi-agent/extensions/models/logic.ts");
const { profileFor } = await import("../pi-agent/extensions/cartridges.ts");

type Kv = [string, "str", string] | [string, "u32", number] | [string, "strs", string[]] | [string, "u32s", number[]];
/** A GGUF version 3 file's bytes with these key-value pairs and no tensors. */
function gguf(kvs: Kv[]): Buffer {
  const parts: Buffer[] = [];
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  const str = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
  parts.push(Buffer.from("GGUF"), u32(3), u64(0), u64(kvs.length));
  for (const [key, kind, value] of kvs) {
    parts.push(str(key));
    if (kind === "str") parts.push(u32(8), str(value as string));
    else if (kind === "u32") parts.push(u32(4), u32(value as number));
    else if (kind === "strs") parts.push(u32(9), u32(8), u64((value as string[]).length), ...(value as string[]).map(str));
    else parts.push(u32(9), u32(4), u64((value as number[]).length), ...(value as number[]).map(u32));
  }
  return Buffer.concat(parts);
}
/** A chat model's GGUF: its architecture, name and trained context, with arrays before the tokenizer's keys. */
const chatModel = (arch: string, name: string, ctx: number) => gguf([["general.architecture", "str", arch],
  ["general.name", "str", name], ["general.tags", "strs", ["text-generation", "abliterated"]],
  [`${arch}.context_length`, "u32", ctx], [`${arch}.layer_sizes`, "u32s", [1, 2, 3]],
  ["tokenizer.ggml.tokens", "strs", ["a", "b"]], ["after.tokenizer", "u32", 7]]);
/** Write bytes to path, making its folders. */
function put(path: string, bytes: Buffer | string): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, bytes);
  return path;
}

test("ggufInfo reads the model's own keys, skips arrays of strings and numbers, and rejects other files", () => {
  const p = put(join(home, "info/chat.gguf"), chatModel("qwen35", "Qwen3.5 4B Heretic", 262144));
  assert.deepEqual(logic.ggufInfo(p), { arch: "qwen35", name: "Qwen3.5 4B Heretic", type: "", ctx: 262144, pooling: false, split: 0, mtp: false });
  const mtp = put(join(home, "info/mtp.gguf"), gguf([["general.architecture", "str", "qwen35"], ["qwen35.nextn_predict_layers", "u32", 1]]));
  assert.equal(logic.ggufInfo(mtp)!.mtp, true);
  assert.equal(logic.ggufInfo(put(join(home, "info/text.gguf"), "not a gguf at all")), null);
  assert.equal(logic.ggufInfo(join(home, "info/missing.gguf")), null);
});

test("notChat names embedding models, vision projectors and adapters, and lets a chat model through", () => {
  const base = { name: "", ctx: 0, split: 0, mtp: false };
  assert.equal(logic.notChat({ ...base, arch: "llama", type: "", pooling: false }), "");
  assert.match(logic.notChat({ ...base, arch: "qwen3", type: "", pooling: true }), /embedding model \(qwen3\)/);
  assert.match(logic.notChat({ ...base, arch: "nomic-bert", type: "", pooling: false }), /embedding model/);
  assert.match(logic.notChat({ ...base, arch: "clip", type: "mmproj", pooling: false }), /vision projector/);
  assert.match(logic.notChat({ ...base, arch: "llama", type: "adapter", pooling: false }), /adapter \(LoRA\)/);
});

test("the Hugging Face cache: refs/main's snapshot, the first part of a split file, and a repository without GGUF", () => {
  const hub = join(home, "hf/hub");
  const repo = join(hub, "models--mradermacher--Qwen3.5-4B-MTP-Heretic-i1-GGUF");
  put(join(repo, "refs/main"), "bbb\n");
  put(join(repo, "blobs/123"), chatModel("qwen35", "MTP Heretic", 262144));
  mkdirSync(join(repo, "snapshots/bbb"), { recursive: true });
  symlinkSync(join(repo, "blobs/123"), join(repo, "snapshots/bbb/Qwen3.5-4B-MTP-Heretic.i1-IQ4_XS.gguf"));
  put(join(repo, "snapshots/aaa/old.gguf"), chatModel("qwen35", "old revision", 4096));   // not the main revision
  const split = join(hub, "models--org--Big-GGUF/snapshots/r1");
  put(join(split, "Big-Q4_K_M-00001-of-00002.gguf"), chatModel("llama", "Big", 8192));
  put(join(split, "Big-Q4_K_M-00002-of-00002.gguf"), "the second part");
  put(join(hub, "models--Qwen--Qwen3.5-4B/snapshots/r2/model.safetensors"), "weights");
  put(join(hub, "datasets--someone--data/snapshots/r3/data.gguf"), "not a model repository");
  assert.deepEqual(logic.hfModels(hub), [
    ["Qwen/Qwen3.5-4B", join(hub, "models--Qwen--Qwen3.5-4B"), "no GGUF file: llama.cpp runs GGUF models only"],
    ["mradermacher/Qwen3.5-4B-MTP-Heretic-i1-GGUF/Qwen3.5-4B-MTP-Heretic.i1-IQ4_XS.gguf",
      join(repo, "snapshots/bbb/Qwen3.5-4B-MTP-Heretic.i1-IQ4_XS.gguf"), ""],
    ["org/Big-GGUF/Big-Q4_K_M.gguf", join(split, "Big-Q4_K_M-00001-of-00002.gguf"), ""],
  ]);
  assert.equal(logic.hfHub({ HF_HOME: "/x" }), "/x/hub");
  assert.equal(logic.hfHub({ HF_HOME: "/x", HF_HUB_CACHE: "/y" }), "/y");
});

test("Ollama's store: a library model, a namespaced one, and one whose weights are missing", () => {
  const store = join(home, "ollama/models");
  const manifest = (digest: string) => JSON.stringify({ layers: [
    { mediaType: "application/vnd.ollama.image.template", digest: "sha256:t" },
    { mediaType: "application/vnd.ollama.image.model", digest }] });
  put(join(store, "manifests/registry.ollama.ai/library/qwen3.5/4b"), manifest("sha256:aaa"));
  put(join(store, "manifests/registry.ollama.ai/huihui_ai/qwen3.5-abliterated/4b"), manifest("sha256:bbb"));
  put(join(store, "manifests/hf.co/bartowski/gone/latest"), manifest("sha256:ccc"));
  put(join(store, "blobs/sha256-aaa"), chatModel("qwen35", "Qwen3.5", 32768));
  put(join(store, "blobs/sha256-bbb"), chatModel("qwen35", "Qwen3.5 abliterated", 32768));
  assert.deepEqual(logic.ollamaStores({ OLLAMA_MODELS: store }), [store]);
  assert.deepEqual(logic.ollamaModels([store]), [
    ["hf.co/bartowski/gone:latest", join(store, "blobs/sha256-ccc"), "its weights are missing"],
    ["huihui_ai/qwen3.5-abliterated:4b", join(store, "blobs/sha256-bbb"), ""],
    ["qwen3.5:4b", join(store, "blobs/sha256-aaa"), ""],
  ]);
});

test("COS's folder: the files no assistant's profile serves, outside the lookup, whisper and profile folders", () => {
  const dir = join(home, "cosmodels");
  put(join(dir, "Qwen3.5-4B-UD-Q4_K_XL.gguf"), chatModel("qwen35", "core", 262144));
  put(join(dir, "abliterated/Qwen3.5-4B-heretic-imatrix-MTP-Q4_K_M.gguf"), chatModel("qwen35", "graft", 262144));
  put(join(dir, "lookup/bekko-embedding.gguf"), chatModel("bert", "embedder", 512));
  put(join(dir, "profiles/core.conf"), `# core\nmodel ${join(dir, "Qwen3.5-4B-UD-Q4_K_XL.gguf")}\nctx-size 8192\n`);
  put(join(dir, "profiles/found-x.conf"), `${logic.FOUND_MARK} x\nmodel ${join(dir, "abliterated/Qwen3.5-4B-heretic-imatrix-MTP-Q4_K_M.gguf")}\n`);
  assert.deepEqual(logic.cosFolderModels(dir), [["abliterated/Qwen3.5-4B-heretic-imatrix-MTP-Q4_K_M.gguf",
    join(dir, "abliterated/Qwen3.5-4B-heretic-imatrix-MTP-Q4_K_M.gguf"), ""]]);   // a found profile does not hide its own model
});

test("discover: each file once, ids without clashes, context capped, data files left out, and why one cannot run", () => {
  const d = join(home, "discover");
  const a = put(join(d, "a.gguf"), chatModel("qwen35", "A", 262144));
  const b = put(join(d, "b.gguf"), chatModel("llama", "B", 4096));
  const emb = put(join(d, "emb.gguf"), gguf([["general.architecture", "str", "qwen3"], ["qwen3.pooling_type", "u32", 1]]));
  const imat = put(join(d, "imatrix.gguf"), gguf([["general.type", "str", "imatrix"]]));
  symlinkSync(a, join(d, "a-link.gguf"));
  const found = logic.discover({
    hf: [["org/Model/Q4.gguf", a, ""], ["org/Safetensors", d, "no GGUF file: llama.cpp runs GGUF models only"]],
    ollama: [["org-model:q4", b, ""], ["embed:latest", emb, ""], ["imat:1", imat, ""]],
    cos: [["a-link.gguf", join(d, "a-link.gguf"), ""], ["org model q4.gguf", put(join(d, "c.gguf"), chatModel("gemma3", "C", 131072)), ""]],
  });
  assert.deepEqual(found.map((m) => [m.id, m.source, m.chat, m.ctx]), [
    ["found-q4", "Hugging Face", true, logic.CTX_CAP],
    ["found-safetensors", "Hugging Face", false, logic.CTX_CAP],
    ["found-org-model-q4", "Ollama", true, 4096],
    ["found-embed-latest", "Ollama", false, logic.CTX_CAP],
    ["found-org-model-q4-2", "COS models folder", true, logic.CTX_CAP],
  ]);
  assert.match(found[3].why, /embedding model/);
  assert.equal(logic.idOf("org/Some Repo/File.Q4_K_M.GGUF"), "found-file-q4-k-m");       // the file's name only
  assert.equal(logic.idOf("huihui_ai/qwen3.5-abliterated:4b"), "found-qwen3-5-abliterated-4b");
});

test("writeProfiles writes each chat model's profile, removes its own stale ones and keeps everyone else's", () => {
  const dir = put(join(home, "profiles-a/core.conf"), "# core\nmodel /m.gguf\n").replace(/core\.conf$/, "");
  put(join(dir, "found-old.conf"), `${logic.FOUND_MARK} old\nmodel /gone.gguf\n`);
  put(join(dir, "found-mine.conf"), "# a profile the person wrote\nmodel /theirs.gguf\n");
  const m = { id: "found-new", name: "org/New", source: "Ollama", path: "/new.gguf", chat: true, why: "", ctx: 8192, arch: "llama" };
  const skip = { ...m, id: "found-emb", chat: false, why: "an embedding model" };
  logic.writeProfiles([m, skip, { ...m, id: "found-mine", path: "/mine.gguf" }], dir);
  assert.equal(readFileSync(join(dir, "found-new.conf"), "utf8"), logic.profileText(m));
  assert.match(logic.profileText(m), /^# found by COS: org\/New \(Ollama\).*\nmodel \/new\.gguf\nno-mmproj\njinja\nctx-size 8192\nparallel 1\nfit on\n/);
  assert.doesNotMatch(logic.profileText(m), /spec-type/);
  assert.match(logic.profileText({ ...m, mtp: true }), /\nfit on\nspec-type draft-mtp,ngram-mod\nspec-draft-n-max 3\nsleep-idle-seconds 1800\n$/);
  assert.equal(existsSync(join(dir, "found-old.conf")), false);
  assert.equal(existsSync(join(dir, "found-emb.conf")), false);
  assert.equal(readFileSync(join(dir, "found-mine.conf"), "utf8"), "# a profile the person wrote\nmodel /theirs.gguf\n");
  assert.equal(readFileSync(join(dir, "core.conf"), "utf8"), "# core\nmodel /m.gguf\n");
});

test("wire: the chat models join /model at a session's start, /models lists them all, and none removes the provider", async () => {
  const dir = join(home, "profiles-b");
  mkdirSync(dir, { recursive: true });
  const handlers = new Map<string, (e: unknown, ctx: unknown) => unknown>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const providers: Array<[string, any]> = [];
  const removed: string[] = [];
  const notes: string[] = [];
  const pi = {
    on: (e: string, h: (e: unknown, ctx: unknown) => unknown) => { handlers.set(e, h); },
    registerCommand: (n: string, spec: { handler: (args: string, ctx: unknown) => Promise<void> }) => { commands.set(n, spec); },
    registerProvider: (n: string, c: unknown) => { providers.push([n, c]); },
    unregisterProvider: (n: string) => { removed.push(n); },
  };
  let found = [{ id: "found-qwen3-5-4b", name: "qwen3.5:4b", source: "Ollama", path: "/b", chat: true, why: "", ctx: 16384, arch: "qwen35" },
    { id: "found-qwen-qwen3-5-4b", name: "Qwen/Qwen3.5-4B", source: "Hugging Face", path: "/r", chat: false,
      why: "no GGUF file: llama.cpp runs GGUF models only", ctx: 16384, arch: "" }];
  logic.wire(pi, () => found, dir);
  await handlers.get("session_start")!({}, {});
  assert.equal(providers.length, 1);
  assert.equal(providers[0][0], "found");
  assert.deepEqual(providers[0][1].models.map((m: any) => [m.id, m.name, m.contextWindow, m.maxTokens]),
    [["found-qwen3-5-4b", "qwen3.5:4b (Ollama)", 16384, 8192]]);
  assert.equal(providers[0][1].baseUrl, "http://127.0.0.1:9931/v1");
  assert.ok(existsSync(join(dir, "found-qwen3-5-4b.conf")));
  await commands.get("models")!.handler("", { ui: { notify: (m: string) => notes.push(m) } });
  assert.equal(notes[0], "Hugging Face:\n  Qwen/Qwen3.5-4B  (cannot run: no GGUF file: llama.cpp runs GGUF models only)\n" +
    "Ollama:\n  qwen3.5:4b  (/model found-qwen3-5-4b, qwen35, 16384 tokens)");
  found = [];
  await commands.get("models")!.handler("", { ui: { notify: (m: string) => notes.push(m) } });
  assert.deepEqual(removed, ["found"]);
  assert.match(notes[1], /^No models found besides COS's own\. COS looks in Hugging Face's cache/);
  assert.equal(existsSync(join(dir, "found-qwen3-5-4b.conf")), false);
});

test("the Models on this computer page: by source, chat models first, the reason for the rest; Enter uses one", async () => {
  const dir = join(home, "profiles-d");
  mkdirSync(dir, { recursive: true });
  const emitted: any[] = [];
  const chosen: unknown[] = [];
  const handlers = new Map<string, (e: unknown, ctx: unknown) => unknown>();
  const pi = {
    on: (e: string, h: (e: unknown, ctx: unknown) => unknown) => { handlers.set(e, h); },
    registerCommand: () => undefined, registerProvider: () => undefined, unregisterProvider: () => undefined,
    setModel: async (m: unknown) => { chosen.push(m); return true; },
    events: { emit: (c: string, d: unknown) => { emitted.push([c, d]); } },
  };
  const found = [{ id: "found-qwen3-5-4b", name: "qwen3.5:4b", source: "Ollama", path: "/b", chat: true, why: "", ctx: 16384, arch: "qwen35" },
    { id: "found-emb", name: "org/embed", source: "Hugging Face", path: "/e", chat: false, why: "an embedding model", ctx: 0, arch: "bert" },
    { id: "found-hf-chat", name: "org/chat", source: "Hugging Face", path: "/c", chat: true, why: "", ctx: 8192, arch: "llama" }];
  logic.wire(pi, () => found, dir);
  await handlers.get("session_start")!({}, {});
  const offer = emitted.find(([c]) => c === "cos:options-page")[1];
  assert.equal(offer.id, "models.local");
  const ctx = { model: { provider: "found", id: "found-hf-chat" }, modelRegistry: { find: (p: string, id: string) => ({ p, id }) } };
  const rows = offer.page(ctx).rows();
  assert.deepEqual(rows.map((r: any) => [r.label, r.value]), [["org/chat", "Hugging Face · llama · 8192 tokens · in use"],
    ["org/embed", "Hugging Face · cannot run"], ["qwen3.5:4b", "Ollama · qwen35 · 16384 tokens"]]);
  assert.equal(rows[1].help, "Cannot run: an embedding model");
  assert.equal(rows[0].run, undefined);                                  // the one in use, and those that cannot run, do nothing
  assert.equal(rows[1].run, undefined);
  await rows[2].run();
  assert.deepEqual(chosen, [{ p: "found", id: "found-qwen3-5-4b" }]);
});

test("cartridges.ts switches to a found model's own profile, and only when that profile exists", () => {
  const dir = join(home, "profiles-c");
  put(join(dir, "found-org-model.conf"), `${logic.FOUND_MARK} x\nmodel /x.gguf\n`);
  const none = join(home, "no-deployed.json");
  assert.equal(profileFor("found-org-model", none, dir), "found-org-model");
  assert.equal(profileFor("found-missing", none, dir), "");
  assert.equal(profileFor("found-../core", none, dir), "");
  assert.equal(profileFor("qwen3.5-4b-uabl", none, dir), "uabl");
});

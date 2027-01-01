/**
 * models logic: the models on this computer that COS did not install, found where Hugging Face and Ollama keep what
 * they pulled and in COS's own models folder, and wire(), which offers the chat models among them in Pi's /model
 * picker, lists every one on the Models on this computer page of Options (Options › Models & server) and with
 * /models. It is tested with a fake Pi and small GGUF files in a temporary folder.
 *
 * Where it looks:
 *   Hugging Face   the hub cache: HF_HUB_CACHE, else HF_HOME/hub, else ~/.cache/huggingface/hub. Each
 *                  models--ORG--NAME folder is one repository; its GGUF files are in snapshots/REVISION/.
 *   Ollama         the model store: OLLAMA_MODELS, else ~/.ollama/models, /usr/share/ollama/.ollama/models and
 *                  /var/lib/ollama/.ollama/models. Each manifests/HOST/NAMESPACE/MODEL/TAG file names its weights, a
 *                  GGUF file in blobs/ (the layer of type application/vnd.ollama.image.model).
 *   COS's folder   ~/.local/share/llm-models: a GGUF that no profile there serves (one downloaded by hand, or by the
 *                  Hugging Face page of Options into hf/ORG/NAME/: hf.ts, with cos-hf doing the download).
 *
 * Only GGUF files can run: llama-server (qwen-server) serves nothing else. A chat model gets a profile,
 * found-NAME.conf beside the assistants' profiles, whose first line is FOUND_MARK; picking it in /model switches the
 * model server to it (cartridges.ts knows a found-* id is its own profile). llama.cpp fits its layers to the graphics
 * card (fit on) and gives it CTX_CAP tokens of context at most. Every scan rewrites the found-*.conf files it owns
 * (the ones that start with FOUND_MARK) and removes those whose model is gone. What cannot run is still listed by
 * /models, with the reason: a repository without a GGUF file, an embedding model, a vision projector or an adapter.
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import type { Page, Row } from "../options/menu.ts";
import { PAGE_EVENT } from "../options/panel.ts";
import { HF_PAGE, hfPage, type Choices, type HfDeps, watchPulls } from "./hf.ts";
import { readLocal, readProfile, recordSpeed, runningProfile, served, SERVER_PAGE, serverPage, speedChip } from "./server.ts";

export const MODELS_DIR = join(homedir(), ".local/share/llm-models");
export const PROFILES_DIR = join(MODELS_DIR, "profiles");
export const FOUND_PREFIX = "found-";                                   // the id and profile name of every found model
export const FOUND_MARK = "# found by COS:";                           // first line of a profile this extension owns
export const PROVIDER = "found";                                       // the Pi provider the found models belong to
export const CTX_CAP = 16384;                                          // the most context a found model's profile asks for
const MAX_TOKENS = 8192;                                               // the longest reply Pi asks a found model for
const ID_CHARS = 48;                                                   // the longest NAME in found-NAME
const SKIPPED_DIRS = new Set(["profiles", "lookup", "whisper", "books-text"]);   // COS folders that hold no chat model
const MAX_DEPTH = 4;                                                   // how deep the COS folder is searched
const HEADER_BYTES = 64 * 1024 * 1024;                                 // the most of a file read for its metadata
const OLLAMA_MODEL = "application/vnd.ollama.image.model";             // an Ollama layer that holds the weights
const SPLIT = /-(\d{5})-of-(\d{5})\.gguf$/i;                           // a part of a split GGUF: only the first one loads
const MTP_FLAGS = ["spec-type draft-mtp,ngram-mod", "spec-draft-n-max 3"];   // the fast profile's drafting
// architectures that embed or encode text (or images) and cannot answer in a chat
const NOT_CHAT = new Set(["bert", "nomic-bert", "nomic-bert-moe", "jina-bert-v2", "jina-bert-v3", "modern-bert",
  "neo-bert", "eurobert", "t5encoder", "clip", "wavtokenizer-dec"]);
export const SOURCES = { hf: "Hugging Face", ollama: "Ollama", cos: "COS models folder" } as const;

/** What a GGUF file says about itself: the keys /models and the profile need, "" or 0 when absent. mtp: it has a
 *  multi-token-prediction layer (nextn_predict_layers), so llama.cpp can draft with it. */
export type GgufInfo = { arch: string; name: string; type: string; ctx: number; pooling: boolean; split: number; mtp: boolean };
/** A model found on this computer. chat: it can be offered in /model; why: why not, when it cannot. */
export type Found = { id: string; name: string; source: string; path: string; chat: boolean; why: string; ctx: number; arch: string; mtp?: boolean };

/** The metadata of the GGUF file at path, or null when it is no GGUF (or an old version 1 file). Reads the key-value
 *  section only, up to HEADER_BYTES, and stops once the wanted keys are read. */
export function ggufInfo(path: string): GgufInfo | null {
  let fd = -1;
  try {
    fd = openSync(path, "r");
    let pos = 0;
    const read = (n: number): Buffer => {
      if (pos + n > HEADER_BYTES) throw new Error("metadata too large");
      const b = Buffer.alloc(n);
      if (readSync(fd, b, 0, n, pos) !== n) throw new Error("truncated");
      pos += n;
      return b;
    };
    const u32 = () => read(4).readUInt32LE(0);
    const u64 = () => Number(read(8).readBigUInt64LE(0));
    const str = () => read(u64()).toString("utf8");
    const skipString = () => { const n = u64(); pos += n; };   // not pos += u64(): pos is read before u64 moves it
    const SIZES: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
    const value = (type: number): unknown => {
      if (type === 8) return str();
      if (type === 9) {                                                // an array: skipped, its items are never wanted
        const item = u32(), count = u64();
        if (item === 8) { for (let i = 0; i < count; i++) skipString(); return null; }
        pos += (SIZES[item] ?? 0) * count;
        return null;
      }
      const b = read(SIZES[type] ?? 0);
      if (type === 4) return b.readUInt32LE(0);
      if (type === 5) return b.readInt32LE(0);
      if (type === 10) return Number(b.readBigUInt64LE(0));
      if (type === 11) return Number(b.readBigInt64LE(0));
      if (type === 0 || type === 7) return b.readUInt8(0);
      return null;
    };
    if (read(4).toString("latin1") !== "GGUF" || u32() < 2) return null;
    u64();                                                             // tensor count
    const kvs = u64();
    const kv: Record<string, unknown> = {};
    for (let i = 0; i < kvs; i++) {
      const key = str();
      kv[key] = value(u32());
      if (key.startsWith("tokenizer.")) break;                          // the model's own keys come before its tokenizer
    }
    const arch = typeof kv["general.architecture"] === "string" ? kv["general.architecture"] as string : "";
    const text = (k: string) => (typeof kv[k] === "string" ? kv[k] as string : "");
    return { arch, name: text("general.name"), type: text("general.type"),
      ctx: Number(kv[`${arch}.context_length`] ?? 0) || 0, pooling: kv[`${arch}.pooling_type`] !== undefined,
      split: Number(kv["split.count"] ?? 0) || 0, mtp: Number(kv[`${arch}.nextn_predict_layers`] ?? 0) > 0 };
  } catch {
    return null;
  } finally {
    if (fd >= 0) closeSync(fd);
  }
}

/** Why a GGUF with this metadata cannot be a chat model, or "" when it can. */
export function notChat(info: GgufInfo | null): string {
  if (!info || !info.arch) return info?.type === "imatrix" || !info ? "not a model file" : "no architecture in its metadata";
  if (info.type === "mmproj" || info.arch === "clip") return "a vision projector: it works only beside its model";
  if (info.type === "adapter") return "an adapter (LoRA): it works only on its base model";
  if (info.pooling || NOT_CHAT.has(info.arch)) return `an embedding model (${info.arch}), not a chat model`;
  return "";
}

/** Every file below dir (following no links out of it) whose name ends in .gguf, at most depth folders down. */
function ggufFiles(dir: string, depth: number, skip = new Set<string>()): string[] {
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return []; }
  return names.sort().flatMap((n) => {
    const p = join(dir, n);
    let st;
    try { st = statSync(p); } catch { return []; }
    if (st.isDirectory()) return depth > 0 && !skip.has(n) ? ggufFiles(p, depth - 1) : [];
    return n.toLowerCase().endsWith(".gguf") && (!SPLIT.test(n) || Number(SPLIT.exec(n)![1]) === 1) ? [p] : [];
  });
}

/** The Hugging Face hub cache folder. */
export function hfHub(env = process.env): string {
  return env.HF_HUB_CACHE || (env.HF_HOME ? join(env.HF_HOME, "hub") : join(homedir(), ".cache/huggingface/hub"));
}

/** The models in the Hugging Face hub cache: each GGUF of each repository (the snapshot refs/main names, else every
 *  snapshot, one file per name), and a repository with none as one entry that cannot run. [name, path, why] */
export function hfModels(hub = hfHub()): Array<[string, string, string]> {
  let repos: string[] = [];
  try { repos = readdirSync(hub).filter((n) => n.startsWith("models--")).sort(); } catch { return []; }
  return repos.flatMap((r) => {
    const repo = r.slice("models--".length).split("--").join("/");
    const snaps = join(hub, r, "snapshots");
    let main = "";
    try { main = readFileSync(join(hub, r, "refs", "main"), "utf8").trim(); } catch { /* no main ref */ }
    const dirs = main && existsSync(join(snaps, main)) ? [join(snaps, main)] : (() => {
      try { return readdirSync(snaps).sort().map((s) => join(snaps, s)); } catch { return []; }
    })();
    const byName = new Map<string, string>();
    for (const d of dirs) for (const f of ggufFiles(d, MAX_DEPTH)) byName.set(relative(d, f), f);
    if (!byName.size) return dirs.length ? [[repo, join(hub, r), "no GGUF file: llama.cpp runs GGUF models only"] as [string, string, string]] : [];
    return [...byName.entries()].map(([f, p]) => [`${repo}/${f.replace(SPLIT, ".gguf")}`, p, ""] as [string, string, string]);
  });
}

/** Ollama's model store folders that exist. */
export function ollamaStores(env = process.env): string[] {
  const dirs = env.OLLAMA_MODELS ? [env.OLLAMA_MODELS]
    : [join(homedir(), ".ollama/models"), "/usr/share/ollama/.ollama/models", "/var/lib/ollama/.ollama/models"];
  return dirs.filter((d) => existsSync(join(d, "manifests")));
}

/** The models in Ollama's stores: MODEL:TAG (NAMESPACE/ before it when it is not the library, HOST/ when it is not
 *  Ollama's registry) and the GGUF blob of its weights. [name, path, why] */
export function ollamaModels(stores = ollamaStores()): Array<[string, string, string]> {
  return stores.flatMap((store) => {
    const root = join(store, "manifests");
    const out: Array<[string, string, string]> = [];
    const walk = (dir: string, parts: string[]) => {
      let names: string[] = [];
      try { names = readdirSync(dir).sort(); } catch { return; }
      for (const n of names) {
        const p = join(dir, n);
        let st;
        try { st = statSync(p); } catch { continue; }
        if (st.isDirectory()) { if (parts.length < 3) walk(p, [...parts, n]); continue; }
        if (parts.length !== 3) continue;
        const [host, ns, model] = parts;
        const name = `${host === "registry.ollama.ai" ? "" : host + "/"}${ns === "library" ? "" : ns + "/"}${model}:${n}`;
        try {
          const doc = JSON.parse(readFileSync(p, "utf8")) as { layers?: Array<{ mediaType?: string; digest?: string }> };
          const layer = doc.layers?.find((l) => l.mediaType === OLLAMA_MODEL && typeof l.digest === "string");
          if (!layer) { out.push([name, p, "its manifest names no model weights"]); continue; }
          const blob = join(store, "blobs", layer.digest!.replace(":", "-"));
          try { closeSync(openSync(blob, "r")); out.push([name, blob, ""]); }
          catch { out.push([name, blob, existsSync(blob) ? "its weights are not readable by you (Ollama's service owns them)" : "its weights are missing"]); }
        } catch { out.push([name, p, "its manifest cannot be read"]); }
      }
    };
    walk(root, []);
    return out;
  });
}

/** The real paths of the model files the profiles in dir serve, except the found-* profiles this extension owns. */
export function servedModels(dir = PROFILES_DIR): Set<string> {
  const out = new Set<string>();
  let names: string[] = [];
  try { names = readdirSync(dir).filter((n) => n.endsWith(".conf")); } catch { return out; }
  for (const n of names) {
    let text = "";
    try { text = readFileSync(join(dir, n), "utf8"); } catch { continue; }
    if (text.startsWith(FOUND_MARK)) continue;
    for (const line of text.split("\n")) {
      const m = line.match(/^model\s+(.+?)\s*$/);
      if (m) { try { out.add(realpathSync(m[1].replace(/^~\//, homedir() + "/"))); } catch { out.add(m[1]); } }
    }
  }
  return out;
}

/** The GGUF files in COS's models folder that no assistant's profile serves. [name, path, why] */
export function cosFolderModels(dir = MODELS_DIR, served = servedModels(join(dir, "profiles"))): Array<[string, string, string]> {
  return ggufFiles(dir, MAX_DEPTH, SKIPPED_DIRS).filter((p) => {
    try { return !served.has(realpathSync(p)); } catch { return false; }
  }).map((p) => [relative(dir, p), p, ""] as [string, string, string]);
}

/** found-NAME for a model's name: its last part only (the file, or Ollama's MODEL:TAG), in lower case, runs of other
 *  characters as one "-", at most ID_CHARS characters. */
export function idOf(name: string): string {
  const slug = (name.split("/").pop() ?? name).toLowerCase().replace(/\.gguf$/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return FOUND_PREFIX + (slug.slice(0, ID_CHARS).replace(/-+$/, "") || "model");
}

/** Every model found: from Hugging Face, Ollama and COS's folder, each file once (the first place it is found), with
 *  its id (a number added when two names make the same id) and whether it can be a chat model. */
export function discover(lists = { hf: hfModels(), ollama: ollamaModels(), cos: cosFolderModels() }): Found[] {
  const seen = new Set<string>(), ids = new Set<string>();
  const out: Found[] = [];
  for (const key of ["hf", "ollama", "cos"] as const) {
    for (const [name, path, why0] of lists[key]) {
      let real = path;
      try { real = realpathSync(path); } catch { /* reported by why */ }
      if (seen.has(real)) continue;
      seen.add(real);
      const info = why0 ? null : ggufInfo(real);
      if (!why0 && info && !info.arch && info.type !== "mmproj") continue;   // an imatrix or other data file: no model
      const why = why0 || notChat(info);
      let id = idOf(name);
      for (let n = 2; ids.has(id); n++) id = `${idOf(name)}-${n}`;
      ids.add(id);
      out.push({ id, name, source: SOURCES[key], path: real, chat: !why, why,
        ctx: Math.min(info?.ctx || CTX_CAP, CTX_CAP), arch: info?.arch ?? "", mtp: info?.mtp ?? false });
    }
  }
  return out;
}

/** The profile of a found chat model, for qwen-server (one "flag value" per line, see bin/qwen-server). A model with
 *  an MTP layer drafts with it and with n-grams of the conversation, as the fast assistant does (MTP_FLAGS). */
export function profileText(m: Found): string {
  return [`${FOUND_MARK} ${m.name} (${m.source}); rewritten on every scan, removed when the model is gone`,
    `model ${m.path}`, "no-mmproj", "jinja", `ctx-size ${m.ctx}`, "parallel 1", "fit on", ...(m.mtp ? MTP_FLAGS : []),
    "sleep-idle-seconds 1800", ""].join("\n");
}

/** Write the profile of every found chat model into dir and remove the found-*.conf files this extension wrote whose
 *  model is no longer found. A profile it did not write (no FOUND_MARK) is never touched. */
export function writeProfiles(found: Found[], dir = PROFILES_DIR): void {
  if (!existsSync(dir)) return;
  const want = new Map(found.filter((m) => m.chat).map((m) => [`${m.id}.conf`, profileText(m)]));
  for (const n of readdirSync(dir)) {
    if (!n.startsWith(FOUND_PREFIX) || !n.endsWith(".conf") || want.has(n)) continue;
    try { if (readFileSync(join(dir, n), "utf8").startsWith(FOUND_MARK)) unlinkSync(join(dir, n)); } catch { /* gone */ }
  }
  for (const [n, text] of want) {
    const p = join(dir, n);
    let old = "";
    try { old = readFileSync(p, "utf8"); } catch { /* new */ }
    if (old && !old.startsWith(FOUND_MARK)) continue;                  // someone else's profile of the same name
    if (old !== text) writeFileSync(p, text);
  }
}

/** The Pi provider of the found chat models: the model server COS runs, with each model's name and source. */
export function providerConfig(found: Found[]) {
  return {
    name: "Models found on this computer (qwen-server)",
    baseUrl: "http://127.0.0.1:9931/v1",
    api: "openai-completions" as const,
    apiKey: "!cat ~/.config/cos/server.key 2>/dev/null || echo none",
    models: found.filter((m) => m.chat).map((m) => ({
      id: m.id, name: `${m.name} (${m.source})`, reasoning: false, input: ["text" as const],
      contextWindow: m.ctx, maxTokens: Math.min(MAX_TOKENS, Math.floor(m.ctx / 2)),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false,
        supportsUsageInStreaming: true, supportsStrictMode: false, maxTokensField: "max_tokens" as const },
    })),
  };
}

/** /models's text: every found model, by source, the chat models first, each with its /model name or why it cannot
 *  run; or where COS looked when it found none. */
export function listText(found: Found[], hub = hfHub(), stores = ollamaStores()): string {
  if (!found.length) {
    return `No models found besides COS's own. COS looks in Hugging Face's cache (${hub}), Ollama's store ` +
      `(${stores.join(", ") || "~/.ollama/models"}) and ${MODELS_DIR}.`;
  }
  const lines: string[] = [];
  for (const source of Object.values(SOURCES)) {
    const here = found.filter((m) => m.source === source).sort((a, b) => Number(b.chat) - Number(a.chat));
    if (!here.length) continue;
    lines.push(`${source}:`);
    for (const m of here) lines.push(m.chat ? `  ${m.name}  (/model ${m.id}, ${m.arch}, ${m.ctx} tokens)` : `  ${m.name}  (cannot run: ${m.why})`);
  }
  return lines.join("\n");
}

/** The Pi API this extension uses. */
type Pi = {
  on(event: string, handler: (e: any, ctx: any) => unknown): void;
  registerCommand(name: string, spec: { description: string; handler: (args: string, ctx: any) => Promise<void> }): void;
  registerProvider(name: string, config: ReturnType<typeof providerConfig>): void;
  unregisterProvider?(name: string): void;
  setModel?(model: unknown): Promise<boolean>;
  exec?(cmd: string, args: string[], opts?: { timeout?: number }): Promise<{ code: number; stdout: string; stderr: string }>;
  events?: { emit(channel: string, data: unknown): void };
};

/** What the Hugging Face page is given besides Pi (tests give a fake fetch and their own folders). */
export type HfOptions = Partial<Pick<HfDeps, "fetch" | "machine" | "cosHf" | "pullsDir" | "modelsDir" | "tokenFile" | "env">> & {
  /** The speed record and qwen-server's running-profile file (tests give their own). */
  speedFile?: string; runningFile?: string;
};

/** The page's id in Options (the models.local setting opens it) and its words. */
export const PAGE_ID = "models.local";
export const WORDS = {
  title: "Models on this computer", inUse: "in use", cannot: "cannot run",
  use: (id: string) => `Enter: use it now (it is /model ${id})`, why: (why: string) => `Cannot run: ${why}`,
  looked: (hub: string, stores: string[]) => `Looked in ${hub}, ${stores.join(", ") || "~/.ollama/models"} and ${MODELS_DIR}.`,
  none: "No models found besides COS's own.", count: (n: number) => (n ? `${n} found` : "none found"),
};

/**
 * The Models on this computer page: every found model by source, chat ones first; Enter on one uses it now. The
 * folders are scanned when the page is opened.
 * @param pi Pi (to offer the models and switch to one)
 * @param ctx the context Options was opened in (its model registry)
 * @param scan the scan (tests give their own)
 * @param dir the profiles folder
 * @returns the page
 */
export function modelsPage(pi: Pi, ctx: any, scan: () => Found[] = discover, dir = PROFILES_DIR): Page {
  const found = refresh(pi, scan, dir);
  const order = Object.values(SOURCES) as string[];
  const sorted = [...found].sort((a, b) => order.indexOf(a.source) - order.indexOf(b.source) || Number(b.chat) - Number(a.chat));
  return {
    id: PAGE_ID,
    title: WORDS.title,
    empty: WORDS.none,
    header: () => [WORDS.looked(hfHub(), ollamaStores())],
    rows: () => sorted.map((m): Row => {
      const inUse = ctx.model?.provider === PROVIDER && ctx.model?.id === m.id;
      const value = m.chat ? [m.source, m.arch, `${m.ctx} tokens`, inUse ? WORDS.inUse : ""].filter(Boolean).join(" · ") : `${m.source} · ${WORDS.cannot}`;
      const row: Row = { id: `model:${m.id}`, label: m.name, value, help: m.chat ? WORDS.use(m.id) : WORDS.why(m.why), keywords: `${m.source} ${m.arch} ${m.path}` };
      if (m.chat && !inUse) row.run = async () => {
        const model = ctx.modelRegistry?.find?.(PROVIDER, m.id);
        if (model) await pi.setModel?.(model);
      };
      return row;
    }),
  };
}

/** Scan, write the profiles and offer the found chat models in /model; returns what was found. */
export function refresh(pi: Pi, scan: () => Found[] = discover, dir = PROFILES_DIR): Found[] {
  const found = scan();
  writeProfiles(found, dir);
  if (found.some((m) => m.chat)) pi.registerProvider(PROVIDER, providerConfig(found));
  else pi.unregisterProvider?.(PROVIDER);
  return found;
}

/**
 * Use a downloaded file now: scan again (so it is offered) and switch to the model found at that path.
 * @returns whether it was found and chosen
 */
export async function useFile(pi: Pi, ctx: any, path: string, scan: () => Found[] = discover, dir = PROFILES_DIR): Promise<boolean> {
  const m = refresh(pi, scan, dir).find((f) => f.path === path && f.chat);
  const model = m && ctx.modelRegistry?.find?.(PROVIDER, m.id);
  if (model) await pi.setModel?.(model);
  return !!model;
}

/**
 * Register the scan at each session's start, the Models on this computer, Hugging Face and Model server pages of
 * Options, the download watch (running downloads on the status line and the bar; a finished one is scanned for), the
 * speed record (each reply's timings, from llama-server's last stream chunk) and /models.
 */
export function wire(pi: Pi, scan: () => Found[] = discover, dir = PROFILES_DIR, hf: HfOptions = {}): void {
  const choices: Choices = { sort: 0, gguf: true, fits: false, trainable: false };    // kept while COS runs
  pi.on("session_start", async (_e, ctx) => {
    let found = refresh(pi, scan, dir);
    const watch = watchPulls(ctx, () => { found = refresh(pi, scan, dir); }, hf.pullsDir);
    const deps: HfDeps = {
      ...hf,
      exec: (cmd, args) => (pi.exec ? pi.exec(cmd, args, { timeout: 60_000 }) : Promise.resolve({ code: 1, stdout: "", stderr: "this Pi cannot run commands" })),
      useFile: async (path) => { await useFile(pi, ctx, path, scan, dir); },
      watch: () => watch.start(),
    };
    pi.events?.emit(PAGE_EVENT, { id: PAGE_ID, page: (c: any) => modelsPage(pi, c, scan, dir), value: () => WORDS.count(found.length) });
    pi.events?.emit(PAGE_EVENT, { id: HF_PAGE, page: (c: any) => hfPage(c, deps, choices), chip: () => watch.chip() });
    pi.events?.emit(PAGE_EVENT, {
      id: SERVER_PAGE,
      page: (c: any) => serverPage({
        dir, speedFile: hf.speedFile, candidates: () => found,
        exec: (cmd, args, opts) => (pi.exec ? pi.exec(cmd, args, opts) : Promise.resolve({ code: 1, stdout: "", stderr: "this Pi cannot run commands" })),
        notify: (text, level) => { try { c.ui.notify(text, level); } catch { /* no UI */ } },
      }),
      chip: () => speedChip(runningProfile(hf.runningFile), hf.speedFile),
    });
    watch.start();                                          // a download started earlier (or by cos-hf) is shown too
  });
  pi.on("provider_stream_event", (e) => {
    const data = e?.data as { timings?: unknown } | undefined;
    if (!data?.timings) return;
    const profile = runningProfile(hf.runningFile);
    recordSpeed(data, profile, served(readProfile(dir, profile), readLocal(dir, profile)).model ?? "", hf.speedFile);
  });
  pi.registerCommand("models", {
    description: "Models on this computer from Hugging Face, Ollama and COS's folder: pick a chat one with /model",
    handler: async (_args, ctx) => {
      const found = refresh(pi, scan, dir);
      ctx.ui.notify(listText(found), "info");
    },
  });
}

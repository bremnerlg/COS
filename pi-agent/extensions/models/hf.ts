/**
 * hf: the Hugging Face browser, Options › Models & server › Hugging Face, drawn by the same menu as every Options
 * page (options/menu.ts), so it has the same keys in each key mode and the same search.
 *
 *   Hugging Face                          Sort and Filters first, then the models: typing (or / in Vim) searches
 *   ├ Sort: most downloaded               Enter (or Tab anywhere on the page) takes the next order
 *   ├ Filters: GGUF, fits                 GGUF files only, fits this computer, trainable in COS; the token
 *   └ org/Model-GGUF   4.2B qwen35 ...    Enter: the model's page
 *       └ Model-Q4_K_M.gguf  2.7 GB · fits the graphics card · trainable     Enter: download, stop or use it
 *
 * Searching asks Hugging Face itself (after a pause); the files are listed from its API too. What is sent is the
 * search and the User-Agent "cos"; the person's token goes only to Hugging Face's host (a redirect elsewhere is not
 * followed with it). Downloads run in cos-hf's worker (bin/cos-hf, cartridges/lib/coshf.py), which keeps going when
 * COS closes; watchPulls shows their progress on the status line and the bar, and when one finishes the models are
 * scanned again, so it is in /model and on Models on this computer. "Fits" is worked out from this computer's own
 * graphics memory and RAM (hardware.ts).
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statfsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Page, Row } from "../options/menu.ts";
import { BYTES_PER_PARAM_4BIT, FIT_WORDS, fitOf, machine, type Machine } from "./hardware.ts";

/** The page's id in Options (the models.hf setting opens it). */
export const HF_PAGE = "models.hf";
/** Hugging Face (HF_ENDPOINT moves it, as for Hugging Face's own tools). */
export const ENDPOINT = (process.env.HF_ENDPOINT || "https://huggingface.co").replace(/\/+$/, "");
/** Where pulled files go, and where cos-hf keeps each pull's progress. */
export const MODELS_DIR = process.env.COS_MODELS_DIR || join(homedir(), ".local/share/llm-models");
export const PULLS_DIR = process.env.COS_PULLS_DIR || join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "cos/pulls");
/** The token file Options writes (Hugging Face's own token file and HF_TOKEN are read too). */
export const TOKEN_FILE = join(homedir(), ".config/cos/hf.token");
/** The orders Hugging Face sorts by, and their names. */
export const SORTS: Array<[string, string]> = [["downloads", "most downloaded"], ["trendingScore", "trending"], ["likes", "most liked"],
  ["lastModified", "recently updated"]];
/** The architectures COS's trainer and its evaluations are built for. */
export const TRAINABLE_ARCHS = new Set(["qwen35"]);
/** Models asked for at a time. */
export const LIMIT = 40;
/** How often running downloads are looked at (ms). */
export const WATCH_MS = 1000;
/** The browser's words. */
export const WORDS = {
  title: "Hugging Face", sort: "Sort", sortHelp: "Enter, or Tab anywhere on this page, takes the next order",
  filters: "Filters", filtersHelp: "What the list shows, and your token for gated models",
  gguf: "GGUF files only", ggufHelp: "Only repositories with GGUF files, the kind COS's model server runs",
  fits: "Fits this computer", fitsHelp: "Only models whose 4-bit file fits this computer's graphics card or memory",
  trainable: "Trainable in COS", trainableHelp: "Only the architecture COS's trainer and evaluations are built for (Qwen3.5)",
  token: "Token for gated models", tokenHelp: "Sent to Hugging Face only; kept in ~/.config/cos/hf.token (only you can read it)",
  tokenPrompt: "Hugging Face token (hf_...), empty to remove COS's copy", tokenSet: "set", tokenNone: "none",
  none: "none", searching: "Searching Hugging Face …", noModels: "No models match.", files: "Reading the files …",
  noFiles: "This repository has no GGUF files.", modelHelp: (extra: string) => `${extra}Enter: its files`,
  downloaded: "✓ downloaded", downloading: (pct: number) => `downloading ${pct.toFixed(0)}%`, trainableTag: "trainable",
  projector: "vision projector (goes with a model; not a chat model)", imatrix: "importance matrix (quantizing data; not a model)",
  notModel: "Not a chat model: download one of the model files above",
  use: "Enter: use it now", busy: "Downloading (the status line shows how far it is) · Enter: stop it",
  stop: (path: string) => `Stop downloading ${path}?`, stopBody: "What it fetched so far is removed.",
  stopped: (path: string) => `Stopped the download of ${path}.`,
  get: (size: string) => `Enter: download it (${size})`, confirm: (path: string) => `Download ${path}?`,
  confirmBody: (size: string, free: string, dest: string) => `${size}, into ${dest} (${free} free there).`,
  noRoom: (size: string, free: string) => `Not enough disk space: it needs ${size}, ${free} is free.`,
  started: (path: string) => `Downloading ${path} in the background: the status line shows how far it is.`,
  finished: (path: string) => `Downloaded ${path}: it is in /model and Options › Models & server (Enter on it in the Hugging Face page uses it).`,
  failed: (path: string, why: string) => `The download of ${path} failed: ${why}`,
  gated: "gated: accept its terms on huggingface.co and set a token", status: (path: string, pct: number) => `↓ ${path} ${pct.toFixed(0)}%`,
  chip: (pct: number) => `↓ ${pct.toFixed(0)}%`,
};

/** A model as the browser shows it. */
export type HfModel = { id: string; params: number; arch: string; context: number; downloads: number; likes: number;
  license: string; baseModel: string; gated: boolean; updated: string };
/** A GGUF file of a repository; a split one is one entry holding every part. */
export type HfFile = { path: string; size: number; sha256: string; parts: Array<{ path: string; size: number; sha256: string }> };
/** A download's progress, as cos-hf writes it. */
export type Pull = { id: string; repo: string; path: string; dest: string; state: string; error: string; total: number; done: number; pid: number };
/** The browser's choices, kept while COS runs. */
export type Choices = { sort: number; gguf: boolean; fits: boolean; trainable: boolean };
/** What the browser needs: fetch, Pi's exec (cos-hf), the machine, and what to do with a downloaded file. */
export type HfDeps = {
  fetch?: typeof fetch;
  exec: (cmd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
  machine?: () => Machine;
  useFile: (path: string) => Promise<void>;
  watch: () => void;
  cosHf?: string;
  pullsDir?: string;
  modelsDir?: string;
  tokenFile?: string;
  env?: Record<string, string | undefined>;
};

/** Hugging Face's host. */
const HOST = new URL(ENDPOINT).host;
/** The most redirects followed. */
const MAX_REDIRECTS = 3;
/** A split GGUF's first part ("-00001-of-00003.gguf"). */
const SPLIT = /-(\d{5})-of-(\d{5})\.gguf$/i;

/**
 * The person's Hugging Face token: HF_TOKEN, Hugging Face's own token file, or the one Options keeps.
 * @param env the environment
 * @param cosFile the file Options keeps
 * @returns the token, or ""
 */
export function hfToken(env: Record<string, string | undefined> = process.env, cosFile = TOKEN_FILE): string {
  if (env.HF_TOKEN?.trim()) return env.HF_TOKEN.trim();
  const hfHome = env.HF_HOME || join(homedir(), ".cache/huggingface");
  for (const f of [env.HF_TOKEN_PATH || join(hfHome, "token"), cosFile]) {
    try { const t = readFileSync(f, "utf8").trim(); if (t) return t; } catch { /* none there */ }
  }
  return "";
}

/**
 * GET a Hugging Face API path as JSON, following redirects only within Hugging Face's host (the token with them).
 * @param path the API path
 * @param query the query
 * @param signal stops the request
 * @param deps fetch and where the token is
 * @returns the JSON
 */
async function hfGet(path: string, query: Array<[string, string]>, signal: AbortSignal | undefined, deps: HfDeps): Promise<any> {
  let url = `${ENDPOINT}${path}${query.length ? "?" + new URLSearchParams(query).toString() : ""}`;
  const token = hfToken(deps.env, deps.tokenFile);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const own = new URL(url).host === HOST;
    const headers: Record<string, string> = { "User-Agent": "cos", Accept: "application/json" };
    if (own && token) headers.Authorization = `Bearer ${token}`;
    const r = await (deps.fetch ?? fetch)(url, { headers, signal, redirect: "manual" });
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
      const next = new URL(r.headers.get("location")!, url).toString();
      if (new URL(next).host !== HOST) throw new Error(`Hugging Face sent COS to another site (${new URL(next).host})`);
      url = next;
      continue;
    }
    if (!r.ok) throw new Error(`Hugging Face answered ${r.status}`);
    return r.json();
  }
  throw new Error("too many redirects");
}

/** A search result as the browser shows it. */
function modelOf(m: any): HfModel {
  const card = m?.cardData ?? {}, gguf = m?.gguf ?? {};
  const base = Array.isArray(card.base_model) ? card.base_model[0] : card.base_model;
  return { id: String(m?.id ?? ""), params: Number(gguf.total) || 0, arch: String(gguf.architecture ?? ""), context: Number(gguf.context_length) || 0,
    downloads: Number(m?.downloads) || 0, likes: Number(m?.likes) || 0, license: String(card.license ?? ""), baseModel: String(base ?? ""),
    gated: !!m?.gated, updated: String(m?.lastModified ?? "") };
}

/**
 * Models matching a query, best first by the order chosen.
 * @param query the words
 * @param choices the order and filters
 * @param signal stops the request
 * @param deps fetch and the token
 */
export async function searchModels(query: string, choices: Choices, signal: AbortSignal | undefined, deps: HfDeps): Promise<HfModel[]> {
  const q: Array<[string, string]> = [["search", query], ["sort", SORTS[choices.sort][0]], ["direction", "-1"], ["limit", String(LIMIT)]];
  if (choices.gguf) q.push(["filter", "gguf"]);
  for (const e of ["downloads", "likes", "gguf", "cardData", "gated", "lastModified"]) q.push(["expand[]", e]);
  const list = await hfGet("/api/models", q, signal, deps);
  return (Array.isArray(list) ? list : []).map(modelOf).filter((m) => m.id);
}

/**
 * A repository's GGUF files, a split one as a single entry: the models smallest first, then the data files (dataKind).
 * @param repo ORG/NAME
 * @param signal stops the request
 * @param deps fetch and the token
 */
export async function modelFiles(repo: string, signal: AbortSignal | undefined, deps: HfDeps): Promise<HfFile[]> {
  const tree = await hfGet(`/api/models/${repo}/tree/main`, [["recursive", "true"]], signal, deps);
  const plain: HfFile[] = [];
  const split = new Map<string, HfFile["parts"]>();
  for (const f of Array.isArray(tree) ? tree : []) {
    if (f?.type !== "file" || !String(f.path).toLowerCase().endsWith(".gguf")) continue;
    const entry = { path: String(f.path), size: Number(f.lfs?.size ?? f.size) || 0, sha256: String(f.lfs?.oid ?? "") };
    const m = SPLIT.exec(entry.path);
    if (m) split.set(entry.path.slice(0, m.index), [...(split.get(entry.path.slice(0, m.index)) ?? []), entry]);
    else plain.push({ ...entry, parts: [entry] });
  }
  for (const parts of split.values()) {
    parts.sort((a, b) => a.path.localeCompare(b.path));
    plain.push({ ...parts[0], size: parts.reduce((n, p) => n + p.size, 0), parts });
  }
  return plain.sort((a, b) => Number(!!dataKind(a.path)) - Number(!!dataKind(b.path)) || a.size - b.size || a.path.localeCompare(b.path));
}

/**
 * What a GGUF file that is no chat model holds, from its name: a vision projector (mmproj, which goes with a model)
 * or an importance matrix (imatrix, data for quantizing).
 * @param path the file's path in the repository
 * @returns its words, or "" for a model
 */
export function dataKind(path: string): string {
  const name = path.split("/").pop()!.toLowerCase();
  if (name.startsWith("mmproj")) return WORDS.projector;
  if (/(^|[-_.])imatrix([-_.]|$)/.test(name)) return WORDS.imatrix;
  return "";
}

/**
 * Every download cos-hf knows, newest first.
 * @param dir where cos-hf keeps their progress
 */
export function readPulls(dir = PULLS_DIR): Pull[] {
  let names: string[] = [];
  try { names = readdirSync(dir).filter((n) => n.endsWith(".json")).sort().reverse(); } catch { return []; }
  return names.flatMap((n) => { try { return [JSON.parse(readFileSync(join(dir, n), "utf8")) as Pull]; } catch { return []; } });
}

/** Bytes as GB or MB. */
export const sizeText = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`);
/** A parameter count as 4.2B or 350M ("" when Hugging Face gives none). */
const paramsText = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${Math.round(n / 1e6)}M` : "");
/** A count as 3.1M, 45k or 812. */
const countText = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));

/** Free bytes on the disk where a folder is, or would be made. */
function freeBytes(dir: string): number {
  let d = dir;
  while (!existsSync(d) && dirname(d) !== d) d = dirname(d);
  try { const s = statfsSync(d); return Number(s.bavail) * Number(s.bsize); } catch { return Infinity; }
}

/** The filters that are on, as the Filters row shows them. */
function filtersText(c: Choices): string {
  const on = [c.gguf ? "GGUF" : "", c.fits ? "fits" : "", c.trainable ? "trainable" : ""].filter(Boolean);
  return on.join(", ") || WORDS.none;
}

/**
 * The Hugging Face page: Sort and Filters, then the models the search (empty at first: the most popular) finds.
 * @param ctx the context Options was opened in (its dialogs)
 * @param deps what the browser needs
 * @param choices the order and filters (kept while COS runs)
 * @returns the page
 */
export function hfPage(ctx: any, deps: HfDeps, choices: Choices): Page {
  const here = () => (deps.machine ?? machine)();
  const sortRow = (): Row => ({
    id: "hf:sort", label: WORDS.sort, value: SORTS[choices.sort][1], help: WORDS.sortHelp,
    cycle: (step) => { choices.sort = (choices.sort + step + SORTS.length) % SORTS.length; },
  });
  const filterRow = (): Row => ({
    id: "hf:filters", label: WORDS.filters, value: filtersText(choices), help: WORDS.filtersHelp,
    open: () => filtersPage(ctx, deps, choices),
  });
  const modelRow = (m: HfModel): Row => {
    const size = m.params * BYTES_PER_PARAM_4BIT;
    const extra = [m.baseModel ? `from ${m.baseModel}` : "", m.context ? `${m.context} tokens of context` : "",
      m.params ? `at 4-bit ${FIT_WORDS[fitOf(size, here())]}` : "", m.gated ? WORDS.gated : ""].filter(Boolean).join(" · ");
    return {
      id: `hf:${m.id}`, label: m.id, keywords: `${m.arch} ${m.license} ${m.baseModel}`,
      value: [paramsText(m.params), m.arch, `${countText(m.downloads)}↓`, `${countText(m.likes)}♥`, m.license, m.gated ? "gated" : ""]
        .filter(Boolean).join(" · "),
      help: WORDS.modelHelp(extra ? `${extra} · ` : ""),
      open: () => modelPage(ctx, deps, m),
    };
  };
  return {
    id: HF_PAGE,
    title: WORDS.title,
    empty: WORDS.searching,
    rows: () => [sortRow(), filterRow()],
    remoteMin: 0,
    remoteKey: () => `${choices.sort}${+choices.gguf}${+choices.fits}${+choices.trainable}`,
    remote: async (query, signal) => {
      const found = await searchModels(query, choices, signal, deps);
      const shown = found.filter((m) => (!choices.fits || !m.params || fitOf(m.params * BYTES_PER_PARAM_4BIT, here()) !== "no")
        && (!choices.trainable || TRAINABLE_ARCHS.has(m.arch)));
      const rows = [sortRow(), filterRow(), ...shown.map(modelRow)];
      return shown.length ? rows : [...rows, { id: "hf:none", label: WORDS.noModels }];
    },
    keys: (data) => {
      if (data !== "\t") return false;
      choices.sort = (choices.sort + 1) % SORTS.length;
      return true;
    },
    hint: "Tab sort",
  };
}

/**
 * The Filters page: the three filters, and the token for gated models.
 * @param ctx the opening context (its input dialog)
 * @param deps where the token is kept
 * @param choices the filters
 */
export function filtersPage(ctx: any, deps: HfDeps, choices: Choices): Page {
  const toggle = (key: "gguf" | "fits" | "trainable", label: string, help: string): Row => ({
    id: `hf:${key}`, label, value: choices[key] ? "on" : "off", help, cycle: () => { choices[key] = !choices[key]; },
  });
  const file = deps.tokenFile ?? TOKEN_FILE;
  return {
    id: `${HF_PAGE}.filters`,
    title: WORDS.filters,
    rows: () => [
      toggle("gguf", WORDS.gguf, WORDS.ggufHelp), toggle("fits", WORDS.fits, WORDS.fitsHelp), toggle("trainable", WORDS.trainable, WORDS.trainableHelp),
      {
        id: "hf:token", label: WORDS.token, value: hfToken(deps.env, file) ? WORDS.tokenSet : WORDS.tokenNone, help: WORDS.tokenHelp,
        run: async () => {
          const t: string | undefined = await ctx.ui.input(WORDS.tokenPrompt, "");
          if (t === undefined) return;
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, t.trim() ? t.trim() + "\n" : "", { mode: 0o600 });
          chmodSync(file, 0o600);
        },
      },
    ],
  };
}

/**
 * A model's page: its summary, then its GGUF files; Enter downloads one, or uses one already downloaded.
 * @param ctx the opening context (its dialogs)
 * @param deps what the browser needs
 * @param m the model
 */
export function modelPage(ctx: any, deps: HfDeps, m: HfModel): Page {
  const here = () => (deps.machine ?? machine)();
  const dest = join(deps.modelsDir ?? MODELS_DIR, "hf", ...m.id.split("/"));
  let files: Promise<HfFile[]> | undefined;
  const pullOf = (f: HfFile) => readPulls(deps.pullsDir).find((p) => p.repo === m.id && p.path === f.path && p.state === "running");
  const have = (f: HfFile) => f.parts.every((p) => existsSync(join(dest, p.path)));
  const fileRow = (f: HfFile): Row => {
    const data = dataKind(f.path);
    const tags = data ? [sizeText(f.size), data] : [sizeText(f.size), FIT_WORDS[fitOf(f.size, here())], TRAINABLE_ARCHS.has(m.arch) ? WORDS.trainableTag : ""];
    if (data) return { id: `hf:file:${f.path}`, label: f.path, value: tags.join(" · "), help: WORDS.notModel };
    return {
      id: `hf:file:${f.path}`, label: f.path, keywords: f.parts.map((p) => p.path).join(" "),
      get value() {
        const p = pullOf(f);
        const state = have(f) ? WORDS.downloaded : p ? WORDS.downloading(p.total ? (100 * p.done) / p.total : 0) : "";
        return [...tags, state].filter(Boolean).join(" · ");
      },
      get help() { return have(f) ? WORDS.use : pullOf(f) ? WORDS.busy : WORDS.get(sizeText(f.size)); },
      run: async () => {
        if (have(f)) { await deps.useFile(realpathSync(join(dest, f.parts[0].path))); return; }
        const running = pullOf(f);
        if (running) {
          if (!(await ctx.ui.confirm(WORDS.stop(f.path), WORDS.stopBody))) return;
          const r = await deps.exec(deps.cosHf ?? join(homedir(), ".local/bin/cos-hf"), ["cancel", running.id]);
          ctx.ui.notify(r.code === 0 ? WORDS.stopped(f.path) : WORDS.failed(f.path, (r.stderr || r.stdout).trim().replace(/^cos-hf: /, "")), "info");
          return;
        }
        const free = freeBytes(dest);
        if (f.size > free) { ctx.ui.notify(WORDS.noRoom(sizeText(f.size), sizeText(free)), "warning"); return; }
        if (!(await ctx.ui.confirm(WORDS.confirm(f.path), WORDS.confirmBody(sizeText(f.size), sizeText(free), dest)))) return;
        const r = await deps.exec(deps.cosHf ?? join(homedir(), ".local/bin/cos-hf"), ["pull", "--json", m.id, f.path]);
        if (r.code !== 0) { ctx.ui.notify(WORDS.failed(f.path, (r.stderr || r.stdout).trim().replace(/^cos-hf: /, "")), "warning"); return; }
        ctx.ui.notify(WORDS.started(f.path), "info");
        deps.watch();
      },
    };
  };
  return {
    id: `${HF_PAGE}:${m.id}`,
    title: m.id.split("/")[1] ?? m.id,
    empty: WORDS.files,
    header: () => [[m.license ? `licence ${m.license}` : "", m.baseModel ? `from ${m.baseModel}` : "", m.context ? `${m.context} tokens of context` : "",
      m.gated ? WORDS.gated : ""].filter(Boolean).join(" · ")].filter(Boolean),
    rows: () => [],
    remoteMin: 0,
    remote: async (query, signal) => {
      files ??= modelFiles(m.id, signal, deps).catch((e) => { files = undefined; throw e; });
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      const shown = (await files).filter((f) => words.every((w) => f.path.toLowerCase().includes(w)));
      return shown.length ? shown.map(fileRow) : [{ id: "hf:nofiles", label: words.length ? WORDS.noModels : WORDS.noFiles }];
    },
  };
}

/**
 * Watch cos-hf's downloads while any runs: their progress on the status line, and at the end of each a note (a
 * finished one is scanned for at once, so it is in /model).
 * @param ctx the session's context (its status line and notes)
 * @param onDone what to do when one finishes (scan the models again)
 * @param dir where cos-hf keeps their progress
 * @returns start: begin watching (again); chip: the bar's text while one runs ("" otherwise); stop
 */
export function watchPulls(ctx: any, onDone: () => void, dir = PULLS_DIR) {
  const seen = new Map(readPulls(dir).map((p) => [p.id, p.state]));
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Pull[] = [];
  const pct = (list: Pull[]) => {
    const total = list.reduce((n, p) => n + p.total, 0);
    return total ? (100 * list.reduce((n, p) => n + p.done, 0)) / total : 0;
  };
  const look = () => {
    const all = readPulls(dir);
    running = all.filter((p) => p.state === "running");
    for (const p of all) {
      const before = seen.get(p.id);
      seen.set(p.id, p.state);
      if (before === p.state || (before === undefined && p.state !== "running" && !timer)) continue;
      if (p.state === "done") { onDone(); ctx.ui.notify(WORDS.finished(p.path), "info"); }
      else if (p.state === "failed") ctx.ui.notify(WORDS.failed(p.path, p.error), "warning");
    }
    try { ctx.ui.setStatus("cos-hf", running.length ? WORDS.status(running[0].path, pct(running)) : undefined); } catch { /* no UI */ }
    if (!running.length && timer) { clearInterval(timer); timer = undefined; }
  };
  return {
    start: () => { if (!timer) timer = setInterval(look, WATCH_MS); look(); },
    chip: () => (running.length ? WORDS.chip(pct(running)) : ""),
    stop: () => { if (timer) clearInterval(timer); timer = undefined; },
  };
}
